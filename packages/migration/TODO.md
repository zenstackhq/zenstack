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
- [ ] Index renames after a **table rename** fail on MySQL when the index backs a foreign key
      (drop-old runs before create-new, and MySQL refuses: "Cannot drop index … needed in a
      foreign key constraint"). Hit by renaming a join table (relation renamed); fix by
      creating the new index first or using `RENAME INDEX`.
- [ ] FK constraint names drift after a **table rename** (pg + MySQL) — like the PK case above,
      a renamed table's FK constraints keep their old names, but later snapshots derive fresh
      conventional names, so a later `drop-foreign-key` (FK removed or `onDelete`/`onUpdate`
      changed) targets a name that doesn't exist. Fix like the PK: rename FK constraints with
      the table on pg (`RENAME CONSTRAINT`); MySQL has no constraint rename, so drop + re-add.
      (Indexes are immune — they're diffed by name, so a rename yields drop-old + create-new.)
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
- [ ] `db push` alter detection — `diffForPush` still diffs by name only, so `db push`
      misses type/nullability/default changes. Prisma's `db push` handles these;
      `migrate dev`/`deploy` do handle them. The groundwork now exists: push shares the
      deep introspection that powers `db pull` (`src/introspect/`, moved from the CLI), so
      the remaining work is mapping `IntrospectedSchema` columns back into snapshot terms
      and widening `diffForPush` (or replacing it with `diffSnapshots`).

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
- [ ] Failed-migration state — Kysely only records on success, so a mid-failure migration is
      retried on the next run (possibly on a partially-applied DB). Prisma records
      `finished_at = NULL` and blocks until resolved. Needs failed-state tracking + a
      `resolve --rolled-back` / recovery path
- [ ] Drift detection in `migrate dev` (DB no longer matches recorded history → warn / offer reset)
- [ ] Shadow-database validation (optional — verify the full history replays cleanly from scratch;
      not needed for diffing since snapshots are our recorded state)
- [ ] `migration_lock.toml` equivalent (provider guard — refuse if the provider changed)
- [ ] Stronger locking on pg (advisory lock vs the current `zenstack_migration_lock` table lock)
- [ ] `reset()` drops tables only — on pg, enum types survive, so re-applying a migration that
      creates one is likely to fail (suspected from the code; `ported/workflow.test.ts`)
- [ ] `resolveApplied()` records any name without checking the migration exists (Prisma refuses,
      P3017; `ported/workflow.test.ts`)

## 3. Data-safety UX

- [x] `migrate dev` data-loss warnings — warnings computed from the snapshot diff (drop
      table/column, sqlite rebuild drops, enum value removals), filtered data-aware against the
      live DB (fail-safe: kept on probe errors), gated by a `confirmDataLoss` hook — interactive
      y/N in `migrate dev`, abort in non-TTY, printed-only with `--create-only`.
- [ ] Detect "add required column to a non-empty table" — currently emits `.notNull()` and fails
      at apply time; Prisma warns it needs a default. MySQL doesn't fail: it fills the column
      with the type's implicit default (`''`, `0`, …), silently. `db push` hits this too,
      including for a field rename, since push can't apply rename answers
      (`scenarios.test.ts`, "rename a field with a rename answer keeps its values")
- [ ] pg `alter-column` type change emits `ALTER COLUMN … TYPE` without `USING`, so casts pg
      won't do implicitly (e.g. text → integer) fail at apply time (`scenarios.test.ts`,
      "change a column type and nullability")

## 4. CLI command parity

- [ ] `migrate diff` (from/to schema|db|migrations|empty → SQL or summary) — previews, CI checks, squashing
- [ ] Tie `db pull` to the engine so a pulled schema round-trips to a no-op baseline (emit the
      `map:` annotations for non-convention constraint/index names — the "residual" case)
- [ ] `resolve --rolled-back` (currently `--applied` only; roll-forward model by design — decide/doc)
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
