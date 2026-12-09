/**
 * Compares a column of the live database (as introspected) with its desired definition, for
 * `db push` — which has no recorded snapshot to diff against and must read the "before" state
 * off the database itself.
 *
 * Introspection is lossy (PostgreSQL reports no decimal scale, MySQL no `unsigned`, SQLite
 * only declared type text), so every comparison here is conservative: an aspect that one side
 * can't express is treated as unchanged rather than risk re-altering a column on every push.
 */

import type { DataSourceProviderType } from '@zenstackhq/schema';
import { sqlTypeText } from './type-mapping';
import type { ColumnSnapshot, Snapshot, SnapshotDefault } from './types';

type Provider = DataSourceProviderType;

/** A live column, reduced to what the comparison needs. */
export interface LiveColumn {
    name: string;

    /** Provider type name as introspected (`int4`, `varchar`, `enum`, `TEXT`, ...) — the element type for arrays. */
    datatype: string;

    /** Whether the column is an array (PostgreSQL). */
    array: boolean;

    /** The enum type name (PostgreSQL) or synthetic `<table>_<column>` (MySQL) for enum columns. */
    datatypeName: string | null;

    /** Character length (varchar/char). */
    length: number | null;

    /** Numeric or datetime precision. */
    precision: number | null;

    nullable: boolean;

    /** The default expression as introspected, or null. */
    default: string | null;

    /** The values of an enum column's type, when known. */
    enumValues?: string[];
}

/** Which aspects of a column differ between the live database and the desired schema. */
export interface LiveColumnDiff {
    type: boolean;

    nullable: boolean;

    default: boolean;

    /** The live column's type as SQL text (for messages and the `alter-column` change). */
    liveType: string;

    /**
     * The live default restated as a snapshot default, or undefined when there's none — the
     * "before" side of the default when it changes.
     */
    liveDefault?: SnapshotDefault;
}

/** Compares a live column with its desired definition. */
export function diffLiveColumn(
    provider: Provider,
    live: LiveColumn,
    desired: ColumnSnapshot,
    snapshot: Snapshot,
): LiveColumnDiff {
    const liveType = liveTypeText(provider, live);
    const liveCanonical = canonicalType(provider, liveType, live.enumValues);
    const desiredCanonical = canonicalType(
        provider,
        sqlTypeText(provider, desired, snapshot),
        enumValuesOf(desired, snapshot),
    );

    const defaultMatches = defaultsMatch(provider, live.default, desired);
    return {
        type: !!liveCanonical && !!desiredCanonical && !typesMatch(liveCanonical, desiredCanonical),
        nullable: live.nullable !== desired.nullable,
        default: !defaultMatches,
        liveType,
        liveDefault: live.default === null ? undefined : { kind: 'raw', sql: live.default },
    };
}

// #region types

/** A provider type reduced to a comparable form: an alias-free name plus optional size/values. */
interface CanonicalType {
    name: string;

    /** Length or precision, when the type carries one that both sides report. */
    size?: number;

    array: boolean;

    /** Enum values (inline MySQL enums). */
    values?: string[];
}

/** Types whose size (length or precision) is reported reliably by introspection. */
const SIZED_TYPES = new Set([
    'varchar',
    'bpchar',
    'char',
    'bit',
    'varbit',
    'timestamp',
    'timestamptz',
    'time',
    'timetz',
    'datetime',
    'numeric',
    'decimal',
]);

/** Name aliases, mapped to the provider's introspected name. */
const ALIASES: Record<Provider, Record<string, string>> = {
    postgresql: {
        smallint: 'int2',
        smallserial: 'int2',
        integer: 'int4',
        int: 'int4',
        serial: 'int4',
        bigint: 'int8',
        bigserial: 'int8',
        'double precision': 'float8',
        real: 'float4',
        decimal: 'numeric',
        boolean: 'bool',
        'character varying': 'varchar',
        character: 'bpchar',
        char: 'bpchar',
        'timestamp with time zone': 'timestamptz',
        'time with time zone': 'timetz',
    },
    mysql: {
        integer: 'int',
        numeric: 'decimal',
        bool: 'boolean',
        real: 'double',
    },
    sqlite: {},
};

/** The live column's type as SQL text. */
function liveTypeText(provider: Provider, live: LiveColumn): string {
    const suffix = live.array ? '[]' : '';
    if (live.datatype === 'enum') {
        if (provider === 'postgresql' && live.datatypeName) {
            return `"${live.datatypeName}"${suffix}`;
        }
        if (live.enumValues) {
            return `enum(${live.enumValues.map((v) => `'${v}'`).join(', ')})`;
        }
    }
    const size = live.length ?? (SIZED_TYPES.has(live.datatype.toLowerCase()) ? live.precision : null);
    return size !== null && size !== undefined && !live.array
        ? `${live.datatype}(${size})`
        : `${live.datatype}${suffix}`;
}

/**
 * Parses SQL type text (`varchar(20)`, `decimal(65, 30)`, `"Status"`, `enum('A','B')`,
 * `text[]`, `int unsigned`) into a {@link CanonicalType}; undefined when unrecognizable.
 */
function canonicalType(provider: Provider, text: string, enumValues?: string[]): CanonicalType | undefined {
    let t = text.trim();
    if (/\bGENERATED\b/i.test(t)) {
        return undefined; // computed column — not managed here
    }
    const array = t.endsWith('[]');
    if (array) {
        t = t.slice(0, -2);
    }
    if (t.startsWith('"') && t.endsWith('"')) {
        return { name: `enum:${t.slice(1, -1)}`, array };
    }
    if (/^enum\s*\(/i.test(t)) {
        return { name: 'enum', array, values: enumValues };
    }

    // introspection can't tell signed from unsigned — compare without it
    t = t.replace(/\s+unsigned$/i, '');
    const match = t.match(/^([a-z_][a-z0-9_ ]*?)\s*(?:\(\s*([^)]*)\))?$/i);
    if (!match) {
        return undefined;
    }
    let name = match[1]!.toLowerCase();
    const args = match[2]?.split(',').map((a) => a.trim()) ?? [];

    // MySQL's boolean convention: tinyint(1) (introspection reports it as `boolean`)
    if (provider === 'mysql' && name === 'tinyint' && args[0] === '1') {
        return { name: 'boolean', array };
    }
    name = ALIASES[provider][name] ?? name;
    const size = SIZED_TYPES.has(name) && args[0] !== undefined && /^\d+$/.test(args[0]) ? Number(args[0]) : undefined;
    return { name, size, array };
}

function typesMatch(a: CanonicalType, b: CanonicalType): boolean {
    if (a.name !== b.name || a.array !== b.array) {
        return false;
    }
    // compare sizes/values only when both sides know them (array element sizes aren't reported)
    if (!a.array && a.size !== undefined && b.size !== undefined && a.size !== b.size) {
        return false;
    }
    if (a.values && b.values && (a.values.length !== b.values.length || a.values.some((v, i) => v !== b.values![i]))) {
        return false;
    }
    return true;
}

function enumValuesOf(column: ColumnSnapshot, snapshot: Snapshot): string[] | undefined {
    return column.isEnum ? snapshot.enums[column.type]?.values : undefined;
}

// #endregion

// #region defaults

/** Whether a live default expression matches the desired column's default. */
function defaultsMatch(provider: Provider, live: string | null, desired: ColumnSnapshot): boolean {
    if (desired.autoIncrement || (live !== null && isAutoIncrementDefault(live))) {
        // realized through the column type/modifier, not a comparable default
        return true;
    }
    const def = desired.default;
    if (!def || def.kind === 'call' || def.kind === 'autoincrement') {
        // no DB-level default expected
        return live === null;
    }
    if (live === null) {
        return false;
    }
    switch (def.kind) {
        case 'now':
            return /^(CURRENT_TIMESTAMP|now)\s*(\(\s*\d*\s*\))?$/i.test(normalizeExpression(provider, live));
        case 'raw':
            // arbitrary SQL can't be compared reliably once the database has normalized it
            return true;
        case 'literal':
            return literalMatches(provider, live, def.value, desired);
    }
}

function isAutoIncrementDefault(live: string): boolean {
    return /^nextval\(/i.test(live) || /^auto_?increment$/i.test(live);
}

function literalMatches(
    provider: Provider,
    live: string,
    value: string | number | boolean,
    desired: ColumnSnapshot,
): boolean {
    if (desired.type === 'DateTime' || desired.type === 'Bytes') {
        // formats vary by provider (timezones, precision, encodings) — can't compare reliably
        return true;
    }
    const text = unquote(provider, normalizeExpression(provider, live));
    if (text === undefined) {
        return true; // an expression we can't evaluate
    }
    if (typeof value === 'boolean') {
        const lowered = text.toLowerCase();
        const liveBool = lowered === 'true' || lowered === '1' || lowered === "b'1'";
        const liveFalse = lowered === 'false' || lowered === '0' || lowered === "b'0'";
        return liveBool || liveFalse ? liveBool === value : true;
    }
    if (
        typeof value === 'number' ||
        desired.type === 'Decimal' ||
        desired.type === 'BigInt' ||
        desired.type === 'Float'
    ) {
        const a = Number(text);
        const b = Number(value);
        return Number.isNaN(a) || Number.isNaN(b) ? text === String(value) : a === b;
    }
    if (desired.isJson) {
        try {
            return JSON.stringify(JSON.parse(text)) === JSON.stringify(JSON.parse(String(value)));
        } catch {
            return text === String(value);
        }
    }
    return text === String(value);
}

/**
 * Strips what the provider wraps a default in: PostgreSQL `::type` casts and parentheses
 * (`('-1'::integer)` -> `'-1'`), SQLite parentheses. MySQL reports literals bare.
 */
function normalizeExpression(provider: Provider, expr: string): string {
    let t = expr.trim();
    if (provider === 'mysql') {
        return t;
    }
    for (;;) {
        const before = t;
        if (t.startsWith('(') && t.endsWith(')')) {
            t = t.slice(1, -1).trim();
        }
        if (provider === 'postgresql') {
            t = t.replace(/::\s*("[^"]+"|[a-z_][a-z0-9_ ]*(\[\])?(\(\d+(,\s*\d+)?\))?)\s*$/i, '').trim();
        }
        if (t === before) {
            return t;
        }
    }
}

/**
 * The literal text of a default: a quoted string unescaped, or a bare token as-is. MySQL
 * reports string defaults unquoted. Undefined for an expression (function call etc.).
 */
function unquote(provider: Provider, text: string): string | undefined {
    if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
        return text.slice(1, -1).replace(/''/g, "'");
    }
    if (provider === 'mysql') {
        return text;
    }
    if (/^[-+]?[\w.]+$/.test(text)) {
        return text;
    }
    return undefined;
}

// #endregion
