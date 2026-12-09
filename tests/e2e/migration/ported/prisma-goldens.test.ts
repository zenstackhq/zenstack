import { describeParityCases, type ParityCase } from '../support/parity';

/**
 * Prisma's golden single-migration schemas (`prisma/prisma-engines` @ d1b3f37,
 * `schema-engine/sql-migration-tests/tests/single_migration_tests/`, Apache-2.0), run as parity
 * cases: our engine's database must equal the one Prisma builds from the same schema. Upstream
 * compares the generated SQL text; the parity check compares the resulting databases instead.
 *
 * Not ported: the three multi-schema cases (ZModel has no `@@schema`). The two MySQL
 * constraint-name cases drop upstream's `relationMode = "prisma"` (not in ZModel), so they also
 * cover the foreign key and its index.
 */

const SRC = 'prisma-engines:single_migration_tests/';

const CONSTRAINT_NAMES_EXPLICIT = (fkMap: string) => `model A {
    id   Int    @id
    name String @unique(map: "SingleUnique")
    a    String
    b    String
    B    B[]    @relation("AtoB")
    @@unique([a, b], name: "compound", map: "NamedCompoundUnique")
    @@unique([a, b], map: "UnNamedCompoundUnique")
    @@index([a], map: "SingleIndex")
}
model B {
    a   String
    b   String
    aId Int
    A   A      @relation("AtoB", fields: [aId], references: [id]${fkMap})
    @@index([a, b], map: "CompoundIndex")
    @@id([a, b])
}`;

const CASES: ParityCase[] = [
    {
        name: 'constraint names (sqlite)',
        source: `${SRC}sqlite/constraint_names_basic.prisma`,
        providers: ['sqlite'],
        schema: CONSTRAINT_NAMES_EXPLICIT(''),
    },
    {
        name: 'implicit constraint names (mysql)',
        source: `${SRC}mysql/create_constraint_name_tests_w_implicit_names.prisma`,
        providers: ['mysql'],
        schema: `model A {
            id   Int    @id
            name String @unique
            a    String
            b    String
            B    B[]    @relation("AtoB")
            @@unique([a, b], name: "compound")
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
    },
    {
        name: 'explicit constraint names (mysql)',
        source: `${SRC}mysql/create_constraint_name_tests_w_explicit_names.prisma`,
        providers: ['mysql'],
        schema: CONSTRAINT_NAMES_EXPLICIT(', map: "ForeignKey"'),
    },
    {
        name: 'enum fields with defaults (mysql)',
        source: `${SRC}mysql/enums/enum_fields.prisma`,
        providers: ['mysql'],
        schema: `model MyTable {
            id Int    @id
            k  Kind?  @default(error)
            r  Result @default(succeeded)
        }
        enum Result {
            succeeded
            failed
        }
        enum Kind {
            info
            warning
            error
        }`,
    },
    {
        name: 'scalar lists with an enum and an int id',
        source: `${SRC}postgres/scalar_lists_with_enum_and_int_id.prisma`,
        providers: ['postgresql'],
        schema: `model A {
            id      Int      @id
            strings String[]
            enums   Status[]
        }
        enum Status {
            OK
            ERROR
        }`,
    },
    {
        name: 'an empty dbgenerated() default',
        source: `${SRC}postgres/empty_dbgenerated.prisma`,
        providers: ['postgresql'],
        schema: `model table {
            id            String @id
            hereBeDragons String @default(dbgenerated())
        }`,
    },
    {
        name: 'an empty dbgenerated() default on an Unsupported column',
        source: `${SRC}postgres/empty_unsupported_dbgenerated.prisma`,
        providers: ['postgresql'],
        schema: `model table {
            id            String                   @id
            hereBeDragons Unsupported("tsvector")? @default(dbgenerated())
        }`,
    },
    {
        name: 'a mapped enum',
        source: `${SRC}postgres/enums/mapped_basic.prisma`,
        providers: ['postgresql'],
        schema: `model Avocado {
            id     String   @id
            status Ripeness
        }
        enum Ripeness {
            NOT_RIPE_ENOUGH
            TOO_RIPE
            @@map("avocado_ripeness_status")
        }`,
    },
    {
        name: 'enum fields with defaults (postgresql)',
        source: `${SRC}postgres/enums/enum_fields.prisma`,
        providers: ['postgresql'],
        schema: `model MyTable {
            id Int      @id
            a  Activity @default(SLEEPING)
            k  Kind?    @default(error)
            r  Result   @default(succeeded)
        }
        enum Result {
            succeeded
            failed
        }
        enum Activity {
            DANCING
            SLEEPING
            READING
        }
        enum Kind {
            info
            warning
            error
        }`,
    },
    {
        name: 'a basic enum',
        source: `${SRC}postgres/enums/enum_basic.prisma`,
        providers: ['postgresql'],
        schema: `model Test {
            id   String @id @default(cuid())
            enum MyEnum
        }
        enum MyEnum {
            A
            B
        }`,
    },
];

describeParityCases('ported: Prisma golden single-migration schemas', CASES);
