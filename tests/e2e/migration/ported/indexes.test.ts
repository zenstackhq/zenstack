import { expect } from 'vitest';
import { describeCases, type MigrationCase } from '../support/case-runner';
import {
    expectForeignKey,
    expectIndex,
    expectIndexCount,
    expectNullable,
    expectPrimaryKey,
    indexDescending,
    mysqlKeyLengths,
    PUSH_ALTER_GAP,
    PUSH_PK_GAP,
    table,
} from '../support/assertions';

/**
 * Unique constraints and indexes, ported from Prisma's schema-engine suite (`prisma/prisma-engines`
 * @ d1b3f37, `schema-engine/sql-migration-tests/tests/{migrations/unique.rs, migrations/indexes.rs,
 * schema_push/mod.rs}`, Apache-2.0). Each case names its upstream test in `source`. Index names
 * follow Prisma's conventions: `<table>_<columns>_key` for unique, `<table>_<columns>_idx` for
 * plain indexes. Full-text indexes and the preview-feature-gated cases are not ported (ZModel has
 * no `@@fulltext`).
 */

const U = 'prisma-engines:migrations/unique.rs#';
const I = 'prisma-engines:migrations/indexes.rs#';
const P = 'prisma-engines:schema_push/mod.rs#';

const CASES: MigrationCase[] = [
    // #region unique.rs

    {
        name: 'a new unique field',
        source: `${U}adding_a_new_unique_field_must_work`,
        steps: [
            `model A {
                id    Int    @id
                field String @unique
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'A', ['field'], { unique: true }),
    },
    {
        name: 'new fields with a multi-column unique',
        source: `${U}adding_new_fields_with_multi_column_unique_must_work`,
        steps: [
            `model A {
                id          Int    @id
                field       String
                secondField String
                @@unique([field, secondField])
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'A', ['field', 'secondField'], { unique: true }),
    },
    {
        name: 'a unique on a mapped column',
        source: `${U}unique_in_conjunction_with_custom_column_name_must_work`,
        steps: [
            `model A {
                id    Int    @id
                field String @unique @map("custom_field_name")
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'A', ['custom_field_name'], { unique: true }),
    },
    {
        name: 'a multi-column unique on mapped columns',
        source: `${U}multi_column_unique_in_conjunction_with_custom_column_name_must_work`,
        steps: [
            `model A {
                id          Int    @id
                field       String @map("custom_field_name")
                secondField String @map("second_custom_field_name")
                @@unique([field, secondField])
            }`,
        ],
        assert: ({ physical }) =>
            expectIndex(physical, 'A', ['custom_field_name', 'second_custom_field_name'], { unique: true }),
    },
    {
        name: 'removing a unique field',
        source: `${U}removing_an_existing_unique_field_must_work`,
        steps: [
            `model A {
                id    Int    @id
                field String @unique
            }`,
            `model A {
                id Int @id
            }`,
        ],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'A', 0);
            expect(Object.keys(table(physical, 'A').columns)).toEqual(['id']);
        },
    },
    {
        name: 'adding @unique to an existing field',
        source: `${U}adding_unique_to_an_existing_field_must_work`,
        steps: [
            `model A {
                id    Int    @id
                field String
            }`,
            `model A {
                id    Int    @id
                field String @unique
            }`,
        ],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'A', 1);
            expectIndex(physical, 'A', ['field'], { unique: true });
        },
    },
    {
        name: 'removing @unique from an existing field',
        source: `${U}removing_unique_from_an_existing_field_must_work`,
        steps: [
            `model A {
                id    Int    @id
                field String @unique
            }`,
            `model A {
                id    Int    @id
                field String
            }`,
        ],
        assert: ({ physical }) => expectIndexCount(physical, 'A', 0),
    },
    {
        name: '@unique on the id field',
        source: `${U}unique_is_allowed_on_an_id_field`,
        steps: [
            `model A {
                id Int @id @unique
            }`,
        ],
        assert: ({ physical }) => expectIndex(physical, 'A', ['id'], { unique: true }),
    },

    // #endregion

    // #region indexes.rs

    {
        name: 'an index on compound relation fields',
        source: `${I}index_on_compound_relation_fields_must_work`,
        steps: [
            `model User {
                id    String @id
                email String
                name  String
                p     Post[]
                @@unique([email, name])
            }
            model Post {
                id          String @id
                authorEmail String
                authorName  String
                author      User   @relation(fields: [authorEmail, authorName], references: [email, name])
                @@index([authorEmail, authorName], name: "testIndex")
            }`,
        ],
        assert: ({ physical }) => {
            expectIndex(physical, 'Post', ['authorEmail', 'authorName'], { name: 'testIndex' });
        },
    },
    {
        name: 'an index becomes a unique with the same map name',
        source: `${I}index_settings_must_be_migrated`,
        steps: [
            `model Test {
                id             String @id
                name           String
                followersCount Int
                @@index([name, followersCount], map: "nameAndFollowers")
            }`,
            `model Test {
                id             String @id
                name           String
                followersCount Int
                @@unique([name, followersCount], map: "nameAndFollowers")
            }`,
        ],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'Test', 1);
            expectIndex(physical, 'Test', ['name', 'followersCount'], { unique: true, name: 'nameAndFollowers' });
        },
    },
    {
        name: '@unique on a required one-to-one relation creates one index',
        source: `${I}unique_directive_on_required_one_to_one_relation_creates_one_index`,
        steps: [
            `model Cat {
                id    Int @id
                boxId Int @unique
                box   Box @relation(fields: [boxId], references: [id])
            }
            model Box {
                id  Int  @id
                cat Cat?
            }`,
        ],
        assert: ({ physical }) => expectIndexCount(physical, 'Cat', 1),
    },
    {
        name: 'a one-to-many self relation creates no unique index',
        source: `${I}one_to_many_self_relations_do_not_create_a_unique_index`,
        steps: [
            `model Location {
                id       String     @id @default(cuid())
                parent   Location?  @relation("LocationToLocation_parent", fields: [parentId], references: [id], onDelete: NoAction, onUpdate: NoAction)
                parentId String?    @map("parent")
                children Location[] @relation("LocationToLocation_parent")
            }`,
        ],
        assert: ({ physical, provider }) => {
            if (provider === 'mysql') {
                // MySQL indexes every foreign key
                expectIndexCount(physical, 'Location', 1);
                expectIndex(physical, 'Location', ['parent'], { unique: false });
            } else {
                expectIndexCount(physical, 'Location', 0);
            }
        },
    },
    {
        name: 'a model with several indexes',
        source: `${I}model_with_multiple_indexes_works`,
        steps: [
            `model User {
                id Int    @id
                l  Like[]
            }
            model Post {
                id Int    @id
                l  Like[]
            }
            model Comment {
                id Int    @id
                l  Like[]
            }
            model Like {
                id         Int     @id
                user_id    Int
                user       User    @relation(fields: [user_id], references: [id])
                post_id    Int
                post       Post    @relation(fields: [post_id], references: [id])
                comment_id Int
                comment    Comment @relation(fields: [comment_id], references: [id])
                @@index([post_id])
                @@index([user_id])
                @@index([comment_id])
            }`,
        ],
        assert: ({ physical }) => expectIndexCount(physical, 'Like', 3),
    },
    {
        name: 'removing a multi-field unique',
        source: `${I}removing_multi_field_unique_index_must_work`,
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
            }`,
        ],
        assert: ({ physical }) => expectIndexCount(physical, 'A', 0),
    },
    {
        name: 'renaming indexes through map',
        source: `${I}index_renaming_must_work`,
        steps: [
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, secondField], map: "customName")
                @@index([secondField, field], name: "customNameNonUnique")
            }`,
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, secondField], map: "customNameA")
                @@index([secondField, field], map: "customNameNonUniqueA")
            }`,
        ],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'A', 2);
            expectIndex(physical, 'A', ['field', 'secondField'], { unique: true, name: 'customNameA' });
            expectIndex(physical, 'A', ['secondField', 'field'], { unique: false, name: 'customNameNonUniqueA' });
        },
    },
    {
        name: 'renaming a unique back to the default name',
        source: `${I}index_renaming_must_work_when_renaming_to_default`,
        steps: [
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, secondField], map: "customName")
            }`,
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, secondField])
            }`,
        ],
        assert: ({ physical }) =>
            expectIndex(physical, 'A', ['field', 'secondField'], { unique: true, name: 'A_field_secondField_key' }),
    },
    {
        name: 'renaming a default-named unique to a custom name',
        source: `${I}index_renaming_must_work_when_renaming_to_custom`,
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
                @@unique([field, secondField], map: "somethingCustom")
            }`,
        ],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'A', 1);
            expectIndex(physical, 'A', ['field', 'secondField'], { unique: true, name: 'somethingCustom' });
        },
    },
    {
        name: 'changing the columns of a named unique',
        source: `${I}index_updates_with_rename_must_work`,
        steps: [
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, secondField], name: "customName")
            }`,
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, id], name: "customNameA")
            }`,
        ],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'A', 1);
            expectIndex(physical, 'A', ['field', 'id'], { unique: true });
        },
    },
    {
        // upstream pushes an empty schema; a placeholder model keeps the ZModel non-empty
        name: 'dropping a model with a named multi-field unique',
        source: `${I}dropping_a_model_with_a_multi_field_unique_index_must_work`,
        steps: [
            `model A {
                id          Int    @id
                field       String
                secondField Int
                @@unique([field, secondField], map: "customName")
            }`,
            `model Other {
                id Int @id
            }`,
        ],
        assert: ({ physical }) => {
            expect(physical.tables['A']).toBeUndefined();
        },
    },
    {
        name: 'an automatically truncated index name is idempotent',
        source: `${I}indexes_with_an_automatically_truncated_name_are_idempotent`,
        providers: ['postgresql', 'mysql'],
        steps: [
            `model TestModelWithALongName {
                id                             Int    @id
                looooooooooooongfield          String
                evenLongerFieldNameWth         String
                omgWhatEvenIsThatLongFieldName String
                @@index([looooooooooooongfield, evenLongerFieldNameWth, omgWhatEvenIsThatLongFieldName])
            }`,
        ],
        assert: ({ physical, provider }) => {
            expectIndex(
                physical,
                'TestModelWithALongName',
                ['looooooooooooongfield', 'evenLongerFieldNameWth', 'omgWhatEvenIsThatLongFieldName'],
                {
                    // identifiers are limited to 64 bytes on MySQL and 63 on Postgres
                    name:
                        provider === 'mysql'
                            ? 'TestModelWithALongName_looooooooooooongfield_evenLongerField_idx'
                            : 'TestModelWithALongName_looooooooooooongfield_evenLongerFiel_idx',
                },
            );
        },
    },
    {
        name: 'a new index takes the name of an index from a dropped table',
        source: `${I}new_index_with_same_name_as_index_from_dropped_table_works`,
        steps: [
            `model Cat {
                id      Int   @id
                ownerid Int
                owner   Owner @relation(fields: [ownerid], references: [id])
                @@index([ownerid])
            }
            model Other {
                id      Int @id
                ownerid Int
                @@index([ownerid], name: "ownerid")
            }
            model Owner {
                id Int   @id
                c  Cat[]
            }`,
            `model Owner {
                id      Int @id
                ownerid Int
                owner   Cat @relation(fields: [ownerid], references: [id])
                @@index([ownerid], name: "ownerid")
            }
            model Cat {
                id     Int     @id
                owners Owner[]
            }`,
        ],
        assert: ({ physical }) => {
            expectNullable(physical, 'Owner', 'ownerid', false);
            expectForeignKey(physical, 'Owner', ['ownerid'], { table: 'Cat', columns: ['id'] });
        },
    },
    {
        name: 'a column type change keeps its index',
        source: `${I}column_type_migrations_should_not_implicitly_drop_indexes`,
        steps: [
            `model Cat {
                id   Int    @id
                name String
                @@index([name])
            }`,
            `model Cat {
                id   Int @id
                name Int
                @@index([name])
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
            expectIndexCount(physical, 'Cat', 1);
            expectIndex(physical, 'Cat', ['name'], { unique: false });
        },
    },
    {
        name: 'a column type change keeps its compound index',
        source: `${I}column_type_migrations_should_not_implicitly_drop_compound_indexes`,
        steps: [
            `model Cat {
                id   Int    @id
                name String
                age  Int
                @@index([name, age])
            }`,
            `model Cat {
                id   Int @id
                name Int
                age  Int
                @@index([name, age])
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
            expectIndexCount(physical, 'Cat', 1);
            expectIndex(physical, 'Cat', ['name', 'age'], { unique: false });
        },
    },
    {
        name: 'a length-prefixed index',
        source: `${I}length_prefixed_index`,
        providers: ['mysql'],
        steps: [
            `model A {
                id Int    @id
                a  String @db.Text
                b  String @db.Text
                @@index([a(length: 30), b(length: 20)])
            }`,
        ],
        assert: async ({ physical, raw }) => {
            expectIndex(physical, 'A', ['a', 'b'], { unique: false, name: 'A_a_b_idx' });
            expect(await mysqlKeyLengths(raw, 'A', 'A_a_b_idx')).toEqual({ a: 30, b: 20 });
        },
    },
    {
        name: 'a length-prefixed unique',
        source: `${I}length_prefixed_unique`,
        providers: ['mysql'],
        steps: [
            `model A {
                id Int    @id
                a  String @db.Text
                b  String @db.Text
                @@unique([a(length: 30), b(length: 20)])
            }`,
        ],
        assert: async ({ physical, raw }) => {
            expectIndex(physical, 'A', ['a', 'b'], { unique: true, name: 'A_a_b_key' });
            expect(await mysqlKeyLengths(raw, 'A', 'A_a_b_key')).toEqual({ a: 30, b: 20 });
        },
    },
    {
        name: 'removing the length prefix of a unique',
        source: `${I}removal_length_prefix_unique`,
        providers: ['mysql'],
        steps: [
            `model A {
                id Int    @id
                a  String @db.VarChar(255)
                b  String @db.VarChar(255)
                @@unique([a(length: 30), b(length: 20)])
            }`,
            `model A {
                id Int    @id
                a  String @db.VarChar(255)
                b  String @db.VarChar(255)
                @@unique([a, b])
            }`,
        ],
        assert: async ({ raw }) => {
            expect(await mysqlKeyLengths(raw, 'A', 'A_a_b_key')).toEqual({ a: null, b: null });
        },
    },
    {
        name: 'removing the length prefix of an index',
        source: `${I}removal_length_prefix_index`,
        providers: ['mysql'],
        steps: [
            `model A {
                id Int    @id
                a  String @db.VarChar(255)
                b  String @db.VarChar(255)
                @@index([a(length: 30), b(length: 20)])
            }`,
            `model A {
                id Int    @id
                a  String @db.VarChar(255)
                b  String @db.VarChar(255)
                @@index([a, b])
            }`,
        ],
        assert: async ({ raw }) => {
            expect(await mysqlKeyLengths(raw, 'A', 'A_a_b_idx')).toEqual({ a: null, b: null });
        },
    },
    {
        name: 'a descending compound index',
        source: `${I}descending_compound_index`,
        steps: [
            `model A {
                id Int @id
                a  Int
                b  Int
                @@index([a, b(sort: Desc)])
            }`,
        ],
        assert: async ({ physical, provider, raw }) => {
            expectIndex(physical, 'A', ['a', 'b'], { unique: false, name: 'A_a_b_idx' });
            expect(await indexDescending(raw, provider, 'A', 'A_a_b_idx')).toEqual({ a: false, b: true });
        },
    },
    {
        name: 'a descending compound unique',
        source: `${I}descending_compound_unique`,
        steps: [
            `model A {
                id Int @id
                a  Int
                b  Int
                @@unique([a, b(sort: Desc)])
            }`,
        ],
        assert: async ({ physical, provider, raw }) => {
            expectIndex(physical, 'A', ['a', 'b'], { unique: true, name: 'A_a_b_key' });
            expect(await indexDescending(raw, provider, 'A', 'A_a_b_key')).toEqual({ a: false, b: true });
        },
    },
    {
        name: 'a descending unique',
        source: `${I}descending_unique`,
        steps: [
            `model A {
                id Int @id
                a  Int @unique(sort: Desc)
            }`,
        ],
        assert: async ({ provider, raw }) => {
            expect(await indexDescending(raw, provider, 'A', 'A_a_key')).toEqual({ a: true });
        },
    },
    {
        name: 'removing the sort order of a unique',
        source: `${I}removal_descending_unique`,
        steps: [
            `model A {
                id Int @id
                a  Int @unique(sort: Desc)
            }`,
            `model A {
                id Int @id
                a  Int @unique
            }`,
        ],
        assert: async ({ provider, raw }) => {
            expect(await indexDescending(raw, provider, 'A', 'A_a_key')).toEqual({ a: false });
        },
    },
    {
        name: 'a unique becomes the primary key',
        source: `${I}changing_unique_to_pk_works`,
        steps: [
            `model A {
                id   Int     @unique
                name String?
            }
            model B {
                x Int
                y Int
                @@unique([x, y])
            }`,
            `model A {
                id Int @id
            }
            model B {
                x Int
                y Int
                @@id([x, y])
            }`,
        ],
        expect: 'warns-data-loss',
        knownGap: [
            PUSH_PK_GAP,
            {
                reason: 'adding a primary key entirely is unsupported on pg/mysql (TODO.md §1)',
                providers: ['postgresql', 'mysql'],
                flows: ['dev', 'deploy'],
            },
        ],
        assert: ({ physical }) => {
            expectPrimaryKey(physical, 'A', ['id']);
            expectPrimaryKey(physical, 'B', ['x', 'y']);
        },
    },

    // #endregion

    // #region schema_push/mod.rs

    {
        name: 'an index and a unique on the same field do not collide',
        source: `${P}indexes_and_unique_constraints_on_the_same_field_do_not_collide`,
        steps: [
            `model User {
                id    BigInt @id @default(autoincrement())
                email String @unique
                name  String
                @@index([email])
            }`,
        ],
        assert: ({ physical }) => {
            expectIndex(physical, 'User', ['email'], { unique: true, name: 'User_email_key' });
            expect(table(physical, 'User').indexes.some((i) => i.name === 'User_email_idx' && !i.unique)).toBe(true);
        },
    },
    {
        name: 'a multi-column index and unique on the same fields do not collide',
        source: `${P}multi_column_indexes_and_unique_constraints_on_the_same_fields_do_not_collide`,
        steps: [
            `model User {
                id    BigInt @id @default(autoincrement())
                email String
                name  String
                @@index([email, name])
                @@unique([email, name])
            }`,
        ],
        assert: ({ physical }) => {
            const names = table(physical, 'User')
                .indexes.map((i) => i.name)
                .sort();
            expect(names).toEqual(['User_email_name_idx', 'User_email_name_key']);
        },
    },
    {
        name: 'renaming every constraint through map',
        source: `${P}alter_constraint_name_push`,
        steps: (provider) => {
            const namedPk = provider === 'postgresql';
            const singularId = namedPk ? '(map: "CustomId")' : '';
            const compoundId = namedPk ? ', map: "CustomCompoundId"' : '';
            const namedFk = provider === 'sqlite' ? '' : ', map: "CustomFK"';
            return [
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
                    id   Int    @id${singularId}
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
                    A   A      @relation("AtoB", fields: [aId], references: [id]${namedFk})
                    @@index([a, b], map: "AnotherCustomIndex")
                    @@id([a, b]${compoundId})
                }`,
            ];
        },
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical, provider }) => {
            const a = table(physical, 'A');
            const b = table(physical, 'B');
            const has = (t: typeof a, name: string, unique: boolean) =>
                expect(
                    t.indexes.some((i) => i.name === name && i.unique === unique),
                    name,
                ).toBe(true);
            has(a, 'CustomUnique', true);
            has(a, 'CustomCompoundUnique', true);
            has(a, 'CustomIndex', false);
            has(b, 'AnotherCustomIndex', false);
            if (provider === 'postgresql') {
                expect(a.primaryKey?.name).toBe('CustomId');
                expect(b.primaryKey?.name).toBe('CustomCompoundId');
            }
            if (provider !== 'sqlite') {
                expect(b.foreignKeys.map((fk) => fk.name)).toContain('CustomFK');
            }
        },
    },
    {
        name: 'renaming the primary key and adding a column together',
        source: `${P}alter_constraint_name_and_alter_columns_at_same_time_push`,
        providers: ['postgresql'],
        steps: [
            `model A {
                id   Int     @id
                name String?
            }`,
            `model A {
                id       Int     @id(map: "CustomId")
                name     String?
                lastName String?
            }`,
        ],
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical }) => {
            expect(table(physical, 'A').primaryKey?.name).toBe('CustomId');
            expect(Object.keys(table(physical, 'A').columns).sort()).toEqual(['id', 'lastName', 'name']);
        },
    },
    {
        name: 'index names in the sqlite_ namespace',
        source: `${P}sqlite_reserved_name_space_can_be_used`,
        providers: ['sqlite'],
        steps: [
            `model A {
                name     String @unique(map: "sqlite_unique")
                lastName String
                @@unique([name, lastName], map: "sqlite_compound_unique")
                @@index([lastName], map: "sqlite_index")
            }`,
        ],
        assert: ({ physical }) => {
            const names = table(physical, 'A').indexes.map((i) => i.name);
            expect(names).toEqual(expect.arrayContaining(['sqlite_unique', 'sqlite_compound_unique', 'sqlite_index']));
        },
    },
    {
        name: 'a primary key and a foreign key share a name on Postgres',
        source: `${P}duplicate_primary_and_foreign_key_name_across_models_work_on_postgres`,
        providers: ['postgresql'],
        steps: [
            `model A {
                id Int @id(map: "foo")
                bs B[]
            }
            model B {
                id  Int @id
                aId Int
                a   A   @relation(fields: [aId], references: [id], map: "foo")
            }`,
        ],
        assert: ({ physical }) => {
            expect(table(physical, 'A').primaryKey?.name).toBe('foo');
            expectForeignKey(physical, 'B', ['aId'], { table: 'A', name: 'foo' });
        },
    },
    {
        name: 'two tables use the same index name on MySQL',
        source: `${P}duplicate_constraint_names_across_models_work_on_mysql`,
        providers: ['mysql'],
        steps: [
            `model User {
                id Int @id
                @@index([id], name: "MyName")
            }
            model Post {
                id Int @id
                @@index([id], name: "MyName")
            }`,
        ],
        assert: ({ physical }) => {
            expectIndex(physical, 'User', ['id'], { name: 'MyName' });
            expectIndex(physical, 'Post', ['id'], { name: 'MyName' });
        },
    },
    {
        // upstream: a second `migrate dev` on the same schema creates no migration; the runner's
        // idempotency invariant checks exactly that
        name: 'implicit many-to-many indexes with truncated names are not renamed',
        source: `${P}implicit_relations_indices_are_not_renamed_unnecessarily`,
        providers: ['postgresql'],
        steps: [
            `model UserThisIsWayTooLongAndWillLeadToProblemsDownTheRoad {
                id    Int                                                  @id
                posts PostThisIsWayTooLongAndWillLeadToProblemsDownTheRoad[]
            }
            model PostThisIsWayTooLongAndWillLeadToProblemsDownTheRoad {
                id    Int                                                  @id
                users UserThisIsWayTooLongAndWillLeadToProblemsDownTheRoad[]
            }`,
        ],
    },
    {
        name: 'a hand-written MySQL table with DATETIME(6) and a custom index is already in sync',
        source: `${P}mysql_should_diff_column_ordering_correctly_issue_10983`,
        providers: ['mysql'],
        flows: ['push'],
        setupSql: [
            'CREATE TABLE `a` (`id` int(11) NOT NULL AUTO_INCREMENT, `b` datetime(6) DEFAULT NULL, PRIMARY KEY (`id`), KEY `IDX_b` (`b`))',
        ],
        steps: [
            `model a {
                id Int       @id @default(autoincrement())
                b  DateTime? @db.DateTime(6)
                @@index([b], map: "IDX_b")
            }`,
        ],
        assert: ({ changes }) => {
            expect(changes).toEqual([]);
        },
    },
    {
        name: 'a unique and an index starting with the same column',
        source: `${P}issue_repro_extended_indexes`,
        steps: [
            `model HouseholdTaxSettings {
                householdId String
                taxYear     Int
                @@unique([householdId, taxYear])
                @@index([householdId])
            }`,
        ],
        assert: ({ physical }) => {
            expectIndex(physical, 'HouseholdTaxSettings', ['householdId', 'taxYear'], { unique: true });
            expectIndex(physical, 'HouseholdTaxSettings', ['householdId'], { unique: false });
        },
    },
];

describeCases('ported: unique constraints and indexes', CASES);
