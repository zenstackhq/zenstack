import { MigrationEngine } from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    compile,
    createTestDb,
    currentProvider,
    readRows,
    seedRows,
    withDb,
    type Provider,
    type TestDb,
} from './support/harness';
import { introspectPhysicalSchema } from './support/physical-schema';

/**
 * `db push` reconciles columns that exist on both sides — type, nullability and default
 * changes — by comparing the live database against the schema (it has no snapshot history).
 * Lossy changes (a type change that can't be proven safe, an enum value removal) need
 * `acceptDataLoss`, like drops.
 */

const provider: Provider = currentProvider();
const ID = 'id Int @id @default(autoincrement())';

function push(db: TestDb, schema: SchemaDef, acceptDataLoss = false) {
    return new MigrationEngine({
        schema,
        migrationsDir: path.join(db.workDir, 'migrations'),
        connectionUrl: db.url,
    }).push({ acceptDataLoss });
}

/** Pushes `from`, seeds, then pushes `to`; returns the second push's result. */
async function pushChange(
    db: TestDb,
    from: string,
    to: string,
    options?: { seed?: () => Promise<void>; acceptDataLoss?: boolean },
) {
    await push(db, await compile(from, provider));
    await options?.seed?.();
    const target = await compile(to, provider);
    const result = await push(db, target, options?.acceptDataLoss);
    if (!result.aborted) {
        // once applied, the database is in sync: pushing again changes nothing
        expect((await push(db, target)).applied).toEqual([]);
    }
    return result;
}

async function column(db: TestDb, table: string, name: string) {
    return (await introspectPhysicalSchema(db)).tables[table]!.columns[name]!;
}

describe(`db push column alterations (${provider})`, () => {
    it('makes an optional column required and back', async () => {
        const db = await createTestDb(provider);
        try {
            const result = await pushChange(
                db,
                `model User { ${ID}  name String? }`,
                `model User { ${ID}  name String }`,
                {
                    seed: () => seedRows(db, 'User', [{ name: 'Alice' }]),
                },
            );
            expect(result.aborted).toBe(false);
            expect((await column(db, 'User', 'name')).nullable).toBe(false);
            expect(await readRows(db, 'User')).toEqual([{ id: 1, name: 'Alice' }]);

            await push(db, await compile(`model User { ${ID}  name String? }`, provider));
            expect((await column(db, 'User', 'name')).nullable).toBe(true);
        } finally {
            await db.cleanup();
        }
    });

    it('fails without applying anything when existing rows violate a new NOT NULL', async () => {
        const db = await createTestDb(provider);
        try {
            await push(db, await compile(`model User { ${ID}  name String? }`, provider));
            await seedRows(db, 'User', [{ name: null }]);
            await expect(push(db, await compile(`model User { ${ID}  name String }`, provider))).rejects.toThrow();
            expect((await column(db, 'User', 'name')).nullable).toBe(true);
        } finally {
            await db.cleanup();
        }
    });

    it('changes, adds and drops a default', async () => {
        const db = await createTestDb(provider);
        try {
            await pushChange(
                db,
                `model User { ${ID}  role String @default("user")  level Int  tag String @default("x") }`,
                `model User { ${ID}  role String @default("member")  level Int @default(1)  tag String }`,
            );
            await seedRows(db, 'User', [{ tag: 't' }]);
            expect(await readRows(db, 'User')).toEqual([{ id: 1, role: 'member', level: 1, tag: 't' }]);
            expect((await column(db, 'User', 'tag')).default).toBeNull();
        } finally {
            await db.cleanup();
        }
    });

    it('changes a column type when data loss is accepted', async () => {
        const db = await createTestDb(provider);
        try {
            const from = `model User { ${ID}  age Int }`;
            const to = `model User { ${ID}  age BigInt }`;

            const blocked = await pushChange(db, from, to);
            expect(blocked.aborted).toBe(true);
            expect(blocked.blocked).toEqual([expect.stringContaining('"User.age" would change type')]);

            await seedRows(db, 'User', [{ age: 42 }]);
            const result = await push(db, await compile(to, provider), true);
            expect(result.aborted).toBe(false);
            expect(result.dataLoss).toEqual([expect.stringContaining('changed the type of column "User.age"')]);
            expect((await column(db, 'User', 'age')).type).toMatch(/bigint|int8/i);
            expect(Number((await readRows(db, 'User'))[0]!['age'])).toBe(42);
        } finally {
            await db.cleanup();
        }
    });

    it.runIf(provider !== 'sqlite')('widens a varchar without asking', async () => {
        const db = await createTestDb(provider);
        try {
            const result = await pushChange(
                db,
                `model User { ${ID}  name String @db.VarChar(10) }`,
                `model User { ${ID}  name String @db.VarChar(20) }`,
                { seed: () => seedRows(db, 'User', [{ name: 'Alice' }]) },
            );
            expect(result).toMatchObject({ aborted: false, dataLoss: [] });
            expect((await column(db, 'User', 'name')).type).toMatch(/20/);
            await seedRows(db, 'User', [{ name: 'a'.repeat(20) }]);
        } finally {
            await db.cleanup();
        }
    });

    it.runIf(provider !== 'sqlite')('appends enum values without asking, and asks before removing one', async () => {
        const db = await createTestDb(provider);
        try {
            const schema = (values: string) =>
                compile(`enum Role { ${values} }  model User { ${ID}  role Role @default(USER) }`, provider);
            const appended = await pushChange(
                db,
                `enum Role { USER ADMIN }  model User { ${ID}  role Role @default(USER) }`,
                `enum Role { USER ADMIN GUEST }  model User { ${ID}  role Role @default(USER) }`,
                {
                    seed: () => seedRows(db, 'User', [{ role: 'ADMIN' }]),
                },
            );
            expect(appended).toMatchObject({ aborted: false, dataLoss: [] });
            await seedRows(db, 'User', [{ role: 'GUEST' }]);

            // a removal needs consent
            const blocked = await push(db, await schema('USER ADMIN'));
            expect(blocked.aborted).toBe(true);
            expect(blocked.blocked).toHaveLength(1);

            // ... and fails at apply time while rows still use the removed value
            await expect(push(db, await schema('USER ADMIN'), true)).rejects.toThrow();
            await seedRows(db, 'User', [{ role: 'GUEST' }]);

            await withDb(db, (k) => k.deleteFrom('User').where('role', '=', 'GUEST').execute());
            const removed = await push(db, await schema('USER ADMIN'), true);
            expect(removed.aborted).toBe(false);
            expect(await readRows(db, 'User')).toEqual([{ id: 1, role: 'ADMIN' }]);
            await expect(seedRows(db, 'User', [{ role: 'GUEST' }])).rejects.toThrow();
            expect((await push(db, await schema('USER ADMIN'))).applied).toEqual([]);
        } finally {
            await db.cleanup();
        }
    });
});
