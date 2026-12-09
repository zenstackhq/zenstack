import { describeCases, type MigrationCase } from '../support/case-runner';
import {
    ACTION,
    column,
    expectColumnFamily,
    expectForeignKey,
    expectForeignKeyCount,
    expectIndex,
    expectIndexCount,
    expectNoColumn,
    expectPrimaryKey,
    PUSH_ALTER_GAP,
    PUSH_PK_GAP,
    table,
} from '../support/assertions';
import { expect } from 'vitest';

/**
 * Relations and foreign keys, ported from Prisma's schema-engine suite
 * (`prisma/prisma-engines` @ d1b3f37, `schema-engine/sql-migration-tests/tests/migrations/
 * {relations,foreign_keys}.rs`, Apache-2.0). Each case names its upstream test in `source`.
 * Schemas are copied with only the changes ZModel needs; the upstream `assert_*` checks are
 * expressed with `support/assertions.ts`. Default referential actions are Prisma's: required
 * relations `ON DELETE RESTRICT ON UPDATE CASCADE`, optional ones `ON DELETE SET NULL`.
 */

const SRC = 'prisma-engines:migrations/relations.rs#';
const FK_SRC = 'prisma-engines:migrations/foreign_keys.rs#';

const referentialActionCases = (
    kind: 'onDelete' | 'onUpdate',
    actions: [string, string][],
    idType: 'Int' | 'BigInt',
): MigrationCase[] =>
    actions.map(([action, expected]) => ({
        name: `${kind}: ${action}`,
        source: `${SRC}${kind === 'onDelete' ? 'on_delete' : 'on_update'}_referential_actions_should_work`,
        steps: [
            `model A {
                id ${idType} @id @default(autoincrement())
                b  B[]
            }
            model B {
                id  ${idType} @id
                aId ${idType}?
                a   A? @relation(fields: [aId], references: [id], ${kind}: ${action})
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId'], {
                table: 'A',
                columns: ['id'],
                [kind]: expected,
            });
        },
    }));

const CASES: MigrationCase[] = [
    // #region join tables

    {
        name: 'adding a many-to-many relation creates a Prisma-style join table',
        source: `${SRC}adding_a_many_to_many_relation_must_result_in_a_prisma_style_relation_table`,
        steps: [
            `model A {
                id Int @id
                bs B[]
            }
            model B {
                id String @id
                as A[]
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, '_AToB').columns)).toHaveLength(2);
            expectColumnFamily(physical, '_AToB', 'A', 'int');
            expectColumnFamily(physical, '_AToB', 'B', 'string');
            for (const [col, ref] of [
                ['A', 'A'],
                ['B', 'B'],
            ] as const) {
                expectForeignKey(physical, '_AToB', [col], {
                    table: ref,
                    columns: ['id'],
                    onDelete: ACTION.cascade,
                    onUpdate: ACTION.cascade,
                });
            }
        },
    },
    {
        name: 'a many-to-many relation with a custom name',
        source: `${SRC}adding_a_many_to_many_relation_with_custom_name_must_work`,
        steps: [
            `model A {
                id Int @id
                bs B[] @relation(name: "my_relation")
            }
            model B {
                id Int @id
                as A[] @relation(name: "my_relation")
            }`,
        ],
        assert: ({ physical }) => {
            expect(Object.keys(table(physical, '_my_relation').columns)).toHaveLength(2);
            expectForeignKeyCount(physical, '_my_relation', 2);
            expectForeignKey(physical, '_my_relation', ['A'], { table: 'A', columns: ['id'] });
            expectForeignKey(physical, '_my_relation', ['B'], { table: 'B', columns: ['id'] });
        },
    },
    {
        name: 'an unrelated change does not recreate the join table index',
        source: `${SRC}migrations_with_many_to_many_related_models_must_not_recreate_indexes`,
        steps: [
            `model User {
                id String    @id @default(cuid())
                p  Profile[]
            }
            model Profile {
                id     String  @id @default(cuid())
                userId String
                user   User    @relation(fields: [userId], references: [id])
                skills Skill[]
            }
            model Skill {
                id       String    @id @default(cuid())
                profiles Profile[]
            }`,
            `model User {
                id        String    @id @default(cuid())
                someField String?
                p         Profile[]
            }
            model Profile {
                id     String  @id @default(cuid())
                userId String
                user   User    @relation(fields: [userId], references: [id])
                skills Skill[]
            }
            model Skill {
                id       String    @id @default(cuid())
                profiles Profile[]
            }`,
        ],
        assert: ({ physical, provider }) => {
            if (provider === 'postgresql') {
                expectPrimaryKey(physical, '_ProfileToSkill', ['A', 'B'], '_ProfileToSkill_AB_pkey');
            } else {
                expectIndex(physical, '_ProfileToSkill', ['A', 'B'], {
                    unique: true,
                    name: '_ProfileToSkill_AB_unique',
                });
            }
        },
    },
    {
        name: 'a join table between models with compound primary keys (explicit)',
        source: `${SRC}join_tables_between_models_with_compound_primary_keys_must_work`,
        steps: [
            `model Human {
                firstName String
                lastName  String
                cats      HumanToCat[]
                @@id([firstName, lastName])
            }
            model HumanToCat {
                human_firstName String
                human_lastName  String
                cat_id          String
                cat             Cat   @relation(fields: [cat_id], references: [id])
                human           Human @relation(fields: [human_firstName, human_lastName], references: [firstName, lastName])
                @@unique([cat_id, human_firstName, human_lastName], name: "joinTableUnique")
                @@index([human_firstName, human_lastName], name: "joinTableIndex")
            }
            model Cat {
                id     String       @id
                humans HumanToCat[]
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'HumanToCat', ['human_firstName', 'human_lastName'], {
                table: 'Human',
                columns: ['firstName', 'lastName'],
                onDelete: ACTION.restrict,
            });
            expectForeignKey(physical, 'HumanToCat', ['cat_id'], {
                table: 'Cat',
                columns: ['id'],
                onDelete: ACTION.restrict,
            });
            expectIndexCount(physical, 'HumanToCat', 2);
            expectIndex(physical, 'HumanToCat', ['cat_id', 'human_firstName', 'human_lastName'], { unique: true });
            expectIndex(physical, 'HumanToCat', ['human_firstName', 'human_lastName'], { unique: false });
        },
    },
    {
        name: 'a join table between models with mapped compound primary keys',
        source: `${SRC}join_tables_between_models_with_mapped_compound_primary_keys_must_work`,
        steps: [
            `model Human {
                firstName String @map("the_first_name")
                lastName  String @map("the_last_name")
                cats      HumanToCat[]
                @@id([firstName, lastName])
            }
            model HumanToCat {
                human_the_first_name String
                human_the_last_name  String
                cat_id               String
                cat                  Cat   @relation(fields: [cat_id], references: [id])
                human                Human @relation(fields: [human_the_first_name, human_the_last_name], references: [firstName, lastName])
                @@unique([human_the_first_name, human_the_last_name, cat_id], name: "joinTableUnique")
                @@index([cat_id])
            }
            model Cat {
                id     String       @id
                humans HumanToCat[]
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'HumanToCat', ['human_the_first_name', 'human_the_last_name'], {
                table: 'Human',
                columns: ['the_first_name', 'the_last_name'],
            });
            expectForeignKey(physical, 'HumanToCat', ['cat_id'], { table: 'Cat', columns: ['id'] });
            expectIndexCount(physical, 'HumanToCat', 2);
        },
    },

    // #endregion

    // #region inline relations

    {
        name: 'an inline relation creates a foreign key in the model table',
        source: `${SRC}adding_an_inline_relation_must_result_in_a_foreign_key_in_the_model_table`,
        steps: [
            `model A {
                id  Int @id
                bid Int
                cid Int?
                b   B   @relation(fields: [bid], references: [id])
                c   C?  @relation(fields: [cid], references: [id])
            }
            model B {
                id Int @id
                a  A[]
            }
            model C {
                id Int @id
                a  A[]
            }`,
        ],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'A', 'bid', 'int');
            expect(column(physical, 'A', 'bid').nullable).toBe(false);
            expect(column(physical, 'A', 'cid').nullable).toBe(true);
            expectForeignKeyCount(physical, 'A', 2);
            expectForeignKey(physical, 'A', ['bid'], {
                table: 'B',
                columns: ['id'],
                onUpdate: ACTION.cascade,
                onDelete: ACTION.restrict,
            });
            expectForeignKey(physical, 'A', ['cid'], { table: 'C', columns: ['id'] });
        },
    },
    {
        name: 'a mapped foreign key column',
        source: `${SRC}specifying_a_db_name_for_an_inline_relation_must_work`,
        steps: [
            `model A {
                id         Int @id
                b_id_field Int @map("b_column")
                b          B   @relation(fields: [b_id_field], references: [id])
            }
            model B {
                id Int @id
                a  A[]
            }`,
        ],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'A', 'b_column', 'int');
            expectForeignKeyCount(physical, 'A', 1);
            expectForeignKey(physical, 'A', ['b_column'], { table: 'B', columns: ['id'] });
        },
    },
    {
        name: 'changing the type of a field a foreign key references',
        source: `${SRC}changing_the_type_of_a_field_referenced_by_a_fk_must_work`,
        steps: [
            `model A {
                id   Int @id
                b_id Int
                b    B   @relation(fields: [b_id], references: [uniq])
            }
            model B {
                uniq Int    @unique
                name String
                a    A[]
            }`,
            `model A {
                id   Int    @id
                b_id String
                b    B      @relation(fields: [b_id], references: [uniq])
            }
            model B {
                uniq String @unique @default(cuid())
                name String
                a    A[]
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'A', 'b_id', 'string');
            expectForeignKey(physical, 'A', ['b_id'], { table: 'B', columns: ['uniq'] });
        },
    },
    {
        name: 'an inline relation to a model with a string id',
        source: `${SRC}adding_an_inline_relation_to_a_model_with_an_exotic_id_type`,
        steps: [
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
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'A', 'b_id', 'string');
            expectForeignKeyCount(physical, 'A', 1);
            expectForeignKey(physical, 'A', ['b_id'], {
                table: 'B',
                columns: ['id'],
                onUpdate: ACTION.cascade,
                onDelete: ACTION.restrict,
            });
        },
    },
    {
        name: 'removing an inline relation',
        source: `${SRC}removing_an_inline_relation_must_work`,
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
                id Int @id
            }
            model B {
                id Int @id
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'A', 0);
            expectIndexCount(physical, 'A', 0);
            expectNoColumn(physical, 'A', 'b_id');
        },
    },
    {
        name: 'a compound foreign key keeps the referenced column order',
        source: `${SRC}compound_foreign_keys_should_work_in_correct_order`,
        steps: [
            `model A {
                id Int @id
                b  Int
                a  Int
                d  Int
                bb B   @relation(fields: [a, b, d], references: [a_id, b_id, d_id])
            }
            model B {
                b_id Int
                a_id Int
                d_id Int
                a    A[]
                @@id([a_id, b_id, d_id])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'A', 1);
            expectForeignKey(physical, 'A', ['a', 'b', 'd'], {
                table: 'B',
                columns: ['a_id', 'b_id', 'd_id'],
                onDelete: ACTION.restrict,
                onUpdate: ACTION.cascade,
            });
        },
    },
    {
        name: 'moving an inline relation to the other side',
        source: `${SRC}moving_an_inline_relation_to_the_other_side_must_work`,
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
                id Int @id
                b  B[]
            }
            model B {
                id   Int @id
                a_id Int
                a    A   @relation(fields: [a_id], references: [id])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'B', 1);
            expectForeignKey(physical, 'B', ['a_id'], {
                table: 'A',
                columns: ['id'],
                onDelete: ACTION.restrict,
                onUpdate: ACTION.cascade,
            });
            expectForeignKeyCount(physical, 'A', 0);
            expectIndexCount(physical, 'A', 0);
        },
    },
    {
        name: 'a relation referencing a non-id unique field',
        source: `${SRC}relations_can_reference_arbitrary_unique_fields`,
        steps: [
            `model User {
                id    Int       @id
                email String    @unique
                a     Account[]
            }
            model Account {
                id   Int    @id
                uem  String
                user User   @relation(fields: [uem], references: [email])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Account', 1);
            expectForeignKey(physical, 'Account', ['uem'], { table: 'User', columns: ['email'] });
        },
    },
    {
        name: 'a relation referencing a non-id unique field, with maps',
        source: `${SRC}relations_can_reference_arbitrary_unique_fields_with_maps`,
        steps: [
            `model User {
                id       Int       @id
                email    String    @unique @map("emergency-mail")
                accounts Account[]
                @@map("users")
            }
            model Account {
                id   Int    @id
                uem  String @map("user-id")
                user User   @relation(fields: [uem], references: [email])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Account', 1);
            expectForeignKey(physical, 'Account', ['user-id'], { table: 'users', columns: ['emergency-mail'] });
        },
    },
    {
        name: 'a relation referencing multiple fields',
        source: `${SRC}relations_can_reference_multiple_fields`,
        steps: [
            `model User {
                id    Int       @id
                email String
                age   Int
                a     Account[]
                @@unique([email, age])
            }
            model Account {
                id       Int    @id
                usermail String
                userage  Int
                user     User   @relation(fields: [usermail, userage], references: [email, age])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Account', 1);
            expectForeignKey(physical, 'Account', ['usermail', 'userage'], {
                table: 'User',
                columns: ['email', 'age'],
            });
        },
    },
    {
        name: 'a multi-field relation with maps on both sides',
        source: `${SRC}a_relation_with_mappings_on_both_sides_can_reference_multiple_fields`,
        steps: [
            `model User {
                id    Int       @id
                email String    @map("emergency-mail")
                age   Int       @map("birthdays-count")
                a     Account[]
                @@unique([email, age])
                @@map("users")
            }
            model Account {
                id       Int    @id
                usermail String @map("emergency-mail-fk-1")
                userage  Int    @map("age-fk2")
                user     User   @relation(fields: [usermail, userage], references: [email, age])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'Account', ['emergency-mail-fk-1', 'age-fk2'], {
                table: 'users',
                columns: ['emergency-mail', 'birthdays-count'],
            });
        },
    },
    {
        name: 'a multi-field relation with maps on the referenced side',
        source: `${SRC}relations_with_mappings_on_referenced_side_can_reference_multiple_fields`,
        steps: [
            `model User {
                id    Int       @id
                email String    @map("emergency-mail")
                age   Int       @map("birthdays-count")
                a     Account[]
                @@unique([email, age])
                @@map("users")
            }
            model Account {
                id        Int    @id
                useremail String
                userage   Int
                user      User   @relation(fields: [useremail, userage], references: [email, age])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'Account', ['useremail', 'userage'], {
                table: 'users',
                columns: ['emergency-mail', 'birthdays-count'],
            });
        },
    },
    {
        name: 'a multi-field relation with maps on the referencing side',
        source: `${SRC}relations_with_mappings_on_referencing_side_can_reference_multiple_fields`,
        steps: [
            `model User {
                id    Int       @id
                email String
                age   Int
                a     Account[]
                @@unique([email, age])
                @@map("users")
            }
            model Account {
                id         Int    @id
                user_email String @map("emergency-mail-fk1")
                user_age   Int    @map("age-fk2")
                user       User   @relation(fields: [user_email, user_age], references: [email, age])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'Account', ['emergency-mail-fk1', 'age-fk2'], {
                table: 'users',
                columns: ['email', 'age'],
            });
        },
    },
    {
        name: 'a relation to a model with a compound primary key',
        source: `${SRC}references_to_models_with_compound_primary_keys_must_work`,
        steps: [
            `model User {
                firstName String
                lastName  String
                pets      Pet[]
                @@id([firstName, lastName])
            }
            model Pet {
                id              String @id
                human_firstName String
                human_lastName  String
                human           User   @relation(fields: [human_firstName, human_lastName], references: [firstName, lastName])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Pet', 1);
            expectForeignKey(physical, 'Pet', ['human_firstName', 'human_lastName'], {
                table: 'User',
                columns: ['firstName', 'lastName'],
            });
        },
    },
    {
        name: 'removing a relation field with a mapped foreign key column',
        source: `${SRC}removing_a_relation_field_must_work`,
        steps: [
            `model User {
                id         String  @id @default(cuid())
                address_id String  @map("address_name")
                address    Address @relation(fields: [address_id], references: [id])
            }
            model Address {
                id     String @id @default(cuid())
                street String
                u      User[]
            }`,
            `model User {
                id String @id @default(cuid())
            }
            model Address {
                id     String @id @default(cuid())
                street String
            }`,
        ],
        assert: ({ physical }) => {
            expectNoColumn(physical, 'User', 'address_name');
        },
    },
    {
        // upstream adds the unique constraints with `--force` and checks Prisma's "unique
        // constraint will be added" warnings; here the end state is what's checked. The models
        // lose their primary key, which the engine can only do on SQLite (rebuild).
        name: 'adding mutual references on existing tables',
        source: `${SRC}adding_mutual_references_on_existing_tables_works`,
        steps: [
            `model A {
                id Int @id
            }
            model B {
                id Int @id
            }`,
            `model A {
                id      Int
                name    String @unique
                b_email String
                brel    B      @relation("AtoB", fields: [b_email], references: [email], onDelete: NoAction, onUpdate: NoAction)
                b       B[]    @relation("BtoA")
            }
            model B {
                id     Int
                email  String @unique
                a_name String
                arel   A      @relation("BtoA", fields: [a_name], references: [name], onDelete: NoAction, onUpdate: NoAction)
                a      A[]    @relation("AtoB")
            }`,
        ],
        knownGap: [
            PUSH_PK_GAP,
            {
                reason: 'removing a primary key entirely is unsupported on pg/mysql (TODO.md §1)',
                providers: ['postgresql', 'mysql'],
                flows: ['dev', 'deploy'],
            },
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'A', ['b_email'], {
                table: 'B',
                columns: ['email'],
                onDelete: ACTION.noAction,
                onUpdate: ACTION.noAction,
            });
            expectForeignKey(physical, 'B', ['a_name'], {
                table: 'A',
                columns: ['name'],
                onDelete: ACTION.noAction,
                onUpdate: ACTION.noAction,
            });
        },
    },

    // #endregion

    // #region referential actions

    ...referentialActionCases(
        'onDelete',
        [
            ['SetNull', ACTION.setNull],
            ['Cascade', ACTION.cascade],
            ['NoAction', ACTION.noAction],
        ],
        'Int',
    ),
    ...referentialActionCases(
        'onUpdate',
        [
            ['NoAction', ACTION.noAction],
            ['SetNull', ACTION.setNull],
            ['Cascade', ACTION.cascade],
        ],
        'BigInt',
    ),
    {
        // MySQL (InnoDB) accepts SET DEFAULT but silently enforces it as NO ACTION / RESTRICT
        name: 'onDelete: SetDefault',
        source: `${SRC}on_delete_set_default_should_work`,
        providers: ['postgresql', 'sqlite'],
        steps: [
            `model A {
                id Int @id
                b  B[]
            }
            model B {
                id  Int @id
                aId Int
                a   A   @relation(fields: [aId], references: [id], onDelete: SetDefault)
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId'], { table: 'A', columns: ['id'], onDelete: ACTION.setDefault });
        },
    },
    {
        name: 'onUpdate: SetDefault',
        source: `${SRC}on_update_set_default_should_work`,
        providers: ['postgresql', 'sqlite'],
        steps: [
            `model A {
                id Int @id
                b  B[]
            }
            model B {
                id  Int @id
                aId Int
                a   A   @relation(fields: [aId], references: [id], onUpdate: SetDefault)
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId'], { table: 'A', columns: ['id'], onUpdate: ACTION.setDefault });
        },
    },
    {
        name: 'onDelete: Restrict',
        source: `${SRC}on_delete_restrict_should_work`,
        steps: [
            `model A {
                id Int @id
                b  B[]
            }
            model B {
                id  Int @id
                aId Int
                a   A   @relation(fields: [aId], references: [id], onDelete: Restrict)
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId'], { table: 'A', columns: ['id'], onDelete: ACTION.restrict });
        },
    },
    {
        name: 'onUpdate: Restrict',
        source: `${SRC}on_update_restrict_should_work`,
        steps: [
            `model A {
                id Int @id
                b  B[]
            }
            model B {
                id  Int @id
                aId Int
                a   A   @relation(fields: [aId], references: [id], onUpdate: Restrict)
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId'], { table: 'A', columns: ['id'], onUpdate: ACTION.restrict });
        },
    },
    {
        name: 'default actions of a required relation',
        source: `${SRC}on_delete_required_default_action + on_update_required_default_action`,
        steps: [
            `model A {
                id Int @id
                b  B[]
            }
            model B {
                id  Int @id
                aId Int
                a   A   @relation(fields: [aId], references: [id])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId'], {
                table: 'A',
                columns: ['id'],
                onDelete: ACTION.restrict,
                onUpdate: ACTION.cascade,
            });
        },
    },
    {
        name: 'default actions of an optional relation',
        source: `${SRC}on_delete_optional_default_action + on_update_optional_default_action`,
        steps: [
            `model A {
                id Int @id
                b  B[]
            }
            model B {
                id  Int  @id
                aId Int?
                a   A?   @relation(fields: [aId], references: [id])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId'], {
                table: 'A',
                columns: ['id'],
                onDelete: ACTION.setNull,
                onUpdate: ACTION.cascade,
            });
        },
    },
    {
        name: 'default onDelete of a compound relation with only optional columns',
        source: `${SRC}on_delete_compound_optional_optional_default_action`,
        steps: [
            `model A {
                id  Int @id
                id2 Int
                b   B[]
                @@unique([id, id2])
            }
            model B {
                id   Int  @id
                aId1 Int?
                aId2 Int?
                a    A?   @relation(fields: [aId1, aId2], references: [id, id2])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId1', 'aId2'], {
                table: 'A',
                columns: ['id', 'id2'],
                onDelete: ACTION.setNull,
            });
        },
    },
    {
        name: 'default onDelete of a compound relation with a required column',
        source: `${SRC}on_delete_compound_required_optional_default_action_with_restrict`,
        steps: [
            `model A {
                id  Int @id
                id2 Int
                b   B[]
                @@unique([id, id2])
            }
            model B {
                id   Int  @id
                aId1 Int?
                aId2 Int
                a    A?   @relation(fields: [aId1, aId2], references: [id, id2])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'B', ['aId1', 'aId2'], {
                table: 'A',
                columns: ['id', 'id2'],
                onDelete: ACTION.restrict,
            });
        },
    },

    // #endregion

    // #region foreign keys (foreign_keys.rs)

    {
        name: 'the foreign key of a one-to-one relation has a unique index',
        source: `${FK_SRC}foreign_keys_of_inline_one_to_one_relations_have_a_unique_constraint`,
        steps: [
            `model Cat {
                id  Int  @id
                box Box?
            }
            model Box {
                id     Int @id
                cat_id Int @unique
                cat    Cat @relation(fields: [cat_id], references: [id])
            }`,
        ],
        assert: ({ physical }) => {
            expectIndexCount(physical, 'Box', 1);
            expectIndex(physical, 'Box', ['cat_id'], { unique: true, name: 'Box_cat_id_key' });
        },
    },
    {
        name: 'foreign keys are added with new columns on existing tables',
        source: `${FK_SRC}foreign_keys_are_added_on_existing_tables`,
        steps: [
            `model User {
                id    Int    @id
                email String @unique
            }
            model Account {
                id Int @id
            }`,
            `model User {
                id    Int       @id
                email String    @unique
                a     Account[]
            }
            model Account {
                id         Int    @id
                user_email String
                user       User   @relation(fields: [user_email], references: [email])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Account', 1);
            expectForeignKey(physical, 'Account', ['user_email'], { table: 'User', columns: ['email'] });
        },
    },
    {
        name: 'foreign keys are added on existing columns',
        source: `${FK_SRC}foreign_keys_can_be_added_on_existing_columns`,
        steps: [
            `model User {
                id    Int    @id
                email String @unique
            }
            model Account {
                id         Int    @id
                user_email String
            }`,
            `model User {
                id    Int       @id
                email String    @unique
                a     Account[]
            }
            model Account {
                id         Int    @id
                user_email String
                user       User   @relation(fields: [user_email], references: [email])
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Account', 1);
            expectForeignKey(physical, 'Account', ['user_email'], { table: 'User', columns: ['email'] });
        },
    },
    {
        name: 'foreign keys are dropped from columns that stay',
        source: `${FK_SRC}foreign_keys_can_be_dropped_on_existing_columns`,
        steps: [
            `model User {
                id    Int       @id
                email String    @unique
                a     Account[]
            }
            model Account {
                id         Int    @id
                user_email String
                user       User   @relation(fields: [user_email], references: [email])
            }`,
            `model User {
                id    Int    @id
                email String @unique
            }
            model Account {
                id         Int    @id
                user_email String
            }`,
        ],
        assert: ({ physical }) => {
            expectForeignKeyCount(physical, 'Account', 0);
        },
    },
    {
        name: 'a scalar field becomes a relation field',
        source: `${FK_SRC}changing_a_scalar_field_to_a_relation_field_must_work`,
        steps: [
            `model A {
                id Int    @id
                b  String
            }
            model B {
                id Int @id
            }`,
            `model A {
                id    Int @id
                b     Int @unique
                b_rel B   @relation(fields: [b], references: [id])
            }
            model B {
                id Int @id
                a  A?
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'A', 'b', 'int');
            expectForeignKey(physical, 'A', ['b'], { table: 'B', columns: ['id'] });
        },
    },
    {
        name: 'a relation field becomes a scalar field',
        source: `${FK_SRC}changing_a_relation_field_to_a_scalar_field_must_work`,
        steps: [
            `model A {
                id    Int @id
                b     Int @unique
                b_rel B   @relation(fields: [b], references: [id])
            }
            model B {
                id Int @id
                a  A?
            }`,
            `model A {
                id Int    @id
                b  String
            }
            model B {
                id Int @id
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expectColumnFamily(physical, 'A', 'b', 'string');
            expectForeignKeyCount(physical, 'A', 0);
        },
    },
    {
        name: 'a foreign key column goes nullable -> required -> nullable',
        source: `${FK_SRC}changing_a_foreign_key_constrained_column_from_nullable_to_required_and_back_works`,
        steps: [
            `model Student {
                id       String  @id @default(cuid())
                name     String
                career   Career? @relation(fields: [careerId], references: [id])
                careerId String?
            }
            model Career {
                id       String    @id @default(cuid())
                name     String
                students Student[]
            }`,
            `model Student {
                id       String @id @default(cuid())
                name     String
                career   Career @relation(fields: [careerId], references: [id])
                careerId String
            }
            model Career {
                id       String    @id @default(cuid())
                name     String
                students Student[]
            }`,
            `model Student {
                id       String  @id @default(cuid())
                name     String
                career   Career? @relation(fields: [careerId], references: [id])
                careerId String?
            }
            model Career {
                id       String    @id @default(cuid())
                name     String
                students Student[]
            }`,
        ],
        knownGap: [PUSH_ALTER_GAP],
        assert: ({ physical }) => {
            expect(column(physical, 'Student', 'careerId').nullable).toBe(true);
            expectForeignKey(physical, 'Student', ['careerId'], {
                table: 'Career',
                columns: ['id'],
                onDelete: ACTION.setNull,
            });
        },
    },
    {
        name: 'changing every referenced column of a foreign key',
        source: `${FK_SRC}changing_all_referenced_columns_of_foreign_key_works`,
        steps: [
            `model Post {
                id       Int   @id @default(autoincrement())
                author   User? @relation(fields: [authorId], references: [id])
                authorId Int?
            }
            model User {
                id    Int    @id @default(autoincrement())
                posts Post[]
            }`,
            `model Post {
                id       Int   @id @default(autoincrement())
                author   User? @relation(fields: [authorId], references: [uid])
                authorId Int?
            }
            model User {
                uid   Int    @id
                posts Post[]
            }`,
        ],
        knownGap: [PUSH_PK_GAP],
        assert: ({ physical }) => {
            expectForeignKey(physical, 'Post', ['authorId'], { table: 'User', columns: ['uid'] });
        },
    },

    // #endregion
];

describeCases('ported: relations and foreign keys', CASES);
