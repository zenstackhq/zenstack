import { MigrationEngine, MigrationError, MigrationErrorReason } from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    compile,
    createTestDb,
    currentProvider,
    tableNames,
    withDb,
    type Provider,
    type TestDb,
} from './support/harness';

/**
 * A migration that fails part-way. On PostgreSQL the whole deploy runs in one transaction and
 * rolls back, so the next deploy simply retries. On MySQL (DDL auto-commits) and SQLite
 * (Kysely runs its migrations outside a transaction) the database may be left half-migrated,
 * so the failure is recorded and further deploys are refused until it's resolved
 * (`resolveRolledBack` / `resolveApplied`), like Prisma's `migrate resolve`.
 */

const provider: Provider = currentProvider();
const ID = 'id Int @id @default(autoincrement())';
const partial = provider !== 'postgresql';

/** An engine; `authorAt` fixes the clock (in seconds) when authoring migrations, so folders sort in order. */
function makeEngine(db: TestDb, schema: SchemaDef, authorAt?: number) {
    return new MigrationEngine({
        schema,
        migrationsDir: path.join(db.workDir, 'migrations'),
        connectionUrl: db.url,
        now: authorAt === undefined ? undefined : () => new Date(Date.UTC(2026, 0, 1, 0, 0, authorAt)),
    });
}

/**
 * Applies an `init` migration, then authors a second one that creates `Post` and then
 * throws. Returns the engine for the second schema and the failing migration's file.
 */
async function setUpFailingMigration(db: TestDb) {
    const v1 = await compile(`model User { ${ID} }`, provider);
    const v2 = await compile(`model User { ${ID} }  model Post { ${ID} }`, provider);
    await makeEngine(db, v1, 0).generate('init');
    expect((await makeEngine(db, v1).deploy()).error).toBeUndefined();

    const { dir, name } = await makeEngine(db, v2, 1).generate('add_post');
    const file = path.join(dir!, 'migration.ts');
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, original.replace(/\n}\n$/, `\n    throw new Error('boom');\n}\n`));
    return { engine: makeEngine(db, v2), name: name!, file, original };
}

describe(`failed migrations (${provider})`, () => {
    it('records a part-way failure where deploys are not transactional', async () => {
        const db = await createTestDb(provider);
        try {
            const { engine, name } = await setUpFailingMigration(db);

            const result = await engine.deploy();
            expect(String(result.error)).toContain('boom');
            expect(result.failed).toBe(partial ? name : undefined);

            // MySQL/SQLite kept the DDL that ran before the error; PostgreSQL rolled it back
            expect(tableNames(await db.introspect()).includes('Post')).toBe(partial);

            const status = await engine.status();
            expect(status.find((m) => m.name === name)).toEqual(
                partial
                    ? { name, applied: false, failed: { at: expect.any(String), error: 'boom' } }
                    : { name, applied: false },
            );

            // the next deploy is refused (MySQL/SQLite) or retries — and fails again (PostgreSQL)
            const second = await engine.deploy();
            if (partial) {
                expect(second.error).toBeInstanceOf(MigrationError);
                expect((second.error as MigrationError).reason).toBe(MigrationErrorReason.MIGRATION_FAILED);
                expect((second.error as MigrationError).migration).toBe(name);
                expect(second.results).toBeUndefined(); // nothing ran
            } else {
                expect(String(second.error)).toContain('boom');
                expect(second.failed).toBeUndefined();
            }
        } finally {
            await db.cleanup();
        }
    });

    it('retries a failed migration once it is resolved as rolled back', async () => {
        const db = await createTestDb(provider);
        try {
            const { engine, name, file, original } = await setUpFailingMigration(db);
            await engine.deploy();

            if (partial) {
                // undo what the failed migration applied, then mark it rolled back
                await withDb(db, (k) => k.schema.dropTable('Post').execute());
                await engine.resolveRolledBack(name);
            }
            fs.writeFileSync(file, original); // fix the migration

            const result = await engine.deploy();
            expect(result.error).toBeUndefined();
            expect(result.results?.map((r) => r.migrationName)).toEqual([name]);
            expect(tableNames(await db.introspect())).toContain('Post');
            expect((await engine.status()).every((m) => m.applied && !m.failed)).toBe(true);
        } finally {
            await db.cleanup();
        }
    });

    it.runIf(partial)('resolves a failed migration completed by hand as applied', async () => {
        const db = await createTestDb(provider);
        try {
            const { engine, name } = await setUpFailingMigration(db);
            await engine.deploy();

            // the DDL already ran; record the migration as applied instead of retrying it
            await engine.resolveApplied(name);

            const result = await engine.deploy();
            expect(result.error).toBeUndefined();
            expect(result.results).toEqual([]);
            expect(await engine.status()).toContainEqual({ name, applied: true });
        } finally {
            await db.cleanup();
        }
    });

    // the failure check and recording happen around Kysely's own lock, so the engine holds a
    // deploy-wide lock: a concurrent deploy must see the recorded failure, not retry it
    it.runIf(partial)('serializes concurrent deploys around a failure', async () => {
        const db = await createTestDb(provider);
        try {
            const { name } = await setUpFailingMigration(db);
            const v2 = await compile(`model User { ${ID} }  model Post { ${ID} }`, provider);
            const results = await Promise.all([makeEngine(db, v2).deploy(), makeEngine(db, v2).deploy()]);

            const failedRun = results.find((r) => r.failed === name);
            const refusedRun = results.find(
                (r) => (r.error as MigrationError | undefined)?.reason === MigrationErrorReason.MIGRATION_FAILED,
            );
            expect(failedRun).toBeDefined();
            expect(refusedRun).toBeDefined();
            expect(failedRun).not.toBe(refusedRun);
        } finally {
            await db.cleanup();
        }
    });

    it('lets concurrent deploys apply a history once', async () => {
        const db = await createTestDb(provider);
        try {
            const v1 = await compile(`model User { ${ID} }`, provider);
            const v2 = await compile(`model User { ${ID} }  model Post { ${ID} }`, provider);
            await makeEngine(db, v1, 0).generate('init');
            await makeEngine(db, v2, 1).generate('add_post');

            const results = await Promise.all([1, 2, 3].map(() => makeEngine(db, v2).deploy()));
            expect(results.map((r) => r.error)).toEqual([undefined, undefined, undefined]);
            // every migration ran exactly once across the runs
            expect(results.flatMap((r) => r.results ?? []).map((r) => r.status)).toEqual(['Success', 'Success']);
            expect((await makeEngine(db, v2).status()).every((m) => m.applied && !m.unverified)).toBe(true);
        } finally {
            await db.cleanup();
        }
    });

    it('refuses to roll back a migration that did not fail', async () => {
        const db = await createTestDb(provider);
        try {
            const schema = await compile(`model User { ${ID} }`, provider);
            const { name } = await makeEngine(db, schema, 0).generate('init');
            await makeEngine(db, schema).deploy();

            await expect(makeEngine(db, schema).resolveRolledBack(name!)).rejects.toMatchObject({
                reason: MigrationErrorReason.INVALID_STATE,
            });
        } finally {
            await db.cleanup();
        }
    });
});
