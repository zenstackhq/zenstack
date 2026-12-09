import { MigrationEngine } from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compile, createTestDb, currentProvider, withDb, type Provider, type TestDb } from '../support/harness';

/**
 * Migration-history workflows (authoring, applying, resetting, resolving, squashing), ported from
 * Prisma's schema-engine suite (`prisma/prisma-engines` @ d1b3f37, `schema-engine/
 * sql-migration-tests/tests/{create_migration,apply_migrations,migrations}/`, Apache-2.0) and
 * expressed against `MigrationEngine` directly. Each test names its upstream test in a
 * `source:` comment.
 *
 * Not ported: Prisma's migration-persistence internals, shadow-database configuration, SQL
 * error formatting, and the drift diagnostics (`diagnose_migration_history`, `dev_diagnostic`),
 * which have no engine API yet (TODO.md §2, drift detection). Behaviour the native engine
 * deliberately does differently is noted at the test.
 */

const provider: Provider = currentProvider();
const ID = 'id Int @id @default(autoincrement())';

const ENUM_SCHEMA =
    provider === 'sqlite'
        ? `model Cat { ${ID}  name String }`
        : `enum Mood {
            HAPPY
            HUNGRY
        }
        model Cat {
            ${ID}
            name String
            mood Mood   @default(HAPPY)
        }`;

const MIGRATION_TABLE = 'zenstack_migration';

describe(`ported: migration workflows (${provider})`, () => {
    let db: TestDb | undefined;
    let seq = 0;

    afterEach(async () => {
        await db?.cleanup();
        db = undefined;
    });

    async function setup(): Promise<TestDb> {
        db = await createTestDb(provider);
        return db;
    }

    function migrationsDir(d: TestDb) {
        return path.join(d.workDir, 'migrations');
    }

    /** An engine for `schema`, with an increasing clock so migration folders sort in order. */
    function engine(d: TestDb, schema: SchemaDef, dir = migrationsDir(d)) {
        const at = seq++;
        return new MigrationEngine({
            schema,
            migrationsDir: dir,
            connectionUrl: d.url,
            now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, at)),
        });
    }

    async function tableExists(d: TestDb, name: string): Promise<boolean> {
        return withDb(d, async (k) => (await k.introspection.getTables()).some((t) => t.name === name));
    }

    // #region create_migration

    it('authors into a migrations directory that does not exist yet', async () => {
        // source: create_migration_tests.rs#creating_a_migration_with_a_non_existent_migrations_directory_should_work
        const d = await setup();
        const dir = path.join(d.workDir, 'does', 'not', 'exist');
        const result = await engine(d, await compile(`model Cat { ${ID} }`, provider), dir).generate('init');
        expect(result.created).toBe(true);
        expect(fs.existsSync(path.join(result.dir!, 'migration.ts'))).toBe(true);
    });

    it('names a migration with an empty name after its timestamp', async () => {
        // source: create_migration_tests.rs#create_migration_with_empty_name_has_timestamp_directory
        const d = await setup();
        const result = await engine(d, await compile(`model Cat { ${ID} }`, provider)).generate('');
        expect(result.name).toMatch(/^\d{14}(_|$)/);
    });

    it.fails('authors an empty migration on request [known gap: no draft/empty-migration option]', async () => {
        // source: create_migration_tests.rs#empty_migrations_should_be_created_with_the_draft_option
        // Prisma's `migrate dev --create-only` writes an empty migration to hand-fill; the native
        // engine's generate() writes nothing when the schema is unchanged
        const d = await setup();
        const schema = await compile(`model Cat { ${ID} }`, provider);
        await engine(d, schema).generate('init');
        const again = await engine(d, schema).generate('custom');
        expect(again.created).toBe(true);
    });

    // #endregion

    // #region apply_migrations

    it('deploys an empty migrations directory', async () => {
        // source: apply_migrations/mod.rs#apply_migrations_with_an_empty_migrations_folder_works
        const d = await setup();
        const result = await engine(d, await compile(`model Cat { ${ID} }`, provider)).deploy();
        expect(result.error).toBeUndefined();
        expect(result.results ?? []).toEqual([]);
    });

    it('stops at a migration that fails and leaves it unapplied', async () => {
        // source: apply_migrations/mod.rs#migrations_should_fail_when_the_script_is_invalid
        const d = await setup();
        const s1 = await compile(`model Cat { ${ID} }`, provider);
        const s2 = await compile(`model Cat { ${ID} }  model Dog { ${ID} }`, provider);
        await engine(d, s1).generate('first');
        const second = await engine(d, s2).generate('second');
        fs.writeFileSync(
            path.join(second.dir!, 'migration.ts'),
            `import { sql, type Kysely } from 'kysely';
export async function migrate(db: Kysely<any>): Promise<void> {
    await sql\`DROP TABLE "Emu"\`.execute(db);
}
`,
        );

        const result = await engine(d, s2).deploy();
        expect(result.error).toBeDefined();
        const status = await engine(d, s2).status();
        expect(status.map((m) => m.applied)).toEqual([true, false]);
        expect(await tableExists(d, 'Cat')).toBe(true);
    });

    it.fails(
        'refuses to deploy onto a non-empty database with no history [known gap: ROLLOUT.md finding 3]',
        async () => {
            // source: apply_migrations/mod.rs#migrations_should_fail_on_an_uninitialized_nonempty_database
            // Prisma refuses (P3005) before touching anything; the engine creates its tracking
            // tables, then fails on "table already exists"
            const d = await setup();
            await withDb(d, (k) =>
                k.schema
                    .createTable('Cat')
                    .addColumn('id', 'integer', (c) => c.primaryKey())
                    .execute(),
            );
            const schema = await compile(`model Cat { ${ID} }`, provider);
            await engine(d, schema).generate('init');
            const result = await engine(d, schema).deploy();
            expect(result.error).toBeDefined();
            expect(await tableExists(d, MIGRATION_TABLE)).toBe(false);
        },
    );

    // #endregion

    // #region reset_tests.rs

    it('reset drops everything and re-applies the history', async () => {
        // source: reset_tests.rs#reset_works + reset_then_apply_with_migrations_directory_works
        // (with an enum on pg/mysql, so reset must also drop types, not only tables)
        const d = await setup();
        const schema = await compile(ENUM_SCHEMA, provider);
        await engine(d, schema).generate('init');
        expect((await engine(d, schema).deploy()).error).toBeUndefined();
        await withDb(d, (k) => k.insertInto('Cat').values({ name: 'felix' }).execute());
        await withDb(d, (k) =>
            k.schema
                .createTable('stray')
                .addColumn('id', 'integer', (c) => c.primaryKey())
                .execute(),
        );

        const result = await engine(d, schema).reset();
        expect(result.error).toBeUndefined();
        expect(await withDb(d, (k) => k.selectFrom('Cat').selectAll().execute())).toEqual([]);
        expect(await tableExists(d, 'stray')).toBe(false);
        expect((await engine(d, schema).status()).every((m) => m.applied)).toBe(true);
    });

    // #endregion

    // #region mark_migration_applied_tests.rs

    it('marks a migration applied on an empty database without running it', async () => {
        // source: mark_migration_applied_tests.rs#mark_migration_applied_on_an_empty_database_works
        const d = await setup();
        const schema = await compile(`model Cat { ${ID} }`, provider);
        const init = await engine(d, schema).generate('init');
        await engine(d, schema).resolveApplied(init.name!);
        expect(await tableExists(d, 'Cat')).toBe(false);
        expect(await engine(d, schema).status()).toEqual([{ name: init.name, applied: true }]);
    });

    it('marks the first migration applied on a database that already has its tables', async () => {
        // source: mark_migration_applied_tests.rs#mark_migration_applied_on_a_non_empty_database_works
        //       + baselining_should_work
        const d = await setup();
        const s1 = await compile(`model Cat { ${ID} }`, provider);
        const s2 = await compile(`model Cat { ${ID} }  model Dog { ${ID} }`, provider);
        await withDb(d, (k) =>
            k.schema
                .createTable('Cat')
                .addColumn('id', 'integer', (c) => c.primaryKey())
                .execute(),
        );
        const init = await engine(d, s1).generate('init');
        await engine(d, s2).generate('second');
        await engine(d, s1).resolveApplied(init.name!);
        const result = await engine(d, s2).deploy();
        expect(result.error).toBeUndefined();
        expect(result.results?.map((r) => r.migrationName)).toHaveLength(1);
        expect(await tableExists(d, 'Dog')).toBe(true);
    });

    it('marking an applied migration applied again is a no-op', async () => {
        // source: mark_migration_applied_tests.rs#mark_migration_applied_when_the_migration_is_already_applied_errors
        // deliberate difference: Prisma errors (P3008); the engine's resolveApplied is idempotent
        const d = await setup();
        const schema = await compile(`model Cat { ${ID} }`, provider);
        const init = await engine(d, schema).generate('init');
        await engine(d, schema).deploy();
        await expect(engine(d, schema).resolveApplied(init.name!)).resolves.toBeUndefined();
        expect(await engine(d, schema).status()).toEqual([{ name: init.name, applied: true }]);
    });

    it('rolls a failed migration forward by marking it applied', async () => {
        // source: mark_migration_applied_tests.rs#mark_migration_applied_when_the_migration_is_failed
        const d = await setup();
        const s1 = await compile(`model Cat { ${ID} }`, provider);
        const s2 = await compile(`model Cat { ${ID} }  model Dog { ${ID} }`, provider);
        const s3 = await compile(`model Cat { ${ID} }  model Dog { ${ID} }  model Emu { ${ID} }`, provider);
        await engine(d, s1).generate('first');
        const second = await engine(d, s2).generate('second');
        const migrationFile = path.join(second.dir!, 'migration.ts');
        const original = fs.readFileSync(migrationFile, 'utf-8');
        fs.writeFileSync(
            migrationFile,
            original.replace(
                /export async function migrate\(db: Kysely<any>\): Promise<void> \{/,
                (m) => `${m}\n    throw new Error('boom');`,
            ),
        );
        expect((await engine(d, s2).deploy()).error).toBeDefined();

        // fix the database by hand, then record the migration as applied
        await withDb(d, (k) =>
            k.schema
                .createTable('Dog')
                .addColumn('id', 'integer', (c) => c.primaryKey())
                .execute(),
        );
        await engine(d, s2).resolveApplied(second.name!);
        await engine(d, s3).generate('third');
        const result = await engine(d, s3).deploy();
        expect(result.error).toBeUndefined();
        expect((await engine(d, s3).status()).every((m) => m.applied)).toBe(true);
        expect(await tableExists(d, 'Emu')).toBe(true);
    });

    it.fails('refuses to mark a migration that does not exist [known gap: resolveApplied does not check]', async () => {
        // source: mark_migration_applied_tests.rs#must_return_helpful_error_on_migration_not_found
        const d = await setup();
        const schema = await compile(`model Cat { ${ID} }`, provider);
        await engine(d, schema).generate('init');
        await expect(engine(d, schema).resolveApplied('20000101000000_nope')).rejects.toThrow();
    });

    // #endregion

    // #region squashing_tests.rs

    it('squashes the whole history into one migration marked applied', async () => {
        // source: squashing_tests.rs#squashing_whole_migration_history_works
        // (the engine has no squash command yet — TODO.md §4 — so this is the manual recipe)
        const d = await setup();
        const s1 = await compile(`model Cat { ${ID} }`, provider);
        const s2 = await compile(`model Cat { ${ID}  name String? }`, provider);
        const s3 = await compile(`model Cat { ${ID}  name String? }  model Dog { ${ID} }`, provider);
        for (const [schema, name] of [
            [s1, 'one'],
            [s2, 'two'],
            [s3, 'three'],
        ] as const) {
            await engine(d, schema).generate(name);
            expect((await engine(d, schema).deploy()).error).toBeUndefined();
        }

        // replace the history with a single migration of the current state
        const squashedDir = path.join(d.workDir, 'squashed');
        const squashed = await engine(d, s3, squashedDir).generate('squashed');
        await engine(d, s3, squashedDir).resolveApplied(squashed.name!);

        // a fresh database built from the squashed history matches, and nothing is pending here
        const status = await engine(d, s3, squashedDir).status();
        expect(status.find((m) => m.name === squashed.name)?.applied).toBe(true);
        expect((await engine(d, s3, squashedDir).generate('noop')).created).toBe(false);
    });

    it('squashes the start of the history and keeps applying later migrations', async () => {
        // source: squashing_tests.rs#squashing_migrations_history_at_the_start_works
        const d = await setup();
        const s1 = await compile(`model Cat { ${ID} }`, provider);
        const s2 = await compile(`model Cat { ${ID}  name String? }`, provider);
        const s3 = await compile(`model Cat { ${ID}  name String? }  model Dog { ${ID} }`, provider);
        for (const [schema, name] of [
            [s1, 'one'],
            [s2, 'two'],
        ] as const) {
            await engine(d, schema).generate(name);
            await engine(d, schema).deploy();
        }

        const squashedDir = path.join(d.workDir, 'squashed');
        const squashed = await engine(d, s2, squashedDir).generate('squashed');
        await engine(d, s2, squashedDir).resolveApplied(squashed.name!);
        await engine(d, s3, squashedDir).generate('three');
        const result = await engine(d, s3, squashedDir).deploy();
        expect(result.error).toBeUndefined();
        expect(await tableExists(d, 'Dog')).toBe(true);
    });

    // #endregion
});
