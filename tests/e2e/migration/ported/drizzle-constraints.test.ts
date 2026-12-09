import { expect } from 'vitest';
import { describeCases, type KnownGap, type MigrationCase } from '../support/case-runner';
import {
    ACTION,
    expectForeignKey,
    expectForeignKeyCount,
    expectIndex,
    expectIndexCount,
    expectNoColumn,
    expectNoIndex,
    expectPrimaryKey,
    PUSH_ALTER_GAP,
    PUSH_PK_GAP,
    table,
} from '../support/assertions';

/**
 * Constraint evolution from Drizzle Kit v1 (`drizzle-team/drizzle-orm` branch `beta` @ fc08ea0,
 * `drizzle-kit/tests/{postgres/pg-constraints,mysql/constraints,sqlite/sqlite-constraints}.test.ts`,
 * Apache-2.0). Drizzle diffs snapshots like the native engine, so its multistep chains target
 * the same failure mode: state that drifts from one snapshot to the next (constraint and index
 * names after renames, keys that move). The runner's "evolved equals fresh" invariant is what
 * catches that, so most cases need few explicit assertions.
 *
 * Translation notes: Drizzle's TS tables are rewritten in ZModel. ZModel models need an
 * identifier, so tables Drizzle leaves without a key get an `id Int @id` column; "drop the
 * primary key" steps keep the column `@unique` instead. Constraint names follow Prisma's
 * conventions, not Drizzle's, so assertions check structure, not Drizzle's names. One ZModel case
 * stands for Drizzle's pg/mysql/sqlite copies of the same test.
 */

const PG = 'drizzle:postgres/pg-constraints.test.ts#';
const MY = 'drizzle:mysql/constraints.test.ts#';
const SQ = 'drizzle:sqlite/sqlite-constraints.test.ts#';

/** Renaming a table keeps old FK constraint names on pg/mysql (TODO.md §1). */
const FK_NAME_DRIFT_GAP: KnownGap = {
    reason: 'FK constraint names drift after a table rename (TODO.md §1)',
    providers: ['postgresql', 'mysql'],
    flows: ['dev', 'deploy'],
};

const RENAME_USERS = {
    tables: [{ from: 'users', to: 'users2' }],
    columns: { users2: [{ from: 'name', to: 'name2' }] },
};

const CASES: MigrationCase[] = [
    // #region unique / index multistep

    {
        name: 'unique: rename table and column, then drop the unique',
        source: `${PG}unique multistep #1 (+ ${MY}, ${SQ}unique multistep #1)`,
        steps: [
            `model users {
                id   Int     @id
                name String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectNoIndex(physical, 'users2', ['name2']),
    },
    {
        name: 'unique: inline -> table-level is no change, then drop',
        source: `${PG}unique multistep #2 (+ ${SQ}unique multistep #2)`,
        steps: [
            `model users {
                id   Int     @id
                name String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@unique([name2])
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectIndexCount(physical, 'users2', 0),
    },
    {
        name: 'unique: renamed through map, then dropped',
        source: `${PG}unique multistep #3 + #4 (+ ${SQ}unique multistep #3)`,
        steps: [
            `model users {
                id   Int     @id
                name String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@unique([name2], map: "name_unique")
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectIndexCount(physical, 'users2', 0),
    },
    {
        name: 'unique: the same steps with the unique still there at the end',
        source: `${PG}unique multistep #3 (state after step 3)`,
        steps: [
            `model users {
                id   Int     @id
                name String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String? @unique
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@unique([name2], map: "name_unique")
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectIndex(physical, 'users2', ['name2'], { unique: true, name: 'name_unique' }),
    },
    {
        name: 'a compound foreign key onto a compound unique',
        source: `${PG}unique multistep #5`,
        steps: [
            `model table1 {
                column1 Int      @id
                column2 Int
                refs    table2[]
                @@unique([column1, column2])
            }
            model table2 {
                id      Int    @id
                column1 Int
                column2 Int
                t1      table1 @relation(fields: [column1, column2], references: [column1, column2])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'table2', ['column1', 'column2'], {
                table: 'table1',
                columns: ['column1', 'column2'],
            });
        },
    },
    {
        name: 'a compound foreign key onto a named unique index',
        source: `${PG}uniqueIndex multistep #1`,
        steps: [
            `model table1 {
                column1 Int      @id
                column2 Int
                refs    table2[]
                @@unique([column1, column2], map: "table1_unique")
            }
            model table2 {
                id      Int    @id
                column1 Int
                column2 Int
                t1      table1 @relation(fields: [column1, column2], references: [column1, column2])
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'table1', ['column1', 'column2'], { name: 'table1_unique' }),
    },
    {
        name: 'index: rename table and column, then drop the index',
        source: `${PG}index multistep #1`,
        steps: [
            `model users {
                id   Int     @id
                name String?
                @@index([name])
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@index([name2])
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectIndexCount(physical, 'users2', 0),
    },
    {
        name: 'index: rename table and column, rename the index, then drop it',
        source: `${PG}index multistep #2 + #3`,
        steps: [
            `model users {
                id   Int     @id
                name String?
                @@index([name])
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@index([name2])
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@index([name2], map: "name2_idx")
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectIndexCount(physical, 'users2', 0),
    },
    {
        name: 'index: the renamed index survives when the chain stops there',
        source: `${PG}index multistep #2 (state after step 3)`,
        steps: [
            `model users {
                id   Int     @id
                name String?
                @@index([name])
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@index([name2])
            }`,
            `model users2 {
                id    Int     @id
                name2 String?
                @@index([name2], map: "name2_idx")
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'users2', 1);
            expectIndex(physical, 'users2', ['name2'], { name: 'name2_idx' });
        },
    },

    // #endregion

    // #region primary key multistep

    {
        // the last step drops the key; in ZModel the column stays the model's (unique) identifier
        name: 'pk: rename table and column, then drop the primary key',
        source: `${PG}pk multistep #1 (+ ${MY}pk multistep #1, ${SQ}pk multistep #1)`,
        steps: [
            `model users {
                name String @id
            }`,
            `model users2 {
                name2 String @id
            }`,
            `model users2 {
                name2 String @unique
            }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        knownGap: {
            reason: 'removing a primary key entirely is unsupported on pg/mysql (TODO.md §1)',
            providers: ['postgresql', 'mysql'],
        },
        assert: ({ physical }) => {
            expect(table(physical, 'users2').primaryKey).toBeNull();
            expectIndex(physical, 'users2', ['name2'], { unique: true });
        },
    },
    {
        name: 'pk: inline -> compound form is no change, then a named key',
        source: `${PG}pk multistep #2 + #3 (+ ${MY}pk multistep #2-3, ${SQ}pk multistep #2-3)`,
        steps: (p) => [
            `model users {
                name String @id
            }`,
            `model users2 {
                name2 String @id
            }`,
            `model users2 {
                name2 String
                @@id([name2])
            }`,
            // only pg names primary keys
            p === 'postgresql'
                ? `model users2 {
                    name2 String
                    @@id([name2], map: "users2_pk")
                }`
                : `model users2 {
                    name2 String
                    @@id([name2])
                }`,
        ],
        renames: { 1: RENAME_USERS },
        flows: ['dev', 'deploy'],
        assert: ({ physical, provider }) =>
            expectPrimaryKey(physical, 'users2', ['name2'], provider === 'postgresql' ? 'users2_pk' : undefined),
    },
    {
        // an explicitly named key keeps its name when its table is renamed
        name: 'pk: a named primary key keeps its name through a table rename',
        source: `${PG}pk multistep #4`,
        providers: ['postgresql'],
        steps: [
            `model users {
                name String @id(map: "users_pk")
            }`,
            `model users2 {
                name String @id(map: "users_pk")
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'users2' }] } },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectPrimaryKey(physical, 'users2', ['name'], 'users_pk'),
    },
    {
        name: 'a compound primary key on a mapped column, referenced by a compound foreign key',
        source: `${PG}composite pk multistep #1`,
        steps: [
            `model table1 {
                id           String
                dbtProjectId String   @map("dbt_project_id")
                refs         table2[]
                @@id([dbtProjectId, id])
            }
            model table2 {
                id           Int    @id
                dbtProjectId String @map("dbt_project_id")
                dbtBranchId  String @map("dbt_branch_id")
                t1           table1 @relation(fields: [dbtProjectId, dbtBranchId], references: [dbtProjectId, id])
            }`,
        ],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'table1', ['dbt_project_id', 'id']);
            expectForeignKey(physical, 'table2', ['dbt_project_id', 'dbt_branch_id'], {
                table: 'table1',
                columns: ['dbt_project_id', 'id'],
            });
        },
    },
    {
        name: 'a three-column compound primary key is idempotent',
        source: `${PG}composite pk multistep #2 (+ ${SQ}composite pk multistep #1)`,
        steps: [
            `model userAsyncTask {
                userId     String
                identifier String
                type       String
                @@id([identifier, userId, type])
            }`,
        ],
        assert: ({ physical }) => expectPrimaryKey(physical, 'userAsyncTask', ['identifier', 'userId', 'type']),
    },
    {
        name: 'a compound primary key of two integers is idempotent',
        source: `${PG}composite pk multistep #3 (+ ${SQ}composite pk multistep #2)`,
        steps: [
            `model firstToSecond {
                firstId  Int
                secondId Int
                @@id([firstId, secondId])
            }`,
        ],
        assert: ({ physical }) => expectPrimaryKey(physical, 'firstToSecond', ['firstId', 'secondId']),
    },

    // #endregion

    // #region primary key reshaping

    {
        name: 'the primary key moves to the foreign key column, dropping the old id',
        source: `${PG}remove/add pk`,
        steps: [
            `model Step {
                id       BigInt   @id
                branches Branch[]
            }
            model Branch {
                id     BigInt  @id
                stepId BigInt?
                step   Step?   @relation(fields: [stepId], references: [id], onDelete: Cascade)
            }`,
            `model Step {
                id     BigInt  @id
                branch Branch?
            }
            model Branch {
                stepId BigInt @id
                step   Step   @relation(fields: [stepId], references: [id], onDelete: Cascade)
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [PUSH_PK_GAP, PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'Branch', ['stepId']);
            expectNoColumn(physical, 'Branch', 'id');
            expectForeignKey(physical, 'Branch', ['stepId'], { table: 'Step', onDelete: ACTION.cascade });
        },
    },
    {
        name: 'the primary key moves to a new column, dropping the old id',
        source: `${PG}remove/add pk #2`,
        steps: [
            `model Step {
                id       BigInt   @id
                branches Branch[]
            }
            model Branch {
                id     BigInt  @id
                stepId BigInt?
                step   Step?   @relation(fields: [stepId], references: [id], onDelete: Cascade)
            }`,
            `model Step {
                id       BigInt   @id
                branches Branch[]
            }
            model Branch {
                stepId  BigInt?
                stepId2 BigInt  @id
                step    Step?   @relation(fields: [stepId], references: [id], onDelete: Cascade)
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'Branch', ['stepId2']);
            expectNoColumn(physical, 'Branch', 'id');
        },
    },
    {
        name: 'single -> compound primary key, dropping the old id',
        source: `${PG}alter pk from single to composite with column deletion`,
        steps: [
            `model users {
                id   BigInt @id
                age  Int
                name String
            }`,
            `model users {
                age  Int
                name String
                @@id([age, name])
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical }) => expectPrimaryKey(physical, 'users', ['age', 'name']),
    },
    {
        name: 'compound -> single primary key, dropping a key column',
        source: `${PG}alter pk from composite to single with column deletion`,
        steps: [
            `model users {
                id   BigInt
                age  Int
                name String
                @@id([age, name])
            }`,
            `model users {
                id  BigInt @id
                age Int?
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [PUSH_PK_GAP, PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'users', ['id']);
            expect(physical.tables['users']!.columns['age']!.nullable).toBe(true);
        },
    },
    {
        name: 'compound -> compound primary key, dropping a key column',
        source: `${PG}alter pk from composite to composite with column deletion`,
        steps: [
            `model users {
                id   BigInt?
                age  Int
                name String
                @@id([age, name])
            }`,
            `model users {
                id   BigInt
                name String
                @@id([id, name])
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [PUSH_PK_GAP, PUSH_ALTER_GAP],
        assert: ({ physical }) => expectPrimaryKey(physical, 'users', ['id', 'name']),
    },
    {
        name: 'single -> single primary key on a new column',
        source: `${PG}alter pk from single to single with column creation`,
        steps: [
            `model users {
                id  BigInt @id
                age Int?
            }`,
            `model users {
                id   BigInt?
                age  Int?
                name String  @id
            }`,
        ],
        knownGap: [PUSH_PK_GAP, PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'users', ['name']);
            expect(physical.tables['users']!.columns['id']!.nullable).toBe(true);
        },
    },
    {
        name: 'single -> compound primary key with a new column',
        source: `${PG}alter pk from single to composite with column creation`,
        steps: [
            `model users {
                id  BigInt @id
                age Int?
            }`,
            `model users {
                id   BigInt
                age  Int?
                name String
                @@id([id, name])
            }`,
        ],
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical }) => expectPrimaryKey(physical, 'users', ['id', 'name']),
    },
    {
        name: 'compound -> compound primary key with a new column',
        source: `${PG}alter pk from composite to composite with column creation`,
        steps: [
            `model users {
                id  BigInt
                age Int
                @@id([id, age])
            }`,
            `model users {
                id   BigInt
                age  Int?
                name String
                @@id([id, name])
            }`,
        ],
        knownGap: [PUSH_PK_GAP, PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'users', ['id', 'name']);
            expect(physical.tables['users']!.columns['age']!.nullable).toBe(true);
        },
    },
    {
        name: 'a compound primary key gains a new column',
        source: `${PG}drop column with pk and add pk to another column #1 (+ ${MY}#1-3)`,
        steps: [
            `model authors {
                publicationId String @map("publication_id")
                authorID      String @map("author_id")
                @@id([publicationId, authorID])
            }`,
            `model authors {
                publicationId String @map("publication_id")
                authorID      String @map("author_id")
                orcidId       String @map("orcid_id")
                @@id([publicationId, authorID, orcidId])
            }`,
        ],
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical }) => expectPrimaryKey(physical, 'authors', ['publication_id', 'author_id', 'orcid_id']),
    },
    {
        name: 'renaming tables that hold a compound primary key and foreign keys',
        source: `${PG}rename table with composite pk (+ ${MY}, ${SQ}rename table with composite primary key)`,
        steps: [
            `model users {
                id             String          @id
                fullName       String?         @map("full_name")
                email          String          @unique
                phone          String?
                hashedPassword String?         @map("hashed_password")
                updatedAt      DateTime        @default(now()) @map("updated_at")
                createdAt      DateTime        @default(now()) @map("created_at")
                sessions       session[]
                accounts       oauth_account[]
            }
            model session {
                id        String   @id
                userId    String   @map("user_id")
                user      users    @relation(fields: [userId], references: [id])
                expiresAt DateTime @map("expires_at")
            }
            model oauth_account {
                providerId     String   @map("provider_id")
                providerUserId String   @map("provider_user_id")
                userId         String   @map("user_id")
                user           users    @relation(fields: [userId], references: [id])
                createdAt      DateTime @default(now()) @map("created_at")
                @@id([providerId, userId])
            }`,
            `model users {
                id             String           @id
                fullName       String?          @map("full_name")
                email          String           @unique
                phone          String?
                hashedPassword String?          @map("hashed_password")
                updatedAt      DateTime         @default(now()) @map("updated_at")
                createdAt      DateTime         @default(now()) @map("created_at")
                sessions       sessions[]
                accounts       oauth_accounts[]
            }
            model sessions {
                id        String   @id
                userId    String   @map("user_id")
                user      users    @relation(fields: [userId], references: [id])
                expiresAt DateTime @map("expires_at")
            }
            model oauth_accounts {
                providerId     String   @map("provider_id")
                providerUserId String   @map("provider_user_id")
                userId         String   @map("user_id")
                user           users    @relation(fields: [userId], references: [id])
                createdAt      DateTime @default(now()) @map("created_at")
                @@id([providerId, userId])
            }`,
        ],
        renames: {
            1: {
                tables: [
                    { from: 'oauth_account', to: 'oauth_accounts' },
                    { from: 'session', to: 'sessions' },
                ],
            },
        },
        flows: ['dev', 'deploy'],
        knownGap: [
            FK_NAME_DRIFT_GAP,
            {
                reason: 'index renames behind a foreign key fail after a table rename on MySQL (TODO.md §1)',
                providers: ['mysql'],
            },
        ],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'oauth_accounts', ['provider_id', 'user_id']);
            expectForeignKey(physical, 'sessions', ['user_id'], { table: 'users' });
            expectForeignKey(physical, 'oauth_accounts', ['user_id'], { table: 'users' });
        },
    },

    // #endregion

    // #region foreign keys

    {
        name: 'a foreign key between two new tables',
        source: `${PG}fk #1 (+ ${SQ}fk #0-#1)`,
        steps: [
            `model users {
                id    Int     @id @default(autoincrement())
                posts posts[]
            }
            model posts {
                id       Int    @id @default(autoincrement())
                authorId Int?
                author   users? @relation(fields: [authorId], references: [id])
            }`,
        ],
        assert: ({ physical }) =>
            expectForeignKey(physical, 'posts', ['authorId'], { table: 'users', columns: ['id'] }),
    },
    ...(
        [
            ['users', 'fk #5'],
            ['123456789_123456789_users', 'fk #2'],
            ['1234567890_1234567890_users', 'fk #3'],
            ['1234567890_1234567890_1234567890_123456_users', 'fk #4'],
        ] as const
    ).map(
        ([name, test]): MigrationCase => ({
            // long table names push the FK name past the 63/64-byte limit, where it's truncated
            name: `a self-referencing foreign key on table "${name}"`,
            source: `${PG}${test}`,
            steps: [
                `model T {
                    id   Int  @id @default(autoincrement())
                    id2  Int?
                    ref  T?   @relation("self", fields: [id2], references: [id])
                    refs T[]  @relation("self")
                    @@map("${name}")
                }`,
            ],
            assert: ({ physical }) => expectForeignKey(physical, name, ['id2'], { table: name, columns: ['id'] }),
        }),
    ),
    {
        name: 'renaming a table and the column its self-reference targets',
        source: `${PG}fk #6 + fk multistep #1 (step 2)`,
        steps: [
            `model users {
                id   Int     @id @default(autoincrement())
                id2  Int?
                ref  users?  @relation("self", fields: [id2], references: [id])
                refs users[] @relation("self")
            }`,
            `model users2 {
                id   Int      @id @default(autoincrement()) @map("id3")
                id2  Int?
                ref  users2?  @relation("self", fields: [id2], references: [id])
                refs users2[] @relation("self")
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'users2' }], columns: { users2: [{ from: 'id', to: 'id3' }] } } },
        flows: ['dev', 'deploy'],
        knownGap: FK_NAME_DRIFT_GAP,
        assert: ({ physical }) => expectForeignKey(physical, 'users2', ['id2'], { table: 'users2', columns: ['id3'] }),
    },
    {
        name: 'renaming a table and its referenced column, then dropping the foreign key',
        source: `${PG}fk multistep #1`,
        steps: [
            `model users {
                id   Int     @id @default(autoincrement())
                id2  Int?
                ref  users?  @relation("self", fields: [id2], references: [id])
                refs users[] @relation("self")
            }`,
            `model users2 {
                id   Int      @id @default(autoincrement()) @map("id3")
                id2  Int?
                ref  users2?  @relation("self", fields: [id2], references: [id])
                refs users2[] @relation("self")
            }`,
            `model users2 {
                id  Int  @id @default(autoincrement()) @map("id3")
                id2 Int?
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'users2' }], columns: { users2: [{ from: 'id', to: 'id3' }] } } },
        flows: ['dev', 'deploy'],
        knownGap: FK_NAME_DRIFT_GAP,
        assert: ({ physical }) => expectForeignKeyCount(physical, 'users2', 0),
    },
    {
        name: 'without rename answers a renamed self-referencing table is dropped and recreated',
        source: `${PG}fk multistep #2`,
        steps: [
            `model users {
                id   Int     @id @default(autoincrement())
                id2  Int?
                ref  users?  @relation("self", fields: [id2], references: [id])
                refs users[] @relation("self")
            }`,
            `model users2 {
                id   Int      @id @default(autoincrement()) @map("id3")
                id2  Int?
                ref  users2?  @relation("self", fields: [id2], references: [id])
                refs users2[] @relation("self")
            }`,
        ],
        assert: ({ physical }) => {
            expect(physical.tables['users']).toBeUndefined();
            expectForeignKey(physical, 'users2', ['id2'], { table: 'users2', columns: ['id3'] });
        },
    },
    {
        name: 'renaming a foreign key through map',
        source: `${PG}fk #7`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model users {
                id1  Int     @id @default(autoincrement())
                id2  Int?
                ref  users?  @relation("self", fields: [id2], references: [id1])
                refs users[] @relation("self")
            }`,
            `model users {
                id1  Int     @id @default(autoincrement())
                id2  Int?
                ref  users?  @relation("self", fields: [id2], references: [id1], map: "id2_id1_fk")
                refs users[] @relation("self")
            }`,
        ],
        assert: ({ physical }) => expectForeignKey(physical, 'users', ['id2'], { table: 'users', name: 'id2_id1_fk' }),
    },
    {
        name: 'a foreign key switches its target to another unique column',
        source: `${PG}fk #8`,
        steps: [
            `model users {
                id1  Int     @id @default(autoincrement())
                id2  Int?    @unique
                id3  Int?
                ref  users?  @relation("self", fields: [id3], references: [id1])
                refs users[] @relation("self")
            }`,
            `model users {
                id1  Int     @id @default(autoincrement())
                id2  Int?    @unique
                id3  Int?
                ref  users?  @relation("self", fields: [id3], references: [id2])
                refs users[] @relation("self")
            }`,
        ],
        assert: ({ physical }) => expectForeignKey(physical, 'users', ['id3'], { table: 'users', columns: ['id2'] }),
    },
    {
        name: 'a named foreign key switches its target and keeps its name',
        source: `${PG}fk #9`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model users {
                id1  Int     @id @default(autoincrement())
                id2  Int?    @unique
                id3  Int?
                ref  users?  @relation("self", fields: [id3], references: [id1], map: "fk1")
                refs users[] @relation("self")
            }`,
            `model users {
                id1  Int     @id @default(autoincrement())
                id2  Int?    @unique
                id3  Int?
                ref  users?  @relation("self", fields: [id3], references: [id2], map: "fk1")
                refs users[] @relation("self")
            }`,
        ],
        assert: ({ physical }) =>
            expectForeignKey(physical, 'users', ['id3'], { table: 'users', columns: ['id2'], name: 'fk1' }),
    },
    {
        name: 'renaming a table and adding a self-referencing column',
        source: `${PG}fk #10`,
        steps: [
            `model users {
                id1 Int @id @default(autoincrement())
            }`,
            `model users2 {
                id1  Int      @id @default(autoincrement())
                id2  Int?
                ref  users2?  @relation("self", fields: [id2], references: [id1])
                refs users2[] @relation("self")
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'users2' }] } },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectForeignKey(physical, 'users2', ['id2'], { table: 'users2', columns: ['id1'] }),
    },
    {
        name: 'renaming a table and dropping its foreign key, keeping the column',
        source: `${PG}fk #11`,
        steps: [
            `model users {
                id1  Int     @id @default(autoincrement())
                id2  Int?
                ref  users?  @relation("self", fields: [id2], references: [id1])
                refs users[] @relation("self")
            }`,
            `model users2 {
                id1 Int  @id @default(autoincrement())
                id2 Int?
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'users2' }] } },
        flows: ['dev', 'deploy'],
        knownGap: FK_NAME_DRIFT_GAP,
        assert: ({ physical }) => expectForeignKeyCount(physical, 'users2', 0),
    },
    {
        name: 'dropping a referenced table and the foreign key to it together',
        source: `${PG}fk multistep #4`,
        steps: [
            `model foo {
                id  Int   @id
                bar bar[]
            }
            model bar {
                id    Int  @id
                fooId Int?
                foo   foo? @relation(fields: [fooId], references: [id])
            }`,
            `model bar {
                id    Int  @id
                fooId Int?
            }`,
        ],
        assert: ({ physical }) => {
            expect(physical.tables['foo']).toBeUndefined();
            expectForeignKeyCount(physical, 'bar', 0);
        },
    },
    {
        name: 'a foreign key whose name is too long is truncated',
        source: `${PG}fk name is too long (+ ${MY}fk name is too long)`,
        steps: [
            `model table1 {
                column1 Int      @id @map("column1_looooong")
                refs    table2[]
                @@map("table1_loooooong")
            }
            model table2 {
                id      Int    @id
                column1 Int    @map("column1_looooong")
                t1      table1 @relation(fields: [column1], references: [column1])
                @@map("table2_loooooong")
            }`,
        ],
        assert: ({ physical }) =>
            expectForeignKey(physical, 'table2_loooooong', ['column1_looooong'], { table: 'table1_loooooong' }),
    },

    // #endregion

    // #region constraint ordering

    {
        name: 'a compound unique is created before the foreign key that needs it',
        source: `${PG}constraints order (+ ${MY}unique, fk constraints order #1)`,
        steps: [
            `model users {
                id    Int     @id
                col1  String
                col2  String
                posts posts[]
                @@unique([col1, col2])
            }
            model posts {
                id   Int    @id
                col1 String
                col2 String
                user users  @relation(fields: [col1, col2], references: [col1, col2])
            }`,
        ],
        assert: ({ physical }) => expectForeignKey(physical, 'posts', ['col1', 'col2'], { table: 'users' }),
    },
    {
        name: 'uniques and the foreign keys that need them are added together',
        source: `${PG}constraints order #2 (+ ${MY}unique, fk constraints order #2)`,
        steps: [
            `model table1 {
                id   Int     @id
                col1 String?
                col2 String?
                col3 String?
            }
            model table2 {
                id   Int     @id
                col1 String?
            }
            model table3 {
                id   Int     @id
                col1 String?
                col2 String?
                col3 String?
                col4 String?
            }`,
            `model table1 {
                id   Int      @id
                col1 String?  @unique
                col2 String?
                col3 String?
                t3a  table3[] @relation("a")
                t3c  table3[] @relation("c")
                @@unique([col2, col3])
            }
            model table2 {
                id   Int      @id
                col1 String?  @unique
                t3   table3[]
            }
            model table3 {
                id   Int     @id
                col1 String?
                col2 String?
                col3 String?
                col4 String?
                a    table1? @relation("a", fields: [col1], references: [col1])
                b    table2? @relation(fields: [col4], references: [col1])
                c    table1? @relation("c", fields: [col2, col3], references: [col2, col3])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'table3', ['col1'], { table: 'table1', columns: ['col1'] });
            expectForeignKey(physical, 'table3', ['col4'], { table: 'table2', columns: ['col1'] });
            expectForeignKey(physical, 'table3', ['col2', 'col3'], { table: 'table1', columns: ['col2', 'col3'] });
        },
    },

    // #endregion
];

describeCases('ported: Drizzle constraint evolution', CASES);
