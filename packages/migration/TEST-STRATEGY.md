# Native Migration Engine — Test-Porting Strategy

How to grow the engine's test suite by harvesting cases from three external suites, without
importing their assumptions. Written 2026-12-08 against branch `feat/migration-jiasheng`.

| Source             | Where                                                                                                  | Pinned at              | Size (migration-relevant)                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------ | ---------------------- | -------------------------------------------------------------------- |
| **Drizzle Kit v1** | `drizzle-team/drizzle-orm` branch **`beta`** (1.0.0-rc.6), `drizzle-kit/tests/{postgres,mysql,sqlite}` | `fc08ea0` (2026-12-04) | ~1,300 `test()` calls across pg/mysql/sqlite                         |
| **Prisma 6/7**     | `prisma/prisma-engines` `main`, `schema-engine/sql-migration-tests/tests` (Rust)                       | `d1b3f37` (2026-09-01) | ~700 `#[test_connector]` tests                                       |
| **Prisma 8**       | `prisma/prisma` `main` (Prisma Next was merged there; `prisma/prisma-next` is archived)                | `c0b7668` (2026-12-08) | ~56 Prisma-7 DDL fixtures, ~60 CLI journeys, ~100 planner unit tests |

Use Drizzle's `beta` branch, not `main`: `main` is still 0.31.x, and the v1 rewrite has the
richer multistep, rename-with-data and fuzz suites.

## 1. What each source is good for

The three suites test different engine architectures, so each one is strongest at a different
class of bug. Pick from each source according to its strength.

|                 | Drizzle Kit v1                                                                                                                                   | Prisma 6/7 (Rust schema engine)                                                      | Prisma 8 (TS planner)                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Architecture    | Snapshot diff + rename resolver: **the same model as ours**                                                                                      | State diff against a shadow DB                                                       | Contract-based planner + migration graph, Prisma-7 compatible                                                                 |
| Schema input    | TS table builders: must be **translated** to ZModel                                                                                              | PSL: **near-verbatim** ZModel                                                        | PSL or TS contract: PSL fixtures are near-verbatim                                                                            |
| Assertion style | Exact SQL statement strings + push results                                                                                                       | Introspected schema (`assert_table`/`assert_column`), warnings, unexecutable steps   | Planned ops, `db verify`, journeys through the CLI                                                                            |
| **Use it for**  | Robustness of snapshot diffing: multistep chains, renames combined with other changes, statement ordering, SQLite rebuilds, idempotency, fuzzing | **Correctness oracle**: the Prisma-correct physical result and data-safety semantics | **Prisma adoption**: Prisma-7 DDL goldens, brownfield/baseline, required-field advice, `@map` changes, index-name convergence |

The rationale:

- **Drizzle** has already found and fixed the bugs a snapshot engine runs into. Its
  `Issue #NNNN` regression tests and `* multistep #N` series target state drift between
  snapshots: renamed tables whose constraints keep old names, drop/create ordering, index-name
  reuse. Two open items in `TODO.md` §1 (FK names drift after a table rename; MySQL index
  rename behind an FK) are this class of bug.
- **Prisma 6/7** defines "correct" for us, because the engine promises Prisma-compatible
  physical output. Its schemas copy almost verbatim, and its `existing_data` tests define the
  data-loss and "unexecutable" semantics we want to match.
- **Prisma 8** has the same problem we have in `ROLLOUT.md`: a new TS engine must adopt
  databases built by Prisma 7. Its `contract-prisma7` fixtures pair a `schema.prisma` with the
  `migration.sql` that **prisma@7.10.0** generated. That makes them pinned goldens, and they
  cover edge cases our parity suite lacks (multi-byte long names, number-default spellings,
  `@updatedAt` variants, junction-name collisions, `@ignore`).

## 2. Selection funnel

Apply these filters in order. A case is ported only if it passes all of them.

1. **Expressible in ZModel on pg, mysql or sqlite.** Drop: views, check constraints, generated
   columns, RLS/policies/roles, sequences/identity options, multi-schema (`@@schema` is not in
   the ZModel stdlib), full-text/partial/expression indexes, extensions, pgvector/PostGIS,
   CockroachDB/MSSQL/SingleStore/Vitess, collations/charsets, MySQL `ON UPDATE NOW()`.
2. **About the migration engine, not the host tool.** Drop: snapshot-format upgrades
   (`snapshot-v5/v6/v7`, `up-format9`), branch commutativity and merge (`commutativity*`,
   `merge-*`, `fix-conflicts`), contract signatures and hashes, CLI help and config errors,
   Mongo, value objects/variants, codec tests, shadow-DB configuration, Prisma 8
   `upgrade-instructions`.
3. **Not already covered.** Check each candidate against the existing suites (§5). If one is
   covered, add only the variant that is new, such as "with data", "with a default" or "after
   a rename".
4. **Has a behavioural assertion we can make.** Never port SQL-text assertions. Our output is
   Kysely TypeScript, and the same physical result can come from different statements.
   Translate each case into _end state + data + invariants_ (§3).

## 3. How to port: scenarios plus invariants

### 3.1 One table-driven format

Built in `tests/e2e/migration/support/case-runner.ts`. A test file lists `MigrationCase`s and
calls `describeCases(title, cases)`, which registers one test per flow (`push`, `dev`,
`deploy`) for the current `TEST_DB_PROVIDER`:

```ts
describeCases('relations', [
    {
        name: 'rename a referenced model keeps its rows and FK',
        source: 'prisma-engines:migrations/relations.rs#…',
        steps: [before, after], // ZModel bodies, applied in order from an empty database
        renames: { 1: { tables: [{ from: 'User', to: 'Account' }] } }, // answers for the step-1 transition
        seed: { afterStep: 0, rows: { User: [{ id: 1 }] } },
        rows: { Account: [{ id: 1 }] }, // must read back at the end
        expect: 'ok', // or 'warns-data-loss' | 'unsupported' | 'fails-at-apply'
        providers: ['postgresql', 'mysql'],
        flows: ['dev', 'deploy'],
        knownGap: { reason: '… (TODO.md §1)', flows: ['push'] }, // runs as it.fails there
        assert: ({ db, physical, rows, flow, provider }) => {
            /* case-specific checks */
        },
    },
]);
```

The `deploy` flow authors every migration with no database first, then applies them to a
fresh one. When a case seeds, the migrations up to the seed step are applied, the rows are
inserted, and the rest are applied as one batch of pending migrations. `db push` cannot
apply rename answers, so `rows` is not checked on push for cases with `renames`.

Organise files **by topic, not by source** (`relations.test.ts`, `enums.test.ts`,
`constraints-multistep.test.ts`, …). Then a Drizzle case and a Prisma case for the same
behaviour sit next to each other and duplicates are easy to see. The `source` field keeps the
link back to the upstream test.

### 3.2 Invariants checked for every case

This is the most valuable part of the plan. Each ported scenario is run through all of the
following checks, so one upstream case yields several assertions:

1. **Flows agree.** `migrate dev` + `deploy` and `db push` reach the same introspected schema,
   using `introspectPhysicalSchema` from `support/physical-schema.ts`. While `db push` alter
   detection is open (`TODO.md` §1), restrict this to cases that only add or drop objects.
2. **Idempotent.** After the last step, diffing the schema against the latest snapshot gives
   no changes, and `db push` gives no changes. This replaces Drizzle's "no diff for all column
   types" and "push-push" tests, and Prisma's `*_are_idempotent` and
   `*_does_not_get_arbitrarily_migrated` tests.
3. **Evolved equals fresh.** The database built by walking all steps is identical to one built
   from the final schema in a single migration. This catches state drift in snapshot engines:
   stale constraint or index names, missing join tables, leftover defaults.
4. **Prisma parity** (when expressible in Prisma): the fresh build equals a Prisma-built
   reference, using the existing `prisma-parity.test.ts` machinery.
5. **Data survives** unless `expect` is `warns-data-loss`. Seeded rows read back unchanged,
   with renamed columns read under their new names.

Invariants 2 and 3 are cheap to add and would have caught both open "names drift after a
table rename" items in `TODO.md`.

### 3.3 Known gaps are tests, not skips

When a ported case hits a known gap, mark it `knownGap: '<TODO.md item>'` and run it as
`it.fails`. Don't skip it. Then fixing the gap turns the test red, which forces the marker to
be removed, and `TODO.md` stays honest.

### 3.4 Provenance and licensing

All three upstreams are Apache-2.0. Rewriting a scenario in ZModel is fine as long as the
`source` field points to the upstream test. If upstream files are copied verbatim (for example
Prisma 7 `migration.sql` goldens), keep them in a `fixtures/third-party/<source>/` folder with
the upstream LICENSE/NOTICE and the pinned SHA.

## 4. Prioritised backlog

Counts are estimates after the funnel; refine them while porting.

### Batch 1: Prisma 6/7 correctness (≈100–120 cases, cheapest: PSL copies almost directly)

Source: `schema-engine/sql-migration-tests/tests/`.

| Upstream file                                    | Pick                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Our target                                       |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `migrations/relations.rs` (35)                   | referential-action defaults (required, optional, compound required/optional, with and without restrict), `moving_an_inline_relation_to_the_other_side`, relations to arbitrary unique fields (± `@map`), multi-field references, `references_to_models_with_compound_primary_keys`, `adding_mutual_references_on_existing_tables`, `changing_the_type_of_a_field_referenced_by_a_fk`, `migrations_with_many_to_many_related_models_must_not_recreate_indexes`  | new `relations.test.ts` + parity                 |
| `migrations/foreign_keys.rs` (8)                 | all: 1:1 FK unique, scalar↔relation, FK column nullable↔required, changing all referenced columns                                                                                                                                                                                                                                                                                                                                                            | `alter-foreign-key.test.ts`                      |
| `migrations/id.rs` (11)                          | change id type, autoincrement on/off/flip, `migrating_a_unique_constraint_to_a_primary_key`, autoincrement in a compound id, MySQL `length:` prefix                                                                                                                                                                                                                                                                                                            | `alter-primary-key.test.ts`                      |
| `migrations/unique.rs`, `indexes.rs`             | add/remove `@unique` on existing field, `@@unique` with `@map`, index rename via `map:`, `column_type_migrations_should_not_implicitly_drop_(compound_)indexes`, `new_index_with_same_name_as_index_from_dropped_table`, `indexes_with_an_automatically_truncated_name_are_idempotent`, sort order, `changing_unique_to_pk`                                                                                                                                    | new `indexes.test.ts`                            |
| `migrations/enums.rs` (13)                       | enum↔String both ways, enum→model, enum used in a default changed, `changing_all_values_of_enums_used_in_defaults`, enum lists (pg), `mapped_enum_defaults`, `alter_enum_and_change_default`                                                                                                                                                                                                                                                                  | `alter-column.test.ts`, `drop-enum.test.ts`      |
| `migrations/defaults.rs`, `types.rs`, `basic.rs` | drop a default, column default change, escaped string defaults are idempotent, `created_at_does_not_get_arbitrarily_migrated`, Float↔Decimal, Bytes↔String, scalar→list, `updating_db_name_of_a_scalar_field` (`@map` change), `reordering_and_altering_models_at_the_same_time`                                                                                                                                                                             | `alter-column.test.ts`, idempotency              |
| `migrations/{sqlite,mysql,postgres}.rs`          | sqlite: indexes recreated after a rebuild, nullable integer PK; mysql: `indexes_on_foreign_key_fields_are_not_created_twice`, `enums_work_when_table_name_is_remapped`, enum arity change, **`foreign_keys_covered_by_deleted_index_are_recreated` / `…_also_deleted`** (same family as the open MySQL FK-index item); pg: scalar-list defaults, BigInt defaults, JSON defaults with escaped quotes, `failing_enum_migrations_should_not_be_partially_applied` | provider files                                   |
| `existing_data/*` (35)                           | warn on drop of a table or column with data, no warning on empty tables, optional→required is unexecutable (**`TODO.md` §3**), Int→String casts, String→Int is risky, list→scalar, enum variants added or dropped without loss, PK migrations keep data                                                                                                                                                                                                        | `data-loss.test.ts`, `data-preservation.test.ts` |
| `schema_push/mod.rs`                             | index and unique on the same field(s) don't collide, constraint `map:` change (alone and with column changes), duplicate constraint names across models (pg/mysql), `implicit_relations_indices_are_not_renamed_unnecessarily`                                                                                                                                                                                                                                 | push + parity                                    |
| `single_migration_tests/*.prisma` (13)           | constraint names (sqlite, mysql implicit and explicit), enum fields                                                                                                                                                                                                                                                                                                                                                                                            | `prisma-parity.test.ts` CASES                    |

### Batch 2: Drizzle robustness (≈100–150 cases; translate TS tables to ZModel, drop SQL asserts)

Source: `drizzle-kit/tests/{postgres,mysql,sqlite}/`.

| Theme                                              | Drizzle tests                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Why                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **Multistep chains**                               | `unique/pk/fk/index multistep #1–5`, `composite pk multistep #1–3` (pg, sqlite, mysql)                                                                                                                                                                                                                                                                                                                                                                              | 3–4 step evolutions exercise snapshot-to-snapshot drift; run with invariant 3 |
| **PK reshaping**                                   | `alter pk from single↔composite / composite→composite with column deletion/creation` (6), `drop column with pk and add pk to another column #1–3`, `rename table with composite pk`                                                                                                                                                                                                                                                                                | extends `alter-primary-key.test.ts`                                           |
| **Renames combined with other changes, with data** | `drop column in a renamed table with data`, `drop primary key in a renamed table with data`, `change column type in a renamed table` (mysql), `added column not null and without default to a renamed table with data` (sqlite), `rename table rename column #1`, `column with not null was renamed and dropped not null`, `Issue No3826. Renaming column and altering constraint on it`, `rename column and change data type`, `rename table and change data type` | directly targets the open "names drift after table rename" items              |
| **Statement ordering**                             | `drop tables with fk constraint #1–2`, `Issue 6251` (4 sqlite cases: drop referenced chains/cycles), `constraints order #1–2`, `unique/pk, fk constraints order` (mysql), `cyclic fk with custom names`, `adding on delete to 2 fks`, `recreate table with nested references`, `change autoincrement. other table references current`                                                                                                                               | FK dependencies during create/drop/rebuild                                    |
| **Index identity**                                 | `an index that keeps its name is created again when another table replaces its table`, `…moves to another table is dropped and created`, `Issue No6045. Drop column with index`, `Issue No6472. Drop column that is in constraint`                                                                                                                                                                                                                                  | diff-by-name pitfalls                                                         |
| **SQLite rebuild**                                 | `added column not null and without default to table with(out) data`, `alter column add default not null with indexes #1–2`, `drop autoincrement. drop column with data`, `recreate table and add unique column`, `filter out system tables created by analyze`                                                                                                                                                                                                      | rebuild fidelity                                                              |
| **pg enums with defaults**                         | `shuffle enum` with default (scalar and list), `drop enum value… with default` / `drop default`, standard↔enum with and without default, `change data type from one enum to other` (+ defaults)                                                                                                                                                                                                                                                                    | `recreate-enum` default handling                                              |
| **Defaults and arrays**                            | `varchar and text default values escape single quotes` (all 3 dialects), `pg-array` defaults (empty, int, enum, not null), `an integer column that becomes an array`, `a change from serial to bigserial`                                                                                                                                                                                                                                                           | literal escaping; Int→BigInt autoincrement sequence width                     |
| **Idempotency**                                    | `no diff for all column types`, `nothing changed in schema`, `push-push: *`, `Indexes properties that should not trigger push changes`                                                                                                                                                                                                                                                                                                                              | folded into invariant 2, not ported one by one                                |

Later (Phase 3): adapt Drizzle's **fuzz harness** (`postgres/fuzz.ts`, seeded random op
histories with shrinking). Generate random ZModel evolutions over our expressible subset and
check invariants 1–3. It finds what hand-written cases miss.

### Batch 3: Prisma 8 adoption and edge cases (≈40 fixtures + ≈10 journeys)

| Upstream                                                                                                                           | Pick                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Our target                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/2-sql-family/2-authoring/contract-prisma7/test/fixtures/*` (56 with `migration.sql`, pg)                                 | `constraint-names`, `naming`, **`long-names`** (multi-byte identifiers: byte- vs char-based 63-limit truncation), `keys`, `indexes`, `defaults`, `datetime-defaults`, `number-defaults`, `number-default-spellings`, `list-defaults`, `explicit-relations`, `referential-action-defaults`, `implicit-many-to-many`, `junction-*`, `enum-*`, `updated-at*`, `native-type-*`, `scalars`, `ignore`/`ignored-*`                                                                                                       | Two uses: (a) schemas as new parity CASES; (b) a **golden mode**: apply the pinned `migration.sql`, then check our `db push` and `migrate dev` are no-ops against it. That is exactly the adoption claim, and it needs no live Prisma install |
| `test/integration/test/cli-journeys/`                                                                                              | `required-field-advice` (`TODO.md` §3), `field-map-change` (`@map` change on a kept field: Prisma 8 renames without asking; decide our behaviour), `index-name-convergence` (non-convention index names after `db pull`, `TODO.md` §4), `brownfield-adoption`, `prisma7-migration-ledger`, `infer-roundtrip-fidelity.prisma7-defaults` (pull → baseline is a no-op), `multi-step-migration` (plan two, apply both), `migration-round-trip` (re-run is a no-op), `drift-signature` (drift detection, `TODO.md` §2) | `migration-engine.test.ts`, a future adopt suite (`ROLLOUT.md` §2)                                                                                                                                                                            |
| `packages/3-targets/sqlite/1-target/test/migrations/planner-strategies.test.ts`, `planner.data-loss.test.ts`                       | classifying a rebuild as widening vs destructive (nullability-only, default-only, column dropped, type change)                                                                                                                                                                                                                                                                                                                                                                                                    | sharpen SQLite rebuild data-loss warnings                                                                                                                                                                                                     |
| `packages/3-targets/postgres/1-target/test/migrations/native-enum-planner.test.ts`, `postgres-migration.alter-column-type.test.ts` | enum created before its table and dropped after it; Int→BigInt `autoincrement()` widens the owned sequence                                                                                                                                                                                                                                                                                                                                                                                                        | `drop-enum.test.ts`, `alter-column.test.ts`                                                                                                                                                                                                   |

### Open questions the batches will answer

Test these early. Each one is a possible bug, not a confirmed one:

- **`@@ignore` / `@ignore`**: `snapshot.ts` has no handling. If ignored models are absent from
  `SchemaDef`, `db push --accept-data-loss` could drop their tables. Prisma 7 keeps them
  (Prisma 8 fixtures `ignore`, `ignored-models`).
- **`@map` change on a kept field**: currently a column drop + add that the rename resolver
  must catch. Prisma 8 treats it as an unambiguous rename.
- **Multi-byte identifiers**: does our 63-char truncation count bytes, like Postgres
  `NAMEDATALEN`?
- **Int→BigInt autoincrement on pg**: is the sequence widened, or only the column?

## 5. Existing coverage (for de-duplication)

Already covered in `tests/e2e/migration/`: add/drop/rename table, column, enum (with resolver);
in-place alter (type, nullability, default, `dbgenerated`); enum append, removal and reorder;
FK add/drop and action change; single and composite PK moves; drop enum with its users;
implicit m2m join tables; native `@db.*` types; Prisma naming and truncation; data-loss
warnings and confirmation; checksums, baseline, `db push` atomicity; a parity suite of 17
cases. Port only the variants these lack.

## 6. Sequencing

1. **Harness first — done.** `support/case-runner.ts` runs multi-step cases with seeding,
   rename answers, expectations, `knownGap` → `it.fails`, and checks invariants 2, 3 and 5
   (invariant 1 follows from 3: every flow is compared with the same fresh build).
   `scenarios.test.ts` runs on it; on SQLite it exposed one gap (push adding a required
   column to a table with rows), and a type-change case confirms the converge check catches
   push's missing alter detection.
2. **Batch 1 (Prisma 6/7) — ported.** See §7.
3. **Batch 3 (Prisma 8) — ported.** See §7.
4. **Batch 2 (Drizzle), with the fuzz harness — ported.** See §7.
5. **Not yet run.** Re-run everything on all three providers (`TEST_DB_PROVIDER=postgresql|mysql|sqlite`).
   Update `TODO.md` from the `knownGap` list.

Locally, Postgres needs no Docker: `pnpm test:migration:pglite` (in `tests/e2e`) runs the
migration suite against one in-process PGlite per test, Prisma parity included. CI keeps a
real Postgres server; the PGlite limits are listed in `tests/e2e/migration/support/pglite.ts`.

## 7. Porting status (2026-12-08)

All three batches are ported into `tests/e2e/migration/ported/` (406 cases), written but **not
yet run against a database**. Every case's ZModel compiles for every provider it targets, and the
files type-check; known gaps are marked from `TODO.md` and from reading the engine, so expect
some markers to be wrong in both directions on the first run.

| File                               | Source                                                                                        | Cases |
| ---------------------------------- | --------------------------------------------------------------------------------------------- | ----- |
| `relations.test.ts`                | prisma-engines `migrations/{relations,foreign_keys}.rs`                                       | 43    |
| `ids-and-basics.test.ts`           | prisma-engines `migrations/{id,basic}.rs`                                                     | 28    |
| `indexes.test.ts`                  | prisma-engines `migrations/{unique,indexes}.rs`, `schema_push/`                               | 42    |
| `enums.test.ts`                    | prisma-engines `migrations/enums.rs`                                                          | 13    |
| `defaults-and-types.test.ts`       | prisma-engines `migrations/{defaults,types}.rs`                                               | 23    |
| `provider-specific.test.ts`        | prisma-engines `migrations/{sqlite,mysql,postgres}.rs`                                        | 30    |
| `existing-data.test.ts`            | prisma-engines `existing_data/`, `schema_push/`                                               | 26    |
| `prisma-goldens.test.ts`           | prisma-engines `single_migration_tests/` (parity)                                             | 9     |
| `workflow.test.ts`                 | prisma-engines `create_migration/`, `apply_migrations/`, reset, resolve, squash               | 14    |
| `prisma7-goldens.test.ts`          | Prisma 8 `contract-prisma7` + `prisma7-source` fixtures (48, vendored in `fixtures/prisma7/`) | 48    |
| `prisma8-journeys.test.ts`         | Prisma 8 `cli-journeys/`, planner tests                                                       | 20    |
| `drizzle-constraints.test.ts`      | Drizzle `{pg,mysql,sqlite}-constraints`                                                       | 42    |
| `drizzle-tables.test.ts`           | Drizzle tables/columns/indexes (renames with data, ordering, rebuilds)                        | 37    |
| `drizzle-enums-and-arrays.test.ts` | Drizzle `pg-enums`, `pg-array`, `mysql-enum`                                                  | 18    |
| `drizzle-fuzz.test.ts`             | Drizzle `fuzz.test.ts` (seeded random histories, `FUZZ_SEED`/`FUZZ_RUNS`)                     | 13    |

Runner additions made for the ports: per-provider `steps`/`rows`/`expect`, `setupSql` for
databases built by hand or by another tool, `errorMatches`, `changes`/`warnings`/`raw()` in the
assertion context, `support/assertions.ts`, and `support/parity.ts` (the parity machinery,
shared by `prisma-parity.test.ts`). `MIGRATION_CASES_COMPILE_ONLY=1` compiles every case's
schemas without touching a database:

```bash
MIGRATION_CASES_COMPILE_ONLY=1 TEST_DB_PROVIDER=postgresql npx vitest run migration/ported -t '^(?!.*migration workflows).*$'
```

**Found while porting** (statically; confirm on the first run):

- ZModel can't express several things Prisma 7 accepts, so 10 Prisma 7 fixtures are known gaps:
  `@ignore` on a relation field still requires the opposite field; DateTime list defaults and
  string Decimal list defaults are rejected; identifiers must be ASCII.
- The ZModel compiler crashes (`TypeError`) on an `@ignore` field used in `@@unique`/`@@index`
  (fixture `ignored-field-in-index`).
- A schema with `@default(007)` compiles, but the generated `schema.ts` doesn't type-check
  (fixture `number-default-spellings`).
- `resolveApplied()` records a migration name without checking that the migration exists.
- `reset()` drops tables only; on Postgres the enum types survive, so re-applying a migration
  that creates one is likely to fail (`workflow.test.ts`, reset case).

**Not ported, by design:** SQL-text assertions; Prisma's warning texts (kept as
`warns-data-loss`); views, RLS, multi-schema, extensions, check constraints, generated columns,
full-text and partial indexes; CockroachDB/MSSQL/SingleStore/Vitess; snapshot-format upgrades
and branch commutativity; Prisma 8 contract signatures and drift diagnostics (no engine API
yet, `TODO.md` §2); tables with no identifier (ZModel needs one, so those cases were adapted).
