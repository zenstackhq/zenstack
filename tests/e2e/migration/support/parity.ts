import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { KnownGap } from './case-runner';
import { compile, createTestDb, currentProvider, runFlow, type Provider, type TestDb } from './harness';
import { introspectPhysicalSchema } from './physical-schema';

/**
 * Prisma physical-schema parity: for each case, builds one database through our engine (`db
 * push` and/or `migrate dev`) and a reference through `prisma db push`, deep-introspects both
 * with the same normalizing introspector, and compares them structurally — types, defaults,
 * PKs, index/constraint names and referential actions.
 *
 * Schema bodies stay in the common subset of ZModel and Prisma schema language, so a single
 * source string drives both engines.
 */

const PRISMA_BIN = path.resolve(process.cwd(), 'node_modules/.bin/prisma');
const execAsync = promisify(exec);

export interface ParityCase {
    name: string;

    /** Upstream provenance for ported cases. */
    source?: string;

    /** Shared ZModel/Prisma schema body (the desired end state). */
    schema: string;

    /** When set, the `dev` flow first migrates to this state, then evolves to `schema`. */
    from?: string;

    /** Restrict to providers where the schema is expressible in both engines. */
    providers?: Provider[];

    /** Flows to verify (defaults to both). Evolution cases are dev-only — `db push` is name-based. */
    flows?: ('push' | 'dev')[];

    /** A known divergence from Prisma; the case runs as `it.fails` where it applies. */
    knownGap?: KnownGap;
}

/** Builds the Prisma reference database by running `prisma db push` on a fresh database. */
async function buildPrismaReference(provider: Provider, schemaBody: string): Promise<TestDb> {
    const db = await createTestDb(provider);
    const schemaFile = path.join(db.workDir, 'schema.prisma');
    const datasource = `datasource db {\n  provider = "${provider}"\n  url = env("DATABASE_URL")\n}\n\n`;
    fs.writeFileSync(schemaFile, datasource + schemaBody);
    // asynchronous so the event loop stays free: with TEST_PG_DRIVER=pglite the database is
    // served from this process, and a blocking child could never reach it
    await execAsync(`"${PRISMA_BIN}" db push --schema="${schemaFile}" --skip-generate`, {
        // strip driver-specific query params (e.g. connectionLimit) Prisma doesn't accept
        env: { ...process.env, DATABASE_URL: db.url.split('?')[0]! },
    });
    return db;
}

/** Registers a `describe` per case and an `it` per flow for the current `TEST_DB_PROVIDER`. */
export function describeParityCases(title: string, cases: ParityCase[]): void {
    const provider = currentProvider();
    describe(`${title} (${provider})`, () => {
        for (const c of cases) {
            const applicable = !c.providers || c.providers.includes(provider);
            describe.runIf(applicable)(c.name, () => {
                for (const flow of c.flows ?? (['push', 'dev'] as const)) {
                    const gap =
                        !process.env['MIGRATION_CASES_COMPILE_ONLY'] &&
                        c.knownGap &&
                        (!c.knownGap.providers || c.knownGap.providers.includes(provider)) &&
                        (!c.knownGap.flows || c.knownGap.flows.includes(flow))
                            ? c.knownGap
                            : undefined;
                    const test = gap ? it.fails : it;
                    test(gap ? `${flow} [known gap: ${gap.reason}]` : flow, async () => {
                        const from = c.from ? await compile(c.from, provider) : undefined;
                        const to = await compile(c.schema, provider);
                        if (process.env['MIGRATION_CASES_COMPILE_ONLY']) {
                            return;
                        }
                        const ours = await createTestDb(provider);
                        let ref: TestDb | undefined;
                        try {
                            await runFlow(ours, flow, from, to);
                            ref = await buildPrismaReference(provider, c.schema);
                            expect(await introspectPhysicalSchema(ours)).toEqual(await introspectPhysicalSchema(ref));
                        } finally {
                            await ours.cleanup();
                            await ref?.cleanup();
                        }
                    });
                }
            });
        }
    });
}
