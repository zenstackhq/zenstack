# Native Migration Engine — Gaps vs Prisma Migrate

Tracking what the native migration engine (`@zenstackhq/migration`) still lacks compared to
`prisma migrate`. Grounded in the current code as of the initial engine implementation.

Ordered by impact. Checkboxes are open items.

## 1. Schema-change coverage (highest impact) — mostly done

`diff.ts` now emits `alter-column` for in-place changes (via attribute-level diffing) with
`ALTER` on pg/mysql and a table rebuild on SQLite. Applied via `migrate dev` / `deploy`.

- [x] `alter-column` type change (`ALTER COLUMN … TYPE` on pg/mysql; SQLite table rebuild)
- [x] Nullability change (SET / DROP NOT NULL)
- [x] Default change (SET / DROP DEFAULT)
- [x] Native type (`@db.*`) change on an existing column (a type change → `alter-column`)
- [x] Enum value **append** (pg `ALTER TYPE … ADD VALUE IF NOT EXISTS`)
- [x] Replace the `columnsEqual` JSON-compare with attribute-level diffing (`alterColumnChanges`)
- [x] Primary key change on **SQLite** (handled by the table rebuild)
- [x] Foreign key add/drop on existing columns; `onDelete`/`onUpdate` change (drop + re-add on
      pg/mysql, rebuild on sqlite)
- [x] Primary key change on **pg/mysql** — composite `@@id` and single-`@id` moves (drop + re-add
      the constraint by its deterministic name; better than Drizzle, which leaves the DROP a
      manual step). Adding/removing a PK entirely is still `unsupported`.
- [x] Enum value **removal / reorder** — pg can't drop enum values in place, so the type is
      recreated Prisma-style (`recreate-enum`): create `<name>_new`, cast every using column
      over (`USING col::text::new`, dropping/restoring column defaults around the cast), swap
      names, drop the old type. Fails at apply time if a removed value is still in the data
      (same as Prisma). SQLite enum value changes are now a no-op (enums are plain text there)
      instead of `unsupported`.
- [x] MySQL enum value changes — lowered to `alter-column` (`MODIFY COLUMN` restating the new
      inline `enum(...)`) per using column, emitted after the table loop so names are
      post-rename; fails at apply time under strict mode if a removed value is still in row data
- [x] Enum **rename** (via the resolver, like tables/columns) — `rename-enum` lowers to a single
      `ALTER TYPE … RENAME TO` on pg (using columns follow the type automatically; value changes
      are reconciled against the renamed type). No DDL on MySQL/SQLite (the enum name isn't
      materialized there), and the mapping suppresses the phantom column type changes that a
      rename would otherwise register (spurious `MODIFY COLUMN` on MySQL, table rebuild on SQLite).
      Without the resolver, the old drop+create fallback on pg still fails when columns use the
      type (no implicit enum→enum cast) — that path remains manual.
- [x] Drop of an **indexed** column (`@unique` / `@@index`) — SQLite's native `DROP COLUMN`
      refuses columns that participate in an index, so those drops take the table-rebuild path
      (like FK columns; Prisma rebuilds for _every_ SQLite column drop). On MySQL/pg the drop
      stays in place, with index drops emitted _before_ column changes (MySQL auto-drops a
      dropped column's index, which would make a trailing `DROP INDEX` fail).
- [x] PK constraint name follows a **table rename** on pg (`rename-primary-key`, emitted right
      after `rename-table`) — pg doesn't rename constraints with the table, which would break
      the `<table>_pkey` convention `drop-primary-key` relies on (in the same migration or any
      later one). MySQL's PK is anonymous and SQLite rebuilds, so neither is affected.
- [x] `@default(dbgenerated("..."))` — captured as a raw-SQL default (`{ kind: 'raw' }`) in the
      snapshot and emitted verbatim as the `DEFAULT` clause on create/add/alter, so pulled
      schemas (`db pull` emits `dbgenerated`) round-trip instead of silently losing the
      default. Argument-less `dbgenerated()` stays a no-op like other generator functions
      (uuid()/cuid()/... are computed client-side by the ORM, by design).
- [x] Implicit **many-to-many join tables** (`_<A>To<B>` / `_<relation name>`) — a pair of list
      relation fields has no model, so the snapshot now synthesizes the join table Prisma-style:
      `A`/`B` columns typed like the referenced ids, cascading FKs, `(A, B)` as the primary key
      on pg (`<table>_AB_pkey`, via the new `TableSnapshot.primaryKeyName`) or a unique index on
      MySQL/SQLite, plus `<table>_B_index`. Before this, a baseline omitted the table, a fresh
      database never got it, and `db push --accept-data-loss` dropped a live one as a stray.
      Covered by the parity suite (incl. native-typed ids and identifier truncation) and
      `many-to-many.test.ts`. A pg database built by Prisma < 6 still has the old
      `<table>_AB_unique` index instead of the primary key: `db push` leaves that index alone
      (it doesn't reconcile primary keys), but nothing converts it to the primary key, so a
      later rename of that join table fails on the missing `<table>_AB_pkey` constraint.
- [x] Index renames after a **table rename** — an index whose name changed but whose
      definition (uniqueness, columns — following column renames) didn't is now renamed in place
      (`rename-index`: `ALTER INDEX … RENAME TO` on pg, `ALTER TABLE … RENAME INDEX` on MySQL)
      instead of drop-old + create-new, which MySQL refused for an index backing a foreign key
      ("Cannot drop index … needed in a foreign key constraint" — hit by renaming a join table).
      SQLite has no `RENAME INDEX` and keeps drop + create (it has no such restriction).
- [x] FK constraint names follow a **table rename** — a foreign key whose definition matches but
      whose (conventional) name changed is renamed: `rename-foreign-key` (`RENAME CONSTRAINT`) on
      pg; on MySQL, which can't rename constraints, a drop + re-add, with the implicit backing
      index (named after the constraint; present iff no explicit index/PK starts with the FK
      columns) renamed alongside. SQLite never addresses FKs by name, so it emits nothing. FK
      identity now also follows a renamed _target_ table, so incoming FKs are no longer
      needlessly dropped and re-added (or, on SQLite, rebuilt). Edge: overlapping composite FKs
      on MySQL can share one implicit index, which the snapshot can't tell apart.
- [x] **Prisma physical-schema parity suite** (`tests/e2e/migration/prisma-parity.test.ts`) —
      for each schema case, builds one DB via our `db push`, one via our `migrate dev`, and a
      Prisma-built reference, then deep-introspects (types, defaults, PKs, index/constraint
      names, FK actions, enums) and compares. Covers scalars, defaults (incl. `dbgenerated`),
      exhaustive `@db.*` native types per provider, relations/actions, keys/indexes, `@map`s,
      enums, and dev-flow evolutions. Fixed two divergences it caught: a redundant unique
      index emitted for compound `@@id` columns, and SQLite `Int @id` missing the implicit
      `AUTOINCREMENT` Prisma always emits. Known unexpressible gap: MySQL Boolean native type
      (ZModel only accepts `@db.Boolean`, Prisma only `@db.TinyInt(1)`); `@db.Citext` excluded
      (needs the citext extension).
- [x] `db push` alter detection — columns present on both sides are compared against the live
      database (`src/live-column.ts`) for type, nullability and default changes, lowered to
      `alter-column` (with the live type as `fromType`) on pg/MySQL or a table rebuild on
      SQLite. pg enum values are reconciled too (append in place, recreate on removal/reorder).
      Comparison is conservative — introspection is lossy (no pg decimal scale, no MySQL
      `unsigned`), so an aspect only one side can express counts as unchanged; the parity suite
      asserts a re-push is a no-op against both our and Prisma-built databases. Lossy changes
      (type changes other than varchar/char widening or enum appends, enum value removals) are
      data loss and need `--accept-data-loss`, like drops. Not covered: auto-increment and array
      changes, and FK action changes on existing FKs (still diffed by columns only).

Already automated: add/drop table, column, index, relation; **rename** table/column/enum (via
the resolver — better than Prisma's drop+create).

## 2. Migration integrity & safety mechanics

We rely on Kysely's migrator (name-only tracking). Missing vs Prisma's `_prisma_migrations`:

- [x] Checksums — a `checksum` column on `zenstack_migration` stores the SHA-256 of each
      applied `migration.ts`; `deploy` refuses (returns an error, applies nothing) if an
      already-applied migration was edited, and backfills checksums for legacy rows. The
      `ignoreChecksumMismatch` engine option skips the refusal and adopts the edited files'
      checksums as canonical. Migrations applied without a recorded checksum (a deploy
      interrupted before `recordChecksums`) are surfaced instead of silently adopted:
      `status` flags them `unverified`, `deploy` lists them in `DeployResult.unverified`
- [x] Atomic `db push` — changes apply inside a single transaction, so a failed push rolls
      back cleanly on pg/sqlite (SQLite FK pragmas are toggled outside the transaction,
      where they're not a no-op). MySQL DDL auto-commits each statement, so partial
      application remains possible there (re-running push self-heals)
- [x] Failed-migration state — only PostgreSQL deploys are transactional (Kysely wraps a deploy
      in one transaction only where its adapter declares transactional DDL; MySQL DDL
      auto-commits, and Kysely's SQLite adapter runs migrations outside a transaction). On MySQL
      and SQLite a migration that fails part-way is recorded in `zenstack_migration_failure`
      (created on first use); `deploy` then refuses (`MIGRATION_FAILED`) until it's resolved with
      `resolve --rolled-back` (clears the record; the next deploy retries) or `--applied`. `status`
      reports it as `failed`. On PostgreSQL the run rolled back, so a retry is safe and nothing is
      recorded. (Also fixed: the default jiti importer cached modules, so a long-lived process
      re-ran a stale `migration.ts` after it was edited.)
- [x] Drift detection in `migrate dev` — `MigrationEngine.detectDrift()` compares the live
      database with the snapshot of the latest applied migration (an empty schema when none is
      applied — e.g. a database that was never baselined), reusing push's live comparison, and
      returns the changes that would restore it (`describeChange` renders them). `migrate dev`
      prints them and offers `migrate reset` interactively; declining, or a non-interactive
      session, continues with a warning — DDL hand-written into a `migration.ts` that the
      snapshot doesn't model also shows up as drift, so it doesn't block. Skipped with
      `--create-only` (stays off the database) and while a migration failure is unresolved.
- [ ] Shadow-database validation (optional — verify the full history replays cleanly from scratch;
      not needed for diffing since snapshots are our recorded state)
- [x] `migration_lock.toml` equivalent (provider guard) — no extra file needed: every
      `snapshot.json` records its provider, so `generate`, `deploy`, `reset` and `detectDrift`
      refuse (`PROVIDER_MISMATCH`) when the latest snapshot's provider differs from the schema's
- [x] Stronger locking — Kysely's migrator already takes a pg advisory lock
      (`pg_advisory_xact_lock`) and a MySQL `GET_LOCK`, but only around its own run, leaving the
      engine's bookkeeping (failure check, checksum verification/recording) open to a concurrent
      deploy — e.g. one retrying a migration another had just recorded as failed. `deploy`,
      `reset` and `resolve` now hold an engine-level lock for their whole duration, on a
      dedicated connection: a session advisory lock on pg, a named `GET_LOCK` on MySQL. SQLite
      has no cross-connection lock (Kysely's adapter takes none, and concurrent deploys broke on
      the tracking-table setup), so an exclusive `<db>.zenstack-migrate.lock` file stands in,
      taken over when its owning pid is gone.

## 3. Data-safety UX

- [x] `migrate dev` data-loss warnings — warnings computed from the snapshot diff (drop
      table/column, sqlite rebuild drops, enum value removals), filtered data-aware against the
      live DB (fail-safe: kept on probe errors), gated by a `confirmDataLoss` hook — interactive
      y/N in `migrate dev`, abort in non-TTY, printed-only with `--create-only`.
- [x] Detect "add required column to a non-empty table" — `dataLossWarnings` now also flags a
      required column added without a DB-level default (incl. one new to a SQLite rebuild), and an
      optional column made required (`nulls` probe: only when it holds NULLs). Probed against
      live data like the other risks, so an empty table doesn't ask; otherwise they go through
      the same confirmation (abort in non-TTY, printed with `--create-only` so the backfill can be
      written into the migration). The message is provider-aware: MySQL silently fills `''`/`0`
      (and fails for types without a zero value, e.g. `datetime`). Also fixed: a SQLite rebuild
      of a _renamed_ table skipped its dropped-column warnings.

## 4. CLI command parity

- [x] `migrate diff` — `MigrationEngine.diff(from, to)` over `empty | schema | migrations |
  database` (the database only as `from`, read through push's live comparison; no rename
      detection). `zen migrate diff --native [--from] [--to] [--script] [--exit-code]` prints a
      summary (`describeChange`) or, with `--script`, SQL — rendered by evaluating the generated
      Kysely body against a recording driver (`renderSql`), so it is exactly what a migration
      runs (verified: the script builds a database identical to `migrate dev`'s). `--exit-code`
      exits 2 on a difference, for CI. Defaults to history → schema (preview the next migration).
- [x] Tie `db pull` to the engine so a pulled schema round-trips to a no-op baseline — the
      snapshot now honors `map:` on `@id`/`@@id` (pg; a single named `@id` becomes a named
      table-level constraint), `@unique`/`@@unique` and `@relation` (it already did on
      `@@index`), and a PK constraint name change (table rename or `map:`) is a
      `rename-primary-key`. Pull decides "off convention" with the engine's own naming functions
      (incl. identifier truncation) and emits `@id`/`@@id(map:)` on pg. Introspection fixes along
      the way: SQLite now reports single-column unique index names, and MySQL reported the
      column name instead of the unique index's. Verified: push → pull → baseline → `migrate
    diff --from database` and `db push` are no-ops on all three providers.
- [x] `resolve --rolled-back` — clears a recorded failure so the next deploy retries the
      migration (see failed-migration state, §2)
- [ ] First-class squash/consolidate flow (we have `baseline`, not squash)

## 5. Provider coverage & misc

- [x] MySQL is first-class — the full migration suite runs on `TEST_DB_PROVIDER=mysql`
      (only the pg-specific enum tests are skipped). Engine handles MySQL's DDL
      differences: `MODIFY COLUMN` for alters, `DROP INDEX … ON table`, `DROP PRIMARY KEY`,
      explicit FK add/drop (MySQL ignores inline references and blocks dropping FK columns),
      and FK-backing-index handling in `db push`.
- [ ] Down migrations — not planned (parity with Prisma; roll-forward by design)

## 6. Rollout / activation

The full release and user-migration plan is in [ROLLOUT.md](./ROLLOUT.md); the items below are
the original notes it grew from.

- [ ] Revisit the `--native` switch (and `ZENSTACK_NATIVE_MIGRATE` env var) used to activate the
      new engine. Decide the long-term story: keep it opt-in, flip the default with a
      `--legacy`/`--prisma` escape hatch, or drop the Prisma path once at parity.

    **Key constraint — it is not just a flag.** The native engine records history in its own
    `zenstack_migration` table and cannot read Prisma's `_prisma_migrations` / `prisma/migrations/*.sql`.
    Switching an existing project therefore requires a one-time **baselining cutover per database**
    (`baseline` / `resolve --applied`) so the engine doesn't think the schema is empty and try to
    recreate everything. Because the tracking table is per-DB, dev/staging/prod each need it — so a
    naive default-flip would break existing projects.

    Sub-tasks to make the cutover smooth:

    - [ ] A guided `migrate adopt` (or `baseline --from-prisma`) that detects an existing
          `_prisma_migrations`, verifies the live DB matches the current schema (drift check), and
          baselines automatically — one command per environment instead of manual steps.
    - [ ] Docs + a clear error when the engine is pointed at a Prisma-managed DB with no
          `zenstack_migration` table (tell the user to `adopt`/`baseline`, don't silently recreate).
    - [ ] Decide whether to keep the old `prisma/migrations` history around (read-only) or discard it
          after adoption.

## Where we already match or beat Prisma

- Rename detection (data-preserving `RENAME`) — Prisma can't do this automatically
- Snapshot-based diffing — no shadow DB needed to author a migration
- `baseline` + `resolve --applied` for adopting an existing (e.g. Prisma-built) database
- TypeScript migrations with the full Kysely query builder available (DDL + data backfills)
- Prisma-compatible physical output (names / types / 63-64 char truncation) — verified vs Prisma v7
- Delegate (polymorphic) model support

## Suggested order

1. `alter-column` (type / nullable / default / native-type) + enum value changes — Section 1
2. Failed-migration state + checksums — Section 2
3. `migrate dev` data-loss warnings — Section 3
4. FK/PK alterations + MySQL test coverage
