import { expect } from 'vitest';
import { describeCases, type KnownGap, type MigrationCase, type Rows } from '../support/case-runner';
import {
    ACTION,
    column,
    expectForeignKey,
    expectForeignKeyCount,
    expectIndex,
    expectNoIndex,
    expectNoTable,
    expectPrimaryKey,
    PUSH_ALTER_GAP,
    PUSH_PK_GAP,
} from '../support/assertions';

/**
 * Tables and columns over time from Drizzle Kit v1 (`drizzle-team/drizzle-orm` branch `beta` @
 * fc08ea0, `drizzle-kit/tests/{postgres,mysql,sqlite}/*.test.ts`, Apache-2.0): renames combined
 * with other changes on tables that hold rows, the order of drops and creates, index names that
 * move between tables, and SQLite table rebuilds. Each case names its upstream test in `source`;
 * one ZModel case stands for Drizzle's pg/mysql/sqlite copies of the same test.
 *
 * Translation notes are at each case. In general: ZModel models need an identifier, so key-less
 * Drizzle tables get an `id` column, and an empty target schema keeps one placeholder model.
 * Drizzle's SQLite "drop autoincrement" steps aren't expressible (SQLite `Int @id` always
 * autoincrements, as in Prisma); those cases use another change that forces the same table
 * rebuild.
 */

const PG = 'drizzle:postgres/';
const MY = 'drizzle:mysql/';
const SQ = 'drizzle:sqlite/';

const PG_USING_GAP: KnownGap = {
    reason: 'pg type change emits ALTER COLUMN TYPE without USING',
    providers: ['postgresql'],
    flows: ['dev', 'deploy'],
};

const MYSQL_FILLS_REQUIRED_GAP: KnownGap = {
    reason: 'MySQL fills a new required column instead of failing (TODO.md §3)',
    providers: ['mysql'],
};

const CASES: MigrationCase[] = [
    // #region renames on tables with rows

    {
        name: 'renaming a table and dropping one of its columns, with rows',
        source: `${PG}pg-tables.test.ts#drop column in a renamed table with data (+ ${MY}mysql.test.ts, ${SQ}sqlite-columns.test.ts)`,
        steps: [
            `model users {
                id   Int     @id
                name String?
            }`,
            `model accounts {
                id Int @id
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'accounts' }] } },
        seed: { rows: { users: [{ id: 1, name: 'drizzle' }] } },
        rows: { accounts: [{ id: 1 }] },
        expect: 'warns-data-loss',
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expectNoTable(physical, 'users'),
    },
    {
        // the primary key goes; ZModel keeps `id` as the (unique) identifier
        name: 'renaming a table and dropping its primary key, with rows',
        source: `${PG}pg-tables.test.ts#drop primary key in a renamed table with data (+ ${MY}mysql.test.ts)`,
        steps: [
            `model users {
                id   Int     @id
                name String?
            }`,
            `model accounts {
                id   Int     @unique
                name String?
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'accounts' }] } },
        seed: { rows: { users: [{ id: 1, name: 'drizzle' }] } },
        rows: { accounts: [{ id: 1, name: 'drizzle' }] },
        flows: ['dev', 'deploy'],
        knownGap: {
            reason: 'removing a primary key entirely is unsupported on pg/mysql (TODO.md §1)',
            providers: ['postgresql', 'mysql'],
        },
        assert: ({ physical }) => expect(physical.tables['accounts']!.primaryKey).toBeNull(),
    },
    {
        name: 'renaming a table and its only column',
        source: `${PG}pg-columns.test.ts#rename table rename column #1`,
        steps: [
            `model users {
                id Int @id
            }`,
            `model users1 {
                id1 Int @id
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'users1' }], columns: { users1: [{ from: 'id', to: 'id1' }] } } },
        seed: { rows: { users: [{ id: 7 }] } },
        rows: { users1: [{ id1: 7 }] },
        flows: ['dev', 'deploy'],
    },
    {
        name: 'renaming two tables at once',
        source: `${PG}pg-tables.test.ts#rename 2 tables (+ ${SQ}sqlite-tables.test.ts#rename table #1-3)`,
        steps: [
            `model table1 {
                id String @id
            }
            model table2 {
                id String @id
            }`,
            `model table3 {
                id String @id
            }
            model table4 {
                id String @id
            }`,
        ],
        renames: {
            1: {
                tables: [
                    { from: 'table1', to: 'table3' },
                    { from: 'table2', to: 'table4' },
                ],
            },
        },
        seed: { rows: { table1: [{ id: 'a' }], table2: [{ id: 'b' }] } },
        rows: { table3: [{ id: 'a' }], table4: [{ id: 'b' }] },
        flows: ['dev', 'deploy'],
    },
    {
        // Drizzle's identity column becomes an autoincrement id; new rows after the rename must
        // still get ids from the (old-named) sequence
        name: 'renaming a table with an autoincrement id keeps generating ids',
        source: `${PG}pg-tables.test.ts#rename table with identity column`,
        steps: [
            `model hello {
                id   Int    @id @default(autoincrement())
                note String
            }`,
            `model hello2 {
                id   Int    @id @default(autoincrement())
                note String
            }`,
        ],
        renames: { 1: { tables: [{ from: 'hello', to: 'hello2' }] } },
        seed: { afterStep: 1, rows: { hello2: [{ note: 'after the rename' }] } },
        rows: { hello2: [{ id: 1, note: 'after the rename' }] },
        flows: ['dev', 'deploy'],
    },
    {
        name: 'renaming a required column and making it optional',
        source: `${PG}pg-columns.test.ts#column with not null was renamed and dropped not null`,
        steps: [
            `model users {
                id   Int    @id @default(autoincrement())
                name String
            }`,
            `model users {
                id    Int     @id @default(autoincrement())
                name2 String?
            }`,
        ],
        renames: { 1: { columns: { users: [{ from: 'name', to: 'name2' }] } } },
        seed: { rows: { users: [{ name: 'alice' }] } },
        rows: { users: [{ name2: 'alice' }] },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => expect(column(physical, 'users', 'name2').nullable).toBe(true),
    },
    {
        name: 'renaming a column and changing its type',
        source: `${SQ}sqlite-columns.test.ts#rename column and change data type`,
        steps: [
            `model users {
                id   Int     @id @default(autoincrement())
                name String?
            }`,
            `model users {
                id  Int  @id @default(autoincrement())
                age Int?
            }`,
        ],
        renames: { 1: { columns: { users: [{ from: 'name', to: 'age' }] } } },
        flows: ['dev', 'deploy'],
        knownGap: PG_USING_GAP,
    },
    {
        name: 'renaming a table and changing a column type',
        source: `${SQ}sqlite-tables.test.ts#rename table and change data type (+ ${MY}mysql.test.ts#change column type in a renamed table)`,
        steps: [
            `model old_users {
                id  Int     @id @default(autoincrement())
                age String?
            }`,
            `model new_users {
                id  Int  @id @default(autoincrement())
                age Int?
            }`,
        ],
        renames: { 1: { tables: [{ from: 'old_users', to: 'new_users' }] } },
        flows: ['dev', 'deploy'],
        knownGap: PG_USING_GAP,
    },
    {
        name: 'renaming a table and adding a required column, with rows',
        source: `${SQ}sqlite-columns.test.ts#added column not null and without default to a renamed table with data`,
        steps: [
            `model users {
                id Int @id
            }`,
            `model accounts {
                id  Int @id
                age Int
            }`,
        ],
        renames: { 1: { tables: [{ from: 'users', to: 'accounts' }] } },
        seed: { rows: { users: [{ id: 1 }] } },
        expect: 'fails-at-apply',
        flows: ['dev', 'deploy'],
        knownGap: MYSQL_FILLS_REQUIRED_GAP,
    },
    {
        name: 'renaming columns next to a primary key and making them required',
        source: `${MY}mysql.test.ts#rename column with pk on another column`,
        steps: [
            `model table1 {
                column1 Int  @id
                column2 Int?
            }
            model table2 {
                column1 Int
                column2 Int
                column3 Int?
                @@id([column1, column2])
            }`,
            `model table1 {
                column1         Int @id
                column2_renamed Int
            }
            model table2 {
                column1         Int
                column2         Int
                column3_renamed Int
                @@id([column1, column2])
            }`,
        ],
        renames: {
            1: {
                columns: {
                    table1: [{ from: 'column2', to: 'column2_renamed' }],
                    table2: [{ from: 'column3', to: 'column3_renamed' }],
                },
            },
        },
        flows: ['dev', 'deploy'],
        assert: ({ physical }) => {
            expect(column(physical, 'table1', 'column2_renamed').nullable).toBe(false);
            expectPrimaryKey(physical, 'table2', ['column1', 'column2']);
        },
    },

    // #endregion

    // #region order of drops and creates

    {
        name: 'dropping two tables linked by a foreign key',
        source: `${PG}pg-tables.test.ts#drop tables with fk constraint #1 (+ ${MY}mysql.test.ts#drop tables with fk constraint)`,
        steps: [
            `model table1 {
                column1 Int      @id
                refs    table2[]
            }
            model table2 {
                column1 Int     @id
                column2 Int?
                t1      table1? @relation(fields: [column2], references: [column1])
            }`,
            `model kept {
                id Int @id
            }`,
        ],
        assert: ({ physical }) => expect(Object.keys(physical.tables)).toEqual(['kept']),
    },
    {
        name: 'dropping the referenced table and the foreign key, keeping its column',
        source: `${PG}pg-tables.test.ts#drop tables with fk constraint #2`,
        steps: [
            `model table1 {
                column1 Int      @id
                refs    table2[]
            }
            model table2 {
                column1 Int     @id
                column2 Int?
                t1      table1? @relation(fields: [column2], references: [column1])
            }`,
            `model table2 {
                column1 Int  @id
                column2 Int?
            }`,
        ],
        assert: ({ physical }) => {
            expectNoTable(physical, 'table1');
            expectForeignKeyCount(physical, 'table2', 0);
        },
    },
    ...(
        [
            ['aaa_parent', 'bbb_child', 'child name sorts after parent'],
            ['bbb_parent', 'aaa_child', 'child name sorts before parent'],
        ] as const
    ).map(
        ([parent, child, which]): MigrationCase => ({
            name: `dropping a referenced table with rows (${which})`,
            source: `${SQ}sqlite-tables.test.ts#Issue 6251. drop referenced table, ${which}`,
            steps: [
                `model ${parent} {
                    id   Int        @id
                    code String?
                    kids ${child}[]
                }
                model ${child} {
                    id Int        @id
                    p  Int?
                    pr ${parent}? @relation(fields: [p], references: [id])
                }`,
                `model kept {
                    id Int @id
                }`,
            ],
            seed: { rows: { [parent]: [{ id: 1, code: 'a' }], [child]: [{ id: 1, p: 1 }] } },
            expect: 'warns-data-loss',
            assert: ({ physical }) => expect(Object.keys(physical.tables)).toEqual(['kept']),
        }),
    ),
    {
        name: 'dropping a chain of referenced tables with rows',
        source: `${SQ}sqlite-tables.test.ts#Issue 6251. drop chain of referenced tables`,
        steps: [
            `model b_mid {
                id     Int      @id
                rootId Int?     @map("root_id")
                root   a_root?  @relation(fields: [rootId], references: [id])
                leaves c_leaf[]
            }
            model a_root {
                id   Int     @id
                mids b_mid[]
            }
            model c_leaf {
                id    Int    @id
                midId Int?   @map("mid_id")
                mid   b_mid? @relation(fields: [midId], references: [id])
            }
            model kept {
                id Int @id
            }`,
            `model kept {
                id Int @id
            }`,
        ],
        seed: {
            rows: {
                a_root: [{ id: 1 }],
                b_mid: [{ id: 1, root_id: 1 }],
                c_leaf: [{ id: 1, mid_id: 1 }],
                kept: [{ id: 1 }],
            },
        },
        rows: { kept: [{ id: 1 }] },
        expect: 'warns-data-loss',
        assert: ({ physical }) => expect(Object.keys(physical.tables)).toEqual(['kept']),
    },
    {
        name: 'dropping two tables that reference each other',
        source: `${SQ}sqlite-tables.test.ts#Issue 6251. drop tables referencing each other`,
        steps: [
            `model a {
                id  Int  @id
                bId Int? @map("b_id")
                b   b?   @relation("ab", fields: [bId], references: [id])
                bs  b[]  @relation("ba")
            }
            model b {
                id  Int  @id
                aId Int? @map("a_id")
                a   a?   @relation("ba", fields: [aId], references: [id])
                as  a[]  @relation("ab")
            }`,
            `model kept {
                id Int @id
            }`,
        ],
        assert: ({ physical }) => expect(Object.keys(physical.tables)).toEqual(['kept']),
    },
    {
        name: 'adding a column and a named unique on it',
        source: `${PG}pg-tables.test.ts#add column before creating unique constraint (+ ${MY}, ${SQ}sqlite-tables.test.ts)`,
        steps: [
            `model table {
                id Int @id @default(autoincrement())
            }`,
            `model table {
                id   Int    @id @default(autoincrement())
                name String @unique(map: "uq")
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'table', ['name'], { unique: true, name: 'uq' }),
    },
    {
        name: 'a named compound primary key moves to other columns',
        source: `${PG}pg-tables.test.ts#alter composite primary key (+ ${SQ}sqlite-columns.test.ts#alter table add composite pk)`,
        steps: (p) => {
            const map = p === 'postgresql' ? ', map: "table_pk"' : '';
            return [
                `model table {
                    col1 Int
                    col2 Int
                    col3 String
                    @@id([col1, col2]${map})
                }`,
                `model table {
                    col1 Int
                    col2 Int
                    col3 String
                    @@id([col2, col3]${map})
                }`,
            ];
        },
        knownGap: PUSH_PK_GAP,
        assert: ({ physical, provider }) =>
            expectPrimaryKey(physical, 'table', ['col2', 'col3'], provider === 'postgresql' ? 'table_pk' : undefined),
    },
    {
        name: 'adding ON DELETE CASCADE to two foreign keys',
        source: `${MY}constraints.test.ts#adding on delete to 2 fks`,
        steps: [
            `model table1 {
                column1 Int      @id
                a       table2[] @relation("a")
                b       table2[] @relation("b")
            }
            model table2 {
                column1 Int    @id
                column2 Int
                column3 Int
                t1a     table1 @relation("a", fields: [column2], references: [column1])
                t1b     table1 @relation("b", fields: [column3], references: [column1])
            }`,
            `model table1 {
                column1 Int      @id
                a       table2[] @relation("a")
                b       table2[] @relation("b")
            }
            model table2 {
                column1 Int    @id
                column2 Int
                column3 Int
                t1a     table1 @relation("a", fields: [column2], references: [column1], onDelete: Cascade)
                t1b     table1 @relation("b", fields: [column3], references: [column1], onDelete: Cascade)
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'table2', ['column2'], { table: 'table1', onDelete: ACTION.cascade });
            expectForeignKey(physical, 'table2', ['column3'], { table: 'table1', onDelete: ACTION.cascade });
        },
    },
    {
        // push matches foreign keys by columns, not by name, so the hand-written names stay
        name: 'two tables with hand-written cyclic foreign keys',
        source: `${MY}constraints.test.ts#cyclic fk with custom names`,
        providers: ['mysql'],
        flows: ['push'],
        setupSql: [
            'CREATE TABLE `Users` (`id` int primary key, `inviteId` int)',
            'CREATE TABLE `InviteCode` (`id` int primary key, `inviterUserId` int)',
            'ALTER TABLE `Users` ADD CONSTRAINT `usersToInviteCode` FOREIGN KEY (`inviteId`) REFERENCES `InviteCode` (`id`)',
            'ALTER TABLE `InviteCode` ADD CONSTRAINT `InviteCodeToUsers` FOREIGN KEY (`inviterUserId`) REFERENCES `Users` (`id`)',
        ],
        steps: [
            `model InviteCode {
                id            Int     @id
                inviterUserId Int?
                inviter       Users?  @relation("inviter", fields: [inviterUserId], references: [id])
                invitees      Users[] @relation("invite")
            }
            model Users {
                id       Int          @id
                inviteId Int?
                invite   InviteCode?  @relation("invite", fields: [inviteId], references: [id])
                invites  InviteCode[] @relation("inviter")
            }`,
        ],
        skipInvariants: ['converges'],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'Users', ['inviteId'], { table: 'InviteCode' });
            expectForeignKey(physical, 'InviteCode', ['inviterUserId'], { table: 'Users' });
        },
    },
    {
        name: 'adding a column with a default, then making two defaulted columns required',
        source: `${MY}mysql.test.ts#add not null to column with default`,
        steps: [
            `model table1 {
                column1 Int      @id
                column2 Boolean? @default(true)
            }`,
            `model table1 {
                column1 Int      @id
                column2 Boolean? @default(true)
                column3 Boolean? @default(false)
            }`,
            `model table1 {
                column1 Int     @id
                column2 Boolean @default(true)
                column3 Boolean @default(false)
            }`,
        ],
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical }) => {
            expect(column(physical, 'table1', 'column2').nullable).toBe(false);
            expect(column(physical, 'table1', 'column3').nullable).toBe(false);
        },
    },

    // #endregion

    // #region index names across tables

    {
        name: 'an index name is reused by the table that replaces its table',
        source: `${PG}pg-indexes.test.ts#an index that keeps its name is created again when another table replaces its table`,
        steps: [
            `model users {
                id    Int     @id
                email String?
                @@index([email], map: "email_idx")
            }`,
            `model accounts {
                id      Int     @id
                contact String?
                @@index([contact], map: "email_idx")
            }`,
        ],
        assert: ({ physical }) => {
            expectNoTable(physical, 'users');
            expectIndex(physical, 'accounts', ['contact'], { name: 'email_idx' });
        },
    },
    {
        name: 'an index name moves to another table',
        source: `${PG}pg-indexes.test.ts#an index that keeps its name and moves to another table is dropped and created`,
        steps: [
            `model a {
                id Int  @id
                x  Int?
                @@index([x], map: "x_idx")
            }
            model b {
                id Int  @id
                x  Int?
            }`,
            `model a {
                id Int  @id
                x  Int?
            }
            model b {
                id Int  @id
                x  Int?
                @@index([x], map: "x_idx")
            }`,
        ],
        assert: ({ physical }) => {
            expectNoIndex(physical, 'a', ['x']);
            expectIndex(physical, 'b', ['x'], { name: 'x_idx' });
        },
    },
    {
        // uuid columns are plain strings so the case runs on every provider
        name: 'dropping columns that are in an index, a foreign key and the primary key',
        source: `${PG}pg-columns.test.ts#Issue No6045. Drop column with index`,
        steps: (p) => {
            const pkMap = p === 'postgresql' ? ', map: "notes_to_tags_id"' : '';
            return [
                `model notes {
                    id    String          @id
                    links notes_to_tags[]
                }
                model tags {
                    id       String          @id
                    authorId String?
                    name     String?
                    links    notes_to_tags[]
                    @@unique([authorId, name])
                }
                model notes_to_tags {
                    noteId      String
                    tagAuthorId String
                    tagName     String
                    note        notes  @relation(fields: [noteId], references: [id], onDelete: Cascade, onUpdate: Cascade)
                    tag         tags   @relation(fields: [tagAuthorId, tagName], references: [authorId, name], map: "notes_to_tags_foreignKey")
                    @@id([noteId, tagAuthorId, tagName]${pkMap})
                    @@index([tagAuthorId, tagName], map: "notes_to_tags_tagId_idx")
                }`,
                `model notes {
                    id    String          @id
                    links notes_to_tags[]
                }
                model tags {
                    id       String          @id
                    authorId String?
                    name     String?
                    links    notes_to_tags[]
                    @@unique([authorId, name])
                }
                model notes_to_tags {
                    noteId String
                    tagId  String
                    note   notes  @relation(fields: [noteId], references: [id], onDelete: Cascade, onUpdate: Cascade)
                    tag    tags   @relation(fields: [tagId], references: [id], onDelete: Cascade, onUpdate: Cascade)
                    @@id([noteId, tagId]${pkMap})
                    @@index([tagId], map: "notes_to_tags_tagId_idx")
                }`,
            ];
        },
        expect: 'warns-data-loss',
        knownGap: PUSH_PK_GAP,
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'notes_to_tags', ['noteId', 'tagId']);
            expectIndex(physical, 'notes_to_tags', ['tagId'], { name: 'notes_to_tags_tagId_idx' });
            expectForeignKey(physical, 'notes_to_tags', ['tagId'], { table: 'tags', onDelete: ACTION.cascade });
        },
    },

    // #endregion

    // #region table rebuilds (SQLite) — run on every provider

    {
        // Drizzle drops autoincrement too; that part isn't expressible (SQLite Int @id always
        // autoincrements)
        name: 'dropping a column from a table with rows keeps the ids',
        source: `${SQ}sqlite-columns.test.ts#drop autoincrement. drop column with data`,
        steps: [
            `model companies {
                id   Int     @id @default(autoincrement())
                name String?
            }`,
            `model companies {
                id Int @id
            }`,
        ],
        seed: {
            rows: {
                companies: [
                    { id: 1, name: 'drizzle' },
                    { id: 2, name: 'turso' },
                ],
            },
        },
        rows: { companies: [{ id: 1 }, { id: 2 }] },
        expect: 'warns-data-loss',
        knownGap: PUSH_ALTER_GAP,
    },
    {
        // a nullability change forces the rebuild Drizzle got from removing autoincrement
        name: 'rebuilding a table that another table references keeps the references',
        source: `${SQ}sqlite-columns.test.ts#change autoincrement. other table references current (adapted)`,
        steps: [
            `model companies {
                id    Int     @id
                label String
                users users[]
            }
            model users {
                id        Int        @id @default(autoincrement())
                name      String?    @unique
                companyId Int?       @map("company_id")
                company   companies? @relation(fields: [companyId], references: [id])
            }`,
            `model companies {
                id    Int     @id
                label String?
                users users[]
            }
            model users {
                id        Int        @id @default(autoincrement())
                name      String?    @unique
                companyId Int?       @map("company_id")
                company   companies? @relation(fields: [companyId], references: [id])
            }`,
        ],
        seed: {
            rows: {
                companies: [
                    { id: 1, label: 'one' },
                    { id: 2, label: 'two' },
                ],
                users: [
                    { name: 'drizzle', company_id: 1 },
                    { name: 'turso', company_id: 2 },
                ],
            },
        },
        rows: {
            companies: [{ id: 1 }, { id: 2 }],
            users: [
                { name: 'drizzle', company_id: 1 },
                { name: 'turso', company_id: 2 },
            ],
        },
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical }) => expectForeignKey(physical, 'users', ['company_id'], { table: 'companies' }),
    },
    {
        name: 'rebuilding a table in the middle of a reference chain',
        source: `${SQ}sqlite-columns.test.ts#recreate table with nested references (+ ${SQ}sqlite-tables.test.ts, adapted)`,
        steps: [
            `model users {
                id   Int             @id @default(autoincrement())
                name String?
                age  Int?
                subs subscriptions[]
            }
            model subscriptions {
                id         Int                      @id @default(autoincrement())
                userId     Int?                     @map("user_id")
                user       users?                   @relation(fields: [userId], references: [id])
                customerId String?                  @map("customer_id")
                metadata   subscriptions_metadata[]
            }
            model subscriptions_metadata {
                id             Int            @id @default(autoincrement())
                subscriptionId Int?           @map("subscription_id")
                subscription   subscriptions? @relation(fields: [subscriptionId], references: [id])
            }`,
            `model users {
                id   Int             @id @default(autoincrement())
                name String?
                age  Int
                subs subscriptions[]
            }
            model subscriptions {
                id         Int                      @id @default(autoincrement())
                userId     Int?                     @map("user_id")
                user       users?                   @relation(fields: [userId], references: [id])
                customerId String?                  @map("customer_id")
                metadata   subscriptions_metadata[]
            }
            model subscriptions_metadata {
                id             Int            @id @default(autoincrement())
                subscriptionId Int?           @map("subscription_id")
                subscription   subscriptions? @relation(fields: [subscriptionId], references: [id])
            }`,
        ],
        seed: {
            rows: {
                users: [{ id: 1, name: 'a', age: 30 }],
                subscriptions: [{ id: 1, user_id: 1 }],
                subscriptions_metadata: [{ id: 1, subscription_id: 1 }],
            },
        },
        rows: {
            users: [{ id: 1, age: 30 }],
            subscriptions: [{ id: 1, user_id: 1 }],
            subscriptions_metadata: [{ id: 1 }],
        },
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical }) => {
            expectForeignKey(physical, 'subscriptions', ['user_id'], { table: 'users' });
            expectForeignKey(physical, 'subscriptions_metadata', ['subscription_id'], { table: 'subscriptions' });
        },
    },
    {
        // SQLite's rebuild copies the rows through the new DEFAULT (as in Prisma's SQLite test);
        // pg/mysql refuse NOT NULL over a NULL row
        name: 'making a column with NULLs required with a default',
        source: `${SQ}sqlite-columns.test.ts#alter column add default not null to table with data`,
        flows: ['dev', 'deploy'],
        steps: [
            `model table {
                id   Int     @id
                name String?
            }`,
            `model table {
                id   Int    @id
                name String @default("dan")
            }`,
        ],
        seed: { rows: { table: [{ id: 1 }, { id: 2, name: 'alex' }] } },
        expect: (p) => (p === 'sqlite' ? 'ok' : 'fails-at-apply'),
        rows: (p): Rows =>
            p === 'sqlite'
                ? {
                      table: [
                          { id: 1, name: 'dan' },
                          { id: 2, name: 'alex' },
                      ],
                  }
                : {},
    },
    {
        name: 'making an indexed column required with a default keeps the index',
        source: `${SQ}sqlite-columns.test.ts#alter column add default not null with indexes`,
        steps: [
            `model table {
                id   Int     @id
                name String?
                @@index([name], map: "index_name")
            }`,
            `model table {
                id   Int    @id
                name String @default("dan")
                @@index([name], map: "index_name")
            }`,
        ],
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical }) => expectIndex(physical, 'table', ['name'], { name: 'index_name' }),
    },
    {
        name: 'making a column required with a default and indexing it',
        source: `${SQ}sqlite-columns.test.ts#alter column add default not null with indexes #2`,
        steps: [
            `model table {
                id   Int     @id
                name String?
            }`,
            `model table {
                id   Int    @id
                name String @default("dan")
                @@index([name], map: "index_name")
            }`,
        ],
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical }) => expectIndex(physical, 'table', ['name'], { name: 'index_name' }),
    },
    {
        name: 'adding a required unique column to an empty table',
        source: `${SQ}sqlite-columns.test.ts#issue #5822. Add column - table recreation`,
        steps: [
            `model test {
                id      Int     @id
                column1 String
                column2 String?
            }`,
            `model test {
                id      Int     @id
                column1 String
                column2 String?
                column3 String  @unique
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'test', ['column3'], { unique: true }),
    },
    {
        name: 'adding a unique column to a table with rows',
        source: `${SQ}sqlite-tables.test.ts#recreate table and add unique column`,
        steps: [
            `model users {
                id    String @id
                email String
            }`,
            `model users {
                id           String  @id
                email        String
                referralCode String? @unique @map("referral_code")
            }`,
        ],
        seed: { rows: { users: [{ id: 'u1', email: 'a@x.io' }] } },
        rows: { users: [{ id: 'u1', email: 'a@x.io', referral_code: null }] },
        assert: ({ physical }) => expectIndex(physical, 'users', ['referral_code'], { unique: true }),
    },
    {
        name: 'changing a column type while adding a table that references it',
        source: `${SQ}sqlite-tables.test.ts#recreate table and add unique column (#2: player / rating_event)`,
        steps: [
            `model player {
                id String @id
                rd Int    @default(350)
            }`,
            `model player {
                id     String        @id
                rd     Float         @default(350)
                events ratingEvent[]
            }
            model ratingEvent {
                id       String @id
                playerId String @map("player_id") @unique(map: "rating_event_player_unique")
                player   player @relation(fields: [playerId], references: [id])
                @@map("rating_event")
            }`,
        ],
        seed: { afterStep: 1, rows: { player: [{ id: 'p1' }], rating_event: [{ id: 'e1', player_id: 'p1' }] } },
        rows: { player: [{ id: 'p1', rd: 350 }], rating_event: [{ id: 'e1', player_id: 'p1' }] },
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical }) =>
            expectIndex(physical, 'rating_event', ['player_id'], { unique: true, name: 'rating_event_player_unique' }),
    },
    {
        name: 'adding columns with parenthesised constant defaults to a table with rows',
        source: `${SQ}sqlite-columns.test.ts#Issue 6408. add column with constant default in parentheses`,
        steps: [
            `model users {
                id Int @id
            }`,
            `model users {
                id   Int     @id
                col1 Int?    @default(dbgenerated("(1)"))
                col2 Int?    @default(dbgenerated("((1))"))
                col3 Int     @default(dbgenerated("(-1)"))
                col4 String? @default(dbgenerated("('abc')"))
            }`,
        ],
        seed: { rows: { users: [{ id: 1 }] } },
        rows: { users: [{ id: 1, col1: 1, col2: 1, col3: -1, col4: 'abc' }] },
    },
    {
        name: 'adding columns with function and CURRENT_TIMESTAMP defaults to an indexed table with rows',
        source: `${SQ}sqlite-columns.test.ts#Issue 6408. add column with function and CURRENT_TIMESTAMP default`,
        providers: ['sqlite'],
        steps: [
            `model users {
                id   Int     @id
                name String?
                @@index([name], map: "users_name_idx")
            }`,
            `model users {
                id        Int     @id
                name      String?
                createdAt String? @default(dbgenerated("(datetime('now'))")) @map("created_at")
                updatedAt String? @default(dbgenerated("CURRENT_TIMESTAMP")) @map("updated_at")
                @@index([name], map: "users_name_idx")
            }`,
        ],
        seed: { rows: { users: [{ id: 1, name: 'a' }] } },
        assert: async ({ rows, physical }) => {
            const [row] = await rows('users');
            expect(row?.['created_at']).not.toBeNull();
            expect(row?.['updated_at']).not.toBeNull();
            expectIndex(physical, 'users', ['name'], { name: 'users_name_idx' });
        },
    },
    {
        name: 'text defaults with single quotes',
        source: `${PG}pg-columns.test.ts#varchar and text default values escape single quotes (+ ${MY}, ${SQ}sqlite-columns.test.ts#text default values escape single quotes)`,
        steps: [
            `model table {
                id Int @id @default(autoincrement())
            }`,
            `model table {
                id      Int     @id @default(autoincrement())
                text    String? @default("escape's quotes")
                varchar String? @default("escape's quotes")
            }`,
        ],
        seed: { afterStep: 1, rows: { table: [{ id: 1 }] } },
        rows: { table: [{ id: 1, text: "escape's quotes", varchar: "escape's quotes" }] },
    },

    {
        name: 'SQLite statistics tables created by ANALYZE are ignored',
        source: `${SQ}sqlite-columns.test.ts#filter out system tables created by analyze`,
        providers: ['sqlite'],
        flows: ['push'],
        setupSql: ['CREATE TABLE "table" ("id" INTEGER NOT NULL PRIMARY KEY)', 'ANALYZE'],
        steps: [
            `model table {
                id Int @id
            }`,
        ],
        skipInvariants: ['converges'],
        assert: async ({ changes, raw }) => {
            expect(changes).toEqual([]);
            const stats = await raw<{ name: string }>(`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`);
            expect(stats.length).toBeGreaterThan(0);
        },
    },

    // #endregion
];

describeCases('ported: Drizzle table and column evolution', CASES);
