import { expect } from 'vitest';
import { describeCases, type MigrationCase, type Rows } from '../support/case-runner';
import {
    column,
    enumValues,
    expectColumnFamily,
    expectForeignKeyCount,
    expectNullable,
    expectPrimaryKey,
    PUSH_ALTER_GAP,
    PUSH_PK_GAP,
} from '../support/assertions';

/**
 * Migrations over tables that already hold rows, ported from Prisma's schema-engine suite
 * (`prisma/prisma-engines` @ d1b3f37, `schema-engine/sql-migration-tests/tests/{existing_data,
 * schema_push}/`, Apache-2.0). Each case names its upstream test in `source`.
 *
 * Upstream asserts Prisma's warning texts and that a warned push without `--force` runs
 * nothing. The port keeps the semantics Prisma converges to with `--force`: `warns-data-loss`
 * where Prisma warns, and the data that survives. Where Prisma refuses a step as unexecutable
 * before touching the database, the native engine has no such check yet (TODO.md §3), so those
 * cases expect the migration to fail when it reaches the database instead.
 * `evaluate_data_loss/` is not ported: it tests a Prisma API; `data-loss.test.ts` covers the
 * engine's data-aware warnings.
 */

const E = 'prisma-engines:existing_data/mod.rs#';
const TM = 'prisma-engines:existing_data/type_migration_tests.rs#';
const SQ = 'prisma-engines:existing_data/sqlite_existing_data_tests.rs#';
const P = 'prisma-engines:schema_push/mod.rs#';

const PG_USING_GAP = {
    reason: 'pg type change emits ALTER COLUMN TYPE without USING',
    providers: ['postgresql' as const],
    flows: ['dev' as const, 'deploy' as const],
};

const CAT_BOX = `model Cat {
    id    Int  @id
    boxId Int?
    box   Box? @relation(fields: [boxId], references: [id])
}
model Box {
    id       Int    @id
    material String
    cats     Cat[]
}`;

const MOOD_MODELS = (values: string[]) => `model Cat {
    id   String @id
    mood Mood
}
model Human {
    id   String @id
    mood Mood
}
enum Mood {
    ${values.join('\n    ')}
}`;

const defaultChange = (model: string, first?: string, second?: string): MigrationCase => ({
    name: `changing a column default (${first ?? 'none'} -> ${second ?? 'none'}) keeps the rows`,
    source: `${E}column_defaults_can_safely_be_changed`,
    steps: [first, second].map(
        (d) => `model ${model} {
            id   String  @id
            name String? ${d ? `@default("${d}")` : ''}
        }`,
    ),
    seed: {
        rows: {
            [model]: [
                { id: 'abc', ...(first ? {} : { name: null }) },
                { id: 'def', name: 'Waterworld' },
            ],
        },
    },
    rows: {
        [model]: [
            { id: 'abc', name: first ?? null },
            { id: 'def', name: 'Waterworld' },
        ],
    },
    knownGap: [PUSH_ALTER_GAP],
    assert: ({ physical }) => {
        const def = column(physical, model, 'name').default;
        if (second) {
            expect(def).toMatch(new RegExp(second));
        } else {
            expect(def).toBeNull();
        }
    },
});

const CASES: MigrationCase[] = [
    // #region schema_push/mod.rs

    {
        name: 'a push that adds and changes columns',
        source: `${P}schema_push_happy_path`,
        steps: [
            CAT_BOX,
            `model Cat {
                id        Int  @id
                boxId     Int?
                residence Box? @relation(fields: [boxId], references: [id])
            }
            model Box {
                id         Int     @id
                texture    String
                waterProof Boolean
                cats       Cat[]
            }`,
        ],
        // material -> texture and the new waterProof are drops + adds on an empty table
        expect: 'warns-data-loss',
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'Cat', 'boxId', 'int');
            expect(Object.keys(physical.tables['Box']!.columns).sort()).toEqual(['id', 'texture', 'waterProof']);
        },
    },
    {
        // upstream drops everything; a placeholder model keeps the ZModel non-empty
        name: 'dropping a table with rows warns',
        source: `${P}schema_push_warns_about_destructive_changes (+ ${E}dropping_a_table_with_rows_should_warn)`,
        steps: [
            CAT_BOX,
            `model Cat {
                id Int @id
            }`,
        ],
        seed: { rows: { Box: [{ id: 1, material: 'cardboard' }] } },
        expect: 'warns-data-loss',
        assert: ({ physical }) => expect(physical.tables['Box']).toBeUndefined(),
    },
    {
        name: 'adding a required column without a default to a table with rows is refused',
        source: `${P}schema_push_with_an_unexecutable_migration_returns_a_message_and_aborts`,
        steps: [
            CAT_BOX,
            `model Cat {
                id    Int  @id
                boxId Int?
                box   Box? @relation(fields: [boxId], references: [id])
            }
            model Box {
                id        Int    @id
                material  String
                volumeCm3 Int
                cats      Cat[]
            }`,
        ],
        seed: { rows: { Box: [{ id: 1, material: 'cardboard' }] } },
        // Prisma refuses this push as unexecutable; SQLite/pg refuse the ADD COLUMN at apply time
        expect: 'fails-at-apply',
        knownGap: {
            reason: 'MySQL fills the new required column with 0 instead of failing (TODO.md §3)',
            providers: ['mysql'],
        },
    },

    // #endregion

    // #region existing_data/mod.rs

    {
        name: 'dropping a column with values warns',
        source: `${E}dropping_a_column_with_non_null_values_should_warn`,
        steps: [
            `model Test {
                id           String @id @default(cuid())
                puppiesCount Int?
            }`,
            `model Test {
                id String @id @default(cuid())
            }`,
        ],
        seed: {
            rows: {
                Test: [
                    { id: 'a', puppiesCount: 7 },
                    { id: 'b', puppiesCount: 8 },
                ],
            },
        },
        expect: 'warns-data-loss',
        rows: { Test: [{ id: 'a' }, { id: 'b' }] },
    },
    {
        name: 'changing the type of a column that holds only NULLs does not warn',
        source: `${E}altering_a_column_without_non_null_values_should_not_warn`,
        steps: [
            `model Test {
                id           String @id @default(cuid())
                puppiesCount Int?
            }`,
            `model Test {
                id           String @id @default(cuid())
                puppiesCount Float?
            }`,
        ],
        seed: { rows: { Test: [{ id: 'a' }, { id: 'b' }] } },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ warnings, physical }) => {
            expect(warnings).toEqual([]);
            expectColumnFamily(physical, 'Test', 'puppiesCount', 'float');
        },
    },
    {
        // Prisma warns (pg: the column is dropped and recreated; others: the values are cast)
        name: 'changing the type of a column with values warns',
        source: `${E}altering_a_column_with_non_null_values_should_warn`,
        steps: [
            `model Test {
                id  String  @id @default(cuid())
                age String?
            }`,
            `model Test {
                id  String @id @default(cuid())
                age Int?
            }`,
        ],
        seed: {
            rows: {
                Test: [
                    { id: 'a', age: '12' },
                    { id: 'b', age: '22' },
                ],
            },
        },
        expect: 'warns-data-loss',
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
    },
    defaultChange('Meow', 'Cats', undefined),
    defaultChange('Freedom', undefined, 'Braveheart'),
    defaultChange('OutstandingMovies', 'Cats', 'Braveheart'),
    {
        name: 'making a column optional keeps its values',
        source: `${E}changing_a_column_from_required_to_optional_should_work`,
        steps: [
            `model Test {
                id  String @id @default(cuid())
                age Int    @default(30)
            }`,
            `model Test {
                id  String @id @default(cuid())
                age Int?   @default(30)
            }`,
        ],
        seed: {
            rows: {
                Test: [
                    { id: 'a', age: 12 },
                    { id: 'b', age: 22 },
                ],
            },
        },
        rows: {
            Test: [
                { id: 'a', age: 12 },
                { id: 'b', age: 22 },
            ],
        },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => expectNullable(physical, 'Test', 'age', true),
    },
    {
        // Prisma refuses this as unexecutable (1 NULL value); the engine fails at apply time
        name: 'making a column with NULLs required fails',
        source: `${E}changing_a_column_from_optional_to_required_is_unexecutable`,
        providers: ['postgresql', 'mysql'],
        flows: ['dev', 'deploy'],
        steps: [
            `model Test {
                id  String @id @default(cuid())
                age Int?
            }`,
            `model Test {
                id  String @id @default(cuid())
                age Int    @default(30)
            }`,
        ],
        seed: {
            rows: {
                Test: [
                    { id: 'a', age: 12 },
                    { id: 'b', age: 22 },
                    { id: 'c', age: null },
                ],
            },
        },
        expect: 'fails-at-apply',
    },
    {
        name: 'dropping a table that foreign keys reference',
        source: `${E}dropping_a_table_referenced_by_foreign_keys_must_work`,
        steps: [
            `model Category {
                id   Int      @id
                name String
                r    Recipe[]
            }
            model Recipe {
                id         Int      @id
                categoryId Int
                category   Category @relation(fields: [categoryId], references: [id])
            }`,
            `model Recipe {
                id Int @id
            }`,
        ],
        seed: { rows: { Category: [{ id: 1, name: 'desserts' }], Recipe: [{ id: 1, categoryId: 1 }] } },
        expect: 'warns-data-loss',
        rows: { Recipe: [{ id: 1 }] },
        assert: ({ physical }) => {
            expect(Object.keys(physical.tables)).toEqual(['Recipe']);
            expectForeignKeyCount(physical, 'Recipe', 0);
        },
    },
    {
        name: 'adding a column leaves the string values alone',
        source: `${E}string_columns_do_not_get_arbitrarily_migrated`,
        steps: [
            `model User {
                id           String  @id @default(cuid())
                name         String?
                email        String  @unique
                kindle_email String? @unique
            }`,
            `model User {
                id           String  @id @default(cuid())
                name         String?
                email        String  @unique
                kindle_email String? @unique
                count        Int     @default(0)
            }`,
        ],
        seed: {
            rows: {
                User: [
                    {
                        id: 'the-id',
                        name: 'George',
                        email: 'george@prisma.io',
                        kindle_email: 'george+kindle@prisma.io',
                    },
                ],
            },
        },
        rows: {
            User: [
                {
                    id: 'the-id',
                    name: 'George',
                    email: 'george@prisma.io',
                    kindle_email: 'george+kindle@prisma.io',
                    count: 0,
                },
            ],
        },
    },
    {
        name: 'changing a column type in an empty table does not warn',
        source: `${E}altering_the_type_of_a_column_in_an_empty_table_should_not_warn`,
        steps: [
            `model User {
                id   String @id @default(cuid())
                name String
                dogs Int
            }`,
            `model User {
                id   String @id @default(cuid())
                name String
                dogs String
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'User', 'dogs', 'string');
            expectNullable(physical, 'User', 'dogs', false);
        },
    },
    {
        name: 'making a column required in an empty table does not warn',
        source: `${E}making_a_column_required_in_an_empty_table_should_not_warn`,
        steps: [
            `model User {
                id   String @id @default(cuid())
                name String
                dogs Int?
            }`,
            `model User {
                id   String @id @default(cuid())
                name String
                dogs Int
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'User', 'dogs', 'int');
            expectNullable(physical, 'User', 'dogs', false);
        },
    },
    {
        name: 'appending enum values keeps the rows',
        source: `${E}enum_variants_can_be_added_without_data_loss`,
        providers: ['postgresql', 'mysql'],
        steps: [MOOD_MODELS(['HAPPY', 'HUNGRY']), MOOD_MODELS(['HAPPY', 'HUNGRY', 'ABSOLUTELY_FABULOUS'])],
        seed: {
            rows: {
                Cat: [
                    { id: 'felix', mood: 'HUNGRY' },
                    { id: 'mittens', mood: 'HAPPY' },
                ],
            },
        },
        rows: {
            Cat: [
                { id: 'felix', mood: 'HUNGRY' },
                { id: 'mittens', mood: 'HAPPY' },
            ],
            Human: [],
        },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical, provider }) => {
            for (const t of ['Cat', 'Human']) {
                expect(enumValues(physical, provider, t, 'mood')).toEqual(['HAPPY', 'HUNGRY', 'ABSOLUTELY_FABULOUS']);
            }
        },
    },
    {
        name: 'dropping an unused enum value keeps the rows',
        source: `${E}enum_variants_can_be_dropped_without_data_loss`,
        providers: ['postgresql', 'mysql'],
        steps: [MOOD_MODELS(['OUTRAGED', 'HAPPY', 'HUNGRY']), MOOD_MODELS(['HAPPY', 'HUNGRY'])],
        seed: {
            rows: {
                Cat: [
                    { id: 'felix', mood: 'HUNGRY' },
                    { id: 'mittens', mood: 'HAPPY' },
                ],
            },
        },
        rows: {
            Cat: [
                { id: 'felix', mood: 'HUNGRY' },
                { id: 'mittens', mood: 'HAPPY' },
            ],
            Human: [],
        },
        expect: 'warns-data-loss',
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical, provider }) => {
            for (const t of ['Cat', 'Human']) {
                expect(enumValues(physical, provider, t, 'mood')).toEqual(['HAPPY', 'HUNGRY']);
            }
        },
    },
    {
        name: 'adding a now() default to a column with rows does not warn',
        source: `${E}set_default_current_timestamp_on_existing_column_works`,
        steps: [
            `model User {
                id         BigInt   @id
                created_at DateTime
            }`,
            `model User {
                id         BigInt   @id
                created_at DateTime @default(now())
            }`,
        ],
        seed: { rows: { User: [{ id: 5, created_at: new Date('2020-06-15T14:50:00Z') }] } },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical, warnings }) => {
            expect(warnings).toEqual([]);
            expect(column(physical, 'User', 'created_at').default).toMatch(/current_timestamp|now\(\)/i);
        },
    },
    {
        name: 'changing the type of a compound primary key column keeps the rows',
        source: `${E}primary_key_migrations_do_not_cause_data_loss`,
        steps: [
            `model Dog {
                name           String
                passportNumber Int
                p              Puppy[]
                @@id([name, passportNumber])
            }
            model Puppy {
                id                   String @id
                motherName           String
                motherPassportNumber Int
                mother               Dog    @relation(fields: [motherName, motherPassportNumber], references: [name, passportNumber])
            }`,
            `model Dog {
                name           String
                passportNumber String
                p              Puppy[]
                @@id([name, passportNumber])
            }
            model Puppy {
                id                   String @id
                motherName           String
                motherPassportNumber String
                mother               Dog    @relation(fields: [motherName, motherPassportNumber], references: [name, passportNumber])
            }`,
        ],
        seed: {
            rows: {
                Dog: [{ name: 'Marnie', passportNumber: 8000 }],
                Puppy: [{ id: '12345', motherName: 'Marnie', motherPassportNumber: 8000 }],
            },
        },
        rows: {
            Dog: [{ name: 'Marnie', passportNumber: '8000' }],
            Puppy: [{ id: '12345', motherName: 'Marnie', motherPassportNumber: '8000' }],
        },
        knownGap: [PUSH_ALTER_GAP, PUSH_PK_GAP],
        assert: ({ physical }) => expectPrimaryKey(physical, 'Dog', ['name', 'passportNumber']),
    },

    // #endregion

    // #region existing_data/type_migration_tests.rs

    {
        // Prisma warns but applies nothing without --force; with it, the value survives the cast
        name: 'narrowing BigInt -> Int with data warns',
        source: `${TM}altering_the_type_of_a_column_in_a_non_empty_table_warns`,
        steps: [
            `model User {
                id   String @id @default(cuid())
                name String
                dogs BigInt
            }`,
            `model User {
                id   String @id @default(cuid())
                name String
                dogs Int
            }`,
        ],
        seed: { rows: { User: [{ id: 'abc', name: 'Shinzo', dogs: 7 }] } },
        expect: 'warns-data-loss',
        knownGap: [PUSH_ALTER_GAP],
        rows: { User: [{ id: 'abc', dogs: 7 }] },
    },
    {
        name: 'Int -> String on a required column casts the values',
        source: `${TM}migrating_a_required_column_from_int_to_string_should_cast (+ int_to_string_conversions_work)`,
        steps: [
            `model Test {
                id           String @id
                serialNumber Int
            }`,
            `model Test {
                id           String @id
                serialNumber String
            }`,
        ],
        seed: { rows: { Test: [{ id: 'abcd', serialNumber: 47 }] } },
        rows: { Test: [{ id: 'abcd', serialNumber: '47' }] },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => expectColumnFamily(physical, 'Test', 'serialNumber', 'string'),
    },
    {
        name: 'String[] -> String casts the array to text',
        source: `${TM}changing_a_string_array_column_to_scalar_is_fine`,
        providers: ['postgresql'],
        steps: [
            `model Film {
                id              String   @id
                mainProtagonist String[]
            }`,
            `model Film {
                id              String @id
                mainProtagonist String
            }`,
        ],
        seed: { rows: { Film: [{ id: 'film1', mainProtagonist: ['giant shark', 'jason statham'] }] } },
        rows: { Film: [{ id: 'film1', mainProtagonist: '{"giant shark","jason statham"}' }] },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => expectNullable(physical, 'Film', 'mainProtagonist', false),
    },
    {
        // no cast exists from int[] to int: Prisma refuses, the engine fails at apply time
        name: 'Int[] -> Int with data fails',
        source: `${TM}changing_an_int_array_column_to_scalar_is_not_possible`,
        providers: ['postgresql'],
        flows: ['dev', 'deploy'],
        steps: [
            `model Film {
                id              String @id
                mainProtagonist Int[]
            }`,
            `model Film {
                id              String @id
                mainProtagonist Int
            }`,
        ],
        seed: { rows: { Film: [{ id: 'film1', mainProtagonist: [7, 11] }] } },
        expect: 'fails-at-apply',
    },
    {
        // pg: no cast exists (Prisma refuses); MySQL/SQLite cast '20' -> 20 with a warning
        name: 'String -> Int with data',
        source: `${TM}string_to_int_conversions_are_risky`,
        steps: [
            `model Cat {
                id  Int    @id @default(autoincrement())
                tag String
            }`,
            `model Cat {
                id  Int @id @default(autoincrement())
                tag Int
            }`,
        ],
        flows: ['dev', 'deploy'],
        seed: { rows: { Cat: [{ tag: '20' }] } },
        expect: (p) => (p === 'postgresql' ? 'fails-at-apply' : 'warns-data-loss'),
        rows: (p): Rows => (p === 'postgresql' ? {} : { Cat: [{ tag: 20 }] }),
    },
    {
        // Prisma drops and recreates the column with its new default (data loss, warned)
        name: 'DateTime -> Float with data drops the values',
        source: `${TM}datetime_to_float_conversions_are_impossible`,
        providers: ['postgresql'],
        steps: [
            `model Cat {
                id       Int      @id @default(autoincrement())
                birthday DateTime
            }`,
            `model Cat {
                id       Int   @id @default(autoincrement())
                birthday Float @default(3.0)
            }`,
        ],
        seed: { rows: { Cat: [{ birthday: new Date('2018-01-18T08:01:02Z') }] } },
        expect: 'warns-data-loss',
        rows: { Cat: [{ birthday: 3 }] },
        knownGap: [PUSH_ALTER_GAP, PG_USING_GAP],
    },

    // #endregion

    // #region existing_data/sqlite_existing_data_tests.rs

    {
        // the SQLite rebuild copies rows through the new DEFAULT, so NULLs become 30 — upstream
        // pins this (and notes it's surprising)
        name: 'making a column required with a default on SQLite fills NULLs with the default',
        source: `${SQ}changing_a_column_from_optional_to_required_with_a_default_is_safe`,
        providers: ['sqlite'],
        steps: [
            `model Test {
                id  String @id @default(cuid())
                age Int?
            }`,
            `model Test {
                id  String @id @default(cuid())
                age Int    @default(30)
            }`,
        ],
        seed: {
            rows: {
                Test: [
                    { id: 'a', age: 12 },
                    { id: 'b', age: 22 },
                    { id: 'c', age: null },
                ],
            },
        },
        rows: {
            Test: [
                { id: 'a', age: 12 },
                { id: 'b', age: 22 },
                { id: 'c', age: 30 },
            ],
        },
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => expectNullable(physical, 'Test', 'age', false),
    },

    // #endregion
];

describeCases('ported: migrations over existing data', CASES);
