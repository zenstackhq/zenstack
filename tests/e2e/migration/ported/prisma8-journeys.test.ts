import { MigrationEngine } from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeCases, type MigrationCase } from '../support/case-runner';
import {
    expectForeignKey,
    expectIndex,
    expectNoColumn,
    expectPrimaryKey,
    PUSH_ALTER_GAP,
    table,
} from '../support/assertions';
import { compile, createTestDb, currentProvider, withDb, type TestDb } from '../support/harness';

/**
 * Journeys and planner behaviour from Prisma 8 (`prisma/prisma` @ c0b7668, `test/integration/test/
 * cli-journeys/` and `packages/3-targets/{postgres,sqlite}/1-target/test/`, Apache-2.0), restated
 * for the native engine. Prisma 8 is a TS migration engine that must adopt Prisma 7 databases —
 * the same problem as `ROLLOUT.md` — so its journeys cover adoption, renames that keep data, and
 * hand-written backfills. Each case names its upstream test in `source`.
 *
 * Not ported: contract signatures and drift journeys (no equivalent; drift detection is TODO.md
 * §2), RLS/policies, namespaces, extension packs, value objects, Mongo, and Prisma 8's
 * content-hashed index names (the native engine keeps Prisma 7's names).
 */

const J = 'prisma8:test/integration/test/cli-journeys/';
const PG8 = 'prisma8:packages/3-targets/postgres/1-target/test/';
const SQ8 = 'prisma8:packages/3-targets/sqlite/1-target/test/migrations/';

const USERS = (column: string) => `model User {
    id    Int    @id
    email String @unique @map("${column}")
    @@map("users")
}`;

const PROFILE = (mapped: boolean) => `model Account {
    id       Int           @id
    profiles UserProfile[]
}
model UserProfile {
    id        Int     @id
    email     String  @unique
    handle    String
    tenantId  Int     @map("tenant_id")
    accountId Int
    account   Account @relation(fields: [accountId], references: [id])
    @@index([handle])
    ${mapped ? '@@map("userProfile")' : ''}
}`;

const CASES: MigrationCase[] = [
    // #region renames that keep data

    {
        name: 'a changed @map with a rename answer renames the column and its unique',
        source: `${J}field-map-change.e2e.test.ts (+ .sqlite)`,
        steps: [USERS('email'), USERS('email_address')],
        renames: { 1: { columns: { users: [{ from: 'email', to: 'email_address' }] } } },
        seed: {
            rows: {
                users: [
                    { id: 1, email: 'alice@example.com' },
                    { id: 2, email: 'bob@example.com' },
                ],
            },
        },
        rows: {
            users: [
                { id: 1, email_address: 'alice@example.com' },
                { id: 2, email_address: 'bob@example.com' },
            ],
        },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, 'users').columns).sort()).toEqual(['email_address', 'id']);
            expectIndex(physical, 'users', ['email_address'], { unique: true, name: 'users_email_address_key' });
        },
    },
    {
        // Prisma 8 knows the field kept its name, so it renames "with no question"; the native
        // engine sees a dropped and an added column and needs the rename answer
        name: 'a changed @map on a kept field renames the column without being asked',
        source: `${J}field-map-change.e2e.test.ts`,
        steps: [USERS('email'), USERS('email_address')],
        seed: { rows: { users: [{ id: 1, email: 'alice@example.com' }] } },
        rows: { users: [{ id: 1, email_address: 'alice@example.com' }] },
        flows: ['dev', 'deploy'],
        knownGap: { reason: 'a changed @map on a kept field is a drop + add unless the rename prompt answers it' },
    },
    {
        // RLS and the policy of the upstream journey are left out
        name: "dropping a model's @@map renames its table and every constraint named after it",
        source: `${J}rename-table-migration.e2e.test.ts#Journey R1`,
        steps: [PROFILE(true), PROFILE(false)],
        renames: { 1: { tables: [{ from: 'userProfile', to: 'UserProfile' }] } },
        seed: {
            rows: {
                Account: [{ id: 1 }],
                userProfile: [{ id: 1, email: 'a@x.io', handle: 'a', tenant_id: 1, accountId: 1 }],
            },
        },
        rows: { UserProfile: [{ id: 1, email: 'a@x.io', handle: 'a', tenant_id: 1, accountId: 1 }] },
        flows: ['dev', 'deploy'],
        knownGap: [
            { reason: 'FK constraint names drift after a table rename (TODO.md §1)', providers: ['postgresql'] },
            {
                reason: 'index renames behind a foreign key fail after a table rename on MySQL (TODO.md §1)',
                providers: ['mysql'],
            },
        ],
        assert: ({ physical, provider }) => {
            expectPrimaryKey(physical, 'UserProfile', ['id'], 'UserProfile_pkey');
            expectIndex(physical, 'UserProfile', ['email'], { unique: true, name: 'UserProfile_email_key' });
            expectIndex(physical, 'UserProfile', ['handle'], { name: 'UserProfile_handle_idx' });
            if (provider !== 'sqlite') {
                expectForeignKey(physical, 'UserProfile', ['accountId'], {
                    table: 'Account',
                    name: 'UserProfile_accountId_fkey',
                });
            }
        },
    },
    {
        name: 'renaming a table and changing its foreign key target in one change',
        source: `${J}rename-table-migration.e2e.test.ts#Journey R5`,
        steps: [
            `model Account {
                id       Int           @id
                profiles UserProfile[]
            }
            model Member {
                id Int @id
            }
            model UserProfile {
                id        Int     @id
                accountId Int
                account   Account @relation(fields: [accountId], references: [id])
                @@map("userProfile")
            }`,
            `model Account {
                id Int @id
            }
            model Member {
                id       Int           @id
                profiles UserProfile[]
            }
            model UserProfile {
                id        Int    @id
                accountId Int
                member    Member @relation(fields: [accountId], references: [id], map: "profile_member_fk")
            }`,
        ],
        renames: { 1: { tables: [{ from: 'userProfile', to: 'UserProfile' }] } },
        seed: { rows: { Account: [{ id: 1 }], Member: [{ id: 1 }], userProfile: [{ id: 1, accountId: 1 }] } },
        rows: { UserProfile: [{ id: 1, accountId: 1 }] },
        flows: ['dev', 'deploy'],
        knownGap: { reason: 'FK constraint names drift after a table rename (TODO.md §1)', providers: ['postgresql'] },
        assert: ({ physical, provider }) => {
            expectForeignKey(physical, 'UserProfile', ['accountId'], {
                table: 'Member',
                columns: ['id'],
                ...(provider === 'sqlite' ? {} : { name: 'profile_member_fk' }),
            });
        },
    },

    // #endregion

    // #region adoption of databases built elsewhere

    {
        name: 'adopting a hand-built database needs no changes',
        source: `${J}brownfield-adoption.e2e.test.ts#Journey F`,
        flows: ['push'],
        setupSql: (p) => [
            p === 'mysql'
                ? 'CREATE TABLE `user` (id int PRIMARY KEY, email varchar(191) NOT NULL)'
                : 'CREATE TABLE "user" (id integer PRIMARY KEY, email text NOT NULL)',
        ],
        steps: [
            `model User {
                id    Int    @id
                email String
                @@map("user")
            }`,
        ],
        skipInvariants: ['converges'],
        assert: ({ changes }) => expect(changes).toEqual([]),
    },
    {
        name: 'evolving an adopted hand-built database',
        source: `${J}brownfield-adoption.e2e.test.ts#Journey F (evolve)`,
        flows: ['push'],
        setupSql: (p) => [
            p === 'mysql'
                ? 'CREATE TABLE `user` (id int PRIMARY KEY, email varchar(191) NOT NULL)'
                : 'CREATE TABLE "user" (id integer PRIMARY KEY, email text NOT NULL)',
        ],
        steps: [
            `model User {
                id    Int     @id
                email String
                name  String?
                @@map("user")
            }`,
        ],
        skipInvariants: ['converges'],
        assert: ({ physical }) =>
            expect(Object.keys(table(physical, 'user').columns).sort()).toEqual(['email', 'id', 'name']),
    },
    {
        name: "Prisma 7's _prisma_migrations ledger is left alone",
        source: `${J}prisma7-migration-ledger.e2e.test.ts`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            'CREATE TABLE "user" (id int4 PRIMARY KEY, email text NOT NULL)',
            `CREATE TABLE "_prisma_migrations" ("id" VARCHAR(36) PRIMARY KEY NOT NULL, "checksum" VARCHAR(64) NOT NULL, "finished_at" TIMESTAMPTZ, "migration_name" VARCHAR(255) NOT NULL, "logs" TEXT, "rolled_back_at" TIMESTAMPTZ, "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(), "applied_steps_count" INTEGER NOT NULL DEFAULT 0)`,
        ],
        steps: [
            `model User {
                id    Int    @id
                email String
                @@map("user")
            }`,
        ],
        skipInvariants: ['converges'],
        assert: async ({ changes, raw }) => {
            expect(changes).toEqual([]);
            const rows = await raw<{ n: number }>(
                `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = '_prisma_migrations'`,
            );
            expect(rows[0]?.n).toBe(1);
        },
    },
    {
        name: 'adopting hand-built indexes that follow Prisma 7 names needs no changes',
        source: `${J}index-name-convergence.e2e.test.ts (adapted: Prisma 7 names, not Prisma 8's hashed names)`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            'CREATE TABLE "user" (id int4 PRIMARY KEY, email text NOT NULL)',
            'CREATE INDEX "user_email_idx" ON "user" (email)',
            'CREATE TABLE "post" (id int4 PRIMARY KEY, "userId" int4 NOT NULL, CONSTRAINT "post_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"(id) ON DELETE RESTRICT ON UPDATE CASCADE)',
            'CREATE INDEX "post_userId_idx" ON "post" ("userId")',
        ],
        steps: [
            `model User {
                id    Int    @id
                email String
                posts Post[]
                @@index([email])
                @@map("user")
            }
            model Post {
                id     Int  @id
                userId Int
                user   User @relation(fields: [userId], references: [id])
                @@index([userId])
                @@map("post")
            }`,
        ],
        skipInvariants: ['converges'],
        assert: ({ changes }) => expect(changes).toEqual([]),
    },
    {
        name: 'adopting a native enum type',
        source: `${J}native-enum-adoption.e2e.test.ts (public shape)`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            `CREATE TYPE ticket_status AS ENUM ('draft', 'review', 'done')`,
            'CREATE TABLE ticket (id int4 PRIMARY KEY, status ticket_status NOT NULL, note text)',
        ],
        steps: [
            `enum TicketStatus {
                draft
                review
                done
                @@map("ticket_status")
            }
            model Ticket {
                id     Int          @id
                status TicketStatus
                note   String?
                @@map("ticket")
            }`,
        ],
        skipInvariants: ['converges'],
        assert: ({ changes }) => expect(changes).toEqual([]),
    },

    // #endregion

    // #region required fields, batches, defaults

    {
        // Prisma 8 refuses and prints the backfill to plan; with TS migrations the native engine's
        // answer is to edit the generated migration (see the backfill workflow below)
        name: 'two new required enum fields on a table with rows fail without a backfill',
        source: `${J}required-field-advice.e2e.test.ts#db migrate: two new required fields`,
        steps: [
            `model User {
                id    Int    @id
                email String
                @@map("user")
            }`,
            `enum Role {
                admin
                member
            }
            enum Tier {
                free
                paid
            }
            model User {
                id    Int    @id
                email String
                role  Role
                tier  Tier
                @@map("user")
            }`,
        ],
        seed: {
            rows: {
                user: [
                    { id: 1, email: 'a' },
                    { id: 2, email: 'b' },
                ],
            },
        },
        expect: 'fails-at-apply',
        knownGap: {
            reason: 'MySQL fills new required enum columns with their first value instead of failing (TODO.md §3)',
            providers: ['mysql'],
        },
    },
    {
        name: 'two migrations authored ahead are applied together',
        source: `${J}multi-step-migration.e2e.test.ts#Journey C`,
        flows: ['deploy'],
        steps: [
            `model User {
                id    Int    @id
                email String
            }`,
            `model User {
                id    Int     @id
                email String
                name  String?
            }`,
            `model User {
                id    Int     @id
                email String
                name  String?
                posts Post[]
            }
            model Post {
                id       Int  @id
                authorId Int
                author   User @relation(fields: [authorId], references: [id])
            }`,
        ],
        seed: { afterStep: 0, rows: { User: [{ id: 1, email: 'a@x.io' }] } },
        rows: { User: [{ id: 1, email: 'a@x.io', name: null }], Post: [] },
    },
    {
        name: 'Bytes defaults in scalar and list columns',
        source: `${J}bytea-defaults.e2e.test.ts`,
        providers: ['postgresql'],
        steps: [
            `model Doc {
                id    Int     @id
                blob  Bytes   @default("aGVsbG8=")
                blobs Bytes[] @default(["aGVsbG8="])
                @@map("doc")
            }`,
        ],
        seed: { afterStep: 0, rows: { doc: [{ id: 1 }] } },
        rows: { doc: [{ id: 1, blob: Buffer.from('hello'), blobs: [Buffer.from('hello')] }] },
    },

    // #endregion

    // #region planner behaviour

    {
        name: 'Int -> BigInt on an autoincrement column widens its sequence',
        source: `${PG8}postgres-migration.alter-column-type.test.ts#changes the sequence an autoincrement() start column owns`,
        providers: ['postgresql'],
        steps: [
            `model Box {
                id Int @id @default(autoincrement())
            }`,
            `model Box {
                id BigInt @id @default(autoincrement())
            }`,
        ],
        seed: { rows: { Box: [{ id: 1 }, { id: 2 }] } },
        knownGap: [PUSH_ALTER_GAP],
        assert: async ({ raw }) => {
            const [seq] = await raw<{ data_type: string }>(
                `SELECT data_type FROM information_schema.sequences WHERE sequence_name = 'Box_id_seq'`,
            );
            expect(seq?.data_type).toBe('bigint');
        },
    },
    ...(
        [
            ['a default-only change', 'Int @default(1)', 'Int @default(2)', false],
            ['relaxing nullability', 'Int', 'Int?', false],
            ['tightening nullability over rows that all have values', 'Int?', 'Int', false],
            ['a type change', 'Int', 'String', true],
        ] as const
    ).map(
        ([what, from, to, lossy]): MigrationCase => ({
            // Prisma 8 classifies a SQLite table rebuild as widening unless it changes a type
            // or leaves a column out; only the destructive ones should warn
            name: `a SQLite rebuild for ${what} ${lossy ? 'warns' : 'does not warn'}`,
            source: `${SQ8}planner-strategies.test.ts#recreateTableStrategy (+ planner.data-loss.test.ts)`,
            providers: ['sqlite'],
            flows: ['dev', 'deploy'],
            steps: [
                `model T {
                    id Int @id
                    v  ${from}
                }`,
                `model T {
                    id Int @id
                    v  ${to}
                }`,
            ],
            seed: { rows: { T: [{ id: 1, v: 7 }] } },
            assert: ({ warnings }) => {
                if (lossy) {
                    expect(warnings.length).toBeGreaterThan(0);
                    expect(warnings.join('\n')).toMatch(/\bv\b/);
                } else {
                    expect(warnings).toEqual([]);
                }
            },
        }),
    ),
    {
        name: 'a SQLite rebuild that leaves a column out warns',
        source: `${SQ8}planner-strategies.test.ts#classifies a recreate that leaves a live column out as destructive`,
        providers: ['sqlite'],
        flows: ['dev', 'deploy'],
        steps: [
            `model T {
                id Int @id
                a  Int
                b  Int
                @@index([b])
            }`,
            `model T {
                id Int @id
                a  Int
            }`,
        ],
        seed: { rows: { T: [{ id: 1, a: 1, b: 2 }] } },
        expect: 'warns-data-loss',
        assert: ({ physical }) => expectNoColumn(physical, 'T', 'b'),
    },

    // #endregion
];

describeCases('ported: Prisma 8 journeys and planner behaviour', CASES);

// #region workflows that hand-edit migrations

const provider = currentProvider();

describe(`ported: Prisma 8 migration workflows (${provider})`, () => {
    let db: TestDb | undefined;
    let seq = 0;

    afterEach(async () => {
        await db?.cleanup();
        db = undefined;
    });

    function engine(d: TestDb, schema: SchemaDef) {
        const at = seq++;
        return new MigrationEngine({
            schema,
            migrationsDir: path.join(d.workDir, 'migrations'),
            connectionUrl: d.url,
            now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, at)),
        });
    }

    it.runIf(provider === 'postgresql')('a hand-edited migration adds a required column with a backfill', async () => {
        // source: cli-journeys/migration-round-trip.e2e.test.ts (addColumn + dataTransform + setNotNull)
        db = await createTestDb(provider);
        const s1 = await compile(`model User { id Int @id  email String  @@map("user") }`, provider);
        const s2 = await compile(`model User { id Int @id  email String  name String  @@map("user") }`, provider);
        await engine(db, s1).generate('initial');
        expect((await engine(db, s1).deploy()).error).toBeUndefined();
        // re-running is a no-op
        expect((await engine(db, s1).deploy()).results ?? []).toEqual([]);
        await withDb(db, (k) =>
            k
                .insertInto('user')
                .values([
                    { id: 1, email: 'alice@example.com' },
                    { id: 2, email: 'bob@test.org' },
                ])
                .execute(),
        );

        const second = await engine(db, s2).generate('add_required_name');
        fs.writeFileSync(
            path.join(second.dir!, 'migration.ts'),
            `import { sql, type Kysely } from 'kysely';
export async function migrate(db: Kysely<any>): Promise<void> {
    await db.schema.alterTable('user').addColumn('name', 'text').execute();
    await db.updateTable('user').set({ name: sql\`split_part(email, '@', 1)\` }).execute();
    await db.schema.alterTable('user').alterColumn('name', (c) => c.setNotNull()).execute();
}
`,
        );
        expect((await engine(db, s2).deploy()).error).toBeUndefined();
        expect(await withDb(db, (k) => k.selectFrom('user').select(['id', 'name']).orderBy('id').execute())).toEqual([
            { id: 1, name: 'alice' },
            { id: 2, name: 'bob' },
        ]);
        expect((await engine(db, s2).deploy()).results ?? []).toEqual([]);
        // the snapshot still describes the column as required, so nothing is left to author
        expect((await engine(db, s2).generate('noop')).created).toBe(false);
    });

    it('a database kept in sync by db push adopts migrations through a baseline', async () => {
        // source: cli-journeys/adopt-migrations.e2e.test.ts#Journey O
        db = await createTestDb(provider);
        const c1 = await compile(`model User { id Int @id  email String }`, provider);
        const c2 = await compile(`model User { id Int @id  email String  name String? }`, provider);
        const c3 = await compile(
            `model User { id Int @id  email String  name String?  posts Post[] }
            model Post { id Int @id  authorId Int  author User @relation(fields: [authorId], references: [id]) }`,
            provider,
        );
        await engine(db, c1).push();
        await engine(db, c2).push();

        // the baseline records C2 as applied without running it
        const baseline = await engine(db, c2).baseline('baseline');
        expect(baseline.created).toBe(true);
        expect(await engine(db, c2).status()).toEqual([{ name: baseline.name, applied: true }]);

        await engine(db, c3).generate('posts');
        const result = await engine(db, c3).deploy();
        expect(result.error).toBeUndefined();
        expect(result.results?.filter((r) => r.status === 'Success')).toHaveLength(1);
        const status = await engine(db, c3).status();
        expect(status).toHaveLength(2);
        expect(status.every((m) => m.applied)).toBe(true);
    });
});

// #endregion
