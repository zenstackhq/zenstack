import {
    buildSnapshot,
    diffForPush,
    introspectCurrentState,
    MigrationEngine,
    type GenerateResult,
    type RenameMapping,
    type RenameResolver,
    type SchemaChange,
} from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import { sql } from 'kysely';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    compile,
    createTestDb,
    currentProvider,
    readRows,
    seedRows,
    withDb,
    type DbSchema,
    type Provider,
    type TestDb,
} from './harness';
import { introspectPhysicalSchema, type PhysicalSchema } from './physical-schema';

/**
 * Table-driven runner for migration cases, including cases ported from other engines' suites
 * (see `packages/migration/TEST-STRATEGY.md`).
 *
 * A case is a sequence of ZModel states. The runner walks the states through each flow
 * (`db push`, `migrate dev`, `migrate deploy`), runs the case's own assertions, and then checks
 * the invariants every migration should satisfy:
 *
 * - **converges to fresh** — the evolved database is physically identical to one built from the
 *   final state in a single migration. Catches state drift: stale index/constraint names,
 *   leftover defaults, missing tables.
 * - **idempotent** — once the final state is reached, authoring again produces no migration,
 *   and `db push` sees nothing to change in the live database.
 * - **data survives** — rows listed in `rows` read back after the last step.
 */

export type Flow = 'push' | 'dev' | 'deploy';

export const ALL_FLOWS: Flow[] = ['push', 'dev', 'deploy'];

export type Invariant = 'converges' | 'idempotent';

/** Rename answers for one transition, in physical names (what the CLI prompt would return). */
export interface StepRenames {
    tables?: RenameMapping[];

    /** Keyed by the *new* physical table name. */
    columns?: Record<string, RenameMapping[]>;

    enums?: RenameMapping[];
}

/** A known engine gap the case hits; the case runs as `it.fails` where it applies. */
export interface KnownGap {
    /** What is missing, ideally naming the `TODO.md` item. */
    reason: string;

    /** Limit to these providers (default: all). */
    providers?: Provider[];

    /** Limit to these flows (default: all). */
    flows?: Flow[];
}

/** What the final transition is expected to do. */
export type Expectation =
    /** Applies cleanly (the default). */
    | 'ok'
    /** Authoring reports data-loss warnings (dev/deploy) or push reports data loss. */
    | 'warns-data-loss'
    /** The diff contains an `unsupported` change; invariants are not checked. */
    | 'unsupported'
    /** Applying the final step fails (e.g. a narrowing change the data violates). */
    | 'fails-at-apply';

export interface AssertContext {
    provider: Provider;

    flow: Flow;

    /** Light introspection (columns, indexes, FKs) of the final database. */
    db: DbSchema;

    /** Deep introspection (types, defaults, keys, names, actions) of the final database. */
    physical: PhysicalSchema;

    /** Reads all rows of a physical table. */
    rows(table: string): Promise<Record<string, unknown>[]>;

    /** Whether renames were applied as renames (false for `db push`, which can't detect them). */
    renamesApplied: boolean;

    /**
     * Changes of the last transition: the generated migration's changes (dev/deploy) or the
     * changes push applied (push).
     */
    changes: SchemaChange[];

    /** Data-loss warnings of the last transition (dev/deploy) or data loss push reported (push). */
    warnings: string[];

    /** Runs a raw SQL query against the final database and returns its rows. */
    raw<T = Record<string, unknown>>(query: string): Promise<T[]>;
}

/** A value given directly, or computed for the provider under test. */
export type PerProvider<T> = T | ((provider: Provider) => T);

export type Rows = Record<string, Record<string, unknown>[]>;

export interface MigrationCase {
    name: string;

    /** Upstream provenance, e.g. `drizzle:postgres/pg-constraints.test.ts#pk multistep #2`. */
    source?: string;

    /** ZModel bodies applied in order, starting from an empty database. */
    steps: PerProvider<string[]>;

    /**
     * Raw SQL run on the empty database before the first step, to start from a database the
     * engine didn't build (hand-written DDL, another tool's output).
     */
    setupSql?: PerProvider<string[]>;

    /** Rows inserted once the database is at `steps[afterStep]`, keyed by physical table. */
    seed?: { afterStep?: number; rows: PerProvider<Rows> };

    /** Rename answers per transition, keyed by the index of the step being migrated *to*. */
    renames?: Record<number, StepRenames>;

    /** Rows each table must hold at the end (subset match per row, order-insensitive). */
    rows?: PerProvider<Rows>;

    providers?: Provider[];

    /** Flows to run (default: all three). */
    flows?: Flow[];

    expect?: PerProvider<Expectation>;

    /** With `expect: 'fails-at-apply'`, the error message must match this. */
    errorMatches?: RegExp;

    /** Invariants to skip, with the reason in a comment at the case. */
    skipInvariants?: Invariant[];

    assert?: (ctx: AssertContext) => void | Promise<void>;

    knownGap?: KnownGap | KnownGap[];
}

function resolve<T>(value: PerProvider<T>, provider: Provider): T {
    return typeof value === 'function' ? (value as (p: Provider) => T)(provider) : value;
}

function expectationOf(c: MigrationCase, provider: Provider): Expectation {
    return c.expect === undefined ? 'ok' : resolve(c.expect, provider);
}

// #region compilation cache

const compiled = new Map<string, Promise<SchemaDef>>();

/** Compiles a ZModel body once per provider and test file. */
export function compileCached(body: string, provider: Provider): Promise<SchemaDef> {
    const key = `${provider}\0${body}`;
    let result = compiled.get(key);
    if (!result) {
        result = compile(body, provider);
        compiled.set(key, result);
    }
    return result;
}

// #endregion

// #region flows

interface FlowOutcome {
    /** Generate results of each dev/deploy transition, by target step. */
    generated: GenerateResult[];

    /** Changes and data loss of the final push (push flow only). */
    finalPush?: { applied: SchemaChange[]; dataLoss: string[] };

    /** Error from applying the final step, when the case expects one. */
    applyError?: unknown;

    /** Directory holding the authored migrations (dev/deploy flows). */
    migrationsDir?: string;
}

function resolverFor(renames: StepRenames | undefined): RenameResolver | undefined {
    if (!renames) {
        return undefined;
    }
    return {
        resolveTableRenames: () => renames.tables ?? [],
        resolveColumnRenames: ({ table }) => renames.columns?.[table] ?? [],
        resolveEnumRenames: () => renames.enums ?? [],
    };
}

function engineFor(schema: SchemaDef, db: TestDb, migrationsDir: string, seq: number, resolver?: RenameResolver) {
    return new MigrationEngine({
        schema,
        migrationsDir,
        connectionUrl: db.url,
        resolver,
        // distinct, increasing timestamps so migration folders sort in step order
        now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
    });
}

async function deployOrThrow(engine: MigrationEngine): Promise<void> {
    const result = await engine.deploy();
    if (result.error) {
        throw result.error instanceof Error ? result.error : new Error(String(result.error));
    }
}

async function seedAll(db: TestDb, rows: Record<string, Record<string, unknown>[]>): Promise<void> {
    for (const [table, tableRows] of Object.entries(rows)) {
        if (tableRows.length > 0) {
            await seedRows(db, table, tableRows);
        }
    }
}

/**
 * Runs `fn` for the final step, capturing its error when the case expects the apply to fail
 * (and rethrowing otherwise).
 */
async function applyFinal(c: MigrationCase, provider: Provider, fn: () => Promise<void>): Promise<unknown> {
    if (expectationOf(c, provider) !== 'fails-at-apply') {
        await fn();
        return undefined;
    }
    try {
        await fn();
    } catch (err) {
        return err;
    }
    return undefined;
}

async function runPush(c: MigrationCase, schemas: SchemaDef[], db: TestDb): Promise<FlowOutcome> {
    const seedStep = c.seed?.afterStep ?? 0;
    const migrationsDir = path.join(db.workDir, 'migrations');
    const outcome: FlowOutcome = { generated: [] };
    for (let i = 0; i < schemas.length; i++) {
        const push = async () => {
            const result = await engineFor(schemas[i]!, db, migrationsDir, i).push({ acceptDataLoss: true });
            if (i === schemas.length - 1) {
                outcome.finalPush = { applied: result.applied, dataLoss: result.dataLoss };
            }
        };
        if (i === schemas.length - 1) {
            outcome.applyError = await applyFinal(c, db.provider, push);
        } else {
            await push();
        }
        if (c.seed && i === seedStep) {
            await seedAll(db, resolve(c.seed.rows, db.provider));
        }
    }
    return outcome;
}

async function runDev(c: MigrationCase, schemas: SchemaDef[], db: TestDb): Promise<FlowOutcome> {
    const seedStep = c.seed?.afterStep ?? 0;
    const migrationsDir = path.join(db.workDir, 'migrations');
    const outcome: FlowOutcome = { generated: [], migrationsDir };
    for (let i = 0; i < schemas.length; i++) {
        const resolver = resolverFor(c.renames?.[i]);
        outcome.generated.push(await engineFor(schemas[i]!, db, migrationsDir, i, resolver).generate(`step_${i}`));
        const deploy = () => deployOrThrow(engineFor(schemas[i]!, db, migrationsDir, i));
        if (i === schemas.length - 1) {
            outcome.applyError = await applyFinal(c, db.provider, deploy);
        } else {
            await deploy();
        }
        if (c.seed && i === seedStep) {
            await seedAll(db, resolve(c.seed.rows, db.provider));
        }
    }
    return outcome;
}

/**
 * Authors every migration up front with no database (as on a developer machine), then deploys
 * them to a fresh database: in one batch, or — when the case seeds — the migrations up to the
 * seed step, the seed, then the rest as one batch of pending migrations.
 */
async function runDeploy(c: MigrationCase, schemas: SchemaDef[], db: TestDb): Promise<FlowOutcome> {
    const authoringDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zmig-author-'));
    const migrationsDir = path.join(db.workDir, 'migrations');
    fs.mkdirSync(migrationsDir, { recursive: true });
    const outcome: FlowOutcome = { generated: [], migrationsDir };
    try {
        const folderOfStep: (string | undefined)[] = [];
        for (let i = 0; i < schemas.length; i++) {
            const resolver = resolverFor(c.renames?.[i]);
            const result = await engineFor(schemas[i]!, db, authoringDir, i, resolver).generate(`step_${i}`);
            outcome.generated.push(result);
            folderOfStep.push(result.name);
        }
        const final = schemas[schemas.length - 1]!;
        const copySteps = (from: number, to: number) => {
            for (let i = from; i <= to; i++) {
                const folder = folderOfStep[i];
                if (folder) {
                    fs.cpSync(path.join(authoringDir, folder), path.join(migrationsDir, folder), { recursive: true });
                }
            }
        };

        const seedStep = c.seed ? (c.seed.afterStep ?? 0) : -1;
        if (seedStep >= 0 && seedStep < schemas.length - 1) {
            copySteps(0, seedStep);
            await deployOrThrow(engineFor(schemas[seedStep]!, db, migrationsDir, seedStep));
            await seedAll(db, resolve(c.seed!.rows, db.provider));
            copySteps(seedStep + 1, schemas.length - 1);
        } else {
            copySteps(0, schemas.length - 1);
        }
        outcome.applyError = await applyFinal(c, db.provider, () =>
            deployOrThrow(engineFor(final, db, migrationsDir, schemas.length - 1)),
        );
        if (c.seed && seedStep === schemas.length - 1) {
            await seedAll(db, resolve(c.seed.rows, db.provider));
        }
        return outcome;
    } finally {
        fs.rmSync(authoringDir, { recursive: true, force: true });
    }
}

const FLOW_RUNNERS: Record<Flow, (c: MigrationCase, schemas: SchemaDef[], db: TestDb) => Promise<FlowOutcome>> = {
    push: runPush,
    dev: runDev,
    deploy: runDeploy,
};

// #endregion

// #region invariants

/** Builds the final state from scratch in one migration and deep-introspects it. */
async function freshBuild(provider: Provider, schema: SchemaDef): Promise<PhysicalSchema> {
    const db = await createTestDb(provider);
    try {
        const migrationsDir = path.join(db.workDir, 'migrations');
        await engineFor(schema, db, migrationsDir, 0).generate('init');
        await deployOrThrow(engineFor(schema, db, migrationsDir, 0));
        return await introspectPhysicalSchema(db);
    } finally {
        await db.cleanup();
    }
}

async function checkIdempotent(flow: Flow, final: SchemaDef, db: TestDb, outcome: FlowOutcome): Promise<void> {
    if (outcome.migrationsDir) {
        // authoring again from the recorded snapshot finds nothing to do
        const again = await engineFor(final, db, outcome.migrationsDir, 999).generate('noop');
        expect(again.changes, `${flow}: re-authoring after the last step`).toEqual([]);
    }
    // the live database matches the schema as far as `db push` can tell
    const current = await introspectCurrentState(db.url, final.provider.type);
    const { changes } = diffForPush(current, buildSnapshot(final), true);
    expect(changes, `${flow}: db push against the migrated database`).toEqual([]);
}

async function checkRows(c: MigrationCase, ctx: AssertContext): Promise<void> {
    for (const [table, expected] of Object.entries(c.rows ? resolve(c.rows, ctx.provider) : {})) {
        const actual = await ctx.rows(table);
        expect(actual, `rows of ${table}`).toHaveLength(expected.length);
        expect(actual, `rows of ${table}`).toEqual(
            expect.arrayContaining(expected.map((row) => expect.objectContaining(row))),
        );
    }
}

function checkExpectation(c: MigrationCase, provider: Provider, flow: Flow, outcome: FlowOutcome): void {
    const last = outcome.generated[outcome.generated.length - 1];
    switch (expectationOf(c, provider)) {
        case 'ok':
            if (last) {
                expect(
                    last.changes.filter((ch) => ch.kind === 'unsupported'),
                    `${flow}: unsupported changes in the last migration`,
                ).toEqual([]);
            }
            return;
        case 'unsupported':
            if (last) {
                expect(last.changes.some((ch) => ch.kind === 'unsupported')).toBe(true);
            }
            return;
        case 'warns-data-loss':
            if (flow === 'push') {
                expect(outcome.finalPush?.dataLoss.length ?? 0, 'push: data loss reported').toBeGreaterThan(0);
            } else {
                expect(last?.warnings.length ?? 0, `${flow}: data-loss warnings`).toBeGreaterThan(0);
            }
            return;
        case 'fails-at-apply':
            expect(outcome.applyError, `${flow}: applying the last step should fail`).toBeDefined();
            if (c.errorMatches) {
                expect(String((outcome.applyError as Error)?.message ?? outcome.applyError)).toMatch(c.errorMatches);
            }
            return;
    }
}

// #endregion

function gapFor(c: MigrationCase, provider: Provider, flow: Flow): KnownGap | undefined {
    const gaps = c.knownGap === undefined ? [] : Array.isArray(c.knownGap) ? c.knownGap : [c.knownGap];
    return gaps.find((g) => (!g.providers || g.providers.includes(provider)) && (!g.flows || g.flows.includes(flow)));
}

/** Runs one case through one flow, with all assertions and invariants. */
export async function runCase(c: MigrationCase, provider: Provider, flow: Flow): Promise<void> {
    const steps = resolve(c.steps, provider);
    if (steps.length === 0) {
        throw new Error(`case "${c.name}" has no steps`);
    }
    const schemas = await Promise.all(steps.map((body) => compileCached(body, provider)));
    if (process.env['MIGRATION_CASES_COMPILE_ONLY']) {
        // checks only that every step is valid ZModel for the provider; no database is touched
        return;
    }
    const final = schemas[schemas.length - 1]!;
    const db = await createTestDb(provider);
    try {
        for (const statement of c.setupSql ? resolve(c.setupSql, provider) : []) {
            await withDb(db, (k) => sql.raw(statement).execute(k));
        }
        const outcome = await FLOW_RUNNERS[flow](c, schemas, db);
        checkExpectation(c, provider, flow, outcome);

        const expectation = expectationOf(c, provider);
        if (expectation === 'unsupported' || expectation === 'fails-at-apply') {
            // the database is not at the final state; nothing else is meaningful
            return;
        }

        const ctx: AssertContext = {
            provider,
            flow,
            db: await db.introspect(),
            physical: await introspectPhysicalSchema(db),
            rows: (table) => readRows(db, table),
            raw: <T>(query: string) => withDb(db, async (k) => (await sql.raw<T>(query).execute(k)).rows),
            renamesApplied: flow !== 'push',
            changes:
                flow === 'push'
                    ? (outcome.finalPush?.applied ?? [])
                    : (outcome.generated[outcome.generated.length - 1]?.changes ?? []),
            warnings:
                flow === 'push'
                    ? (outcome.finalPush?.dataLoss ?? [])
                    : (outcome.generated[outcome.generated.length - 1]?.warnings ?? []),
        };
        await c.assert?.(ctx);
        // renamed data survives only where renames are applied as renames
        if (!(flow === 'push' && c.renames)) {
            await checkRows(c, ctx);
        }

        const skip = new Set(c.skipInvariants ?? []);
        if (!skip.has('idempotent')) {
            await checkIdempotent(flow, final, db, outcome);
        }
        if (!skip.has('converges') && steps.length > 1) {
            expect(ctx.physical, `${flow}: evolved database equals a fresh build of the final state`).toEqual(
                await freshBuild(provider, final),
            );
        }
    } finally {
        await db.cleanup();
    }
}

/**
 * Registers a `describe` block per case and an `it` per flow, for the current
 * `TEST_DB_PROVIDER`. Cases outside the provider are skipped; known gaps run as `it.fails`.
 */
export function describeCases(title: string, cases: MigrationCase[]): void {
    const provider = currentProvider();
    describe(`${title} (${provider})`, () => {
        for (const c of cases) {
            const applicable = !c.providers || c.providers.includes(provider);
            describe.runIf(applicable)(c.name, () => {
                for (const flow of c.flows ?? ALL_FLOWS) {
                    // compile-only runs validate schemas, so known gaps don't apply
                    const gap = process.env['MIGRATION_CASES_COMPILE_ONLY'] ? undefined : gapFor(c, provider, flow);
                    const test = gap ? it.fails : it;
                    test(gap ? `${flow} [known gap: ${gap.reason}]` : flow, () => runCase(c, provider, flow));
                }
            });
        }
    });
}
