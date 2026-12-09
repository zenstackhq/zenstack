import { expect } from 'vitest';
import { describeCases, type MigrationCase } from '../support/case-runner';
import {
    column,
    enumValues,
    expectForeignKey,
    expectForeignKeyCount,
    expectIndex,
    expectIndexCount,
    expectNullable,
    PUSH_ALTER_GAP,
} from '../support/assertions';

/**
 * Provider-specific behaviour, ported from Prisma's schema-engine suite (`prisma/prisma-engines`
 * @ d1b3f37, `schema-engine/sql-migration-tests/tests/migrations/{sqlite,mysql,postgres}.rs`,
 * Apache-2.0). Each case names its upstream test in `source`. Cases about Prisma's own SQL
 * rendering, error formatting, PostGIS, views, `CREATE INDEX CONCURRENTLY` and CockroachDB are
 * not ported.
 */

const S = 'prisma-engines:migrations/sqlite.rs#';
const M = 'prisma-engines:migrations/mysql.rs#';
const PG = 'prisma-engines:migrations/postgres.rs#';

const MYSQL_NATIVE_TYPES: [field: string, type: string, native: string, expected: string][] = [
    ['int', 'Int', 'Int', 'int'],
    ['smallint', 'Int', 'SmallInt', 'smallint'],
    // upstream also maps `Boolean @db.TinyInt` and `Boolean @db.Bit(1)`; ZModel allows neither
    ['tinyintInt', 'Int', 'TinyInt', 'tinyint'],
    ['mediumint', 'Int', 'MediumInt', 'mediumint'],
    ['bigint', 'BigInt', 'BigInt', 'bigint'],
    ['decimal', 'Decimal', 'Decimal(5, 3)', 'decimal(5,3)'],
    ['float', 'Float', 'Float', 'float'],
    ['double', 'Float', 'Double', 'double'],
    ['bits', 'Bytes', 'Bit(10)', 'bit(10)'],
    ['chars', 'String', 'Char(10)', 'char(10)'],
    ['varchars', 'String', 'VarChar(500)', 'varchar(500)'],
    ['binary', 'Bytes', 'Binary(230)', 'binary(230)'],
    ['varbinary', 'Bytes', 'VarBinary(150)', 'varbinary(150)'],
    ['tinyBlob', 'Bytes', 'TinyBlob', 'tinyblob'],
    ['blob', 'Bytes', 'Blob', 'blob'],
    ['mediumBlob', 'Bytes', 'MediumBlob', 'mediumblob'],
    ['longBlob', 'Bytes', 'LongBlob', 'longblob'],
    ['tinytext', 'String', 'TinyText', 'tinytext'],
    ['text', 'String', 'Text', 'text'],
    ['mediumText', 'String', 'MediumText', 'mediumtext'],
    ['longText', 'String', 'LongText', 'longtext'],
    ['date', 'DateTime', 'Date', 'date'],
    ['timeWithPrecision', 'DateTime', 'Time(3)', 'time(3)'],
    ['dateTimeWithPrecision', 'DateTime', 'DateTime(3)', 'datetime(3)'],
    ['timestampWithPrecision', 'DateTime @default(now())', 'Timestamp(3)', 'timestamp(3)'],
    ['year', 'Int', 'Year', 'year'],
];

const PG_NATIVE_TYPES: [field: string, type: string, native: string, expected: string][] = [
    ['smallint', 'Int', 'SmallInt', 'int2'],
    ['int', 'Int', 'Integer', 'int4'],
    ['bigint', 'BigInt', 'BigInt', 'int8'],
    ['decimal', 'Decimal', 'Decimal(4, 2)', 'numeric'],
    ['decimaldefault', 'Decimal', 'Decimal', 'numeric'],
    ['real', 'Float', 'Real', 'float4'],
    ['doublePrecision', 'Float', 'DoublePrecision', 'float8'],
    ['varChar', 'String', 'VarChar(200)', 'varchar'],
    ['char', 'String', 'Char(200)', 'bpchar'],
    ['text', 'String', 'Text', 'text'],
    ['bytea', 'Bytes', 'ByteA', 'bytea'],
    ['ts', 'DateTime', 'Timestamp(0)', 'timestamp'],
    ['tsdefault', 'DateTime', 'Timestamp', 'timestamp'],
    ['tstz', 'DateTime', 'Timestamptz', 'timestamptz'],
    ['date', 'DateTime', 'Date', 'date'],
    ['time', 'DateTime', 'Time(2)', 'time'],
    ['timedefault', 'DateTime', 'Time', 'time'],
    ['timetz', 'DateTime', 'Timetz(2)', 'timetz'],
    ['timetzdefault', 'DateTime', 'Timetz', 'timetz'],
    ['bool', 'Boolean', 'Boolean', 'bool'],
    ['bit', 'String', 'Bit(1)', 'bit'],
    ['varbit', 'String', 'VarBit(1)', 'varbit'],
    ['uuid', 'String', 'Uuid', 'uuid'],
    ['xml', 'String', 'Xml', 'xml'],
    ['json', 'Json', 'Json', 'json'],
    ['jsonb', 'Json', 'JsonB', 'jsonb'],
    ['money', 'Decimal', 'Money', 'money'],
    ['inet', 'String', 'Inet', 'inet'],
    ['oid', 'Int', 'Oid', 'oid'],
];

const nativeTypesModel = (types: typeof PG_NATIVE_TYPES) =>
    `model A {
        id Int @id
        ${types.map(([field, type, native]) => `${field} ${type} @db.${native}`).join('\n        ')}
    }`;

// Adapted from upstream: ZModel rejects DateTime[] list defaults (the field is left out) and
// takes Decimal[] defaults as numbers rather than strings.
const SCALAR_LIST_DEFAULTS = `enum Color {
    RED
    GREEN
    BLUE
}
model Model {
    id           Int        @id
    int_empty    Int[]      @default([])
    int          Int[]      @default([0, 1, 1, 2, 3, 5, 8, 13, 21])
    float        Float[]    @default([3.20, 4.20, 3.14, 0, 9.9999999, 1000.7])
    string       String[]   @default(["Arrabbiata", "Carbonara", "Al Ragù"])
    boolean      Boolean[]  @default([false, true, true, true])
    colors       Color[]    @default([GREEN, BLUE])
    colors_empty Color[]    @default([])
    bytes        Bytes[]    @default(["aGVsbG8gd29ybGQ="])
    json         Json[]     @default(["{ \\"a\\": [\\"b\\"] }", "3"])
    decimal      Decimal[]  @default([121.10299000124800000001, 0.4, 1.1, -68.0])
}`;

const SCALAR_LIST_DEFAULTS_2 = `enum Color {
    RED
    GREEN
    BLUE
}
model Model {
    id           Int        @id
    int_empty    Int[]      @default([])
    int          Int[]      @default([0, 1, 1, 2, 3, 5, 8, 13, 22])
    float        Float[]    @default([3.20, 4.20, 9.9999999, 1000.7])
    string       String[]   @default(["Arrabbiata", "Quattro Formaggi", "Al Ragù"])
    boolean      Boolean[]  @default([true, true, true, true])
    colors       Color[]    @default([BLUE, GREEN])
    colors_empty Color[]    @default([])
    bytes        Bytes[]    @default(["aGVsbG8gd29ybGQ=", "aGVsbG8gd37ybGQ="])
    json         Json[]     @default(["{ \\"a\\": [\\"b\\"] }", "4"])
    decimal      Decimal[]  @default([0.4, 1.1, -68.0])
}`;

const TRANSACTION_WITH_UNIQUE = `model User {
    id           Int           @id
    transactions Transaction[]
}
model Account {
    userId       Int
    id           Int
    transactions Transaction[]
    @@id([userId, id])
}
model Transaction {
    id        Int     @id
    userId    Int
    accountId Int
    user      User    @relation(fields: [userId], references: [id])
    account   Account @relation(fields: [userId, accountId], references: [userId, id])
    @@unique([userId, accountId])
}`;

const CASES: MigrationCase[] = [
    // #region sqlite.rs

    {
        name: 'SQLite recreates a unique index when it rebuilds the table',
        source: `${S}sqlite_must_recreate_indexes`,
        providers: ['sqlite'],
        steps: [
            `model A {
                id    Int    @id
                field String @unique
            }`,
            `model A {
                id    Int    @id
                field String @unique
                other String
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'A', ['field'], { unique: true }),
    },
    {
        name: 'SQLite recreates a multi-field unique index when it rebuilds the table',
        source: `${S}sqlite_must_recreate_multi_field_indexes`,
        providers: ['sqlite'],
        steps: [
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, secondField])
            }`,
            `model A {
                id          Int    @id
                field       String
                secondField Int
                other       String
                @@unique([field, secondField])
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'A', ['field', 'secondField'], { unique: true }),
    },
    {
        name: 'an Int id without autoincrement is idempotent on SQLite',
        source: `${S}creating_a_model_with_a_non_autoincrement_id_column_is_idempotent`,
        providers: ['sqlite'],
        steps: [
            `model Cat {
                id Int @id
            }`,
        ],
    },
    {
        name: 'a hand-written nullable INTEGER primary key counts as required',
        source: `${S}treat_nullable_integer_primary_key_as_required`,
        providers: ['sqlite'],
        flows: ['push'],
        setupSql: ['CREATE TABLE "a" ("id" INTEGER NULL, PRIMARY KEY("id"))'],
        steps: [
            `model a {
                id Int @id @default(autoincrement())
            }`,
        ],
        // the runner's converge check compares with a fresh build, which this hand-written
        // table (no AUTOINCREMENT keyword) is not meant to match
        skipInvariants: ['converges'],
        assert: ({ changes }) => expect(changes).toEqual([]),
    },
    {
        name: 'a BigInt default',
        source: `${S}bigint_defaults_work (+ mysql.rs, postgres.rs)`,
        steps: [
            `model foo {
                id  String @id
                bar BigInt @default(0)
            }`,
        ],
        seed: { afterStep: 0, rows: { foo: [{ id: 'a' }] } },
        rows: (p) => ({ foo: [{ id: 'a', bar: p === 'sqlite' ? 0 : p === 'postgresql' ? '0' : 0 }] }),
    },
    {
        name: 'a string default with escaped unicode',
        source: `${S}default_string_with_escaped_unicode`,
        providers: ['sqlite'],
        steps: [
            `model test {
                name String @id @default("\\uFA44\\ufa44")
            }`,
        ],
        assert: ({ physical }) => expect(column(physical, 'test', 'name').default).toBe("'梅梅'"),
    },
    {
        name: 'adding a unique over duplicate values fails at apply time',
        source: `${S}unique_constraint_errors_in_migrations`,
        steps: [
            `model Fruit {
                id   Int    @id @default(autoincrement())
                name String
            }`,
            `model Fruit {
                id   Int    @id @default(autoincrement())
                name String @unique
            }`,
        ],
        seed: { rows: { Fruit: [{ name: 'banana' }, { name: 'apple' }, { name: 'banana' }] } },
        expect: 'fails-at-apply',
        errorMatches: /unique|duplicate/i,
    },

    // #endregion

    // #region mysql.rs

    {
        name: 'a foreign key index is not created twice on MySQL',
        source: `${M}indexes_on_foreign_key_fields_are_not_created_twice`,
        providers: ['mysql'],
        steps: [
            `model Human {
                id      String @id
                catname String
                cat_rel Cat    @relation(fields: [catname], references: [name])
            }
            model Cat {
                id     String  @id
                name   String  @unique
                humans Human[]
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Human', 1);
            expectForeignKey(physical, 'Human', ['catname'], { table: 'Cat', columns: ['name'] });
            expectIndexCount(physical, 'Human', 1);
            expectIndex(physical, 'Human', ['catname'], { unique: false });
        },
    },
    {
        name: 'one enum used by two tables is idempotent on MySQL',
        source: `${M}enum_creation_is_idempotent`,
        providers: ['mysql'],
        steps: [
            `model Cat {
                id   String @id
                mood Mood
            }
            model Human {
                id   String @id
                mood Mood
            }
            enum Mood {
                HAPPY
                HUNGRY
            }`,
        ],
    },
    {
        name: 'an enum column on a mapped table and column',
        source: `${M}enums_work_when_table_name_is_remapped`,
        providers: ['mysql'],
        steps: [
            `model User {
                id     String     @id @default(uuid())
                status UserStatus @map("currentStatus___")
                @@map("users")
            }
            enum UserStatus {
                CONFIRMED
                CANCELED
                BLOCKED
            }`,
        ],
        assert: ({ physical, provider }) =>
            expect(enumValues(physical, provider, 'users', 'currentStatus___')).toEqual([
                'CONFIRMED',
                'CANCELED',
                'BLOCKED',
            ]),
    },
    {
        name: 'swapping the optionality of two enum columns',
        source: `${M}arity_of_enum_columns_can_be_changed`,
        providers: ['mysql'],
        steps: [
            `enum Color {
                RED
                GREEN
                BLUE
            }
            model A {
                id             Int    @id
                primaryColor   Color
                secondaryColor Color?
            }`,
            `enum Color {
                RED
                GREEN
                BLUE
            }
            model A {
                id             Int    @id
                primaryColor   Color?
                secondaryColor Color
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectNullable(physical, 'A', 'primaryColor', true);
            expectNullable(physical, 'A', 'secondaryColor', false);
        },
    },
    {
        name: 'replacing every enum value keeps column optionality',
        source: `${M}arity_is_preserved_by_alter_enum`,
        providers: ['mysql'],
        steps: [
            `enum Color {
                RED
                GREEN
                BLUE
            }
            model A {
                id             Int    @id
                primaryColor   Color
                secondaryColor Color?
            }`,
            `enum Color {
                ROT
                GRUEN
                BLAU
            }
            model A {
                id             Int    @id
                primaryColor   Color
                secondaryColor Color?
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical, provider }) => {
            expectNullable(physical, 'A', 'primaryColor', false);
            expectNullable(physical, 'A', 'secondaryColor', true);
            expect(enumValues(physical, provider, 'A', 'primaryColor')).toEqual(['ROT', 'GRUEN', 'BLAU']);
        },
    },
    {
        name: 'MySQL native types',
        source: `${M}native_type_columns_can_be_created`,
        providers: ['mysql'],
        steps: [nativeTypesModel(MYSQL_NATIVE_TYPES)],
        assert: ({ physical }) => {
            for (const [field, , , expected] of MYSQL_NATIVE_TYPES) {
                expect(column(physical, 'A', field).type, field).toBe(expected);
            }
        },
    },
    {
        name: 'a now() default follows the DATETIME precision',
        source: `${M}default_current_timestamp_precision_follows_column_precision (+ _when_unspecified)`,
        providers: ['mysql'],
        steps: [
            // MySQL caps fractional seconds at 6 (upstream's DateTime(7) only renders SQL)
            `model A {
                id         Int      @id
                createdAt  DateTime @db.DateTime(6) @default(now())
                createdAt2 DateTime @db.DateTime() @default(now())
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'A', 'createdAt').default).toBe('CURRENT_TIMESTAMP(6)');
            expect(column(physical, 'A', 'createdAt2').default).toBe('CURRENT_TIMESTAMP');
        },
    },
    {
        name: 'dropping an implicit many-to-many relation on MySQL',
        source: `${M}dropping_m2m_relation_from_datamodel_works`,
        providers: ['mysql'],
        steps: [
            `model Puppy {
                name       String @id
                motherId   String
                mother     Dog    @relation(fields: [motherId], references: [name])
                dogFriends Dog[]  @relation("puppyFriendships")
            }
            model Dog {
                name         String  @id
                puppies      Puppy[]
                puppyFriends Puppy[] @relation("puppyFriendships")
            }`,
            `model Puppy {
                name     String @id
                motherId String
                mother   Dog    @relation(fields: [motherId], references: [name])
            }
            model Dog {
                name    String  @id
                puppies Puppy[]
            }`,
        ],
        assert: ({ physical }) => expect(physical.tables['_puppyFriendships']).toBeUndefined(),
    },
    {
        name: 'renaming every constraint through map on MySQL (RENAME INDEX)',
        source: `${M}alter_constraint_name`,
        providers: ['mysql'],
        steps: [
            `model A {
                id   Int    @id
                name String @unique
                a    String
                b    String
                B    B[]    @relation("AtoB")
                @@unique([a, b])
                @@index([a])
            }
            model B {
                a   String
                b   String
                aId Int
                A   A      @relation("AtoB", fields: [aId], references: [id])
                @@index([a, b])
                @@id([a, b])
            }`,
            `model A {
                id   Int    @id
                name String @unique(map: "CustomUnique")
                a    String
                b    String
                B    B[]    @relation("AtoB")
                @@unique([a, b], name: "compound", map: "CustomCompoundUnique")
                @@index([a], map: "CustomIndex")
            }
            model B {
                a   String
                b   String
                aId Int
                A   A      @relation("AtoB", map: "CustomFK", fields: [aId], references: [id])
                @@index([a, b], map: "AnotherCustomIndex")
                @@id([a, b])
            }`,
        ],
        assert: ({ physical }) => {
            expectIndex(physical, 'A', ['name'], { name: 'CustomUnique' });
            expectIndex(physical, 'A', ['a', 'b'], { name: 'CustomCompoundUnique' });
            expectIndex(physical, 'A', ['a'], { name: 'CustomIndex' });
            expectIndex(physical, 'B', ['a', 'b'], { name: 'AnotherCustomIndex' });
            expectForeignKey(physical, 'B', ['aId'], { table: 'A', name: 'CustomFK' });
        },
    },
    {
        // dropping the unique: MySQL puts a plain index back for the foreign key that used it
        name: 'foreign keys covered by a dropped unique are recreated',
        source: `${M}foreign_keys_covered_by_deleted_index_are_recreated`,
        providers: ['mysql'],
        steps: [TRANSACTION_WITH_UNIQUE, TRANSACTION_WITH_UNIQUE.replace('    @@unique([userId, accountId])\n', '')],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Transaction', 2);
            expectForeignKey(physical, 'Transaction', ['userId'], { table: 'User', columns: ['id'] });
            expectForeignKey(physical, 'Transaction', ['userId', 'accountId'], {
                table: 'Account',
                columns: ['userId', 'id'],
            });
            expectIndexCount(physical, 'Transaction', 1);
            expectIndex(physical, 'Transaction', ['userId', 'accountId'], { unique: false });
        },
    },
    {
        name: 'foreign keys covered by a dropped unique are dropped with it',
        source: `${M}foreign_keys_covered_by_deleted_index_are_also_deleted`,
        providers: ['mysql'],
        steps: [
            TRANSACTION_WITH_UNIQUE,
            `model User {
                id Int @id
            }
            model Account {
                userId Int
                id     Int
                @@id([userId, id])
            }
            model Transaction {
                id        Int @id
                userId    Int
                accountId Int
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Transaction', 0);
            expectIndexCount(physical, 'Transaction', 0);
        },
    },

    // #endregion

    // #region postgres.rs

    {
        name: 'an enum is dropped on Postgres',
        source: `${PG}enums_can_be_dropped_on_postgres`,
        providers: ['postgresql'],
        steps: [
            `model Cat {
                id   Int     @id
                mood CatMood
            }
            enum CatMood {
                HAPPY
                HUNGRY
            }`,
            `model Cat {
                id Int @id
            }`,
        ],
        expect: 'warns-data-loss',
        assert: ({ physical }) => expect(physical.enums).toEqual({}),
    },
    {
        name: 'Postgres native types',
        source: `${PG}native_type_columns_can_be_created`,
        providers: ['postgresql'],
        steps: [nativeTypesModel(PG_NATIVE_TYPES)],
        assert: ({ physical }) => {
            for (const [field, , , expected] of PG_NATIVE_TYPES) {
                expect(column(physical, 'A', field).type.replace(/\(.*\)$/, ''), field).toBe(expected);
            }
        },
    },
    {
        name: 'hand-written uuid tables with named constraints are already in sync',
        source: `${PG}uuids_do_not_generate_drift_issue_5282`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"',
            'CREATE TABLE a (id uuid DEFAULT uuid_generate_v4() primary key)',
            'CREATE TABLE b (id uuid DEFAULT uuid_generate_v4() primary key, a_id uuid, CONSTRAINT aaa FOREIGN KEY (a_id) REFERENCES a(id) ON DELETE SET NULL ON UPDATE CASCADE)',
        ],
        steps: [
            `model a {
                id String @id(map: "a_pkey") @default(dbgenerated("uuid_generate_v4()")) @db.Uuid
                b  b[]
            }
            model b {
                id   String  @id(map: "b_pkey") @default(dbgenerated("uuid_generate_v4()")) @db.Uuid
                a_id String? @db.Uuid
                a    a?      @relation(fields: [a_id], references: [id], map: "aaa")
            }`,
        ],
        // a fresh build would need the extension too
        skipInvariants: ['converges'],
        assert: ({ changes }) => expect(changes).toEqual([]),
    },
    {
        // needs the citext extension (not bundled with PGlite)
        name: 'TEXT -> CITEXT -> TEXT keeps the rows',
        source: `${PG}citext_to_text_and_back_works`,
        providers: ['postgresql'],
        setupSql: ['CREATE EXTENSION IF NOT EXISTS citext'],
        steps: [
            `model User {
                id   Int    @id @default(autoincrement())
                name String @db.Text
            }`,
            `model User {
                id   Int    @id @default(autoincrement())
                name String @db.Citext
            }`,
            `model User {
                id   Int    @id @default(autoincrement())
                name String @db.Text
            }`,
        ],
        seed: { rows: { User: [{ name: 'myCat' }, { name: 'myDog' }, { name: 'yourDog' }] } },
        rows: { User: [{ name: 'myCat' }, { name: 'myDog' }, { name: 'yourDog' }] },
        knownGap: [PUSH_ALTER_GAP],
        skipInvariants: ['converges'],
    },
    {
        name: 'a hand-written foreign key name is renamed to the default',
        source: `${PG}foreign_key_renaming_to_default_works`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            'CREATE TABLE "food" (id BIGSERIAL PRIMARY KEY)',
            'CREATE TABLE "Dog" (id BIGSERIAL PRIMARY KEY, favourite_food_id BIGINT NOT NULL, CONSTRAINT "favouriteFood" FOREIGN KEY ("favourite_food_id") REFERENCES "food"("id") ON DELETE RESTRICT ON UPDATE CASCADE)',
        ],
        steps: [
            `model Dog {
                id                BigInt @id @default(autoincrement())
                favourite_food_id BigInt
                favouriteFood     food   @relation(fields: [favourite_food_id], references: [id], onDelete: Restrict, onUpdate: Cascade)
            }
            model food {
                id   BigInt @id @default(autoincrement())
                dogs Dog[]
            }`,
        ],
        assert: ({ physical }) =>
            expectForeignKey(physical, 'Dog', ['favourite_food_id'], {
                table: 'food',
                name: 'Dog_favourite_food_id_fkey',
            }),
    },
    {
        // the enum recreation runs in a transaction: a failure leaves type and rows untouched
        name: 'a failing enum value removal is not partially applied',
        source: `${PG}failing_enum_migrations_should_not_be_partially_applied`,
        providers: ['postgresql'],
        flows: ['dev', 'deploy'],
        steps: [
            `model Cat {
                id   String @id
                mood Mood
            }
            enum Mood {
                HAPPY
                HUNGRY
            }`,
            `model Cat {
                id   String @id
                mood Mood
            }
            enum Mood {
                HUNGRY
            }`,
        ],
        seed: {
            rows: {
                Cat: [
                    { id: 'felix', mood: 'HUNGRY' },
                    { id: 'mittens', mood: 'HAPPY' },
                ],
            },
        },
        expect: 'fails-at-apply',
    },
    {
        name: 'scalar list defaults',
        source: `${PG}scalar_list_defaults_work`,
        providers: ['postgresql'],
        steps: [SCALAR_LIST_DEFAULTS],
        seed: { afterStep: 0, rows: { Model: [{ id: 1 }] } },
        rows: {
            Model: [
                {
                    id: 1,
                    int_empty: [],
                    int: [0, 1, 1, 2, 3, 5, 8, 13, 21],
                    string: ['Arrabbiata', 'Carbonara', 'Al Ragù'],
                    boolean: [false, true, true, true],
                },
            ],
        },
    },
    {
        name: 'changing scalar list defaults',
        source: `${PG}scalar_list_default_diffing`,
        providers: ['postgresql'],
        steps: [SCALAR_LIST_DEFAULTS, SCALAR_LIST_DEFAULTS_2],
        seed: { afterStep: 1, rows: { Model: [{ id: 1 }] } },
        rows: {
            Model: [
                {
                    id: 1,
                    int: [0, 1, 1, 2, 3, 5, 8, 13, 22],
                    string: ['Arrabbiata', 'Quattro Formaggi', 'Al Ragù'],
                    boolean: [true, true, true, true],
                },
            ],
        },
        knownGap: [PUSH_ALTER_GAP],
    },
    {
        // https://github.com/prisma/prisma/issues/12095
        name: 'a JSON default with escaped quotes',
        source: `${PG}json_defaults_with_escaped_quotes_work`,
        providers: ['postgresql'],
        steps: [
            `model Foo {
                id  Int   @id
                bar Json? @default("{\\"message\\": \\"This message includes a quote: Here''s it!\\"}")
            }`,
        ],
        seed: { afterStep: 0, rows: { Foo: [{ id: 1 }] } },
        rows: { Foo: [{ id: 1, bar: { message: "This message includes a quote: Here''s it!" } }] },
    },
    {
        // https://github.com/prisma/prisma/issues/14799
        name: 'an empty dbgenerated() on a generated column is in sync',
        source: `${PG}dbgenerated_on_generated_columns_is_idempotent`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            `CREATE TABLE "table" ("id" TEXT NOT NULL, "hereBeDragons" TEXT NOT NULL GENERATED ALWAYS AS ('this row ID is: '::text || "id") STORED, CONSTRAINT "table_pkey" PRIMARY KEY ("id"))`,
        ],
        steps: [
            `model table {
                id            String @id
                hereBeDragons String @default(dbgenerated())
            }`,
        ],
        skipInvariants: ['converges'],
        assert: ({ changes }) => expect(changes).toEqual([]),
    },
    {
        // https://github.com/prisma/prisma/issues/15654
        name: 'an empty dbgenerated() on a generated Unsupported column is in sync',
        source: `${PG}dbgenerated_on_generated_unsupported_columns_is_idempotent`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            `CREATE TABLE "table" ("id" TEXT NOT NULL, "hereBeDragons" tsvector GENERATED ALWAYS AS (to_tsvector('english', id::text)) STORED, CONSTRAINT "table_pkey" PRIMARY KEY ("id"))`,
        ],
        steps: [
            `model table {
                id            String                 @id
                hereBeDragons Unsupported("tsvector")? @default(dbgenerated())
            }`,
        ],
        skipInvariants: ['converges'],
        assert: ({ changes }) => expect(changes).toEqual([]),
    },
    {
        name: 'dropping an index, then everything, on Postgres',
        source: `${PG}default_schema_not_included_when_dropping_items`,
        providers: ['postgresql'],
        steps: [
            `enum Color {
                RED
                GREEN
                BLUE
            }
            model Model {
                id      Int       @id
                name    String
                related Related[]
                @@index([id, name])
            }
            model Related {
                id      Int   @id
                modelId Int
                model   Model @relation(fields: [modelId], references: [id])
            }`,
            `enum Color {
                RED
                GREEN
                BLUE
            }
            model Model {
                id      Int       @id
                name    String
                related Related[]
            }
            model Related {
                id      Int   @id
                modelId Int
                model   Model @relation(fields: [modelId], references: [id])
            }`,
            `model Other {
                id Int @id
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(physical.tables)).toEqual(['Other']);
            expect(physical.enums).toEqual({});
        },
    },

    // #endregion
];

describeCases('ported: provider-specific behaviour', CASES);
