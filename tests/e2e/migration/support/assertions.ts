import { expect } from 'vitest';
import type { KnownGap } from './case-runner';
import type { PhysicalSchema, PhysicalTable } from './physical-schema';

/**
 * Assertion helpers over {@link PhysicalSchema}, shared by the cases ported from other engines'
 * suites. They mirror the upstream assertion vocabulary (`assert_fk_on_columns`,
 * `assert_index_on_columns`, `assert_pk`, `assert_type_is_int`, …) so a ported case reads like
 * its source.
 */

export const ACTION = {
    cascade: 'CASCADE',
    restrict: 'RESTRICT',
    noAction: 'NO ACTION',
    setNull: 'SET NULL',
    setDefault: 'SET DEFAULT',
} as const;

// #region known gaps shared across ported cases

/** `diffForPush` compares tables and columns by name only (TODO.md §1). */
export const PUSH_ALTER_GAP: KnownGap = {
    reason: 'db push does not detect column alters (TODO.md §1)',
    flows: ['push'],
};

/** `db push` does not reconcile primary keys (TODO.md §1, implicit many-to-many note). */
export const PUSH_PK_GAP: KnownGap = {
    reason: 'db push does not reconcile primary keys (TODO.md §1)',
    flows: ['push'],
};

// #endregion

export function table(schema: PhysicalSchema, name: string): PhysicalTable {
    const t = schema.tables[name];
    expect(t, `table "${name}" exists`).toBeDefined();
    return t!;
}

export function expectNoTable(schema: PhysicalSchema, name: string): void {
    expect(schema.tables[name], `table "${name}" does not exist`).toBeUndefined();
}

export function column(schema: PhysicalSchema, tableName: string, name: string) {
    const c = table(schema, tableName).columns[name];
    expect(c, `column "${tableName}"."${name}" exists`).toBeDefined();
    return c!;
}

export function expectNoColumn(schema: PhysicalSchema, tableName: string, name: string): void {
    expect(table(schema, tableName).columns[name], `column "${tableName}"."${name}" does not exist`).toBeUndefined();
}

const sameColumns = (a: string[], b: string[]) => a.length === b.length && a.every((c, i) => c === b[i]);

export function foreignKeyOn(schema: PhysicalSchema, tableName: string, columns: string[]) {
    return table(schema, tableName).foreignKeys.find((fk) => sameColumns(fk.columns, columns));
}

/** Asserts a foreign key on `columns` referencing `ref`, optionally with the given actions. */
export function expectForeignKey(
    schema: PhysicalSchema,
    tableName: string,
    columns: string[],
    ref: { table: string; columns?: string[]; onDelete?: string; onUpdate?: string; name?: string },
): void {
    const fk = foreignKeyOn(schema, tableName, columns);
    expect(fk, `foreign key on ${tableName}(${columns.join(', ')})`).toBeDefined();
    expect(fk!.refTable).toBe(ref.table);
    if (ref.columns) {
        expect(fk!.refColumns).toEqual(ref.columns);
    }
    if (ref.onDelete) {
        expect(fk!.onDelete, `ON DELETE of ${tableName}(${columns.join(', ')})`).toBe(ref.onDelete);
    }
    if (ref.onUpdate) {
        expect(fk!.onUpdate, `ON UPDATE of ${tableName}(${columns.join(', ')})`).toBe(ref.onUpdate);
    }
    if (ref.name !== undefined) {
        expect(fk!.name).toBe(ref.name);
    }
}

export function expectForeignKeyCount(schema: PhysicalSchema, tableName: string, count: number): void {
    expect(table(schema, tableName).foreignKeys, `foreign keys of ${tableName}`).toHaveLength(count);
}

export function indexOn(schema: PhysicalSchema, tableName: string, columns: string[]) {
    return table(schema, tableName).indexes.find((i) => sameColumns(i.columns, columns));
}

/** Asserts an index on exactly `columns` (in order), optionally unique and/or named. */
export function expectIndex(
    schema: PhysicalSchema,
    tableName: string,
    columns: string[],
    opts?: { unique?: boolean; name?: string },
): void {
    const idx = indexOn(schema, tableName, columns);
    expect(idx, `index on ${tableName}(${columns.join(', ')})`).toBeDefined();
    if (opts?.unique !== undefined) {
        expect(idx!.unique, `uniqueness of index on ${tableName}(${columns.join(', ')})`).toBe(opts.unique);
    }
    if (opts?.name !== undefined) {
        expect(idx!.name).toBe(opts.name);
    }
}

export function expectNoIndex(schema: PhysicalSchema, tableName: string, columns: string[]): void {
    expect(indexOn(schema, tableName, columns), `no index on ${tableName}(${columns.join(', ')})`).toBeUndefined();
}

export function expectIndexCount(schema: PhysicalSchema, tableName: string, count: number): void {
    expect(table(schema, tableName).indexes, `indexes of ${tableName}`).toHaveLength(count);
}

/** Asserts the primary key columns (and constraint name, where the provider names it). */
export function expectPrimaryKey(schema: PhysicalSchema, tableName: string, columns: string[], name?: string): void {
    const pk = table(schema, tableName).primaryKey;
    expect(pk?.columns, `primary key of ${tableName}`).toEqual(columns);
    if (name !== undefined && pk?.name !== undefined) {
        expect(pk.name).toBe(name);
    }
}

export type TypeFamily =
    | 'int'
    | 'bigint'
    | 'string'
    | 'float'
    | 'decimal'
    | 'boolean'
    | 'datetime'
    | 'json'
    | 'bytes'
    | 'enum'
    | 'other';

/**
 * Classifies a normalized physical type (as {@link PhysicalSchema} renders it) into a coarse
 * family, like the upstream `assert_type_is_int` / `assert_type_is_string` checks.
 * `enumNames` lists the pg enum type names, whose columns report the type name.
 */
export function typeFamily(type: string, enumNames: string[] = []): TypeFamily {
    const t = type.toLowerCase();
    if (t.endsWith('[]')) {
        return 'other';
    }
    if (enumNames.includes(type) || t.startsWith('enum(')) {
        return 'enum';
    }
    if (/^tinyint\(1\)/.test(t) || /^bool/.test(t)) {
        return 'boolean';
    }
    if (/^(int8|bigint|bigserial)/.test(t)) {
        return 'bigint';
    }
    if (/^(int|integer|int2|int4|smallint|mediumint|tinyint|serial|smallserial|year)/.test(t)) {
        return 'int';
    }
    if (/^(float|double|real)/.test(t)) {
        return 'float';
    }
    if (/^(numeric|decimal|money)/.test(t)) {
        return 'decimal';
    }
    if (/^(timestamp|datetime|date|time)/.test(t)) {
        return 'datetime';
    }
    if (/^jsonb?/.test(t)) {
        return 'json';
    }
    if (/^(bytea|blob|tinyblob|mediumblob|longblob|binary|varbinary|bit)/.test(t)) {
        return 'bytes';
    }
    if (/^(text|varchar|char|bpchar|character|tinytext|mediumtext|longtext|citext|uuid|xml|inet)/.test(t)) {
        return 'string';
    }
    return 'other';
}

export function expectColumnFamily(schema: PhysicalSchema, tableName: string, name: string, family: TypeFamily): void {
    const c = column(schema, tableName, name);
    expect(typeFamily(c.type, Object.keys(schema.enums)), `type family of ${tableName}.${name} (${c.type})`).toBe(
        family,
    );
}

export function expectNullable(schema: PhysicalSchema, tableName: string, name: string, nullable: boolean): void {
    expect(column(schema, tableName, name).nullable, `nullability of ${tableName}.${name}`).toBe(nullable);
}

// #region raw-SQL probes for attributes PhysicalSchema doesn't carry

type Raw = <T>(query: string) => Promise<T[]>;

/** Key-part length prefixes of a MySQL index (`PRIMARY` for the primary key), by column. */
export async function mysqlKeyLengths(
    raw: Raw,
    tableName: string,
    index: string,
): Promise<Record<string, number | null>> {
    const rows = await raw<{ COLUMN_NAME: string; SUB_PART: number | null }>(
        `SELECT COLUMN_NAME, SUB_PART FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${tableName}' AND INDEX_NAME = '${index}'
         ORDER BY SEQ_IN_INDEX`,
    );
    return Object.fromEntries(rows.map((r) => [r.COLUMN_NAME, r.SUB_PART === null ? null : Number(r.SUB_PART)]));
}

/** Whether each column of the named index sorts descending. */
export async function indexDescending(
    raw: Raw,
    provider: string,
    tableName: string,
    index: string,
): Promise<Record<string, boolean>> {
    if (provider === 'mysql') {
        const rows = await raw<{ COLUMN_NAME: string; COLLATION: string | null }>(
            `SELECT COLUMN_NAME, COLLATION FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${tableName}' AND INDEX_NAME = '${index}'
             ORDER BY SEQ_IN_INDEX`,
        );
        return Object.fromEntries(rows.map((r) => [r.COLUMN_NAME, r.COLLATION === 'D']));
    }
    if (provider === 'sqlite') {
        const rows = await raw<{ name: string | null; desc: number; key: number }>(`PRAGMA index_xinfo("${index}")`);
        return Object.fromEntries(rows.filter((r) => r.key && r.name).map((r) => [r.name!, r.desc === 1]));
    }
    const [row] = await raw<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE tablename = '${tableName}' AND indexname = '${index}'`,
    );
    const inner = row?.indexdef.match(/\((.*)\)\s*$/)?.[1] ?? '';
    return Object.fromEntries(
        inner.split(',').map((part) => {
            const p = part.trim();
            return [p.replace(/\s+(ASC|DESC).*$/i, '').replace(/"/g, ''), /\sDESC\b/i.test(p)];
        }),
    );
}

// #endregion

/**
 * The values of the enum a column uses: the pg enum type's labels, or the inline `enum(...)`
 * list on MySQL. SQLite stores enums as text, so it has none (`undefined`).
 */
export function enumValues(
    schema: PhysicalSchema,
    provider: string,
    tableName: string,
    columnName: string,
): string[] | undefined {
    const type = column(schema, tableName, columnName).type;
    if (provider === 'postgresql') {
        return schema.enums[type.replace(/\[\]$/, '')];
    }
    if (provider === 'mysql') {
        const inner = type.match(/^enum\((.*)\)$/i)?.[1];
        return inner === undefined
            ? undefined
            : [...inner.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"));
    }
    return undefined;
}
