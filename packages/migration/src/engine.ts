import type { DataSourceProviderType, SchemaDef } from '@zenstackhq/schema';
import { createJiti } from 'jiti';
import { sql, type Kysely } from 'kysely';
import { Migrator, type MigrationResultSet } from 'kysely/migration';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyChanges } from './applier';
import { MIGRATION_FAILURE_TABLE, MIGRATION_LOCK_TABLE, MIGRATION_TABLE } from './conventions';
import { dataLossWarnings, filterDataLossRisks, type ConfirmDataLossCallback } from './data-loss';
import { diffSnapshots, type SchemaChange } from './diff';
import { MigrationError, MigrationErrorReason } from './error';
import { createKysely, sqliteDatabasePath } from './kysely-factory';
import { ZenStackMigrationProvider, type ModuleImporter } from './provider';
import { providerTraits } from './provider-traits';
import { diffForPush, introspectCurrentState } from './push';
import { resolveRenames, type RenameResolver } from './rename';
import { buildSnapshot, emptySnapshot, parseSnapshot } from './snapshot';
import type { Snapshot } from './types';
import { writeMigrationFolder } from './writer';

/**
 * Options for configuring the migration engine.
 */
export interface MigrationEngineOptions {
    /** The compiled schema — the current desired state. */
    schema: SchemaDef;

    /** Absolute path of the directory holding migration folders. */
    migrationsDir: string;

    /** Database connection URL. Relative SQLite `file:` paths resolve against the current working directory. */
    connectionUrl: string;

    /**
     * Optional loader for user-authored `migration.ts` files. Defaults to a jiti-based
     * importer that can load TypeScript directly; override for custom runtimes.
     */
    importer?: ModuleImporter;

    /**
     * Optional resolver that disambiguates drop + create pairs into data-preserving renames
     * during {@link MigrationEngine.generate}. Omit for the default (everything is drop + create).
     */
    resolver?: RenameResolver;

    /**
     * Invoked before writing a migration containing destructive changes; return `false` to
     * abort. When omitted, migrations generate without confirmation.
     */
    confirmDataLoss?: ConfirmDataLossCallback;

    /**
     * Skip the verification that refuses to deploy when an already-applied migration's
     * `migration.ts` was edited (checksum mismatch). On a successful deploy the edited
     * files' checksums are re-recorded as canonical, so subsequent deploys without this
     * option succeed. Use with care — already-applied migrations are not re-run, so the
     * database may no longer match what the edited files describe.
     */
    ignoreChecksumMismatch?: boolean;

    /** Clock, injectable for deterministic tests. */
    now?: () => Date;
}

/**
 * Result of generating a new migration.
 */
export interface GenerateResult {
    /**
     * Whether a new migration was created.
     */
    created: boolean;

    /**
     * Directory of the newly created migration, if any.
     */
    dir?: string;

    /**
     * Name of the newly created migration, if any.
     */
    name?: string;

    /**
     * Schema changes detected between the previous and current snapshots.
     */
    changes: SchemaChange[];

    /**
     * Data-loss warnings for the generated changes (`[]` when none).
     */
    warnings: string[];

    /**
     * True when `confirmDataLoss` declined the migration and nothing was written.
     */
    aborted?: boolean;
}

/**
 * Options for {@link MigrationEngine.push}.
 */
export interface PushOptions {
    /**
     * Allow applying data-loss changes (dropping tables/columns, lossy column type changes,
     * enum value removals). When not set, a push containing destructive changes is aborted
     * before applying anything.
     */
    acceptDataLoss?: boolean;

    /** Drop all tables first and recreate the database from scratch. */
    forceReset?: boolean;
}

export interface PushResult {
    /** Whether the push was aborted before applying anything (due to unaccepted data loss). */
    aborted: boolean;

    /** Changes that were applied. */
    applied: SchemaChange[];

    /** Descriptions of the data-loss changes that were applied (e.g. `dropped column "User.age"`). */
    dataLoss: string[];

    /** Descriptions of data-loss changes that blocked the push (when data loss was not accepted). */
    blocked: string[];
}

/**
 * Result of {@link MigrationEngine.deploy} / {@link MigrationEngine.reset}: Kysely's
 * migration result set plus checksum-verification information.
 */
export interface DeployResult extends MigrationResultSet {
    /**
     * Previously-applied migrations that had no recorded checksum before this run (e.g. an
     * earlier deploy was interrupted before checksums were recorded). On a successful run
     * their current file content is adopted as the checksum — it cannot be verified against
     * what was actually applied.
     */
    unverified: string[];

    /**
     * The migration that failed in this run and was recorded as failed — only on providers
     * whose deploys aren't transactional (MySQL, SQLite), where it may be partially applied. Later deploys
     * refuse to run until it's resolved ({@link MigrationEngine.resolveRolledBack} /
     * {@link MigrationEngine.resolveApplied}).
     */
    failed?: string;
}

/**
 * Status of a single migration, as reported by {@link MigrationEngine.status}.
 */
export interface MigrationStatus {
    name: string;

    applied: boolean;

    /** True when the migration is applied but has no recorded checksum to verify against. */
    unverified?: boolean;

    /** Set when the migration failed part-way and the failure hasn't been resolved yet. */
    failed?: { at: string; error: string };
}

/**
 * A schema state for {@link MigrationEngine.diff}: an empty schema, the ZModel schema (the
 * engine's `schema`), the migration history (its latest snapshot, applied or not), or the
 * live database.
 */
export type DiffSource = 'empty' | 'schema' | 'migrations' | 'database';

/** Result of {@link MigrationEngine.diff}. */
export interface DiffResult {
    /** The changes from `from` to `to` (no rename detection — drops and creates). */
    changes: SchemaChange[];

    /** The `to` state, as a snapshot (codegen and SQL rendering read column details from it). */
    snapshot: Snapshot;
}

/** Result of {@link MigrationEngine.detectDrift}. */
export interface DriftReport {
    /**
     * The applied migration whose snapshot the database was compared against, or undefined
     * when no migration is applied (the database is then expected to be empty).
     */
    comparedTo?: string;

    /**
     * The changes that would bring the database back in line with the migration history —
     * empty when there's no drift. Describe them with {@link describeChange}.
     */
    changes: SchemaChange[];
}

/** A recorded migration failure (see {@link MIGRATION_FAILURE_TABLE}). */
interface FailureRow {
    name: string;

    failed_at: string;

    error: string | null;
}

/**
 * ZenStack's native migration engine: diffs schema snapshots to author migrations and
 * runs them with Kysely's {@link Migrator}.
 */
export class MigrationEngine {
    constructor(private readonly options: MigrationEngineOptions) {}

    private get provider(): DataSourceProviderType {
        return this.options.schema.provider.type;
    }

    private get traits() {
        return providerTraits(this.provider);
    }

    /**
     * Diffs the latest recorded snapshot against the current schema and, if anything
     * changed, writes a new migration folder. Does not apply the migration.
     */
    async generate(name: string): Promise<GenerateResult> {
        const before = this.readLatestSnapshot();
        this.assertProvider(before);
        const after = buildSnapshot(this.options.schema);
        const renamePlan = await resolveRenames(before, after, this.options.resolver);
        const changes = diffSnapshots(before, after, renamePlan);

        if (changes.length === 0) {
            return { created: false, changes, warnings: [] };
        }

        let risks = dataLossWarnings(before, after, changes, renamePlan);
        // only touch the database when there's both something destructive and someone to ask —
        // the hook-absent path must stay connection-free
        if (risks.length > 0 && this.options.confirmDataLoss) {
            const db = await createKysely(this.provider, this.options.connectionUrl);
            try {
                risks = await filterDataLossRisks(db, risks);
            } finally {
                await db.destroy();
            }
            if (risks.length > 0) {
                const ok = await this.options.confirmDataLoss(risks.map((r) => r.message));
                if (!ok) {
                    return { created: false, aborted: true, changes, warnings: risks.map((r) => r.message) };
                }
            }
        }

        const folderName = `${this.timestamp()}_${slugify(name)}`;
        const dir = path.join(this.options.migrationsDir, folderName);
        writeMigrationFolder({ dir, changes, after });

        return { created: true, dir, name: folderName, changes, warnings: risks.map((r) => r.message) };
    }

    /**
     * State-based sync: introspects the live database and applies the DDL needed to make
     * it match the schema, without creating migration files or history. For prototyping.
     *
     * Data-loss changes (dropping tables/columns) are only applied when `acceptDataLoss`
     * is set; otherwise the push is aborted before applying anything.
     */
    async push(options?: PushOptions): Promise<PushResult> {
        const desired = buildSnapshot(this.options.schema);
        const acceptDataLoss = !!options?.acceptDataLoss;
        const db = await createKysely(this.provider, this.options.connectionUrl);
        try {
            if (options?.forceReset) {
                // drop everything first, then recreate from scratch
                await this.dropAllTables(db);
            }
            const current = await introspectCurrentState(this.options.connectionUrl, this.provider);
            const { changes, dataLoss, blocked } = diffForPush(current, desired, acceptDataLoss);

            if (blocked.length > 0) {
                // don't apply anything destructive without consent
                return { aborted: true, applied: [], dataLoss: [], blocked };
            }

            if (changes.length > 0) {
                await this.applyChangesTransactionally(db, changes, desired);
            }
            return { aborted: false, applied: changes, dataLoss, blocked: [] };
        } finally {
            await db.destroy();
        }
    }

    /**
     * Runs {@link applyChanges} inside a transaction so a failed push leaves the database
     * untouched (PostgreSQL/SQLite; MySQL DDL auto-commits each statement, so partial
     * application remains possible there). SQLite's `PRAGMA foreign_keys` is a no-op inside
     * a transaction, so enforcement is toggled out here for the table rebuilds
     * {@link applyChanges} may perform.
     */
    private async applyChangesTransactionally(db: Kysely<any>, changes: SchemaChange[], desired: Snapshot) {
        // table rebuilds need FK enforcement off, toggled outside the transaction
        const fkToggle = this.traits.rebuildTableForAlters ? this.traits.fkToggle : undefined;
        if (fkToggle) {
            await sql.raw(fkToggle.off).execute(db);
        }
        try {
            await db.transaction().execute((trx) => applyChanges(trx, changes, desired, this.provider));
        } finally {
            if (fkToggle) {
                await sql.raw(fkToggle.on).execute(db);
            }
        }
    }

    /** Applies all pending migrations using Kysely's migrator. */
    async deploy(): Promise<DeployResult> {
        const mismatch = this.providerMismatch();
        if (mismatch) {
            return { error: mismatch, unverified: [] };
        }
        const db = await createKysely(this.provider, this.options.connectionUrl);
        const unlock = await acquireDeployLock(db, this.provider, this.options.connectionUrl);
        try {
            await this.ensureMigrationTable(db);
            // a migration that failed part-way earlier may have left the database half-migrated;
            // refuse to build on top of it until someone resolves it
            const failure = (await this.readFailures(db))[0];
            if (failure) {
                const error = new MigrationError(
                    MigrationErrorReason.MIGRATION_FAILED,
                    migrationFailedMessage(failure),
                );
                error.migration = failure.name;
                return { error, unverified: [] };
            }
            const rows = await this.readMigrationRows(db);
            const ignoreMismatch = !!this.options.ignoreChecksumMismatch;
            if (!ignoreMismatch) {
                // refuse to proceed if a previously-applied migration was edited
                const modified = this.findModifiedMigration(rows);
                if (modified) {
                    const error = new MigrationError(
                        MigrationErrorReason.MIGRATION_MODIFIED,
                        migrationModifiedMessage(modified),
                    );
                    error.migration = modified;
                    return { error, unverified: [] };
                }
            }
            // applied earlier but never checksummed (an interrupted deploy) — the backfill
            // below adopts their current content without being able to verify it
            const unverified = rows.filter((r) => !r.checksum).map((r) => r.name);
            const { failed, ...result } = await this.migrateToLatest(db);
            if (!result.error) {
                // when mismatches are ignored, adopt the edited files as canonical so
                // subsequent deploys without the option succeed
                await this.recordChecksums(db, ignoreMismatch);
            }
            return { ...result, unverified, failed };
        } finally {
            await unlock();
            await db.destroy();
        }
    }

    /**
     * Diffs two schema states without touching migrations (`migrate diff`): e.g. the history
     * against the schema to preview the next migration, or the database against the history
     * to inspect drift. The database can only be the `from` side — its state is read through
     * the same live comparison as {@link push}. Render the result with {@link describeChange},
     * {@link generateMigrateBody} or {@link renderSql}.
     */
    async diff(from: DiffSource, to: DiffSource): Promise<DiffResult> {
        if (to === 'database') {
            throw new MigrationError(
                MigrationErrorReason.INVALID_STATE,
                'The database can only be the "from" side of a diff.',
            );
        }
        if (from === 'migrations' || to === 'migrations') {
            this.assertProvider();
        }
        const snapshot = this.snapshotOf(to);
        if (from === 'database') {
            const current = await introspectCurrentState(this.options.connectionUrl, this.provider);
            return { changes: diffForPush(current, snapshot, true).changes, snapshot };
        }
        return { changes: diffSnapshots(this.snapshotOf(from), snapshot), snapshot };
    }

    private snapshotOf(source: Exclude<DiffSource, 'database'>): Snapshot {
        switch (source) {
            case 'empty':
                return emptySnapshot(this.provider);
            case 'schema':
                return buildSnapshot(this.options.schema);
            case 'migrations':
                return this.readLatestSnapshot();
        }
    }

    /**
     * Detects drift: compares the live database with the schema its applied migrations
     * describe (the snapshot of the latest applied one) — e.g. after a manual change, a
     * `db push`, or a database that was never baselined. Uses the same live comparison as
     * {@link push}, so DDL hand-written into a `migration.ts` that the snapshot doesn't know
     * about (a custom index, say) also counts as drift.
     *
     * Returns no changes while a migration failure is unresolved (the database is known to be
     * inconsistent; `deploy` reports that).
     */
    async detectDrift(): Promise<DriftReport> {
        this.assertProvider();
        const db = await createKysely(this.provider, this.options.connectionUrl);
        let applied: string[];
        try {
            if ((await this.readFailures(db)).length > 0) {
                return { changes: [] };
            }
            const tracked = (await db.introspection.getTables()).some((t) => t.name === MIGRATION_TABLE);
            applied = tracked
                ? ((await db.selectFrom(MIGRATION_TABLE).select('name').execute()) as Array<{ name: string }>).map(
                      (r) => r.name,
                  )
                : [];
        } finally {
            await db.destroy();
        }

        // the latest applied migration that has a snapshot on disk
        const comparedTo = applied
            .sort()
            .reverse()
            .find((name) => fs.existsSync(path.join(this.options.migrationsDir, name, 'snapshot.json')));
        const expected = comparedTo
            ? parseSnapshot(
                  fs.readFileSync(path.join(this.options.migrationsDir, comparedTo, 'snapshot.json'), 'utf-8'),
              )
            : emptySnapshot(this.provider);

        const current = await introspectCurrentState(this.options.connectionUrl, this.provider);
        const { changes } = diffForPush(current, expected, true);
        return { comparedTo, changes: changes.filter((c) => c.kind !== 'unsupported') };
    }

    /** Returns the status of each migration (applied / pending / applied-but-unverified). */
    async status(): Promise<MigrationStatus[]> {
        const db = await createKysely(this.provider, this.options.connectionUrl);
        try {
            const migrations = await this.createMigrator(db).getMigrations();
            const checksums = new Map((await this.readMigrationRows(db)).map((r) => [r.name, r.checksum]));
            const failures = new Map((await this.readFailures(db)).map((f) => [f.name, f]));
            return migrations.map((m) => {
                const applied = !!m.executedAt;
                const status: MigrationStatus = { name: m.name, applied };
                if (applied && !checksums.get(m.name)) {
                    status.unverified = true;
                }
                const failure = failures.get(m.name);
                if (failure) {
                    status.failed = { at: failure.failed_at, error: failure.error ?? '' };
                }
                return status;
            });
        } finally {
            await db.destroy();
        }
    }

    /**
     * Drops all tables in the database and re-applies every migration from scratch.
     * Development only — all data is lost.
     */
    async reset(): Promise<DeployResult> {
        const mismatch = this.providerMismatch();
        if (mismatch) {
            return { error: mismatch, unverified: [] };
        }
        const db = await createKysely(this.provider, this.options.connectionUrl);
        const unlock = await acquireDeployLock(db, this.provider, this.options.connectionUrl);
        try {
            await this.dropAllTables(db);
            // recreate the tracking table before the migrator does (it wouldn't add the checksum column)
            await this.ensureMigrationTable(db);
            const { failed, ...result } = await this.migrateToLatest(db);
            if (!result.error) {
                await this.recordChecksums(db);
            }
            // the history was rebuilt from scratch, so nothing predates its checksum
            return { ...result, unverified: [], failed };
        } finally {
            await unlock();
            await db.destroy();
        }
    }

    /**
     * Adopts an existing database (e.g. one built by Prisma migrate) into the native
     * migration system: writes a single migration capturing the current schema state and
     * marks it applied **without running it**, so future `generate`/`deploy` diff forward
     * from here instead of trying to recreate existing tables.
     *
     * Only valid on an empty migrations directory.
     */
    async baseline(name = 'baseline'): Promise<GenerateResult> {
        if (this.hasMigrations()) {
            throw new MigrationError(
                MigrationErrorReason.INVALID_STATE,
                'Cannot baseline: the migrations directory already contains migrations.',
            );
        }
        const result = await this.generate(name);
        if (result.created && result.name) {
            await this.resolveApplied(result.name);
        }
        return result;
    }

    /**
     * Marks a migration as already applied in the tracking table without executing it
     * (the equivalent of `prisma migrate resolve --applied`). Used for baselining and to
     * recover a partially-applied/failed migration by rolling it forward manually.
     */
    async resolveApplied(name: string): Promise<void> {
        const db = await createKysely(this.provider, this.options.connectionUrl);
        const unlock = await acquireDeployLock(db, this.provider, this.options.connectionUrl);
        try {
            await this.ensureMigrationTable(db);
            // completing a failed migration by hand resolves its failure
            await this.clearFailure(db, name);
            const already = await db
                .selectFrom(MIGRATION_TABLE)
                .select('name')
                .where('name', '=', name)
                .executeTakeFirst();
            if (already) {
                return; // idempotent
            }
            const timestamp = (this.options.now?.() ?? new Date()).toISOString();
            await db
                .insertInto(MIGRATION_TABLE)
                .values({ name, timestamp, checksum: this.migrationChecksum(name) })
                .execute();
        } finally {
            await unlock();
            await db.destroy();
        }
    }

    /**
     * Resolves a failed migration as rolled back (the equivalent of `prisma migrate resolve
     * --rolled-back`): clears its failure record so the next deploy retries it. Undoing
     * whatever it partially applied is up to the caller — do that first.
     */
    async resolveRolledBack(name: string): Promise<void> {
        const db = await createKysely(this.provider, this.options.connectionUrl);
        const unlock = await acquireDeployLock(db, this.provider, this.options.connectionUrl);
        try {
            await this.ensureMigrationTable(db);
            const failure = (await this.readFailures(db)).find((f) => f.name === name);
            if (!failure) {
                throw new MigrationError(
                    MigrationErrorReason.INVALID_STATE,
                    `Migration "${name}" is not recorded as failed, so there is nothing to roll back.`,
                );
            }
            await this.clearFailure(db, name);
        } finally {
            await unlock();
            await db.destroy();
        }
    }

    /**
     * Runs the pending migrations. When one fails on a provider whose deploys aren't
     * transactional (MySQL, SQLite), the database may be left partially migrated, so the
     * failure is recorded (and returned as `failed`); on PostgreSQL the whole run rolled back
     * and a retry is safe.
     */
    private async migrateToLatest(db: Kysely<any>): Promise<MigrationResultSet & { failed?: string }> {
        const result = await this.createMigrator(db).migrateToLatest();
        const failed = result.error ? result.results?.find((r) => r.status === 'Error')?.migrationName : undefined;
        if (!failed || this.traits.transactionalMigrations) {
            return result;
        }
        // created on first use — only providers without transactional deploys ever need it
        await db.schema
            .createTable(MIGRATION_FAILURE_TABLE)
            .ifNotExists()
            .addColumn('name', 'varchar(255)', (col) => col.notNull().primaryKey())
            .addColumn('failed_at', 'varchar(255)', (col) => col.notNull())
            .addColumn('error', 'text')
            .execute();
        await db
            .insertInto(MIGRATION_FAILURE_TABLE)
            .values({
                name: failed,
                failed_at: (this.options.now?.() ?? new Date()).toISOString(),
                error: (result.error instanceof Error ? result.error.message : String(result.error)).slice(0, 4000),
            })
            .execute();
        return { ...result, failed };
    }

    /** Recorded, unresolved migration failures, oldest first. */
    private async readFailures(db: Kysely<any>): Promise<FailureRow[]> {
        if (!(await this.hasFailureTable(db))) {
            return [];
        }
        return (await db
            .selectFrom(MIGRATION_FAILURE_TABLE)
            .select(['name', 'failed_at', 'error'])
            .orderBy('failed_at')
            .execute()) as FailureRow[];
    }

    private async clearFailure(db: Kysely<any>, name: string): Promise<void> {
        if (await this.hasFailureTable(db)) {
            await db.deleteFrom(MIGRATION_FAILURE_TABLE).where('name', '=', name).execute();
        }
    }

    private async hasFailureTable(db: Kysely<any>): Promise<boolean> {
        return (await db.introspection.getTables()).some((t) => t.name === MIGRATION_FAILURE_TABLE);
    }

    /**
     * Creates the migration tracking table (name/timestamp/checksum) if needed. The
     * `checksum` column is added as a separate DDL because Kysely's migrator may have
     * already created the base table (name/timestamp only).
     */
    private async ensureMigrationTable(db: Kysely<any>): Promise<void> {
        await db.schema
            .createTable(MIGRATION_TABLE)
            .ifNotExists()
            .addColumn('name', 'varchar(255)', (col) => col.notNull().primaryKey())
            .addColumn('timestamp', 'varchar(255)', (col) => col.notNull())
            .execute();
        // SQLite and MySQL lack `ADD COLUMN IF NOT EXISTS`, so guard via introspection
        const table = (await db.introspection.getTables()).find((t) => t.name === MIGRATION_TABLE);
        if (table && !table.columns.some((c) => c.name === 'checksum')) {
            await db.schema.alterTable(MIGRATION_TABLE).addColumn('checksum', 'varchar(64)').execute();
        }
    }

    /** SHA-256 of a migration's `migration.ts`, or undefined if the file is missing. */
    private migrationChecksum(name: string): string | undefined {
        const file = path.join(this.options.migrationsDir, name, 'migration.ts');
        if (!fs.existsSync(file)) {
            return undefined;
        }
        return crypto.createHash('sha256').update(fs.readFileSync(file, 'utf-8')).digest('hex');
    }

    /**
     * Reads name/checksum rows from the tracking table, or `[]` when the table doesn't
     * exist yet or predates the checksum column.
     */
    private async readMigrationRows(db: Kysely<any>): Promise<Array<{ name: string; checksum: string | null }>> {
        const table = (await db.introspection.getTables()).find((t) => t.name === MIGRATION_TABLE);
        if (!table || !table.columns.some((c) => c.name === 'checksum')) {
            return [];
        }
        return (await db.selectFrom(MIGRATION_TABLE).select(['name', 'checksum']).execute()) as Array<{
            name: string;
            checksum: string | null;
        }>;
    }

    /** Returns the name of the first applied migration whose `migration.ts` no longer matches its recorded checksum. */
    private findModifiedMigration(rows: Array<{ name: string; checksum: string | null }>): string | undefined {
        for (const row of rows) {
            if (!row.checksum) {
                // not recorded yet — the migrator inserts rows without a checksum, and a failed
                // deploy can end before recordChecksums backfills them; surfaced to the caller
                // via `DeployResult.unverified` / `MigrationStatus.unverified`
                continue;
            }
            const actual = this.migrationChecksum(row.name);
            // a missing file is reported separately by Kysely as a corrupt migration
            if (actual !== undefined && actual !== row.checksum) {
                return row.name;
            }
        }
        return undefined;
    }

    /**
     * Records checksums for applied migrations that don't have one yet. With
     * `overwriteModified`, stale checksums of edited migrations are also re-recorded
     * from the files' current content (used when checksum mismatches are ignored).
     */
    private async recordChecksums(db: Kysely<any>, overwriteModified = false): Promise<void> {
        const rows = await db.selectFrom(MIGRATION_TABLE).select(['name', 'checksum']).execute();
        for (const row of rows as Array<{ name: string; checksum: string | null }>) {
            const checksum = this.migrationChecksum(row.name);
            if (checksum === undefined || checksum === row.checksum) {
                continue;
            }
            if (!row.checksum || overwriteModified) {
                await db.updateTable(MIGRATION_TABLE).set({ checksum }).where('name', '=', row.name).execute();
            }
        }
    }

    /** Whether the migrations directory contains at least one migration (a folder with a snapshot). */
    private hasMigrations(): boolean {
        const dir = this.options.migrationsDir;
        if (!fs.existsSync(dir)) {
            return false;
        }
        return fs
            .readdirSync(dir, { withFileTypes: true })
            .some((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'snapshot.json')));
    }

    private async dropAllTables(db: Kysely<any>): Promise<void> {
        const { fkToggle, dropTableCascade } = this.traits;
        if (fkToggle) {
            await sql.raw(fkToggle.off).execute(db);
        }

        const tables = await db.introspection.getTables();
        for (const table of tables) {
            let builder = db.schema.dropTable(table.name).ifExists();
            if (dropTableCascade) {
                builder = builder.cascade();
            }
            await builder.execute();
        }

        if (fkToggle) {
            await sql.raw(fkToggle.on).execute(db);
        }
    }

    private createMigrator(db: Kysely<any>): Migrator {
        return new Migrator({
            db,
            provider: new ZenStackMigrationProvider(
                this.options.migrationsDir,
                this.options.importer ?? defaultImporter(),
            ),
            migrationTableName: MIGRATION_TABLE,
            migrationLockTableName: MIGRATION_LOCK_TABLE,
        });
    }

    /**
     * The provider guard (Prisma's `migration_lock.toml`): migrations are provider-specific
     * DDL, so a history authored for one provider must not be applied to — or extended for —
     * another. Each snapshot records its provider; the latest one speaks for the history.
     * Returns the error to report, if any.
     */
    private providerMismatch(latest = this.readLatestSnapshot()): MigrationError | undefined {
        if (!this.hasMigrations() || latest.provider === this.provider) {
            return undefined;
        }
        return new MigrationError(
            MigrationErrorReason.PROVIDER_MISMATCH,
            `The migrations in "${this.options.migrationsDir}" were authored for "${latest.provider}", but the ` +
                `schema's datasource provider is "${this.provider}". Migrations are provider-specific: move the ` +
                `existing migrations aside and start a new history for "${this.provider}" (e.g. with "migrate dev").`,
        );
    }

    private assertProvider(latest?: Snapshot): void {
        const mismatch = this.providerMismatch(latest);
        if (mismatch) {
            throw mismatch;
        }
    }

    /** Reads the snapshot of the most recent migration folder, or an empty snapshot. */
    private readLatestSnapshot(): Snapshot {
        const dir = this.options.migrationsDir;
        if (!fs.existsSync(dir)) {
            return emptySnapshot(this.provider);
        }
        const folders = fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'snapshot.json')))
            .map((e) => e.name)
            .sort();
        const latest = folders[folders.length - 1];
        if (!latest) {
            return emptySnapshot(this.provider);
        }
        return parseSnapshot(fs.readFileSync(path.join(dir, latest, 'snapshot.json'), 'utf-8'));
    }

    private timestamp(): string {
        const d = this.options.now?.() ?? new Date();
        const pad = (n: number, w = 2) => String(n).padStart(w, '0');
        return (
            `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
            `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
        );
    }
}

/**
 * Serializes deploys (and resolves) across processes for their whole duration — Kysely's
 * migrator locks only its own run, leaving the bookkeeping around it (failure check,
 * checksum verification and recording) open to a concurrent deploy, which could e.g. retry a
 * migration another deploy just recorded as failed. Held on a dedicated connection:
 * a session-level advisory lock on PostgreSQL, a named `GET_LOCK` on MySQL (keys distinct
 * from Kysely's own). SQLite has no lock primitive spanning connections (Kysely's adapter
 * takes none), so a lock file next to the database stands in. Resolves to the release
 * function.
 */
async function acquireDeployLock(
    db: Kysely<any>,
    provider: DataSourceProviderType,
    url: string,
): Promise<() => Promise<void>> {
    let lock: (conn: Kysely<any>) => Promise<void>;
    let unlock: (conn: Kysely<any>) => Promise<void>;
    if (provider === 'postgresql') {
        lock = async (conn) => void (await sql`SELECT pg_advisory_lock(${sql.lit(DEPLOY_LOCK_KEY)})`.execute(conn));
        unlock = async (conn) => void (await sql`SELECT pg_advisory_unlock(${sql.lit(DEPLOY_LOCK_KEY)})`.execute(conn));
    } else if (provider === 'mysql') {
        lock = async (conn) => {
            const { rows } = await sql<{
                acquired: number | null;
            }>`SELECT GET_LOCK(${DEPLOY_LOCK_NAME}, ${DEPLOY_LOCK_TIMEOUT_SECONDS}) AS acquired`.execute(conn);
            if (Number(rows[0]?.acquired) !== 1) {
                throw new MigrationError(
                    MigrationErrorReason.INVALID_STATE,
                    `Timed out waiting for another migration run to finish (lock "${DEPLOY_LOCK_NAME}").`,
                );
            }
        };
        unlock = async (conn) => void (await sql`SELECT RELEASE_LOCK(${DEPLOY_LOCK_NAME})`.execute(conn));
    } else {
        const file = sqliteDatabasePath(url);
        return file === ':memory:' || file === '' ? async () => {} : acquireFileLock(`${file}.zenstack-migrate.lock`);
    }

    // hold a dedicated connection until released
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let signal!: (error?: unknown) => void;
    const acquired = new Promise<void>((resolve, reject) => (signal = (e) => (e ? reject(e) : resolve())));
    const holder = db.connection().execute(async (conn) => {
        try {
            await lock(conn);
        } catch (e) {
            signal(e);
            return;
        }
        signal();
        await released;
        await unlock(conn);
    });
    holder.catch((e) => signal(e));
    await acquired;
    return async () => {
        release();
        await holder;
    };
}

/**
 * An exclusive lock file (atomic create), holding the owner's pid. A lock left behind by a
 * process that no longer runs is taken over; otherwise waits, up to the lock timeout.
 */
async function acquireFileLock(lockPath: string): Promise<() => Promise<void>> {
    const deadline = Date.now() + DEPLOY_LOCK_TIMEOUT_SECONDS * 1000;
    for (;;) {
        try {
            fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
            return async () => fs.rmSync(lockPath, { force: true });
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw e;
            }
        }
        if (!isProcessAlive(Number(readOrEmpty(lockPath)))) {
            fs.rmSync(lockPath, { force: true }); // stale: its owner is gone
            continue;
        }
        if (Date.now() > deadline) {
            throw new MigrationError(
                MigrationErrorReason.INVALID_STATE,
                `Timed out waiting for another migration run to finish (lock file "${lockPath}").`,
            );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

function readOrEmpty(file: string): string {
    try {
        return fs.readFileSync(file, 'utf-8');
    } catch {
        return '';
    }
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        // unreadable or half-written — its owner may still be writing it, so assume alive
        return true;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** PostgreSQL advisory-lock key for {@link acquireDeployLock} (Kysely's migrator uses its own). */
const DEPLOY_LOCK_KEY = BigInt('7212417163095212133');

/** MySQL named-lock name for {@link acquireDeployLock}. */
const DEPLOY_LOCK_NAME = 'zenstack_migration_deploy';

const DEPLOY_LOCK_TIMEOUT_SECONDS = 60 * 60;

// shared across engines — jiti keeps a transpilation cache worth reusing
let jiti: ReturnType<typeof createJiti> | undefined;

/** The default `migration.ts` loader: jiti, which imports TypeScript directly. */
function defaultImporter(): ModuleImporter {
    // works in both the CJS and ESM builds
    const fileUrl = typeof __filename !== 'undefined' ? __filename : import.meta.url;
    // no module cache: a long-lived process must see a migration.ts edited between deploys
    // (jiti's transpile cache is keyed by content, so it stays effective)
    jiti ??= createJiti(fileUrl, { moduleCache: false });
    return { import: (id) => jiti!.import(id) };
}

function migrationModifiedMessage(name: string): string {
    return (
        `Migration "${name}" was modified after it was applied (checksum mismatch). ` +
        `Revert the change to its migration.ts, or run "migrate reset" to rebuild the database from the current migrations.`
    );
}

function migrationFailedMessage(failure: FailureRow): string {
    return (
        `Migration "${failure.name}" failed at ${failure.failed_at} and may have been partially applied` +
        (failure.error ? `: ${failure.error}` : '.') +
        `\nBring the database back to a consistent state, then run "migrate resolve --rolled-back ${failure.name}" ` +
        `to retry it, or "migrate resolve --applied ${failure.name}" if you completed it by hand.`
    );
}

function slugify(name: string): string {
    return (
        name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '') || 'migration'
    );
}
