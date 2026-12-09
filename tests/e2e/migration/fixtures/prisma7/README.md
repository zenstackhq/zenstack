# Prisma 7 DDL fixtures

Copied unchanged from [`prisma/prisma`](https://github.com/prisma/prisma) at commit `c0b7668`
(2026-12-08), `packages/2-sql-family/2-authoring/contract-prisma7/test/fixtures/`, under the
Apache License 2.0 (see `LICENSE` in this folder). Prisma 8 uses them to check that it reads
Prisma 7 schemas and databases faithfully.

Each folder holds a Prisma 7 schema (`schema.prisma`, or a `schema/` folder for multi-file
cases) and `migration.sql`: the SQL that `prisma@7.10.0 migrate diff --from-empty --to-schema
… --script` generates for that schema on PostgreSQL. Upstream's README explains how they were
produced; its `expected-contract.json` files are Prisma 8 internals and were not copied.

`ported/prisma7-goldens.test.ts` uses them as pinned goldens: it applies `migration.sql` to an
empty database and checks that the native engine builds the same database from the schema, and
that `db push` finds nothing to change on Prisma's. No live Prisma is needed.

The two `source-*` folders come from the same commit's
`test/integration/test/fixtures/prisma7-source/{citext,unsupported-not-catalog-form}/`. The only
addition is `source-citext/setup.sql` (`CREATE EXTENSION citext`), which upstream's README says
to run before `migration.sql`; the test runs it on both databases.

Not copied: the fixtures that use multiple schemas (`@@schema`), PostgreSQL extensions, or that
interpret to diagnostics instead of a schema (no `migration.sql`) — none of these are
expressible in ZModel.
