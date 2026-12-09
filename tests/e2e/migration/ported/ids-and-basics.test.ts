import { expect } from 'vitest';
import { describeCases, type MigrationCase, type Rows } from '../support/case-runner';
import {
    column,
    expectColumnFamily,
    expectForeignKey,
    expectIndex,
    expectNoColumn,
    expectNullable,
    expectPrimaryKey,
    mysqlKeyLengths,
    PUSH_ALTER_GAP,
    PUSH_PK_GAP,
    table,
} from '../support/assertions';

/**
 * Primary keys, autoincrement and basic column changes, ported from Prisma's schema-engine suite
 * (`prisma/prisma-engines` @ d1b3f37, `schema-engine/sql-migration-tests/tests/migrations/
 * {id,basic}.rs`, Apache-2.0). Each case names its upstream test in `source`.
 */

const ID_SRC = 'prisma-engines:migrations/id.rs#';
const BASIC_SRC = 'prisma-engines:migrations/basic.rs#';

const POST_FIELDS = `content   String?
            createdAt DateTime @default(now())
            published Boolean  @default(false)
            title     String   @default("")
            updatedAt DateTime @default(now())`;

const CASES: MigrationCase[] = [
    // #region primary keys (id.rs)

    {
        name: 'a length-prefixed primary key',
        source: `${ID_SRC}length_prefixed_primary_key`,
        providers: ['mysql'],
        steps: [
            `model A {
                id String @id(length: 30) @db.Text
            }`,
        ],
        assert: async ({ raw }) => {
            expect(await mysqlKeyLengths(raw, 'A', 'PRIMARY')).toEqual({ id: 30 });
        },
    },
    {
        name: 'changing a primary key length prefix',
        source: `${ID_SRC}changing_of_length_prefix`,
        providers: ['mysql'],
        steps: [
            `model A {
                id String @id(length: 30) @db.VarChar(255)
            }`,
            `model A {
                id String @id(length: 20) @db.VarChar(255)
            }`,
        ],
        knownGap: [PUSH_PK_GAP],
        assert: async ({ raw }) => {
            expect(await mysqlKeyLengths(raw, 'A', 'PRIMARY')).toEqual({ id: 20 });
        },
    },
    {
        name: 'removing a primary key length prefix',
        source: `${ID_SRC}removing_length_prefix`,
        providers: ['mysql'],
        steps: [
            `model A {
                id String @id(length: 30) @db.VarChar(255)
            }`,
            `model A {
                id String @id @db.VarChar(255)
            }`,
        ],
        knownGap: [PUSH_PK_GAP],
        assert: async ({ raw }) => {
            expect(await mysqlKeyLengths(raw, 'A', 'PRIMARY')).toEqual({ id: null });
        },
    },
    {
        name: 'a length-prefixed compound primary key',
        source: `${ID_SRC}length_prefixed_compound_primary_key`,
        providers: ['mysql'],
        steps: [
            `model A {
                a String @db.Text
                b String @db.Text
                @@id([a(length: 30), b(length: 20)])
            }`,
        ],
        assert: async ({ raw }) => {
            expect(await mysqlKeyLengths(raw, 'A', 'PRIMARY')).toEqual({ a: 30, b: 20 });
        },
    },
    {
        name: 'changing the type of an id a foreign key references',
        source: `${ID_SRC}changing_the_type_of_an_id_field_must_work`,
        steps: [
            `model A {
                id   Int @id
                b_id Int
                b    B   @relation(fields: [b_id], references: [id])
            }
            model B {
                id Int @id
                a  A[]
            }`,
            `model A {
                id   Int    @id
                b_id String
                b    B      @relation(fields: [b_id], references: [id])
            }
            model B {
                id String @id @default(cuid())
                a  A[]
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'A', 'b_id', 'string');
            expectForeignKey(physical, 'A', ['b_id'], { table: 'B', columns: ['id'] });
        },
    },
    {
        // SQLite only autoincrements a single-column INTEGER PRIMARY KEY
        name: 'an autoincrement column inside a compound id',
        source: `${ID_SRC}models_with_an_autoincrement_field_as_part_of_a_multi_field_id_can_be_created`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model List {
                id       Int     @id @default(autoincrement())
                uList    String? @unique
                todoId   BigInt  @default(1)
                todoName String
                todo     Todo    @relation(fields: [todoId, todoName], references: [id, uTodo])
            }
            model Todo {
                id    BigInt @default(autoincrement())
                uTodo String
                lists List[]
                @@id([id, uTodo])
            }`,
        ],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'Todo', ['id', 'uTodo']);
            expect(column(physical, 'Todo', 'id').autoIncrement).toBe(true);
        },
    },
    {
        // MySQL can't add AUTO_INCREMENT to a column that already has data, so rows are seeded
        // only elsewhere. SQLite integer primary keys always autoincrement.
        name: 'making an existing id autoincrement keeps its rows',
        source: `${ID_SRC}making_an_existing_id_field_autoincrement_works`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model Post {
                id        Int      @id
                ${POST_FIELDS}
            }`,
            `model Post {
                id        Int      @id @default(autoincrement())
                ${POST_FIELDS}
            }`,
        ],
        seed: {
            rows: (p): Rows =>
                p === 'mysql'
                    ? {}
                    : {
                          Post: [
                              { id: 0, content: 'A' },
                              { id: 1, content: 'B' },
                              { id: 2, content: 'C' },
                          ],
                      },
        },
        rows: (p): Rows => (p === 'mysql' ? {} : { Post: [{ content: 'A' }, { content: 'B' }, { content: 'C' }] }),
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'Post', ['id']);
            expect(column(physical, 'Post', 'id').autoIncrement).toBe(true);
        },
    },
    {
        name: 'removing autoincrement from an existing id keeps its rows',
        source: `${ID_SRC}removing_autoincrement_from_an_existing_field_works`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model Post {
                id        Int      @id @default(autoincrement())
                ${POST_FIELDS}
            }`,
            `model Post {
                id        Int      @id
                ${POST_FIELDS}
            }`,
        ],
        seed: { rows: { Post: [{ content: 'A' }, { content: 'B' }, { content: 'C' }] } },
        rows: { Post: [{ content: 'A' }, { content: 'B' }, { content: 'C' }] },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'Post', ['id']);
            expect(column(physical, 'Post', 'id').autoIncrement).toBe(false);
        },
    },
    {
        name: 'flipping autoincrement on and off',
        source: `${ID_SRC}flipping_autoincrement_on_and_off_works`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model Post {
                id        Int      @id @default(autoincrement())
                updatedAt DateTime
            }`,
            `model Post {
                id    Int    @id
                title String @default("")
            }`,
            `model Post {
                id        Int      @id @default(autoincrement())
                updatedAt DateTime
            }`,
            `model Post {
                id    Int    @id
                title String @default("")
            }`,
            `model Post {
                id        Int      @id @default(autoincrement())
                updatedAt DateTime
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expect(column(physical, 'Post', 'id').autoIncrement).toBe(true);
        },
    },
    {
        name: 'autoincrement -> literal default',
        source: `${ID_SRC}making_an_autoincrement_default_an_expression_then_autoincrement_again_works`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model Post {
                id    Int    @id @default(autoincrement())
                title String @default("")
            }`,
            `model Post {
                id    Int    @id @default(3)
                title String @default("")
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            const id = column(physical, 'Post', 'id');
            expect(id.autoIncrement).toBe(false);
            expect(id.default).toMatch(/^'?3'?$/);
        },
    },
    {
        name: 'autoincrement -> literal default -> autoincrement',
        source: `${ID_SRC}making_an_autoincrement_default_an_expression_then_autoincrement_again_works`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model Post {
                id    Int    @id @default(autoincrement())
                title String @default("")
            }`,
            `model Post {
                id    Int    @id @default(3)
                title String @default("")
            }`,
            `model Post {
                id    Int    @id @default(autoincrement())
                title String @default("")
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expect(column(physical, 'Post', 'id').autoIncrement).toBe(true);
        },
    },
    {
        // upstream pushes with --force and checks Prisma's PK-change and dropped-column warnings
        name: 'a compound unique becomes the primary key',
        source: `${ID_SRC}migrating_a_unique_constraint_to_a_primary_key_works`,
        steps: [
            `model model1 {
                id String @id @default(cuid())
                a  String
                b  String
                c  String
                @@unique([a, b, c])
            }`,
            `model model1 {
                a String
                b String
                c String
                @@id([a, b, c])
            }`,
        ],
        seed: { rows: { model1: [{ id: 'the-id', a: 'the-a', b: 'the-b', c: 'the-c' }] } },
        rows: { model1: [{ a: 'the-a', b: 'the-b', c: 'the-c' }] },
        expect: 'warns-data-loss',
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'model1', ['a', 'b', 'c']);
            expectNoColumn(physical, 'model1', 'id');
        },
    },

    // #endregion

    // #region basics (basic.rs)

    {
        name: 'an Int id with autoincrement',
        source: `${BASIC_SRC}adding_an_id_field_of_type_int_with_autoincrement_works`,
        steps: [
            `model Test {
                myId Int    @id @default(autoincrement())
                text String
            }`,
        ],
        assert: async ({ physical, provider, raw }) => {
            expect(column(physical, 'Test', 'myId').autoIncrement).toBe(true);
            if (provider === 'postgresql') {
                const [row] = await raw<{ seq: string }>(`SELECT pg_get_serial_sequence('"Test"', 'myId') AS seq`);
                expect(row?.seq).toBe('public."Test_myId_seq"');
            }
        },
    },
    {
        name: 'adding several optional fields to an existing model',
        source: `${BASIC_SRC}adding_multiple_optional_fields_to_an_existing_model_works`,
        steps: [
            `model Cat {
                id Int @id
            }`,
            `model Cat {
                id   Int     @id
                name String?
                age  Int?
            }`,
        ],
        assert: ({ physical }) => {
            expectNullable(physical, 'Cat', 'name', true);
            expectNullable(physical, 'Cat', 'age', true);
        },
    },
    {
        name: 'removing a model with a BigInt autoincrement id and a relation',
        source: `${BASIC_SRC}a_model_can_be_removed`,
        steps: [
            `model User {
                id   BigInt  @id @default(autoincrement())
                name String?
                Post Post[]
            }
            model Post {
                id     String @id
                title  String
                User   User   @relation(fields: [userId], references: [id])
                userId BigInt
            }`,
            `model User {
                id   BigInt  @id @default(autoincrement())
                name String?
            }`,
        ],
        assert: ({ physical }) => {
            expect(physical.tables['Post']).toBeUndefined();
        },
    },
    {
        name: 'every scalar type as a required column',
        source: `${BASIC_SRC}adding_a_scalar_field_must_work`,
        steps: [
            `model Test {
                id       String   @id @default(cuid())
                int      Int
                bigInt   BigInt
                float    Float
                boolean  Boolean
                string   String
                dateTime DateTime
                decimal  Decimal
                bytes    Bytes
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, 'Test').columns)).toHaveLength(9);
            const families = {
                int: 'int',
                bigInt: 'bigint',
                float: 'float',
                boolean: 'boolean',
                string: 'string',
                dateTime: 'datetime',
                decimal: 'decimal',
                bytes: 'bytes',
            } as const;
            for (const [name, family] of Object.entries(families)) {
                expectNullable(physical, 'Test', name, false);
                expectColumnFamily(physical, 'Test', name, family);
            }
        },
    },
    {
        name: 'an optional field has no default',
        source: `${BASIC_SRC}adding_an_optional_field_must_work`,
        steps: [
            `model Test {
                id    String  @id @default(cuid())
                field String?
            }`,
        ],
        assert: ({ physical }) => {
            expectNullable(physical, 'Test', 'field', true);
            expect(column(physical, 'Test', 'field').default).toBeNull();
        },
    },
    {
        name: 'an optional MySQL TIMESTAMP field has no default',
        source: `${BASIC_SRC}adding_an_optional_datetime_field_must_work`,
        providers: ['mysql'],
        steps: [
            `model Test {
                id    String    @id @default(cuid())
                field DateTime? @db.Timestamp
            }`,
        ],
        assert: ({ physical }) => {
            expectNullable(physical, 'Test', 'field', true);
            expect(column(physical, 'Test', 'field').default).toBeNull();
        },
    },
    {
        name: 'an id with a special name',
        source: `${BASIC_SRC}adding_an_id_field_with_a_special_name_must_work`,
        steps: [
            `model Test {
                specialName String @id @default(cuid())
            }`,
        ],
        assert: ({ physical }) => {
            column(physical, 'Test', 'specialName');
        },
    },
    {
        // SQLite's INTEGER PRIMARY KEY always autoincrements, and Prisma always emits AUTOINCREMENT
        name: 'an Int id without autoincrement',
        source: `${BASIC_SRC}adding_an_id_field_of_type_int_must_work (+ _for_sqlite)`,
        steps: [
            `model Test {
                myId Int    @id
                text String
            }`,
        ],
        assert: ({ physical, provider }) => {
            expect(column(physical, 'Test', 'myId').autoIncrement).toBe(provider === 'sqlite');
        },
    },
    {
        name: 'removing a scalar field',
        source: `${BASIC_SRC}removing_a_scalar_field_must_work`,
        steps: [
            `model Test {
                id    String @id @default(cuid())
                field String
            }`,
            `model Test {
                id String @id @default(cuid())
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, 'Test').columns)).toEqual(['id']);
        },
    },
    {
        name: 'changing the type of a scalar field',
        source: `${BASIC_SRC}update_type_of_scalar_field_must_work`,
        steps: [
            `model Test {
                id    String @id @default(cuid())
                field String
            }`,
            `model Test {
                id    String @id @default(cuid())
                field Int
            }`,
        ],
        knownGap: [
            PUSH_ALTER_GAP,
            {
                reason: 'pg type change emits ALTER COLUMN TYPE without USING',
                providers: ['postgresql'],
                flows: ['dev', 'deploy'],
            },
        ],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'Test', 'field', 'int');
        },
    },
    {
        name: 'changing the mapped column name of a field',
        source: `${BASIC_SRC}updating_db_name_of_a_scalar_field_must_work`,
        steps: [
            `model A {
                id    String @id @default(cuid())
                field String @map("name1")
            }`,
            `model A {
                id    String @id @default(cuid())
                field String @map("name2")
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, 'A').columns).sort()).toEqual(['id', 'name2']);
        },
    },
    {
        name: 'reordering models and renaming relations at the same time',
        source: `${BASIC_SRC}reordering_and_altering_models_at_the_same_time_works`,
        steps: [
            `model A {
                id   Int @id
                name Int @unique
                c    C   @relation(name: "atoc", fields: [name], references: [name], onUpdate: NoAction)
                cs   C[] @relation(name: "ctoa")
            }
            model B {
                id   Int @id
                name Int @unique
                c    C   @relation(name: "btoc", fields: [name], references: [name], onUpdate: NoAction)
            }
            model C {
                id   Int @id
                name Int @unique
                a    A   @relation(name: "ctoa", fields: [name], references: [name], onUpdate: NoAction)
                as   A[] @relation(name: "atoc")
                bs   B[] @relation(name: "btoc")
            }`,
            `model C {
                id   Int @id
                a    A   @relation(name: "ctoa2", fields: [name], references: [name], onUpdate: NoAction)
                name Int @unique
                bs   B[] @relation(name: "btoc2")
                as   A[] @relation(name: "atoc2")
            }
            model A {
                id   Int @id
                name Int @unique
                c    C   @relation(name: "atoc2", fields: [name], references: [name], onUpdate: NoAction)
                cs   C[] @relation(name: "ctoa2")
            }
            model B {
                c    C   @relation(name: "btoc2", fields: [name], references: [name], onUpdate: NoAction)
                name Int @unique
                id   Int @id
            }`,
        ],
        assert: ({ changes }) => {
            // relation names are logical: nothing physical changes
            expect(changes).toEqual([]);
        },
    },
    {
        name: 'a now() default is not migrated again',
        source: `${BASIC_SRC}created_at_does_not_get_arbitrarily_migrated`,
        steps: [
            `model Fruit {
                id        Int      @id @default(autoincrement())
                name      String
                createdAt DateTime @default(now())
            }`,
        ],
        seed: { rows: { Fruit: [{ name: 'banana' }] } },
        rows: { Fruit: [{ name: 'banana' }] },
        assert: ({ physical }) => {
            expect(column(physical, 'Fruit', 'createdAt').default).toMatch(/current_timestamp|now\(\)/i);
        },
    },
    {
        name: 'a compound primary key',
        source: `${BASIC_SRC}basic_compound_primary_keys_must_work`,
        steps: [
            `model User {
                firstName String
                lastName  String
                @@id([lastName, firstName])
            }`,
        ],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'User', ['lastName', 'firstName']);
        },
    },
    {
        name: 'a compound primary key on mapped columns',
        source: `${BASIC_SRC}compound_primary_keys_on_mapped_columns_must_work`,
        steps: [
            `model User {
                firstName String @map("first_name")
                lastName  String @map("family_name")
                @@id([firstName, lastName])
            }`,
        ],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'User', ['first_name', 'family_name']);
        },
    },
    {
        name: 'adding a primary key to a model identified by a unique field',
        source: `${BASIC_SRC}adding_a_primary_key_must_work`,
        providers: ['postgresql'],
        steps: [
            `model Test {
                myId  Int
                other Int @unique
            }`,
            `model Test {
                myId  Int @id
                other Int @unique
            }`,
        ],
        knownGap: [
            PUSH_PK_GAP,
            {
                reason: 'adding a primary key entirely is unsupported on pg/mysql (TODO.md §1)',
                flows: ['dev', 'deploy'],
            },
        ],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'Test', ['myId'], 'Test_pkey');
            expectIndex(physical, 'Test', ['other'], { unique: true });
        },
    },

    // #endregion
];

describeCases('ported: ids, keys and basic changes', CASES);
