import { MigrationEngine, MigrationErrorReason } from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compile, createTestDb, currentProvider, type Provider, type TestDb } from './support/harness';

/**
 * Migrations are provider-specific DDL. Like Prisma's `migration_lock.toml`, the engine
 * refuses to extend or apply a history authored for another provider (each snapshot records
 * the provider it was built for).
 */

const provider: Provider = currentProvider();
const other: Provider = provider === 'postgresql' ? 'sqlite' : 'postgresql';
const MODEL = 'model User { id Int @id @default(autoincrement()) }';

function makeEngine(db: TestDb, schema: SchemaDef) {
    return new MigrationEngine({ schema, migrationsDir: path.join(db.workDir, 'migrations'), connectionUrl: db.url });
}

describe(`provider guard (${provider})`, () => {
    it(`refuses a history authored for another provider`, async () => {
        const db = await createTestDb(provider);
        try {
            await makeEngine(db, await compile(MODEL, provider)).generate('init');

            // the datasource switched to another provider
            const switched = makeEngine(db, await compile(`${MODEL} model Post { id Int @id }`, other));
            const expected = { reason: MigrationErrorReason.PROVIDER_MISMATCH };
            await expect(switched.generate('next')).rejects.toMatchObject(expected);
            await expect(switched.detectDrift()).rejects.toMatchObject(expected);
            expect((await switched.deploy()).error).toMatchObject(expected);
            expect((await switched.reset()).error).toMatchObject(expected);

            // the original provider is unaffected
            expect((await makeEngine(db, await compile(MODEL, provider)).deploy()).error).toBeUndefined();
        } finally {
            await db.cleanup();
        }
    });
});
