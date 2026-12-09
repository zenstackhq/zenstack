import { expect } from 'vitest';
import { describeCases, type KnownGap, type MigrationCase } from '../support/case-runner';
import { column, enumValues, expectColumnFamily, PUSH_ALTER_GAP } from '../support/assertions';

/**
 * Enums and scalar lists from Drizzle Kit v1 (`drizzle-team/drizzle-orm` branch `beta` @ fc08ea0,
 * `drizzle-kit/tests/{postgres/pg-enums,postgres/pg-array,postgres/pg-columns,mysql/mysql-enum}
 * .test.ts`, Apache-2.0). Enum cases run on every provider (pg enum types, MySQL inline enums,
 * SQLite text); list cases are Postgres-only. Each case names its upstream test in `source`.
 * Drizzle's enum values that aren't identifiers are spelled with `@map` in ZModel.
 */

const E = 'drizzle:postgres/pg-enums.test.ts#';
const A = 'drizzle:postgres/pg-array.test.ts#';
const ME = 'drizzle:mysql/mysql-enum.test.ts#';

const PG_USING_GAP: KnownGap = {
    reason: 'pg type change emits ALTER COLUMN TYPE without USING',
    providers: ['postgresql'],
    flows: ['dev', 'deploy'],
};

/** A model `table` with one enum column, for the enum value-change cases. */
const enumTable = (values: string[], col: string) => `enum E {
    ${values.join('\n    ')}
}
model table {
    id     Int @id
    column ${col}
}`;

const CASES: MigrationCase[] = [
    // #region enum values

    {
        name: 'reordering the values of an enum used with a default',
        source: `${E}column is enum type with default value. shuffle enum`,
        steps: [
            enumTable(['value1', 'value2', 'value3'], 'E? @default(value2)'),
            enumTable(['value1', 'value3', 'value2'], 'E? @default(value2)'),
        ],
        seed: { rows: { table: [{ id: 1, column: 'value3' }] } },
        rows: { table: [{ id: 1, column: 'value3' }] },
        knownGap: { ...PUSH_ALTER_GAP, providers: ['postgresql', 'mysql'] },
        assert: ({ physical, provider }) => {
            if (provider !== 'sqlite') {
                expect(enumValues(physical, provider, 'table', 'column')).toEqual(['value1', 'value3', 'value2']);
            }
            expect(column(physical, 'table', 'column').default).toMatch(/value2/);
        },
    },
    {
        name: 'dropping an enum value and the default that used it',
        source: `${E}drop enum value. column of enum type. drop default (+ ${ME}drop enum value. column of enum type; drop default)`,
        steps: [
            enumTable(['value1', 'value2', 'value3'], 'E? @default(value2)'),
            enumTable(['value1', 'value3'], 'E?'),
        ],
        expect: (p) => (p === 'sqlite' ? 'ok' : 'warns-data-loss'),
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical, provider }) => {
            if (provider !== 'sqlite') {
                expect(enumValues(physical, provider, 'table', 'column')).toEqual(['value1', 'value3']);
            }
            expect(column(physical, 'table', 'column').default).toBeNull();
        },
    },
    {
        name: 'dropping an enum value other than the default',
        source: `${E}drop enum value. column of enum type with default`,
        steps: [
            enumTable(['value1', 'value2', 'value3'], 'E? @default(value1)'),
            enumTable(['value1', 'value3'], 'E? @default(value1)'),
        ],
        expect: (p) => (p === 'sqlite' ? 'ok' : 'warns-data-loss'),
        knownGap: { ...PUSH_ALTER_GAP, providers: ['postgresql', 'mysql'] },
        assert: ({ physical }) => expect(column(physical, 'table', 'column').default).toMatch(/value1/),
    },
    {
        name: 'inserting enum values before existing ones',
        source: `${E}enums ordering`,
        steps: [
            enumTable(['all', 'admin'], 'E?'),
            enumTable(['new', 'all', 'admin'], 'E?'),
            enumTable(['new', 'all', 'new2', 'admin'], 'E?'),
        ],
        seed: { rows: { table: [{ id: 1, column: 'admin' }] } },
        rows: { table: [{ id: 1, column: 'admin' }] },
        knownGap: { ...PUSH_ALTER_GAP, providers: ['postgresql', 'mysql'] },
        assert: ({ physical, provider }) => {
            if (provider !== 'sqlite') {
                expect(enumValues(physical, provider, 'table', 'column')).toEqual(['new', 'all', 'new2', 'admin']);
            }
        },
    },
    {
        name: 'two enums with defaults',
        source: `${E}enums defaults`,
        steps: [
            `enum en1 {
                active
                inactive
            }
            enum en2 {
                active
                inactive
            }
            model table {
                id   Int  @id
                col1 en1? @default(active)
                col2 en2? @default(inactive)
            }`,
        ],
        seed: { afterStep: 0, rows: { table: [{ id: 1 }] } },
        rows: { table: [{ id: 1, col1: 'active', col2: 'inactive' }] },
    },
    {
        name: 'an enum and columns named like it, added together',
        source: `${E}add column with same name as enum`,
        steps: [
            `enum status {
                inactive
                active
                banned
            }
            model table1 {
                id Int @id @default(autoincrement())
            }`,
            `enum status {
                inactive
                active
                banned
            }
            model table1 {
                id     Int     @id @default(autoincrement())
                status status? @default(inactive)
            }
            model table2 {
                id     Int     @id @default(autoincrement())
                status status? @default(inactive)
            }`,
        ],
        seed: { afterStep: 1, rows: { table1: [{ id: 1 }], table2: [{ id: 1 }] } },
        rows: { table1: [{ id: 1, status: 'inactive' }], table2: [{ id: 1, status: 'inactive' }] },
    },
    {
        name: 'enum values with spaces and parentheses, and a default',
        source: `${ME}enum`,
        steps: [
            `enum OrderStatus {
                Ny
                BestillingSendt          @map("Bestilling sendt")
                SendtTilLeverandor       @map("Sendt til leverandør(er)")
                MottattAvLeverandor      @map("Mottatt av leverandør(er)")
                BehandletAvLeverandor    @map("Behandlet av leverandør(er)")
                UnderBehandling          @map("Under behandling")
                NoeGikkGalt              @map("Noe gikk galt")
            }
            model table {
                id     Int          @id
                status OrderStatus? @default(SendtTilLeverandor)
            }`,
        ],
        seed: { afterStep: 0, rows: { table: [{ id: 1 }] } },
        rows: { table: [{ id: 1, status: 'Sendt til leverandør(er)' }] },
        assert: ({ physical, provider }) => {
            if (provider !== 'sqlite') {
                expect(enumValues(physical, provider, 'table', 'status')).toHaveLength(7);
            }
        },
    },
    {
        name: 'an enum value containing a comma',
        source: `${ME}Issue #5957. Comma-separated enum values`,
        steps: [
            `enum E {
                ab @map("a,b")
                a
            }
            model table {
                id     Int @id
                column E?
            }`,
        ],
        assert: ({ physical, provider }) => {
            if (provider !== 'sqlite') {
                expect(enumValues(physical, provider, 'table', 'column')).toEqual(['a,b', 'a']);
            }
        },
    },

    // #endregion

    // #region switching between enum and other types (pg)

    {
        name: 'a text column with a default becomes an enum with another default',
        source: `${E}change data type from standart type to enum. column has default`,
        providers: ['postgresql'],
        steps: [
            `enum E {
                value1
                value3
            }
            model table {
                id     Int     @id
                column String? @default("value2")
            }`,
            `enum E {
                value1
                value3
            }
            model table {
                id     Int @id
                column E?  @default(value3)
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'table', 'column', 'enum');
            expect(column(physical, 'table', 'column').default).toMatch(/value3/);
        },
    },
    {
        name: 'an enum column with a default becomes text with another default',
        source: `${E}change data type from enum type to standart type. column has default`,
        providers: ['postgresql'],
        steps: [
            `enum E {
                value1
                value3
            }
            model table {
                id     Int @id
                column E?  @default(value3)
            }`,
            `enum E {
                value1
                value3
            }
            model table {
                id     Int     @id
                column String? @default("value2")
            }`,
        ],
        seed: { rows: { table: [{ id: 1, column: 'value1' }] } },
        rows: { table: [{ id: 1, column: 'value1' }] },
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'table', 'column', 'string');
            expect(column(physical, 'table', 'column').default).toMatch(/value2/);
        },
    },
    ...(
        [
            ['keeping', 'value3', 'change data type from one enum to other. column has default'],
            ['changing', 'value1', 'change data type from one enum to other. changed defaults'],
        ] as const
    ).map(
        ([what, def, test]): MigrationCase => ({
            name: `a column switches to another enum, ${what} its default`,
            source: `${E}${test}`,
            providers: ['postgresql'],
            steps: [
                `enum enum1 {
                    value1
                    value3
                }
                enum enum2 {
                    value1
                    value3
                }
                model table {
                    id     Int    @id
                    column enum1? @default(value3)
                }`,
                `enum enum1 {
                    value1
                    value3
                }
                enum enum2 {
                    value1
                    value3
                }
                model table {
                    id     Int    @id
                    column enum2? @default(${def})
                }`,
            ],
            seed: { rows: { table: [{ id: 1, column: 'value1' }] } },
            rows: { table: [{ id: 1, column: 'value1' }] },
            knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
            assert: ({ physical }) => {
                expect(column(physical, 'table', 'column').type).toBe('enum2');
                expect(column(physical, 'table', 'column').default).toMatch(new RegExp(def));
            },
        }),
    ),
    {
        name: 'reordering the values of an enum used by a list with a default',
        source: `${E}column is array enum type with default value. shuffle enum`,
        providers: ['postgresql'],
        steps: [
            `enum E {
                value1
                value2
                value3
            }
            model table {
                id     Int @id
                column E[] @default([value2])
            }`,
            `enum E {
                value1
                value3
                value2
            }
            model table {
                id     Int @id
                column E[] @default([value3])
            }`,
        ],
        knownGap: PUSH_ALTER_GAP,
        assert: ({ physical, provider }) => {
            expect(enumValues(physical, provider, 'table', 'column')).toEqual(['value1', 'value3', 'value2']);
            expect(column(physical, 'table', 'column').default).toMatch(/value3/);
        },
    },

    // #endregion

    // #region list defaults and conversions (pg)

    {
        name: 'adding list columns with defaults to a table with rows',
        source: `${A}array #1, #2, #4, #9, #11, #12`,
        providers: ['postgresql'],
        steps: [
            `enum test_enum {
                a
                b
                c
            }
            model test {
                id Int @id @default(autoincrement())
            }`,
            `enum test_enum {
                a
                b
                c
            }
            model test {
                id        Int         @id @default(autoincrement())
                empty     Int[]       @default([])
                ints      Int[]       @default([1, 2, 3])
                bools     Boolean[]   @default([true, false, true])
                texts     String[]    @default(["abc", "def"])
                enums     test_enum[] @default([a, b, c])
                someEnums test_enum[] @default([a, b])
            }`,
        ],
        seed: { rows: { test: [{ id: 1 }] } },
        rows: {
            test: [
                {
                    id: 1,
                    empty: [],
                    ints: [1, 2, 3],
                    bools: [true, false, true],
                    texts: ['abc', 'def'],
                },
            ],
        },
    },
    {
        name: 'a required varchar list',
        source: `${A}array #13: not null`,
        providers: ['postgresql'],
        steps: [
            `model table1 {
                id     Int      @id
                values String[] @db.VarChar(20)
            }`,
        ],
        assert: ({ physical }) => expect(column(physical, 'table1', 'values').type).toBe('varchar(20)[]'),
    },
    {
        name: 'a text column becomes a list',
        source: `${A}a text column that becomes an array gets a type change that runs`,
        providers: ['postgresql'],
        steps: [
            `model test {
                id     Int     @id
                values String?
            }`,
            `model test {
                id     Int      @id
                values String[]
            }`,
        ],
        seed: { rows: { test: [{ id: 1, values: '{a}' }] } },
        rows: { test: [{ id: 1, values: ['a'] }] },
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
    },
    {
        name: 'a text column with a default becomes a list with a default',
        source: `${A}a text column with a default that becomes an array gets a type change that runs`,
        providers: ['postgresql'],
        steps: [
            `model test {
                id     Int     @id
                values String? @default("a")
            }`,
            `model test {
                id     Int      @id
                values String[] @default(["a"])
            }`,
        ],
        seed: { rows: { test: [{ id: 1, values: '{a}' }] } },
        rows: { test: [{ id: 1, values: ['a'] }] },
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
    },
    {
        name: 'a text list becomes a scalar text column',
        source: `${A}a text array column that becomes a scalar gets a type change that runs`,
        providers: ['postgresql'],
        steps: [
            `model test {
                id     Int      @id
                values String[]
            }`,
            `model test {
                id     Int     @id
                values String?
            }`,
        ],
        seed: { rows: { test: [{ id: 1, values: ['a', 'b'] }] } },
        rows: { test: [{ id: 1, values: '{a,b}' }] },
        knownGap: PUSH_ALTER_GAP,
    },

    // #endregion
];

describeCases('ported: Drizzle enums and lists', CASES);
