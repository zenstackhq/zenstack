import { expect } from 'vitest';
import { describeCases, type MigrationCase } from '../support/case-runner';
import { column, expectColumnFamily, expectNullable, PUSH_ALTER_GAP, table } from '../support/assertions';

/**
 * Column defaults and type changes, ported from Prisma's schema-engine suite
 * (`prisma/prisma-engines` @ d1b3f37, `schema-engine/sql-migration-tests/tests/migrations/
 * {defaults,types}.rs`, Apache-2.0). Each case names its upstream test in `source`.
 *
 * Where upstream compares the stored default text, the port prefers inserting a row that omits
 * the column and reading the value back (a seed after the last step plus `rows`), which checks
 * the same thing without depending on how each database prints defaults.
 */

const D = 'prisma-engines:migrations/defaults.rs#';
const T = 'prisma-engines:migrations/types.rs#';

/** pg refuses some casts in `ALTER COLUMN … TYPE` without an explicit `USING` (TODO.md §3). */
const PG_USING_GAP = {
    reason: 'pg type change emits ALTER COLUMN TYPE without USING',
    providers: ['postgresql' as const],
    flows: ['dev' as const, 'deploy' as const],
};

const typeChange = (
    name: string,
    source: string,
    from: string,
    to: string,
    family: Parameters<typeof expectColumnFamily>[3],
    opts?: Partial<MigrationCase>,
): MigrationCase => ({
    name,
    source,
    steps: [
        `model Cat {
            id  String @id
            col ${from}
        }`,
        `model Cat {
            id  String @id
            col ${to}
        }`,
    ],
    knownGap: [PUSH_ALTER_GAP],
    assert: ({ physical }) => expectColumnFamily(physical, 'Cat', 'col', family),
    ...opts,
});

const CASES: MigrationCase[] = [
    // #region defaults.rs

    {
        name: 'a DateTime literal default',
        source: `${D}datetime_defaults_work`,
        steps: [
            `model Cat {
                id       Int      @id
                birthday DateTime @default("2018-01-27T08:00:00Z")
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'Cat', 'birthday').default).toMatch(/2018-01-27[ T]08:00:00/);
        },
    },
    {
        // https://github.com/prisma/prisma/issues/10715
        name: 'a dbgenerated default on a BINARY(16) id',
        source: `${D}binary_dbgenerated_defaults_should_work`,
        providers: ['mysql'],
        steps: [
            `model A {
                id Bytes @id @default(dbgenerated("(uuid_to_bin(uuid()))")) @db.Binary(16)
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'A', 'id').default).toMatch(/uuid_to_bin\(uuid\(\)\)/i);
        },
    },
    {
        name: 'dbgenerated date and time literals on MySQL',
        source: `${D}datetime_dbgenerated_defaults`,
        providers: ['mysql'],
        steps: [
            `model A {
                id Int       @id @default(autoincrement())
                d1 DateTime? @default(dbgenerated("'2020-01-01'")) @db.Date
                d2 DateTime? @default(dbgenerated("'2038-01-19 03:14:08'")) @db.DateTime(0)
                d3 DateTime? @default(dbgenerated("'16:20:00'")) @db.Time(0)
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'A', 'd1').default).toMatch(/2020-01-01/);
            expect(column(physical, 'A', 'd2').default).toMatch(/2038-01-19 03:14:08/);
            expect(column(physical, 'A', 'd3').default).toMatch(/16:20:00/);
        },
    },
    {
        name: 'a function expression as a dbgenerated default on MySQL',
        source: `${D}function_expressions_as_dbgenerated_work`,
        providers: ['mysql'],
        steps: [
            `model Cat {
                id String @id @default(dbgenerated("(LEFT(UUID(), 8))"))
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'Cat', 'id').default?.toLowerCase().replace(/\s/g, '')).toMatch(
                /left\(uuid\(\),8\)/,
            );
        },
    },
    {
        name: 'a dbgenerated default with a type cast on Postgres',
        source: `${D}default_dbgenerated_with_type_definitions_should_work`,
        providers: ['postgresql'],
        steps: [
            `model A {
                id String @id @default(dbgenerated("(now())::TEXT"))
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'A', 'id').default).toBe('(now())::text');
        },
    },
    {
        name: 'a dbgenerated now() default on Postgres',
        source: `${D}default_dbgenerated_should_work`,
        providers: ['postgresql'],
        steps: [
            `model A {
                id String @id @default(dbgenerated("(now())"))
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'A', 'id').default).toBe('now()');
        },
    },
    {
        name: 'a literal default on a uuid column',
        source: `${D}uuid_default`,
        providers: ['postgresql'],
        steps: [
            `model A {
                id   String @id @db.Uuid
                uuid String @db.Uuid @default("00000000-0000-0000-0016-000000000004")
            }`,
        ],
        assert: ({ physical }) => {
            expect(column(physical, 'A', 'uuid').default).toBe("'00000000-0000-0000-0016-000000000004'::uuid");
        },
    },
    {
        name: 'dropping a default and making the column optional',
        source: `${D}a_default_can_be_dropped`,
        steps: [
            `model User {
                id   BigInt @id @default(autoincrement())
                name String @default("Musti")
            }`,
            `model User {
                id   BigInt  @id @default(autoincrement())
                name String?
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectNullable(physical, 'User', 'name', true);
            expect(column(physical, 'User', 'name').default).toBeNull();
        },
    },
    {
        // argument-less dbgenerated() means "the database has a default Prisma doesn't know";
        // the engine treats it as no default, and re-running must not churn
        name: 'empty dbgenerated() defaults are idempotent',
        source: `${D}schemas_with_dbgenerated_work`,
        steps: [
            `model User {
                age       Int?
                createdAt DateTime @default(dbgenerated())
                email     String?
                firstName String   @default("")
                id        BigInt   @id @default(autoincrement())
                lastName  String   @default("")
                password  String?
                updatedAt DateTime @default(dbgenerated())
            }`,
        ],
    },
    {
        // https://github.com/prisma/prisma/issues/16340
        name: 'an empty dbgenerated() default on a TIME column is idempotent',
        source: `${D}schemas_with_empty_dbgenerated_work_together_with_time_native_type`,
        providers: ['mysql'],
        steps: [
            `model Class {
                id   Int      @id
                when DateTime @default(dbgenerated()) @db.Time
            }`,
        ],
    },
    {
        // `@@ignore` models still get their table, like in Prisma
        name: 'dbgenerated expressions on an ignored model',
        source: `${D}schemas_with_dbgenerated_expressions_work`,
        providers: ['mysql'],
        steps: [
            `model User {
                int_col         Int      @default(dbgenerated("(ABS(8) + ABS(8))"))
                bigint_col      BigInt   @default(dbgenerated("(ABS(8))"))
                float_col       Float    @default(dbgenerated("(ABS(8))"))
                decimal_col     Decimal  @default(dbgenerated("(ABS(8))"))
                boolean_col     Boolean  @default(dbgenerated("(IFNULL(1,0))"))
                string_col      String   @default(dbgenerated("(LEFT(UUID(), 8))"))
                dt_col          DateTime @default(now())
                dt_col2         DateTime @default(dbgenerated("(SUBDATE(SYSDATE(), 31))"))
                binary_col      Bytes    @default(dbgenerated("(conv(10,10,2))"))
                enum_col        Smolness @default(dbgenerated("(Trim('XSMALL   '))"))
                unsupported_col Unsupported("SET('one', 'two')") @default(dbgenerated("(Trim(' '))"))
                @@ignore
            }
            enum Smolness {
                XSMALL
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, 'User').columns)).toHaveLength(11);
        },
    },
    {
        name: 'changing a literal default',
        source: `${D}column_defaults_must_be_migrated`,
        steps: [
            `model Fruit {
                id   Int    @id
                name String @default("banana")
            }`,
            `model Fruit {
                id   Int    @id
                name String @default("mango")
            }`,
        ],
        seed: { afterStep: 1, rows: { Fruit: [{ id: 1 }] } },
        rows: { Fruit: [{ id: 1, name: 'mango' }] },
        knownGap: [PUSH_ALTER_GAP],
    },
    {
        name: 'string defaults with quotes and newlines are not migrated again',
        source: `${D}escaped_string_defaults_are_not_arbitrarily_migrated`,
        steps: [
            `model Fruit {
                id          String @id @default(cuid())
                seasonality String @default("\\"summer\\"")
                contains    String @default("'potassium'")
                sideNames   String @default("top\\ndown")
                size        Float  @default(12.3)
            }`,
        ],
        // a row that omits every defaulted column reads back the literal defaults
        seed: { rows: { Fruit: [{ id: 'apple-id' }] } },
        rows: {
            Fruit: [
                {
                    id: 'apple-id',
                    seasonality: '"summer"',
                    contains: "'potassium'",
                    sideNames: 'top\ndown',
                    size: 12.3,
                },
            ],
        },
    },

    // #endregion

    // #region types.rs

    ...(['Bytes', 'Float', 'Decimal'] as const).map(
        (type): MigrationCase => ({
            name: `${type} columns are idempotent`,
            source: `${T}${type.toLowerCase()}_columns_are_idempotent`,
            steps: [
                `model Cat {
                    id  String @id
                    col ${type}
                }`,
            ],
        }),
    ),
    typeChange('Float -> Decimal', `${T}float_to_decimal_works`, 'Float', 'Decimal', 'decimal'),
    typeChange('Decimal -> Float', `${T}decimal_to_float_works`, 'Decimal', 'Float', 'float'),
    typeChange('Bytes -> String', `${T}bytes_to_string_works`, 'Bytes', 'String', 'string'),
    // upstream's `string_to_bytes_works` repeats the Bytes -> String body; ported as its name says
    typeChange('String -> Bytes', `${T}string_to_bytes_works`, 'String', 'Bytes', 'bytes', {
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
    }),
    {
        name: 'Decimal -> Decimal[] -> Decimal',
        source: `${T}decimal_to_decimal_array_works`,
        providers: ['postgresql'],
        steps: [
            `model Test {
                id       String  @id @default(cuid())
                decFloat Decimal
            }`,
            `model Test {
                id       String    @id @default(cuid())
                decFloat Decimal[]
            }`,
            `model Test {
                id       String  @id @default(cuid())
                decFloat Decimal
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'Test', 'decFloat', 'decimal');
            expectNullable(physical, 'Test', 'decFloat', false);
        },
    },
    {
        name: 'Bytes -> Bytes[] -> Bytes',
        source: `${T}bytes_to_bytes_array_works`,
        providers: ['postgresql'],
        steps: [
            `model Test {
                id       String @id @default(cuid())
                bytesCol Bytes
            }`,
            `model Test {
                id       String  @id @default(cuid())
                bytesCol Bytes[]
            }`,
            `model Test {
                id       String @id @default(cuid())
                bytesCol Bytes
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'Test', 'bytesCol', 'bytes');
            expectNullable(physical, 'Test', 'bytesCol', false);
        },
    },
    {
        // Prisma reports this as unexecutable before running anything; the native engine has no
        // such check yet, so the migration fails when it reaches the database (TODO.md §3)
        name: 'a non-castable type change on a required column with data',
        source: `${T}a_column_recreation_with_non_castable_type_change_should_trigger_warnings`,
        providers: ['postgresql'],
        flows: ['dev', 'deploy'],
        steps: [
            `model Blog {
                id    Int   @id
                float Float
            }`,
            `model Blog {
                id    Int      @id
                float DateTime
            }`,
        ],
        seed: { rows: { Blog: [{ id: 1, float: 7.5 }] } },
        expect: 'fails-at-apply',
    },

    // #endregion
];

describeCases('ported: defaults and type changes', CASES);
