import { buildSnapshot, diffForPush, introspectCurrentState } from '@zenstackhq/migration';
import { sql } from 'kysely';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compile, createTestDb, currentProvider, runMigrateDev, withDb, type TestDb } from '../support/harness';
import { introspectPhysicalSchema } from '../support/physical-schema';

/**
 * The PostgreSQL DDL Prisma 7.10.0 generates, as pinned goldens (see `fixtures/prisma7/README.md`;
 * ported from `prisma/prisma` @ c0b7668, `packages/2-sql-family/2-authoring/contract-prisma7/
 * test/fixtures/`, Apache-2.0, where Prisma 8 uses them for the same purpose).
 *
 * For each fixture:
 * - **builds what Prisma 7 builds** — the native engine's `migrate dev` on an empty database
 *   yields the same physical schema as Prisma's `migration.sql` (types, defaults, keys, index and
 *   constraint names, referential actions). This is the parity suite's claim, pinned to Prisma
 *   7.10's output instead of a live Prisma.
 * - **adopts Prisma 7's database as-is** — `db push` finds nothing to change on a database built
 *   by `migration.sql`, the precondition for baselining a Prisma-managed database (ROLLOUT.md).
 *
 * Fixtures with `@ignore`/`@@ignore` check that ignored fields and models keep their storage, as
 * Prisma 7 creates it. PostgreSQL only.
 */

const provider = currentProvider();
const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/prisma7', import.meta.url));

const fixtures = fs
    .readdirSync(FIXTURES_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

const IGNORED_RELATION_GAP = 'ZModel requires the opposite relation field that Prisma 7 lets @ignore remove';

/** Fixtures ZModel can't load yet; their tests run as `it.fails`. */
const KNOWN_GAPS: Record<string, string> = {
    ignore: IGNORED_RELATION_GAP,
    'ignored-model-many-to-many': IGNORED_RELATION_GAP,
    'ignored-relation-back-relations': IGNORED_RELATION_GAP,
    'relations-ignored': IGNORED_RELATION_GAP,
    'unsupported-type-model-ignored': IGNORED_RELATION_GAP,
    'source-citext': IGNORED_RELATION_GAP,
    'ignored-field-in-index': 'the ZModel compiler crashes on an @ignore field used in @@unique/@@index',
    'list-defaults': 'ZModel rejects DateTime[] list defaults',
    'long-names': 'ZModel identifiers are ASCII-only',
    'number-default-spellings': 'the generated schema.ts does not type-check for number literals such as 007',
};

/** The fixture's schema as one ZModel body: files concatenated, datasource/generator blocks removed. */
function loadSchema(name: string): string {
    const dir = path.join(FIXTURES_DIR, name);
    const single = path.join(dir, 'schema.prisma');
    const files = fs.existsSync(single)
        ? [single]
        : (fs.readdirSync(path.join(dir, 'schema'), { recursive: true }) as string[])
              .filter((f) => f.endsWith('.prisma'))
              .sort()
              .map((f) => path.join(dir, 'schema', f));
    return files
        .map((f) => fs.readFileSync(f, 'utf-8'))
        .join('\n')
        .replace(/^(datasource|generator)\s+\w+\s*\{[^}]*\}/gm, '');
}

/** The statements of the fixture's `migration.sql`, without comments. */
function loadStatements(name: string): string[] {
    return fs
        .readFileSync(path.join(FIXTURES_DIR, name, 'migration.sql'), 'utf-8')
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(/;\s*(?:\n|$)/)
        .map((s) => s.trim())
        .filter(Boolean);
}

/** Runs the fixture's `setup.sql` (e.g. `CREATE EXTENSION`), if it has one. */
async function applySetup(db: TestDb, name: string): Promise<void> {
    const file = path.join(FIXTURES_DIR, name, 'setup.sql');
    if (fs.existsSync(file)) {
        await withDb(db, (k) => sql.raw(fs.readFileSync(file, 'utf-8')).execute(k));
    }
}

async function applyPrisma7Ddl(db: TestDb, name: string): Promise<void> {
    await applySetup(db, name);
    for (const statement of loadStatements(name)) {
        await withDb(db, (k) => sql.raw(statement).execute(k));
    }
}

describe.runIf(provider === 'postgresql')('ported: Prisma 7.10 DDL goldens (postgresql)', () => {
    for (const name of fixtures) {
        const gap = KNOWN_GAPS[name];
        const test = gap ? it.fails : it;
        const title = (t: string) => (gap ? `${t} [known gap: ${gap}]` : t);
        describe(name, () => {
            test(title('builds what Prisma 7 builds'), async () => {
                const schema = await compile(loadSchema(name), 'postgresql');
                if (process.env['MIGRATION_CASES_COMPILE_ONLY']) {
                    return;
                }
                const ours = await createTestDb('postgresql');
                const golden = await createTestDb('postgresql');
                try {
                    await applySetup(ours, name);
                    await runMigrateDev(ours, undefined, schema);
                    await applyPrisma7Ddl(golden, name);
                    expect(await introspectPhysicalSchema(ours)).toEqual(await introspectPhysicalSchema(golden));
                } finally {
                    await ours.cleanup();
                    await golden.cleanup();
                }
            });

            test(title("adopts Prisma 7's database without changes"), async () => {
                const schema = await compile(loadSchema(name), 'postgresql');
                if (process.env['MIGRATION_CASES_COMPILE_ONLY']) {
                    return;
                }
                const golden = await createTestDb('postgresql');
                try {
                    await applyPrisma7Ddl(golden, name);
                    const current = await introspectCurrentState(golden.url, 'postgresql');
                    const { changes } = diffForPush(current, buildSnapshot(schema), true);
                    expect(changes).toEqual([]);
                } finally {
                    await golden.cleanup();
                }
            });
        });
    }
});
