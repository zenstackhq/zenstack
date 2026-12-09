import type { DataSourceProviderType } from '@zenstackhq/schema';
import { isBookkeepingTable, joinTableUniqueIndexName } from './conventions';
import { introspect, type IntrospectedTable } from './introspect';
import { diffLiveColumn, type LiveColumn } from './live-column';
import { providerTraits } from './provider-traits';
import type { SchemaChange } from './diff';
import type { ColumnSnapshot, EnumSnapshot, Snapshot, TableSnapshot } from './types';

/** A live foreign-key constraint. */
export interface FkInfo {
    name: string;

    columns: string[];

    refTable: string;

    refColumns: string[];
}

/** A lightweight, name-based view of the live database schema. */
export interface CurrentDbState {
    /** Table name -> set of column names. */
    tables: Map<string, Set<string>>;

    /** Table name -> set of index names (excluding primary keys). */
    indexes: Map<string, Set<string>>;

    /**
     * Table name -> set of columns that participate in a foreign key or an index (SQLite
     * only — dropping such a column requires a table rebuild).
     */
    constrainedColumns: Map<string, Set<string>>;

    /** Table name -> live foreign keys (MySQL only — used to drop FKs before their columns). */
    foreignKeys: Map<string, FkInfo[]>;

    /** Table name -> column name -> live column definition. */
    columns: Map<string, Map<string, LiveColumn>>;

    /** Existing enum types and their values, in order (PostgreSQL only). */
    enums: Map<string, string[]>;
}

/** The (columns -> target) identity of a foreign key, ignoring its name. */
function fkKey(fk: { columns: string[]; refTable: string; refColumns: string[] }): string {
    return `${fk.columns.join(',')}=>${fk.refTable}(${fk.refColumns.join(',')})`;
}

/** Result of diffing the live database against the desired schema for a `db push`. */
export interface PushDiff {
    /** Changes that are safe to apply (additive, plus accepted data-loss changes). */
    changes: SchemaChange[];

    /** Human-readable descriptions of data-loss changes that were included (accepted). */
    dataLoss: string[];

    /** Data-loss changes that were NOT included because data loss was not accepted. */
    blocked: string[];
}

/**
 * Introspects the live database into a {@link CurrentDbState}, using the same deep
 * introspection that powers `db pull` and reducing it to the name-based view the push
 * diff consumes.
 */
export async function introspectCurrentState(
    connectionUrl: string,
    provider: DataSourceProviderType,
): Promise<CurrentDbState> {
    const introspected = await introspect(provider, connectionUrl, {
        // push operates on the default schema only
        schemas: ['public'],
        modelCasing: 'none',
    });

    const tables = new Map<string, Set<string>>();
    const columns = new Map<string, Map<string, LiveColumn>>();
    const indexes = new Map<string, Set<string>>();
    const constrainedColumns = new Map<string, Set<string>>();
    const foreignKeys = new Map<string, FkInfo[]>();

    const enumValues = new Map(introspected.enums.map((e) => [e.enum_type, e.values]));

    for (const table of introspected.tables) {
        // ignore views and migration-tooling bookkeeping tables
        if (table.type !== 'table' || isBookkeepingTable(table.name)) {
            continue;
        }
        tables.set(table.name, new Set(table.columns.map((c) => c.name)));
        columns.set(table.name, new Map(table.columns.map((c) => [c.name, liveColumn(provider, c, enumValues)])));
        indexes.set(table.name, new Set(table.indexes.filter((i) => !i.primary).map((i) => i.name)));

        if (provider === 'sqlite') {
            // columns that participate in a foreign key or an index can't be dropped in
            // place — their drop requires a table rebuild
            const constrained = new Set<string>();
            for (const column of table.columns) {
                if (column.foreign_key_table) {
                    constrained.add(column.name);
                }
            }
            for (const index of table.indexes) {
                for (const column of index.columns) {
                    constrained.add(column.name);
                }
            }
            constrainedColumns.set(table.name, constrained);
        } else if (provider === 'mysql') {
            // group FK columns (reported per column) into constraints, preserving column order
            const byName = new Map<string, FkInfo>();
            for (const column of table.columns) {
                if (!column.foreign_key_name || !column.foreign_key_table || !column.foreign_key_column) {
                    continue;
                }
                const existing = byName.get(column.foreign_key_name) ?? {
                    name: column.foreign_key_name,
                    columns: [],
                    refTable: column.foreign_key_table,
                    refColumns: [],
                };
                existing.columns.push(column.name);
                existing.refColumns.push(column.foreign_key_column);
                byName.set(column.foreign_key_name, existing);
            }
            foreignKeys.set(table.name, [...byName.values()]);
        }
    }

    const enums = provider === 'postgresql' ? enumValues : new Map<string, string[]>();
    return { tables, columns, indexes, constrainedColumns, foreignKeys, enums };
}

/**
 * Reduces an introspected column to a {@link LiveColumn}. PostgreSQL reports arrays as the
 * element type prefixed with `_` (and enum arrays without the `enum` marker); MySQL reports
 * an enum's values under a synthetic per-column enum name.
 */
function liveColumn(
    provider: DataSourceProviderType,
    column: IntrospectedTable['columns'][number],
    enumValues: Map<string, string[]>,
): LiveColumn {
    let datatype = column.datatype;
    let datatypeName = column.datatype_name;
    let array = false;
    if (provider === 'postgresql' && datatype.startsWith('_')) {
        array = true;
        datatype = datatype.slice(1);
        if (enumValues.has(datatype)) {
            datatypeName = datatype;
            datatype = 'enum';
        }
    }
    return {
        name: column.name,
        datatype,
        datatypeName,
        array,
        length: column.length,
        precision: column.precision,
        nullable: column.nullable,
        default: column.default,
        enumValues: datatype === 'enum' && datatypeName ? enumValues.get(datatypeName) : undefined,
    };
}

/**
 * Computes the changes needed to reconcile the live database ({@link CurrentDbState}) to
 * the desired schema: tables, columns, indexes and foreign keys are matched by name, and
 * columns present on both sides are compared for type, nullability and default changes
 * (see {@link diffLiveColumn}). Enum values are reconciled on PostgreSQL.
 *
 * A change that can lose data — a dropped table/column, a column type change, an enum value
 * removal — is only included when `acceptDataLoss` is set; otherwise it's reported in
 * `blocked`.
 */
export function diffForPush(current: CurrentDbState, desired: Snapshot, acceptDataLoss: boolean): PushDiff {
    const changes: SchemaChange[] = [];
    const dataLoss: string[] = [];
    const blocked: string[] = [];

    // risky changes are applied only with consent; `apply` runs when they're accepted
    const guard = (risks: Array<{ applied: string; blocked: string }>, apply: () => void) => {
        if (risks.length > 0 && !acceptDataLoss) {
            blocked.push(...risks.map((r) => r.blocked));
            return;
        }
        dataLoss.push(...risks.map((r) => r.applied));
        apply();
    };

    // create missing enums and reconcile the values of existing ones (PostgreSQL)
    for (const [name, enumDef] of Object.entries(desired.enums)) {
        const liveValues = current.enums.get(name);
        if (!liveValues) {
            if (providerTraits(desired.provider).enumStrategy === 'native') {
                changes.push({ kind: 'create-enum', enum: enumDef });
            }
            continue;
        }
        changes.push(...diffLiveEnum(current, desired, enumDef, liveValues, guard));
    }

    // create/alter tables, in FK-dependency order
    for (const table of orderByDependency(Object.values(desired.tables))) {
        const currentColumns = current.tables.get(table.name);
        if (!currentColumns) {
            changes.push({ kind: 'create-table', table });
            continue;
        }

        // columns present on both sides whose type/nullability/default changed
        const liveColumns = current.columns.get(table.name) ?? new Map<string, LiveColumn>();
        const altered = Object.values(table.columns).flatMap((column) => {
            const live = liveColumns.get(column.name);
            if (!live) {
                return [];
            }
            const diff = diffLiveColumn(desired.provider, live, column, desired);
            return diff.type || diff.nullable || diff.default ? [{ column, live, diff }] : [];
        });
        const typeChangeRisk = ({ column, live, diff }: (typeof altered)[number]) =>
            diff.type && !isSafeTypeChange(live, column, desired)
                ? [
                      {
                          applied: `changed the type of column "${table.name}.${column.name}" (was ${diff.liveType})`,
                          blocked: `column "${table.name}.${column.name}" would change type from ${diff.liveType} (existing values may be lost or fail to convert)`,
                      },
                  ]
                : [];

        // SQLite can't alter columns in place, and its native DROP COLUMN refuses a column that
        // participates in a foreign key or an index — either way the table is rebuilt
        if (providerTraits(desired.provider).rebuildTableForAlters) {
            const constrained = current.constrainedColumns.get(table.name) ?? new Set<string>();
            const droppedColumns = [...currentColumns].filter((c) => !table.columns[c]);
            if (altered.length > 0 || droppedColumns.some((c) => constrained.has(c))) {
                const risks = [
                    ...droppedColumns.map((c) => dropRisk(`column "${table.name}.${c}"`)),
                    ...altered.flatMap(typeChangeRisk),
                ];
                guard(risks, () => {
                    const copyColumns = Object.keys(table.columns)
                        .filter((c) => currentColumns.has(c))
                        .map((c) => ({ target: c, source: c }));
                    changes.push({ kind: 'rebuild-table', table, copyColumns });
                });
                continue; // the rebuild handles all column/index changes for this table
            }
        }

        // MySQL: drop foreign keys that are no longer desired before touching their columns,
        // and remember FK-backing index names so we don't try to drop them
        const explicitFks = !providerTraits(desired.provider).inlineForeignKeys;
        const currentFks = explicitFks ? (current.foreignKeys.get(table.name) ?? []) : [];
        const desiredFkKeys = new Set(table.foreignKeys.map(fkKey));
        const fkBackingIndexes = new Set<string>();
        if (explicitFks) {
            for (const fk of currentFks) {
                fkBackingIndexes.add(fk.name); // a MySQL FK creates an index of the same name
                if (!desiredFkKeys.has(fkKey(fk))) {
                    changes.push({ kind: 'drop-foreign-key', table, fk });
                }
            }
        }

        // drop stale indexes before the column changes — a dropped column's index must go
        // first (MySQL's DROP COLUMN auto-drops it, making a later DROP INDEX fail)
        const currentIndexes = current.indexes.get(table.name) ?? new Set<string>();
        // a join table built by Prisma < 6 on PostgreSQL keeps its (A, B) uniqueness in an
        // index rather than the primary key — leave it, since push doesn't reconcile primary
        // keys and dropping it would silently allow duplicate links
        const legacyJoinIndex = table.primaryKeyName
            ? joinTableUniqueIndexName(desired.provider, table.name)
            : undefined;
        for (const indexName of currentIndexes) {
            if (indexName === legacyJoinIndex) {
                continue;
            }
            if (!table.indexes.some((i) => i.name === indexName) && !fkBackingIndexes.has(indexName)) {
                changes.push({ kind: 'drop-index', table, index: { name: indexName, columns: [], unique: false } });
            }
        }

        for (const entry of altered) {
            const { column, live, diff } = entry;
            guard(typeChangeRisk(entry), () =>
                changes.push({
                    kind: 'alter-column',
                    table,
                    // the live state, restated in snapshot terms for the aspects that changed
                    from: {
                        ...column,
                        nullable: live.nullable,
                        default: diff.default ? diff.liveDefault : column.default,
                    },
                    to: column,
                    fromType: diff.type ? diff.liveType : undefined,
                }),
            );
        }

        for (const [columnName, column] of Object.entries(table.columns)) {
            if (!currentColumns.has(columnName)) {
                // a single-column FK is added inline on pg/sqlite; MySQL adds it separately below
                const fk = explicitFks
                    ? undefined
                    : table.foreignKeys.find((f) => f.columns.length === 1 && f.columns[0] === columnName);
                changes.push({ kind: 'add-column', table, column, fk });
            }
        }
        for (const columnName of currentColumns) {
            if (!table.columns[columnName]) {
                guard([dropRisk(`column "${table.name}.${columnName}"`)], () =>
                    changes.push({ kind: 'drop-column', table, column: placeholderColumn(columnName) }),
                );
            }
        }
        // create missing indexes once their columns exist (index changes are not data-destructive)
        for (const index of table.indexes) {
            if (!currentIndexes.has(index.name)) {
                changes.push({ kind: 'create-index', table, index });
            }
        }

        // MySQL: add newly-desired foreign keys once their columns exist
        if (explicitFks) {
            const currentFkKeys = new Set(currentFks.map(fkKey));
            for (const fk of table.foreignKeys) {
                if (!currentFkKeys.has(fkKey(fk))) {
                    changes.push({ kind: 'add-foreign-key', table, fk });
                }
            }
        }
    }

    // drop tables that are no longer in the schema (reverse dependency order)
    const dropOrder = orderByDependency(Object.values(desired.tables)).reverse();
    const desiredNames = new Set(dropOrder.map((t) => t.name));
    for (const name of current.tables.keys()) {
        if (!desiredNames.has(name)) {
            guard([dropRisk(`table "${name}"`)], () =>
                changes.push({ kind: 'drop-table', table: placeholderTable(name) }),
            );
        }
    }

    return { changes, dataLoss, blocked };
}

type Guard = (risks: Array<{ applied: string; blocked: string }>, apply: () => void) => void;

function dropRisk(description: string) {
    return { applied: `dropped ${description}`, blocked: `${description} would be dropped` };
}

/**
 * A type change that can't lose data: widening a character type's length, or (MySQL's inline
 * enums) only appending enum values.
 */
function isSafeTypeChange(live: LiveColumn, column: ColumnSnapshot, desired: Snapshot): boolean {
    if (column.isEnum && live.enumValues) {
        const values = desired.enums[column.type]?.values ?? [];
        return live.enumValues.every((v) => values.includes(v));
    }
    const length = column.nativeType?.args[0];
    return (
        ['varchar', 'char', 'bpchar'].includes(live.datatype.toLowerCase()) &&
        ['VarChar', 'Char'].includes(column.nativeType?.name ?? '') &&
        typeof length === 'number' &&
        live.length !== null &&
        length >= live.length
    );
}

/**
 * Reconciles a live PostgreSQL enum with its desired values: appended values are added in
 * place; a removal or reorder recreates the type (casting the using columns over), which
 * fails if rows still use a removed value — so it counts as data loss.
 */
function diffLiveEnum(
    current: CurrentDbState,
    desired: Snapshot,
    enumDef: EnumSnapshot,
    liveValues: string[],
    guard: Guard,
): SchemaChange[] {
    if (liveValues.length === enumDef.values.length && liveValues.every((v, i) => v === enumDef.values[i])) {
        return [];
    }
    const appended = enumDef.values.length > liveValues.length && liveValues.every((v, i) => v === enumDef.values[i]);
    if (appended) {
        return [{ kind: 'alter-enum-add-values', enum: enumDef, added: enumDef.values.slice(liveValues.length) }];
    }

    // the using columns as they exist in the database now
    const columns: Array<{ table: string; column: ColumnSnapshot }> = [];
    for (const [table, liveColumns] of current.columns) {
        for (const live of liveColumns.values()) {
            if (live.datatype === 'enum' && live.datatypeName === enumDef.name) {
                const desiredColumn = desired.tables[table]?.columns[live.name];
                columns.push({
                    table,
                    column: {
                        ...(desiredColumn ?? placeholderColumn(live.name)),
                        name: live.name,
                        array: live.array,
                        // a default must be dropped before the cast; restore only the desired one
                        default: live.default === null ? undefined : desiredColumn?.default,
                    },
                });
            }
        }
    }

    const removed = liveValues.filter((v) => !enumDef.values.includes(v));
    const risks =
        removed.length > 0
            ? [
                  {
                      applied: `removed values [${removed.join(', ')}] from enum "${enumDef.name}"`,
                      blocked: `values [${removed.join(', ')}] would be removed from enum "${enumDef.name}"`,
                  },
              ]
            : [];
    const changes: SchemaChange[] = [];
    guard(risks, () => changes.push({ kind: 'recreate-enum', enum: enumDef, columns }));
    return changes;
}

/** Orders tables so a table's foreign-key targets come before it. */
function orderByDependency(tables: TableSnapshot[]): TableSnapshot[] {
    const byName = new Map(tables.map((t) => [t.name, t]));
    const visited = new Set<string>();
    const result: TableSnapshot[] = [];

    const visit = (table: TableSnapshot, stack: Set<string>) => {
        if (visited.has(table.name) || stack.has(table.name)) {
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

function placeholderTable(name: string): TableSnapshot {
    return { name, columns: {}, primaryKey: [], indexes: [], foreignKeys: [] };
}

function placeholderColumn(name: string): ColumnSnapshot {
    return {
        name,
        type: 'String',
        isEnum: false,
        isJson: false,
        array: false,
        nullable: true,
        autoIncrement: false,
        primaryKey: false,
        unique: false,
    };
}
