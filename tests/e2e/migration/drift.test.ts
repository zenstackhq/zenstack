import { describeChange, MigrationEngine } from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compile, createTestDb, currentProvider, withDb, type Provider, type TestDb } from './support/harness';

/**
 * Drift: the live database no longer matches the schema its applied migrations describe.
 * `detectDrift` compares it with the latest applied migration's snapshot.
 */

const provider: Provider = currentProvider();
const ID = 'id Int @id @default(autoincrement())';

function makeEngine(db: TestDb, schema: SchemaDef, authorAt?: number) {
    return new MigrationEngine({
        schema,
        migrationsDir: path.join(db.workDir, 'migrations'),
        connectionUrl: db.url,
        now: authorAt === undefined ? undefined : () => new Date(Date.UTC(2026, 0, 1, 0, 0, authorAt)),
    });
}

async function migrate(db: TestDb, schema: SchemaDef, authorAt: number) {
    await makeEngine(db, schema, authorAt).generate(`m${authorAt}`);
    expect((await makeEngine(db, schema).deploy()).error).toBeUndefined();
}

async function drift(db: TestDb, schema: SchemaDef) {
    const report = await makeEngine(db, schema).detectDrift();
    return { comparedTo: report.comparedTo, changes: report.changes.map(describeChange) };
}

describe(`drift detection (${provider})`, () => {
    it('reports nothing for a database built by its migrations', async () => {
        const db = await createTestDb(provider);
        try {
            const v1 = await compile(`model User { ${ID}  email String @unique }`, provider);
            const v2 = await compile(
                `model User { ${ID}  email String @unique  posts Post[] }  model Post { ${ID}  author User @relation(fields: [authorId], references: [id])  authorId Int }`,
                provider,
            );
            await migrate(db, v1, 0);
            await migrate(db, v2, 1);
            expect(await drift(db, v2)).toEqual({ comparedTo: expect.stringMatching(/_m1$/), changes: [] });
        } finally {
            await db.cleanup();
        }
    });

    it('compares against the latest applied migration, ignoring pending ones', async () => {
        const db = await createTestDb(provider);
        try {
            const v1 = await compile(`model User { ${ID} }`, provider);
            const v2 = await compile(`model User { ${ID}  name String? }`, provider);
            await migrate(db, v1, 0);
            await makeEngine(db, v2, 1).generate('pending'); // authored, not applied
            expect(await drift(db, v2)).toEqual({ comparedTo: expect.stringMatching(/_m0$/), changes: [] });
        } finally {
            await db.cleanup();
        }
    });

    it('reports a change made outside the migrations', async () => {
        const db = await createTestDb(provider);
        try {
            const schema = await compile(`model User { ${ID}  name String }`, provider);
            await migrate(db, schema, 0);
            await withDb(db, async (k) => {
                await k.schema.alterTable('User').addColumn('nickname', 'varchar(50)').execute();
                await k.schema
                    .createTable('Stray')
                    .addColumn('id', 'integer', (c) => c.primaryKey())
                    .execute();
            });

            expect((await drift(db, schema)).changes).toEqual(
                expect.arrayContaining(['drop column "User.nickname"', 'drop table "Stray"']),
            );
        } finally {
            await db.cleanup();
        }
    });

    it('reports a database that was never migrated (e.g. not baselined)', async () => {
        const db = await createTestDb(provider);
        try {
            const schema = await compile(`model User { ${ID} }`, provider);
            await makeEngine(db, schema).push();
            expect(await drift(db, schema)).toEqual({ comparedTo: undefined, changes: ['drop table "User"'] });
        } finally {
            await db.cleanup();
        }
    });
});
