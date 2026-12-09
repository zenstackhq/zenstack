import { expect } from 'vitest';
import { describeCases, type MigrationCase } from '../support/case-runner';
import { column, enumValues, expectColumnFamily, expectNoTable, PUSH_ALTER_GAP, table } from '../support/assertions';

/**
 * Enums, ported from Prisma's schema-engine suite (`prisma/prisma-engines` @ d1b3f37,
 * `schema-engine/sql-migration-tests/tests/migrations/enums.rs`, Apache-2.0). Each case names its
 * upstream test in `source`. On Postgres an enum is a type, on MySQL an inline `enum(...)` column
 * type, and on SQLite plain text, so enum-value checks skip SQLite.
 */

const SRC = 'prisma-engines:migrations/enums.rs#';

const BASIC_ENUM = `model Cat {
    id   Int     @id
    mood CatMood
}
enum CatMood {
    HAPPY
    HUNGRY
}`;

const CASES: MigrationCase[] = [
    {
        name: 'an enum is turned into a model',
        source: `${SRC}an_enum_can_be_turned_into_a_model`,
        steps: [
            BASIC_ENUM,
            `model Cat {
                id     Int     @id
                moodId Int
                mood   CatMood @relation(fields: [moodId], references: [id])
            }
            model CatMood {
                id          Int    @id
                description String
                biteRisk    Int
                c           Cat[]
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, 'Cat').columns).sort()).toEqual(['id', 'moodId']);
            expect(Object.keys(table(physical, 'CatMood').columns)).toHaveLength(3);
            expect(physical.enums['CatMood']).toBeUndefined();
        },
    },
    {
        name: 'values are appended to an existing enum',
        source: `${SRC}variants_can_be_added_to_an_existing_enum`,
        steps: [
            `model Cat {
                id   Int     @id
                mood CatMood
            }
            enum CatMood {
                HUNGRY
            }`,
            `model Cat {
                id   Int     @id
                mood CatMood
            }
            enum CatMood {
                HUNGRY
                HAPPY
                JOYJOY
            }`,
        ],
        assert: ({ physical, provider }) => {
            if (provider === 'sqlite') {
                expectColumnFamily(physical, 'Cat', 'mood', 'string');
            } else {
                expect(enumValues(physical, provider, 'Cat', 'mood')).toEqual(['HUNGRY', 'HAPPY', 'JOYJOY']);
            }
        },
    },
    {
        name: 'a value is removed from an existing enum',
        source: `${SRC}variants_can_be_removed_from_an_existing_enum`,
        steps: [
            BASIC_ENUM,
            `model Cat {
                id   Int     @id
                mood CatMood
            }
            enum CatMood {
                HUNGRY
            }`,
        ],
        expect: (p) => (p === 'sqlite' ? 'ok' : 'warns-data-loss'),
        knownGap: [{ ...PUSH_ALTER_GAP, providers: ['postgresql', 'mysql'] }],
        assert: ({ physical, provider }) => {
            if (provider === 'sqlite') {
                expectColumnFamily(physical, 'Cat', 'mood', 'string');
            } else {
                expect(enumValues(physical, provider, 'Cat', 'mood')).toEqual(['HUNGRY']);
            }
        },
    },
    {
        // upstream drops the whole schema; a placeholder model keeps the ZModel non-empty
        name: 'a model whose rows use enum values is dropped',
        source: `${SRC}models_with_enum_values_can_be_dropped`,
        steps: [
            BASIC_ENUM,
            `model Other {
                id Int @id
            }`,
        ],
        seed: { rows: { Cat: [{ id: 1, mood: 'HAPPY' }] } },
        expect: 'warns-data-loss',
        assert: ({ physical }) => {
            expectNoTable(physical, 'Cat');
            expect(physical.enums['CatMood']).toBeUndefined();
        },
    },
    {
        name: 'an enum field becomes a String field',
        source: `${SRC}enum_field_to_string_field_works`,
        steps: [
            `model Cat {
                id   Int      @id
                mood CatMood?
            }
            enum CatMood {
                HAPPY
                HUNGRY
            }`,
            `model Cat {
                id   Int     @id
                mood String?
            }`,
        ],
        seed: { rows: { Cat: [{ id: 1, mood: 'HAPPY' }] } },
        knownGap: [{ ...PUSH_ALTER_GAP, providers: ['postgresql', 'mysql'] }],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'Cat', 'mood', 'string');
        },
    },
    {
        name: 'a String field becomes an enum field',
        source: `${SRC}string_field_to_enum_field_works`,
        steps: [
            `model Cat {
                id   Int     @id
                mood String?
            }`,
            `model Cat {
                id   Int      @id
                mood CatMood?
            }
            enum CatMood {
                HAPPY
                HUNGRY
            }`,
        ],
        seed: { rows: { Cat: [{ id: 1, mood: 'HAPPY' }] } },
        // Prisma drops and recreates the column on pg (data loss) and casts on MySQL
        expect: (p) => (p === 'sqlite' ? 'ok' : 'warns-data-loss'),
        knownGap: [{ ...PUSH_ALTER_GAP, providers: ['postgresql', 'mysql'] }],
        assert: ({ physical, provider }) => {
            expectColumnFamily(physical, 'Cat', 'mood', provider === 'sqlite' ? 'string' : 'enum');
        },
    },
    {
        name: 'enums used in defaults are changed',
        source: `${SRC}enums_used_in_default_can_be_changed`,
        steps: [
            `model Panther {
                id   Int     @id
                mood CatMood @default(HAPPY)
            }
            model Tiger {
                id   Int     @id
                mood CatMood @default(HAPPY)
            }
            model Leopard {
                id   Int     @id
                mood CatMood @default(HAPPY)
            }
            model Lion {
                id   Int     @id
                mood CatMood
            }
            model GoodDog {
                id   Int     @id
                mood DogMood @default(HAPPY)
            }
            enum CatMood {
                HAPPY
                HUNGRY
            }
            enum DogMood {
                HAPPY
                HUNGRY
            }`,
            `model Panther {
                id   Int     @id
                mood CatMood @default(HAPPY)
            }
            model Tiger {
                id   Int     @id
                mood CatMood @default(HAPPY)
            }
            model Leopard {
                id   Int     @id
                mood CatMood
            }
            model Lion {
                id   Int     @id
                mood CatMood @default(HAPPY)
            }
            model GoodDog {
                id   Int     @id
                mood DogMood @default(HAPPY)
            }
            enum CatMood {
                HAPPY
                ANGRY
            }
            enum DogMood {
                HAPPY
                HUNGRY
                SLEEPY
            }`,
        ],
        expect: (p) => (p === 'sqlite' ? 'ok' : 'warns-data-loss'),
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical, provider }) => {
            expect(Object.keys(physical.tables)).toHaveLength(5);
            expect(column(physical, 'Leopard', 'mood').default).toBeNull();
            expect(column(physical, 'Lion', 'mood').default).toMatch(/HAPPY/);
            if (provider !== 'sqlite') {
                expect(enumValues(physical, provider, 'Panther', 'mood')).toEqual(['HAPPY', 'ANGRY']);
                expect(enumValues(physical, provider, 'GoodDog', 'mood')).toEqual(['HAPPY', 'HUNGRY', 'SLEEPY']);
            }
        },
    },
    {
        name: 'every value of an enum used in defaults is replaced',
        source: `${SRC}changing_all_values_of_enums_used_in_defaults_works`,
        steps: [
            `model Cat {
                id                   Int     @id
                morningMood          CatMood @default(HUNGRY)
                alternateMorningMood CatMood @default(HUNGRY)
                afternoonMood        CatMood @default(HAPPY)
                eveningMood          CatMood @default(HUNGRY)
                defaultMood          CatMood
            }
            enum CatMood {
                HAPPY
                HUNGRY
            }`,
            `model Cat {
                id                   Int     @id
                morningMood          CatMood @default(MEOW)
                alternateMorningMood CatMood @default(MEOWMEOWMEOW)
                afternoonMood        CatMood @default(PURR)
                eveningMood          CatMood @default(MEOWMEOW)
                defaultMood          CatMood
            }
            enum CatMood {
                MEOW
                MEOWMEOW
                MEOWMEOWMEOW
                PURR
            }`,
        ],
        expect: (p) => (p === 'sqlite' ? 'ok' : 'warns-data-loss'),
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expect(column(physical, 'Cat', 'eveningMood').default).toMatch(/'MEOWMEOW'/);
            expect(column(physical, 'Cat', 'alternateMorningMood').default).toMatch(/'MEOWMEOWMEOW'/);
        },
    },
    {
        name: 'a hand-written SQLite text column matches an enum field',
        source: `${SRC}sqlite_text_is_picked_up_as_enum`,
        providers: ['sqlite'],
        flows: ['push'],
        setupSql: [
            'CREATE TABLE "Band" (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, genre TEXT NOT NULL)',
        ],
        steps: [
            `enum Genre {
                SKA
                PUNK
            }
            model Band {
                id    Int    @id @default(autoincrement())
                name  String
                genre Genre
            }`,
        ],
        assert: ({ changes }) => {
            expect(changes).toEqual([]);
        },
    },
    {
        name: 'a hand-written Postgres enum type is picked up',
        source: `${SRC}existing_enums_are_picked_up`,
        providers: ['postgresql'],
        flows: ['push'],
        setupSql: [
            `CREATE TYPE "Genre" AS ENUM ('SKA', 'PUNK')`,
            `CREATE TABLE "public"."Band" (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, genre "Genre" NOT NULL)`,
        ],
        steps: [
            `enum Genre {
                SKA
                PUNK
            }
            model Band {
                id    BigInt @id @default(autoincrement())
                name  String
                genre Genre
            }`,
        ],
        assert: ({ changes }) => {
            expect(changes).toEqual([]);
        },
    },
    {
        // https://github.com/prisma/prisma/issues/8137
        name: 'removing a value from an enum used by a list column',
        source: `${SRC}enum_array_modification_should_work`,
        providers: ['postgresql'],
        flows: ['dev', 'deploy'],
        steps: [
            `enum Position {
                First
                Second
                Last
            }
            model Test {
                id        String     @id @default(uuid())
                positions Position[]
            }`,
            `enum Position {
                First
                Second
            }
            model Test {
                id        String     @id @default(uuid())
                positions Position[]
            }`,
        ],
        expect: 'warns-data-loss',
        assert: ({ physical, provider }) => {
            expect(enumValues(physical, provider, 'Test', 'positions')).toEqual(['First', 'Second']);
        },
    },
    {
        name: 'mapped enum values in scalar and list defaults',
        source: `${SRC}mapped_enum_defaults_must_work`,
        providers: ['postgresql'],
        steps: [
            `enum Color {
                Red     @map("0")
                Green   @map("Grün")
                Blue    @map("Blu")
                Annoyed @map("pfuh 🙄...")
            }
            model Test {
                id             Int     @id
                mainColor      Color   @default(Green)
                secondaryColor Color   @default(Red)
                colorOrdering  Color[] @default([Blue, Red, Green, Red, Blue, Red])
            }`,
        ],
        assert: ({ physical, provider }) => {
            expect(enumValues(physical, provider, 'Test', 'mainColor')).toEqual(['0', 'Grün', 'Blu', 'pfuh 🙄...']);
            expect(column(physical, 'Test', 'mainColor').default).toMatch(/'Grün'/);
            expect(column(physical, 'Test', 'secondaryColor').default).toMatch(/'0'/);
            expect(column(physical, 'Test', 'colorOrdering').default).toMatch(
                /ARRAY\['Blu', '0', 'Grün', '0', 'Blu', '0'\]/,
            );
        },
    },
    {
        name: 'removing an enum value and changing a list default together',
        source: `${SRC}alter_enum_and_change_default_must_work`,
        providers: ['postgresql'],
        steps: [
            `model Cat {
                id    Int    @id
                moods Mood[] @default([])
            }
            enum Mood {
                SLEEPY
                MOODY
            }`,
            `model Cat {
                id    Int    @id
                moods Mood[] @default([SLEEPY])
            }
            enum Mood {
                HUNGRY
                SLEEPY
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical, provider }) => {
            expect(enumValues(physical, provider, 'Cat', 'moods')).toEqual(['HUNGRY', 'SLEEPY']);
            expect(column(physical, 'Cat', 'moods').default).toMatch(/ARRAY\['SLEEPY'\]/);
        },
    },
];

describeCases('ported: enums', CASES);
