import { primaryKeyName } from './conventions';
import { providerTraits } from './provider-traits';
import { EMPTY_RENAME_PLAN, type RenameMapping, type RenamePlan } from './rename';
import type { ColumnSnapshot, EnumSnapshot, ForeignKeySnapshot, IndexSnapshot, Snapshot, TableSnapshot } from './types';

/**
 * A single schema change produced by diffing two snapshots.
 */
export type SchemaChange =
    | { kind: 'create-enum'; enum: EnumSnapshot }
    | { kind: 'drop-enum'; enum: EnumSnapshot }
    // Appends values to an existing enum type (PostgreSQL `ALTER TYPE … ADD VALUE`).
    | { kind: 'alter-enum-add-values'; enum: EnumSnapshot; added: string[] }
    // Recreates an enum whose values were removed/reordered (PostgreSQL can't drop enum values
    // in place): create a new type, cast every using column over, then swap names and drop the
    // old type. `columns` are the using columns as they exist *before* the migration (the
    // database state when this change applies). `enum` is the new definition.
    | { kind: 'recreate-enum'; enum: EnumSnapshot; columns: EnumColumnUsage[] }
    // An enum (type) rename — preserves the type and its using columns (PostgreSQL
    // `ALTER TYPE … RENAME TO`; columns follow automatically). Only emitted for providers
    // with native enum types; inline/text providers don't materialize the enum name.
    // `to` is the new enum def.
    | { kind: 'rename-enum'; from: string; to: EnumSnapshot }
    | { kind: 'create-table'; table: TableSnapshot }
    | { kind: 'drop-table'; table: TableSnapshot }
    // A table (model) rename — preserves the table and its data. `to` is the new table def.
    | { kind: 'rename-table'; from: string; to: TableSnapshot }
    // Renames the primary-key constraint when its name changes — after a table rename
    // (PostgreSQL doesn't rename constraints with the table) or a `map:` change — keeping the
    // snapshot's name true; drop-primary-key relies on it. `from` is the old table name;
    // `table` is the new def.
    // `fromName` is the old constraint name when it wasn't the conventional `<from>_pkey`.
    | { kind: 'rename-primary-key'; table: TableSnapshot; from: string; fromName?: string }
    | { kind: 'add-column'; table: TableSnapshot; column: ColumnSnapshot; fk?: ForeignKeySnapshot }
    | { kind: 'drop-column'; table: TableSnapshot; column: ColumnSnapshot }
    // A column (field) rename — preserves the column and its data. `column` is the new def.
    | { kind: 'rename-column'; table: TableSnapshot; from: string; column: ColumnSnapshot }
    // An in-place column change (type / nullability / default). `to` is the new def. `fromType`
    // is the live column's SQL type when the "before" state was read off the database (`db
    // push`) rather than a snapshot — set only when the type changed.
    | { kind: 'alter-column'; table: TableSnapshot; from: ColumnSnapshot; to: ColumnSnapshot; fromType?: string }
    | { kind: 'create-index'; table: TableSnapshot; index: IndexSnapshot }
    | { kind: 'drop-index'; table: TableSnapshot; index: IndexSnapshot }
    // An index whose definition (columns, uniqueness) is unchanged but whose name changed — e.g.
    // after a table rename, which changes every conventional index name. Renamed in place on
    // providers that support it, so an index backing a foreign key never has to be dropped
    // (MySQL refuses to drop one). `from` is the old name; `index` is the new def.
    | { kind: 'rename-index'; table: TableSnapshot; from: string; index: IndexSnapshot }
    // A foreign key added/dropped on already-existing columns, or recreated because its
    // referential actions (onDelete/onUpdate) changed.
    | { kind: 'add-foreign-key'; table: TableSnapshot; fk: ForeignKeySnapshot }
    | { kind: 'drop-foreign-key'; table: TableSnapshot; fk: ForeignKeySnapshot }
    // A foreign key whose definition is unchanged but whose name changed — e.g. after a table
    // rename, since names derive from the owning table. Only emitted for providers that can
    // rename a constraint in place (PostgreSQL); MySQL drops + re-adds it, and SQLite never
    // addresses foreign keys by name. `from` is the old name; `fk` is the new def.
    | { kind: 'rename-foreign-key'; table: TableSnapshot; from: string; fk: ForeignKeySnapshot }
    // A primary-key change (composite `@@id` or single `@id` move) — drop then re-add the
    // constraint on pg/mysql (`columns` are the new PK columns); rebuild on sqlite.
    | { kind: 'add-primary-key'; table: TableSnapshot; columns: string[] }
    | { kind: 'drop-primary-key'; table: TableSnapshot }
    // SQLite can't alter/drop columns in place, so the table is rebuilt to its desired shape,
    // copying data for the columns that carry over (`source` → `target`, honoring renames).
    | { kind: 'rebuild-table'; table: TableSnapshot; copyColumns: ColumnCopy[] }
    | { kind: 'unsupported'; description: string };

/** A column carried over during a table rebuild: copy `source` (old) into `target` (new). */
export interface ColumnCopy {
    target: string;

    source: string;
}

/** A column typed with a given enum, identified by its physical table name. */
export interface EnumColumnUsage {
    table: string;

    column: ColumnSnapshot;
}

/**
 * Diffs two snapshots and returns the ordered list of changes to get from `from` to `to`.
 *
 * Tables are created in dependency order (referenced tables first) and dropped in the
 * reverse order so foreign keys stay valid. An optional {@link RenamePlan} turns otherwise
 * drop + create pairs into data-preserving renames.
 */
export function diffSnapshots(
    from: Snapshot,
    to: Snapshot,
    renamePlan: RenamePlan = EMPTY_RENAME_PLAN,
): SchemaChange[] {
    const changes: SchemaChange[] = [];
    const enumsRequiringAlterColumns: string[] = [];
    const oldEnumOf = new Map(renamePlan.enums.map((m) => [m.to, m.from]));
    const renamedFromEnums = new Set(renamePlan.enums.map((m) => m.from));
    // old enum name -> new enum name, used to keep a renamed enum's using columns from
    // registering as type changes when tables are diffed below
    const newEnumOf = new Map(renamePlan.enums.map((m) => [m.from, m.to]));

    // enums
    const enumStrategy = providerTraits(to.provider).enumStrategy;
    for (const [name, enumDef] of Object.entries(to.enums)) {
        const renamedFrom = oldEnumOf.get(name);
        const before = from.enums[renamedFrom ?? name];
        if (!before) {
            changes.push({ kind: 'create-enum', enum: enumDef });
            continue;
        }
        if (renamedFrom && enumStrategy === 'native') {
            // rename the type first (using columns follow automatically); value changes are
            // then reconciled against the renamed type below.
            changes.push({ kind: 'rename-enum', from: renamedFrom, to: enumDef });
        }
        if (!arraysEqual(before.values, enumDef.values)) {
            if (enumStrategy === 'native') {
                // appended values can be added in place; a removal/reorder recreates the type
                // and casts the using columns over
                const added = appendedValues(before.values, enumDef.values);
                if (added) {
                    changes.push({ kind: 'alter-enum-add-values', enum: enumDef, added });
                } else {
                    changes.push({
                        kind: 'recreate-enum',
                        enum: enumDef,
                        columns: enumUsages(from, renamedFrom ?? name),
                    });
                }
            } else if (enumStrategy === 'inline') {
                // Enums for providers (like MySQL) are inline in the column type (`enum('A','B')`),
                // so a value change is lowered to a MODIFY COLUMN per using column
                enumsRequiringAlterColumns.push(name);
            }
        }
    }
    for (const [name, enumDef] of Object.entries(from.enums)) {
        if (!to.enums[name] && !renamedFromEnums.has(name)) {
            changes.push({ kind: 'drop-enum', enum: enumDef });
        }
    }

    const oldTableOf = new Map(renamePlan.tables.map((m) => [m.to, m.from]));
    const renamedFromTables = new Set(renamePlan.tables.map((m) => m.from));
    const tableContext = (columnRenames: RenameMapping[]): TableDiffContext => ({
        provider: to.provider,
        columnRenames,
        enumRenames: newEnumOf,
        tableRenames: new Map(renamePlan.tables.map((m) => [m.from, m.to])),
    });

    // tables to create (in dependency order) and to alter
    const createOrder = topoSortTables(to);
    for (const table of createOrder) {
        const renamedFrom = oldTableOf.get(table.name);
        const columnRenames = renamePlan.columns[table.name] ?? [];
        if (renamedFrom) {
            // rename the table first, then reconcile its contents against the renamed table
            changes.push({ kind: 'rename-table', from: renamedFrom, to: table });
            changes.push(...diffTable(from.tables[renamedFrom]!, table, tableContext(columnRenames)));
        } else {
            const before = from.tables[table.name];
            if (!before) {
                changes.push({ kind: 'create-table', table });
            } else {
                changes.push(...diffTable(before, table, tableContext(columnRenames)));
            }
        }
    }

    // For providers that inline enum on columns (like MySQL), restate every using column with
    // the new enum(...) via MODIFY COLUMN (the alter-column path).
    for (const name of enumsRequiringAlterColumns) {
        for (const { table, column } of enumUsages(to, name)) {
            const alreadyAltered = changes.some(
                (c) => c.kind === 'alter-column' && c.table.name === table && c.to.name === column.name,
            );
            if (!alreadyAltered) {
                changes.push({ kind: 'alter-column', table: to.tables[table]!, from: column, to: column });
            }
        }
    }

    // tables to drop (reverse dependency order) — skip any consumed by a rename
    const dropOrder = topoSortTables(from).reverse();
    for (const table of dropOrder) {
        if (!to.tables[table.name] && !renamedFromTables.has(table.name)) {
            changes.push({ kind: 'drop-table', table });
        }
    }

    return changes;
}

/** Rename decisions and provider info a single table diff needs. */
interface TableDiffContext {
    provider: Snapshot['provider'];

    /** Column renames within this table. */
    columnRenames: RenameMapping[];

    /** Old enum name -> new enum name. */
    enumRenames: Map<string, string>;

    /** Old table name -> new table name (across the whole schema). */
    tableRenames: Map<string, string>;
}

function diffTable(from: TableSnapshot, to: TableSnapshot, context: TableDiffContext): SchemaChange[] {
    const { provider, columnRenames, enumRenames } = context;
    const oldColumnOf = new Map(columnRenames.map((m) => [m.to, m.from])); // new column -> old column
    const renamedFromColumns = new Set(columnRenames.map((m) => m.from));

    // resolves a `to` column back to its source column in `from` (following a rename), if any
    const sourceOf = (name: string): string | undefined =>
        oldColumnOf.get(name) ?? (from.columns[name] ? name : undefined);

    // restates a `from` column's enum type under its post-rename name, so a column whose enum
    // was renamed doesn't register as a type change (the rename-enum / no-op handles it)
    const followEnumRename = (column: ColumnSnapshot): ColumnSnapshot =>
        column.isEnum && enumRenames.has(column.type) ? { ...column, type: enumRenames.get(column.type)! } : column;

    // classify columns (added = brand new, dropped = removed and not renamed)
    const addedColumns = new Set(Object.keys(to.columns).filter((n) => !oldColumnOf.has(n) && !from.columns[n]));
    const droppedColumns = new Set(
        Object.keys(from.columns).filter((n) => !to.columns[n] && !renamedFromColumns.has(n)),
    );
    const {
        adds: fkAdds,
        drops: fkDrops,
        renames: fkRenames,
    } = diffForeignKeys(from, to, addedColumns, droppedColumns, context);

    // SQLite's native DROP COLUMN refuses columns that participate in a foreign key or an index
    const droppedConstrainedColumn = [...droppedColumns].some(
        (name) =>
            from.foreignKeys.some((fk) => fk.columns.includes(name)) ||
            from.indexes.some((index) => index.columns.includes(name)),
    );
    const alteredColumn = Object.entries(to.columns).some(([name, column]) => {
        const source = sourceOf(name);
        return source !== undefined && !columnsEqualIgnoringName(followEnumRename(from.columns[source]!), column);
    });
    // the effective primary key — composite `@@id` columns, or the single `@id` column
    const fromPk = effectivePrimaryKey(from);
    const toPk = effectivePrimaryKey(to);
    const pkChanged = !arraysEqual(fromPk, toPk);
    const fkChanged = fkAdds.length > 0 || fkDrops.length > 0;

    if (
        providerTraits(provider).rebuildTableForAlters &&
        (droppedConstrainedColumn || alteredColumn || pkChanged || fkChanged)
    ) {
        // for providers that don't support in-place column changes, rebuild the table instead
        return [{ kind: 'rebuild-table', table: to, copyColumns: rebuildCopyColumns(from, to, sourceOf) }];
    }

    const changes: SchemaChange[] = [];

    // pg doesn't rename constraints with the table, and an explicit `map:` may change — restate
    // the PK constraint name so the snapshot's name (the `<table>_pkey` convention or the map)
    // stays true for this and later migrations; drop-primary-key relies on it
    if (providerTraits(provider).renamePkConstraintOnTableRename && fromPk.length > 0 && toPk.length > 0) {
        const fromName = from.primaryKeyName ?? primaryKeyName(provider, from.name);
        const toName = to.primaryKeyName ?? primaryKeyName(provider, to.name);
        if (fromName !== toName) {
            changes.push({ kind: 'rename-primary-key', table: to, from: from.name, fromName: from.primaryKeyName });
        }
    }

    // a renamed foreign key is renamed in place where the provider can; otherwise (MySQL) it's
    // dropped and re-added under its new name, together with its implicit backing index
    const fkIndexChanges: SchemaChange[] = [];
    for (const { before, after } of fkRenames) {
        if (providerTraits(provider).rebuildTableForAlters) {
            // SQLite never addresses a foreign key by name; a later rebuild uses the new one
            continue;
        }
        if (providerTraits(provider).renameForeignKey) {
            changes.push({ kind: 'rename-foreign-key', table: to, from: before.name, fk: after });
        } else {
            fkDrops.push(before);
            fkAdds.push(after);
            fkIndexChanges.push(...implicitFkIndexChanges(from, to, before, after));
        }
    }

    // drop foreign keys first
    for (const fk of fkDrops) {
        changes.push({ kind: 'drop-foreign-key', table: to, fk });
    }
    changes.push(...fkIndexChanges);

    // indexes are compared by name; a name change with an otherwise identical definition is
    // renamed in place where the provider can (see `pairRenamedIndexes`), else dropped + created
    const fromIndexes = new Map(from.indexes.map((i) => [i.name, i]));
    const toIndexes = new Map(to.indexes.map((i) => [i.name, i]));
    const renamedIndexes = providerTraits(provider).renameIndex
        ? pairRenamedIndexes(from, to, columnRenames)
        : new Map<string, IndexSnapshot>();
    const renamedFromIndexes = new Set([...renamedIndexes.values()].map((i) => i.name));
    for (const [name, index] of fromIndexes) {
        if (!toIndexes.has(name) && !renamedFromIndexes.has(name)) {
            changes.push({ kind: 'drop-index', table: to, index });
        }
    }
    for (const [name, before] of renamedIndexes) {
        changes.push({ kind: 'rename-index', table: to, from: before.name, index: toIndexes.get(name)! });
    }

    for (const [name, column] of Object.entries(to.columns)) {
        const renamedFrom = oldColumnOf.get(name);
        if (renamedFrom) {
            changes.push({ kind: 'rename-column', table: to, from: renamedFrom, column });
            // a rename may happen together with other changes: type/nullability/default
            changes.push(...alterColumnChanges(followEnumRename(from.columns[renamedFrom]!), column, to));
            continue;
        }
        const before = from.columns[name];
        if (!before) {
            // if single-column foreign key can be inlined on column, include it in the add-column change
            const fk = providerTraits(provider).inlineForeignKeys ? singleColumnFk(to, name) : undefined;
            changes.push({ kind: 'add-column', table: to, column, fk });
        } else {
            changes.push(...alterColumnChanges(followEnumRename(before), column, to));
        }
    }
    for (const name of droppedColumns) {
        changes.push({ kind: 'drop-column', table: to, column: from.columns[name]! });
    }

    // create indexes after the column loop, so indexes on just-added columns have their
    // columns in place (drops were emitted before the column changes, above)
    for (const [name, index] of toIndexes) {
        if (!fromIndexes.has(name) && !renamedIndexes.has(name)) {
            changes.push({ kind: 'create-index', table: to, index });
        }
    }

    // primary-key changes:
    // - A composite `@@id` change or a single `@id` move is a drop + re-add of the constraint.
    // - Adding or removing the primary key entirely is left manual.
    if (pkChanged) {
        if (fromPk.length > 0 && toPk.length > 0) {
            changes.push({ kind: 'drop-primary-key', table: to });
            changes.push({ kind: 'add-primary-key', table: to, columns: toPk });
        } else {
            changes.push({
                kind: 'unsupported',
                description: `primary key on table "${to.name}" changed and requires a manual migration`,
            });
        }
    }

    // add foreign keys last, once their columns exist (drops were emitted first, above)
    for (const fk of fkAdds) {
        changes.push({ kind: 'add-foreign-key', table: to, fk });
    }

    return changes;
}

/**
 * Pairs indexes that disappeared from `from` with indexes that appeared in `to` when their
 * definitions match (same uniqueness, same columns in order — following column renames).
 * Returns new index name -> old index. Each old index is paired at most once.
 */
function pairRenamedIndexes(
    from: TableSnapshot,
    to: TableSnapshot,
    columnRenames: RenameMapping[],
): Map<string, IndexSnapshot> {
    const newColumnOf = new Map(columnRenames.map((m) => [m.from, m.to]));
    const toNames = new Set(to.indexes.map((i) => i.name));
    const fromNames = new Set(from.indexes.map((i) => i.name));
    const signature = (index: IndexSnapshot, columns: string[]) => `${index.unique ? 'u' : 'i'}:${columns.join(',')}`;

    // candidates: old indexes that no longer exist by name, keyed by their post-rename signature
    const dropped = new Map<string, IndexSnapshot[]>();
    for (const index of from.indexes) {
        if (toNames.has(index.name)) {
            continue;
        }
        const key = signature(
            index,
            index.columns.map((c) => newColumnOf.get(c) ?? c),
        );
        dropped.set(key, [...(dropped.get(key) ?? []), index]);
    }

    const pairs = new Map<string, IndexSnapshot>();
    for (const index of to.indexes) {
        if (fromNames.has(index.name)) {
            continue;
        }
        const candidates = dropped.get(signature(index, index.columns));
        const match = candidates?.shift();
        if (match) {
            pairs.set(index.name, match);
        }
    }
    return pairs;
}

/**
 * On a provider without constraint renames (MySQL), the changes keeping a renamed foreign
 * key's implicit backing index in line with it. MySQL creates that index (named after the
 * constraint) only when no other index — or the primary key — starts with the FK's columns,
 * and drops it once one does; the snapshots therefore tell whether it exists. It's renamed
 * along with the constraint, or dropped when a covering index takes over in this migration.
 */
function implicitFkIndexChanges(
    from: TableSnapshot,
    to: TableSnapshot,
    before: ForeignKeySnapshot,
    after: ForeignKeySnapshot,
): SchemaChange[] {
    if (coversColumns(from, before.columns)) {
        return []; // backed by an explicit index — nothing implicit to follow the rename
    }
    const implicit: IndexSnapshot = { name: before.name, columns: before.columns, unique: false };
    if (coversColumns(to, after.columns)) {
        // a covering index arrives in this migration; it will back the re-added FK
        return [{ kind: 'drop-index', table: to, index: implicit }];
    }
    return [{ kind: 'rename-index', table: to, from: before.name, index: { ...implicit, name: after.name } }];
}

/** Whether an index or the primary key of `table` starts with `columns`, in order. */
function coversColumns(table: TableSnapshot, columns: string[]): boolean {
    const startsWith = (candidate: string[]) =>
        candidate.length >= columns.length && columns.every((c, i) => candidate[i] === c);
    return startsWith(effectivePrimaryKey(table)) || table.indexes.some((index) => startsWith(index.columns));
}

/**
 * Diffs foreign keys by their (columns -> target) key, following table renames on the target
 * side. A matching key with a different constraint name is a rename. Single-column FKs on
 * just-added/just-dropped columns are handled inline by add-column / drop-column and excluded
 * here. A change to `onDelete`/`onUpdate` is a drop + re-add of the constraint.
 */
function diffForeignKeys(
    from: TableSnapshot,
    to: TableSnapshot,
    addedColumns: Set<string>,
    droppedColumns: Set<string>,
    context: TableDiffContext,
): {
    adds: ForeignKeySnapshot[];
    drops: ForeignKeySnapshot[];
    renames: Array<{ before: ForeignKeySnapshot; after: ForeignKeySnapshot }>;
} {
    const inlineWithColumn = providerTraits(context.provider).inlineForeignKeys;
    // a renamed target table carries its incoming foreign keys along (all providers rewrite
    // the references), so compare old FKs as if they already pointed at the new name
    const fromByKey = new Map(
        from.foreignKeys.map((fk) => [
            fkKey({ ...fk, refTable: context.tableRenames.get(fk.refTable) ?? fk.refTable }),
            fk,
        ]),
    );
    const toByKey = new Map(to.foreignKeys.map((fk) => [fkKey(fk), fk]));
    const adds: ForeignKeySnapshot[] = [];
    const drops: ForeignKeySnapshot[] = [];
    const renames: Array<{ before: ForeignKeySnapshot; after: ForeignKeySnapshot }> = [];

    for (const [key, fk] of toByKey) {
        if (inlineWithColumn && fk.columns.length === 1 && addedColumns.has(fk.columns[0]!)) {
            continue; // added inline with its column
        }
        const before = fromByKey.get(key);
        if (!before) {
            adds.push(fk);
        } else if (before.onDelete !== fk.onDelete || before.onUpdate !== fk.onUpdate) {
            // when the onDelete/onUpdate action changes, drop the old FK and add the new one
            drops.push(before);
            adds.push(fk);
        } else if (before.name !== fk.name) {
            renames.push({ before, after: fk });
        }
    }
    for (const [key, fk] of fromByKey) {
        if (inlineWithColumn && fk.columns.length === 1 && droppedColumns.has(fk.columns[0]!)) {
            continue; // removed together with its column
        }
        if (!toByKey.has(key)) {
            drops.push(fk);
        }
    }
    return { adds, drops, renames };
}

/**
 * Diffs two versions of a column (ignoring name). Returns an `alter-column` for an in-place
 * change of type/nullability/default, nothing when unchanged, or `unsupported` when the change
 * touches structural aspects we don't automate (array-ness, auto-increment, primary key).
 */
function alterColumnChanges(from: ColumnSnapshot, to: ColumnSnapshot, table: TableSnapshot): SchemaChange[] {
    if (columnsEqualIgnoringName(from, to)) {
        return [];
    }
    if (isSimpleColumnAlter(from, to)) {
        return [{ kind: 'alter-column', table, from, to }];
    }
    return [
        {
            kind: 'unsupported',
            description: `column "${table.name}.${to.name}" changed in a way that requires a manual migration`,
        },
    ];
}

/** Whether a column change only involves type/nullability/default (safe to `ALTER`). */
function isSimpleColumnAlter(from: ColumnSnapshot, to: ColumnSnapshot): boolean {
    // `primaryKey` is handled by the primary-key diff, not as a column alteration
    return from.array === to.array && from.autoIncrement === to.autoIncrement;
}

/** The effective primary-key columns: composite `@@id` columns, or the single `@id` column. */
function effectivePrimaryKey(table: TableSnapshot): string[] {
    if (table.primaryKey.length > 0) {
        return table.primaryKey;
    }
    return Object.values(table.columns)
        .filter((c) => c.primaryKey)
        .map((c) => c.name);
}

/** Columns to copy during a table rebuild, mapping each new column to its source (honoring renames). */
function rebuildCopyColumns(
    from: TableSnapshot,
    to: TableSnapshot,
    sourceOf: (name: string) => string | undefined,
): ColumnCopy[] {
    const copies: ColumnCopy[] = [];
    for (const target of Object.keys(to.columns)) {
        const source = sourceOf(target);
        if (source && from.columns[source]) {
            copies.push({ target, source });
        }
    }
    return copies;
}

/** If `to` is `from` with values appended (a safe in-place enum extension), returns the appended values. */
function appendedValues(from: readonly string[], to: readonly string[]): string[] | undefined {
    if (to.length <= from.length) {
        return undefined;
    }
    for (let i = 0; i < from.length; i++) {
        if (from[i] !== to[i]) {
            return undefined;
        }
    }
    return to.slice(from.length);
}

/** All columns typed with the given enum across the snapshot's tables. */
function enumUsages(snapshot: Snapshot, enumName: string): EnumColumnUsage[] {
    const usages: EnumColumnUsage[] = [];
    for (const table of Object.values(snapshot.tables)) {
        for (const column of Object.values(table.columns)) {
            if (column.isEnum && column.type === enumName) {
                usages.push({ table: table.name, column });
            }
        }
    }
    return usages;
}

/** The foreign key whose sole column is `columnName`, if any. */
function singleColumnFk(table: TableSnapshot, columnName: string): ForeignKeySnapshot | undefined {
    return table.foreignKeys.find((fk) => fk.columns.length === 1 && fk.columns[0] === columnName);
}

function fkKey(fk: ForeignKeySnapshot): string {
    return `${fk.columns.join(',')}=>${fk.refTable}(${fk.refColumns.join(',')})`;
}

/** Orders tables so that a table's foreign-key targets come before it. */
function topoSortTables(snapshot: Snapshot): TableSnapshot[] {
    const tables = Object.values(snapshot.tables);
    const byName = new Map(tables.map((t) => [t.name, t]));
    const visited = new Set<string>();
    const result: TableSnapshot[] = [];

    const visit = (table: TableSnapshot, stack: Set<string>) => {
        if (visited.has(table.name)) {
            return;
        }
        if (stack.has(table.name)) {
            // cycle (e.g. self-reference) — break to avoid infinite recursion
            return;
        }
        stack.add(table.name);
        for (const fk of table.foreignKeys) {
            const target = byName.get(fk.refTable);
            if (target && target.name !== table.name) {
                visit(target, stack);
            }
        }
        stack.delete(table.name);
        visited.add(table.name);
        result.push(table);
    };

    for (const table of tables) {
        visit(table, new Set());
    }
    return result;
}

// #region equality

function columnsEqual(a: ColumnSnapshot, b: ColumnSnapshot): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Compares two columns ignoring their name and `primaryKey` flag — used to detect whether a
 * column was altered. The primary key is compared separately (a single-`@id` move shows up as
 * a `primaryKey` flag flip, which is handled by the primary-key diff, not as a column alter).
 */
function columnsEqualIgnoringName(a: ColumnSnapshot, b: ColumnSnapshot): boolean {
    return columnsEqual({ ...a, name: '', primaryKey: false }, { ...b, name: '', primaryKey: false });
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((v, i) => v === b[i]);
}

// #endregion
