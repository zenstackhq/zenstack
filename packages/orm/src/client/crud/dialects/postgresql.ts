import { invariant } from '@zenstackhq/common-helpers';
import type { BuiltinType, FieldDef, SchemaDef } from '@zenstackhq/schema';
import { Decimal } from 'decimal.js';
import {
    ValueNode,
    type OperationNode,
    expressionBuilder,
    sql,
    type AliasableExpression,
    type Expression,
    type SelectQueryBuilder,
    type SqlBool,
} from 'kysely';
import { parse as parsePostgresArray } from 'postgres-array';
import { AnyNullClass, DbNullClass, JsonNullClass } from '../../../common-types';
import type { NullsOrder, SortOrder } from '../../crud-types';
import { createInvalidInputError } from '../../errors';
import { isEnum, isPrimitiveTypeDef, isTypeDef } from '../../query-utils';
import type { CrudDialectArgs, FuzzyFilterOptions } from './base-dialect';
import { LateralJoinDialectBase } from './lateral-join-dialect-base';

/**
 * Formats a JS `Date` as a Postgres TIME / TIMETZ literal (`HH:MM:SS.fff`,
 * optionally with `+ZZ:ZZ` for TIMETZ). Reads UTC components so the value
 * round-trips with ISO-input parsing — callers anchor time-only inputs to
 * the Unix epoch.
 */
function formatTimeOfDay(date: Date, withTimezone: boolean): string {
    const pad = (n: number, w = 2) => String(n).padStart(w, '0');
    const time = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}`;
    return withTimezone ? `${time}+00:00` : time;
}

export class PostgresCrudDialect<Schema extends SchemaDef> extends LateralJoinDialectBase<Schema> {
    private static typeParserOverrideApplied = false;

    private readonly zmodelToSqlTypeMap: Record<string, string> = {
        String: 'text',
        Boolean: 'boolean',
        Int: 'integer',
        BigInt: 'bigint',
        Float: 'double precision',
        Decimal: 'decimal',
        DateTime: 'timestamp',
        Bytes: 'bytea',
        Json: 'jsonb',
    };

    // Maps @db.* attribute names to PostgreSQL SQL types for use in VALUES table casts
    private static readonly dbAttributeToSqlTypeMap: Record<string, string> = {
        '@db.Uuid': 'uuid',
        '@db.Citext': 'citext',
        '@db.Inet': 'inet',
        '@db.Bit': 'bit',
        '@db.VarBit': 'varbit',
        '@db.Xml': 'xml',
        '@db.Json': 'json',
        '@db.JsonB': 'jsonb',
        '@db.ByteA': 'bytea',
        '@db.Text': 'text',
        '@db.Char': 'bpchar',
        '@db.VarChar': 'varchar',
        '@db.Date': 'date',
        '@db.Time': 'time',
        '@db.Timetz': 'timetz',
        '@db.Timestamp': 'timestamp',
        '@db.Timestamptz': 'timestamptz',
        '@db.SmallInt': 'smallint',
        '@db.Integer': 'integer',
        '@db.BigInt': 'bigint',
        '@db.Real': 'real',
        '@db.DoublePrecision': 'double precision',
        '@db.Decimal': 'decimal',
        '@db.Boolean': 'boolean',
    };

    constructor(...args: CrudDialectArgs<Schema>) {
        super(...args);
        this.overrideTypeParsers();
    }

    override get provider() {
        return 'postgresql' as const;
    }

    // enum columns have native enum types, which don't compare with text
    protected override get enumsComparableWithText() {
        return false;
    }

    private overrideTypeParsers() {
        if (this.options.fixPostgresTimezone !== false && !PostgresCrudDialect.typeParserOverrideApplied) {
            PostgresCrudDialect.typeParserOverrideApplied = true;

            const fixTimezone = (value: unknown) => {
                if (typeof value !== 'string') {
                    return value;
                }
                if (!this.hasTimezoneOffset(value)) {
                    // force UTC if no offset
                    value += 'Z';
                }
                const result = new Date(value);
                return isNaN(result.getTime())
                    ? value // fallback to original value if parsing fails
                    : result;
            };

            // override node-pg's default type parser to resolve the timezone handling issue
            // with "TIMESTAMP WITHOUT TIME ZONE" fields
            // https://github.com/brianc/node-postgres/issues/429
            import(/* webpackIgnore: true */ 'pg') // suppress bundler analysis warnings
                .then((pg) => {
                    // timestamp
                    pg.types.setTypeParser(pg.types.builtins.TIMESTAMP, fixTimezone);
                    // timestamp array
                    pg.types.setTypeParser(1115, (value) => {
                        if (typeof value !== 'string') {
                            return value;
                        }
                        try {
                            const arr = parsePostgresArray(value);
                            return arr.map(fixTimezone);
                        } catch {
                            // fallback to original value if parsing fails
                            return value;
                        }
                    });
                    // date
                    pg.types.setTypeParser(
                        pg.types.builtins.DATE,
                        // append time and UTC offset to force a valid UTC date time
                        (v) => new Date(`${v}T00:00:00Z`),
                    );
                })
                .catch(() => {
                    // ignore
                });
        }
    }

    // #region capabilities

    override get supportsUpdateWithLimit(): boolean {
        return false;
    }

    override get supportsDeleteWithLimit(): boolean {
        return false;
    }

    override get supportsDistinctOn(): boolean {
        return true;
    }

    override get supportsReturning(): boolean {
        return true;
    }

    override get supportsDefaultAsFieldValue() {
        return true;
    }

    override get supportsInsertDefaultValues(): boolean {
        return true;
    }

    override get insertIgnoreMethod() {
        return 'onConflict' as const;
    }

    // #endregion

    // #region value transformation

    override transformInput(value: unknown, type: BuiltinType, forArrayField: boolean, fieldDef?: FieldDef): unknown {
        if (value === undefined) {
            return value;
        }

        // Handle special null classes for JSON fields
        if (value instanceof JsonNullClass) {
            return 'null';
        } else if (value instanceof DbNullClass) {
            return null;
        } else if (value instanceof AnyNullClass) {
            invariant(false, 'should not reach here: AnyNull is not a valid input value');
        }

        // node-pg incorrectly handles array values passed to non-array JSON fields,
        // the workaround is to JSON stringify the value
        // https://github.com/brianc/node-postgres/issues/374

        if (isTypeDef(this.schema, type)) {
            if (isPrimitiveTypeDef(this.schema, type)) {
                type = this.schema['typeDefs']![type]!['base']!;
            } else {
                // type-def fields (regardless array or scalar) are stored as scalar `Json` and
                // their input values need to be stringified if not already (i.e., provided in
                // default values)
                if (typeof value !== 'string') {
                    return JSON.stringify(value);
                } else {
                    return value;
                }
            }
        }

        if (Array.isArray(value)) {
            if (type === 'Json' && !forArrayField) {
                // scalar `Json` fields need their input stringified
                return JSON.stringify(value);
            } else {
                return value.map((v) => this.transformInput(v, type, false, fieldDef));
            }
        } else {
            switch (type) {
                case 'DateTime': {
                    const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
                    if (date === null || isNaN(date.getTime())) return value;
                    // Postgres TIME / TIMETZ columns reject ISO datetime input —
                    // they expect `HH:MM:SS[.fff][+ZZ:ZZ]`. Detect those native
                    // types via the field's @db.* attribute and format
                    // accordingly. All other DateTime fields keep the existing
                    // ISO behaviour (TIMESTAMP / TIMESTAMPTZ / DATE all accept
                    // it natively).
                    const dbAttrName = fieldDef?.attributes?.find((a) => a.name.startsWith('@db.'))?.name;
                    if (dbAttrName === '@db.Time' || dbAttrName === '@db.Timetz') {
                        return formatTimeOfDay(date, dbAttrName === '@db.Timetz');
                    }
                    return date.toISOString();
                }
                case 'Decimal':
                    return value !== null ? value.toString() : value;
                case 'Json':
                    if (
                        value === null ||
                        typeof value === 'string' ||
                        typeof value === 'number' ||
                        typeof value === 'boolean'
                    ) {
                        // postgres requires simple JSON values to be stringified
                        return JSON.stringify(value);
                    } else {
                        return value;
                    }
                default:
                    return value;
            }
        }
    }

    override transformOutput(value: unknown, type: BuiltinType, array: boolean): unknown {
        if (value === null || value === undefined) {
            return value;
        }

        if (isPrimitiveTypeDef(this.schema, type)) {
            return this.transformOutput(value, this.schema.typeDefs![type]!.base!, array);
        }

        switch (type) {
            case 'DateTime':
                return this.transformOutputDate(value);
            case 'Bytes':
                return this.transformOutputBytes(value);
            case 'BigInt':
                return this.transformOutputBigInt(value);
            case 'Decimal':
                return this.transformDecimal(value);
            default:
                if (isEnum(this.schema, type)) {
                    return this.transformOutputEnum(value, array);
                } else {
                    return super.transformOutput(value, type, array);
                }
        }
    }

    private transformOutputBigInt(value: unknown) {
        if (typeof value === 'bigint') {
            return value;
        }
        invariant(
            typeof value === 'string' || typeof value === 'number',
            `Expected string or number, got ${typeof value}`,
        );
        return BigInt(value);
    }

    private transformDecimal(value: unknown) {
        if (value instanceof Decimal) {
            return value;
        }
        invariant(
            typeof value === 'string' || typeof value === 'number' || value instanceof Decimal,
            `Expected string, number or Decimal, got ${typeof value}`,
        );
        return new Decimal(value);
    }

    private transformOutputDate(value: unknown) {
        if (typeof value !== 'string') {
            return value;
        }

        // PG `time` / `timetz` values come back as bare time strings ("09:30:00" or
        // "09:30:00+00") that `new Date` can't parse on their own — anchor at the
        // Unix epoch and expand `timetz`'s minute-less offset (`+HH` -> `+HH:00`).
        // Detect by shape rather than the schema attribute so the runtime stays
        // decoupled from `@db.*` (which is migration/db-push only): time-only
        // values start with `HH:`, anything date-bearing starts with `YYYY-`.
        const isTimeOnly = /^\d{2}:/.test(value);
        const anchored = isTimeOnly ? `1970-01-01T${value}`.replace(/([+-]\d{2})$/, '$1:00') : value;

        // PostgreSQL's jsonb_build_object serializes timestamp as ISO 8601 strings,
        // we force interpret them as UTC dates here if the value does not carry timezone
        // offset (this happens with "TIMESTAMP WITHOUT TIME ZONE" field type)
        const normalized = this.hasTimezoneOffset(anchored) ? anchored : `${anchored}Z`;
        const parsed = new Date(normalized);
        return Number.isNaN(parsed.getTime())
            ? value // fallback to original value if parsing fails
            : parsed;
    }

    private hasTimezoneOffset(value: string) {
        return value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value);
    }

    private transformOutputBytes(value: unknown) {
        return Buffer.isBuffer(value)
            ? Uint8Array.from(value)
            : // node-pg encode bytea as hex string prefixed with \x when embedded in JSON
              typeof value === 'string' && value.startsWith('\\x')
              ? Uint8Array.from(Buffer.from(value.slice(2), 'hex'))
              : value;
    }

    private transformOutputEnum(value: unknown, array: boolean) {
        if (array && typeof value === 'string') {
            try {
                // postgres returns enum arrays as `{"val 1",val2}` strings, parse them back
                // to string arrays here
                return parsePostgresArray(value);
            } catch {
                // fall through - return as-is if parsing fails
            }
        }
        return value;
    }

    // #endregion

    // #region other overrides

    protected buildArrayAgg(
        arg: Expression<any>,
        orderBy?: { expr: Expression<any>; sort: SortOrder; nulls?: NullsOrder }[],
    ) {
        if (!orderBy || orderBy.length === 0) {
            return this.eb.fn.coalesce(sql`jsonb_agg(${arg})`, sql`'[]'::jsonb`);
        }

        const orderBySql = sql.join(
            orderBy.map(({ expr, sort, nulls }) => {
                const dir = sql.raw(sort.toUpperCase());
                const nullsSql = nulls ? sql` NULLS ${sql.raw(nulls.toUpperCase())}` : sql``;
                return sql`${expr} ${dir}${nullsSql}`;
            }),
            sql.raw(', '),
        );

        return this.eb.fn.coalesce(sql`jsonb_agg(${arg} ORDER BY ${orderBySql})`, sql`'[]'::jsonb`);
    }

    override buildSkipTake(
        query: SelectQueryBuilder<any, any, any>,
        skip: number | undefined,
        take: number | undefined,
    ) {
        if (take !== undefined) {
            query = query.limit(take);
        }
        if (skip !== undefined) {
            query = query.offset(skip);
        }
        return query;
    }

    override buildJsonObject(value: Record<string, Expression<unknown>>) {
        const entries = Object.entries(value);

        // PostgreSQL's FUNC_MAX_ARGS limit is 100. jsonb_build_object takes key-value pairs,
        // so at most 50 pairs (100 args) fit in one call. Split larger objects and merge with ||.
        const MAX_PAIRS = 50;

        const buildChunk = (chunk: [string, Expression<unknown>][]) =>
            this.eb.fn(
                'jsonb_build_object',
                chunk.flatMap(([k, v]) => [sql.lit(k), v]),
            );

        if (entries.length <= MAX_PAIRS) {
            return buildChunk(entries);
        }

        const chunks: Expression<unknown>[] = [];
        for (let i = 0; i < entries.length; i += MAX_PAIRS) {
            chunks.push(buildChunk(entries.slice(i, i + MAX_PAIRS)));
        }

        return chunks.reduce((acc, chunk) => sql`${acc} || ${chunk}`) as AliasableExpression<unknown>;
    }

    override castInt<T extends Expression<any>>(expression: T): T {
        return this.eb.cast(expression, 'integer') as unknown as T;
    }

    override castText<T extends Expression<any>>(expression: T): T {
        return this.eb.cast(expression, 'text') as unknown as T;
    }

    override castJson<T extends Expression<any>>(expression: T): T {
        return this.eb.cast(expression, 'jsonb') as unknown as T;
    }

    override trimTextQuotes<T extends Expression<string>>(expression: T): T {
        return this.eb.fn('trim', [expression, sql.lit('"')]) as unknown as T;
    }

    override buildArrayLength(array: Expression<unknown>): AliasableExpression<number> {
        return this.eb.fn('array_length', [array, sql.lit(1)]);
    }

    override buildArrayValue(values: Expression<unknown>[], elemType: string): AliasableExpression<unknown> {
        const arr = sql`ARRAY[${sql.join(values, sql.raw(','))}]`;
        const mappedType = this.getSqlType(elemType);
        return this.eb.cast(arr, sql`${sql.raw(mappedType)}[]`);
    }

    override buildArrayContains(
        field: Expression<unknown>,
        value: Expression<unknown>,
        elemType?: string,
    ): AliasableExpression<SqlBool> {
        // PostgreSQL @> operator expects array on both sides, so wrap single value in a typed array
        const arrayExpr = sql`ARRAY[${value}]`;
        if (elemType) {
            const mappedType = this.getSqlType(elemType);
            const typedArray = this.eb.cast(arrayExpr, sql`${sql.raw(mappedType)}[]`);
            return this.eb(field, '@>', typedArray);
        } else {
            return this.eb(field, '@>', arrayExpr);
        }
    }

    override buildArrayHasEvery(field: Expression<unknown>, values: Expression<unknown>): AliasableExpression<SqlBool> {
        // PostgreSQL @> operator: field contains all elements in values
        return this.eb(field, '@>', values);
    }

    override buildArrayHasSome(field: Expression<unknown>, values: Expression<unknown>): AliasableExpression<SqlBool> {
        // PostgreSQL && operator: arrays have any elements in common
        return this.eb(field, '&&', values);
    }

    protected override buildJsonPathSelection(receiver: Expression<any>, path: string | undefined) {
        if (path) {
            return this.eb.fn('jsonb_path_query_first', [receiver, this.eb.val(path)]);
        } else {
            return receiver;
        }
    }

    protected override buildJsonArrayFilter(
        lhs: Expression<any>,
        operation: 'array_contains' | 'array_starts_with' | 'array_ends_with',
        value: unknown,
    ) {
        switch (operation) {
            case 'array_contains': {
                const v = Array.isArray(value) ? value : [value];
                return sql<SqlBool>`${lhs} @> ${sql.val(JSON.stringify(v))}::jsonb`;
            }
            case 'array_starts_with':
                return this.eb(
                    this.eb.fn('jsonb_extract_path', [lhs, this.eb.val('0')]),
                    '=',
                    this.transformInput(value, 'Json', false),
                );
            case 'array_ends_with':
                return this.eb(
                    this.eb.fn('jsonb_extract_path', [lhs, sql`(jsonb_array_length(${lhs}) - 1)::text`]),
                    '=',
                    this.transformInput(value, 'Json', false),
                );
        }
    }

    protected override buildJsonArrayExistsPredicate(
        receiver: Expression<any>,
        buildFilter: (elem: Expression<any>) => Expression<SqlBool>,
    ) {
        return this.eb.exists(
            this.eb
                .selectFrom(this.eb.fn('jsonb_array_elements', [receiver]).as('$items'))
                .select(this.eb.lit(1).as('_'))
                .where(buildFilter(this.eb.ref('$items.value'))),
        );
    }

    private getSqlType(zmodelType: string, attributes?: FieldDef['attributes']) {
        // Check @db.* attributes first — they specify the exact native PostgreSQL type
        if (attributes) {
            for (const attr of attributes) {
                const mapped = PostgresCrudDialect.dbAttributeToSqlTypeMap[attr.name];
                if (mapped) {
                    return mapped;
                }
            }
        }
        // a primitive typedef maps to its base type's SQL type
        if (isPrimitiveTypeDef(this.schema, zmodelType)) {
            zmodelType = this.schema.typeDefs![zmodelType]!.base!;
        }
        if (isEnum(this.schema, zmodelType)) {
            // reduce enum to text for type compatibility
            return 'text';
        } else {
            return this.zmodelToSqlTypeMap[zmodelType] ?? 'text';
        }
    }

    // Resolves the effective SQL type for a field: the native type from any @db.* attribute,
    // or the base ZModel SQL type if no attribute is present, or undefined if the field is unknown.
    private resolveFieldSqlType(fieldDef: FieldDef | undefined): {
        sqlType: string | undefined;
        hasDbOverride: boolean;
    } {
        if (!fieldDef) {
            return { sqlType: undefined, hasDbOverride: false };
        }
        const dbAttr = fieldDef.attributes?.find((a) => a.name.startsWith('@db.'));
        if (dbAttr) {
            return { sqlType: PostgresCrudDialect.dbAttributeToSqlTypeMap[dbAttr.name], hasDbOverride: true };
        }
        return { sqlType: this.getSqlType(fieldDef.type), hasDbOverride: false };
    }

    override buildComparison(
        left: Expression<unknown>,
        leftFieldDef: FieldDef | undefined,
        op: string,
        right: Expression<unknown>,
        rightFieldDef: FieldDef | undefined,
    ) {
        const leftResolved = this.resolveFieldSqlType(leftFieldDef);
        const rightResolved = this.resolveFieldSqlType(rightFieldDef);

        // Fast path for comparing a column with a @db.* native type against a bound value (e.g.
        // `userId == auth().id`). Casting the column would defeat index usage, so the value side is
        // handled instead: PostgreSQL infers the parameter type from the column, and for uuid the
        // value is validated up front so a malformed one yields a constant result rather than an
        // "invalid input syntax for type uuid" error.
        const valueResult = this.tryBuildNativeTypeValueComparison(left, leftResolved, op, right, rightResolved);
        if (valueResult) {
            return valueResult;
        }

        // If the resolved SQL types differ and at least one side carries a @db.* native type override,
        // cast that side back to its base ZModel SQL type so PostgreSQL doesn't reject the comparison
        // (e.g. "operator does not exist: uuid = text").
        if (
            leftResolved.sqlType !== rightResolved.sqlType &&
            (leftResolved.hasDbOverride || rightResolved.hasDbOverride)
        ) {
            if (leftResolved.hasDbOverride) {
                left = this.eb.cast(left, sql.raw(this.getSqlType(leftFieldDef!.type)));
            }
            if (rightResolved.hasDbOverride) {
                right = this.eb.cast(right, sql.raw(this.getSqlType(rightFieldDef!.type)));
            }
        }
        return super.buildComparison(left, leftFieldDef, op, right, rightFieldDef);
    }

    // native SQL types that accept any text input, so a bound string value never fails to parse
    private static readonly textLikeSqlTypes = new Set(['text', 'varchar', 'bpchar', 'citext']);

    // uuid input formats accepted by PostgreSQL (canonical 8-4-4-4-12 or 32 hex digits). This is a
    // pure format check: unlike RFC 4122 validators it doesn't require specific version/variant bits,
    // since PostgreSQL stores any 128-bit value (e.g. `00000000-0000-0000-0000-000000000001`).
    private static readonly uuidFormatRegex =
        /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i;

    private tryBuildNativeTypeValueComparison(
        left: Expression<unknown>,
        leftResolved: ReturnType<typeof this.resolveFieldSqlType>,
        op: string,
        right: Expression<unknown>,
        rightResolved: ReturnType<typeof this.resolveFieldSqlType>,
    ): Expression<SqlBool> | undefined {
        let valueNode: OperationNode;
        let columnResolved: typeof leftResolved;
        const leftNode = left.toOperationNode();
        const rightNode = right.toOperationNode();
        if (ValueNode.is(rightNode) && !ValueNode.is(leftNode)) {
            valueNode = rightNode;
            columnResolved = leftResolved;
        } else if (ValueNode.is(leftNode) && !ValueNode.is(rightNode)) {
            valueNode = leftNode;
            columnResolved = rightResolved;
        } else {
            return undefined;
        }

        if (!columnResolved.hasDbOverride || !columnResolved.sqlType) {
            return undefined;
        }

        if (PostgresCrudDialect.textLikeSqlTypes.has(columnResolved.sqlType)) {
            // text-like column, any string value is valid input
            return this.eb(left, op as any, right) as Expression<SqlBool>;
        }

        if (columnResolved.sqlType === 'uuid' && (op === '=' || op === '!=')) {
            const value = (valueNode as ValueNode).value;
            if (typeof value === 'string' && PostgresCrudDialect.uuidFormatRegex.test(value)) {
                // well-formed uuid, compare natively without casting the column
                return this.eb(left, op as any, right) as Expression<SqlBool>;
            } else if (op === '=') {
                // malformed uuid can never equal a uuid column
                return this.eb.lit(false) as unknown as Expression<SqlBool>;
            } else {
                // malformed uuid differs from every non-null uuid; a null column must not match, matching
                // the SQL semantics of `col != value` (null when col is null)
                const column = valueNode === rightNode ? left : right;
                return this.eb(column, 'is not', null) as Expression<SqlBool>;
            }
        }

        // other native types fall back to casting the column
        return undefined;
    }

    override getStringCasingBehavior() {
        // Postgres `LIKE` is case-sensitive, `ILIKE` is case-insensitive
        return { supportsILike: true, likeCaseSensitive: true };
    }

    override buildValuesTableSelect(fields: FieldDef[], rows: unknown[][]) {
        if (rows.length === 0) {
            throw createInvalidInputError('At least one row is required to build values table');
        }

        // check all rows have the same length
        const rowLength = rows[0]!.length;

        if (fields.length !== rowLength) {
            throw createInvalidInputError('Number of fields must match number of columns in each row');
        }

        for (const row of rows) {
            if (row.length !== rowLength) {
                throw createInvalidInputError('All rows must have the same number of columns');
            }
        }

        const eb = expressionBuilder<any, any>();

        return eb
            .selectFrom(
                sql`(VALUES ${sql.join(
                    rows.map(
                        (row) =>
                            sql`(${sql.join(
                                row.map((v, i) =>
                                    // PostgreSQL treats an untyped parameter as text, so binary data needs a cast
                                    this.getSqlType(fields[i]!.type) === 'bytea' &&
                                    !fields[i]!.array &&
                                    v !== null &&
                                    v !== undefined
                                        ? sql`CAST(${sql.val(v)} AS bytea)`
                                        : sql.val(v),
                                ),
                            )})`,
                    ),
                    sql.raw(', '),
                )})`.as('$values'),
            )
            .select(
                fields.map((f, i) => {
                    const mappedType = this.getSqlType(f.type, f.attributes);
                    const castType = f.array ? sql`${sql.raw(mappedType)}[]` : sql.raw(mappedType);
                    return this.eb.cast(sql.ref(`$values.column${i + 1}`), castType).as(f.name);
                }),
            );
    }

    protected override buildOrderByField(
        query: SelectQueryBuilder<any, any, any>,
        field: Expression<unknown>,
        sort: SortOrder,
        nulls: 'first' | 'last',
    ) {
        return query.orderBy(field, (ob) => {
            ob = sort === 'asc' ? ob.asc() : ob.desc();
            ob = nulls === 'first' ? ob.nullsFirst() : ob.nullsLast();
            return ob;
        });
    }

    // #endregion

    // #region search

    /**
     * Wraps an expression with `unaccent(lower(...))` or just `lower(...)` depending on
     * whether the user opted into accent-insensitive matching. The lowering is always
     * applied so trigram comparisons are case-insensitive on both sides.
     */
    private normalizeForTrigram(expr: Expression<any>, applyUnaccent: boolean): Expression<any> {
        return applyUnaccent ? sql`unaccent(lower(${expr}))` : sql`lower(${expr})`;
    }

    override buildFuzzyFilter(fieldRef: Expression<any>, options: FuzzyFilterOptions): Expression<SqlBool> {
        const fieldExpr = this.normalizeForTrigram(fieldRef, options.unaccent);
        const valueExpr = this.normalizeForTrigram(sql.val(options.search), options.unaccent);

        if (options.threshold === undefined) {
            // Operator form: relies on the session-level pg_trgm.*_threshold settings.
            // 'simple'  -> `%` (similarity()), symmetric.
            // 'word'    -> `<%` (word_similarity()): search-term <% document.
            // 'strictWord' -> `<<%` (strict_word_similarity()): search-term <<% document.
            switch (options.mode) {
                case 'simple':
                    return sql<SqlBool>`${fieldExpr} % ${valueExpr}`;
                case 'word':
                    return sql<SqlBool>`${valueExpr} <% ${fieldExpr}`;
                case 'strictWord':
                    return sql<SqlBool>`${valueExpr} <<% ${fieldExpr}`;
            }
        }

        // Function form: explicit `similarity(...) > threshold`. Bypasses session settings,
        // letting the user pick a per-query threshold.
        const threshold = sql.val(options.threshold);
        switch (options.mode) {
            case 'simple':
                return sql<SqlBool>`similarity(${fieldExpr}, ${valueExpr}) > ${threshold}`;
            case 'word':
                return sql<SqlBool>`word_similarity(${valueExpr}, ${fieldExpr}) > ${threshold}`;
            case 'strictWord':
                return sql<SqlBool>`strict_word_similarity(${valueExpr}, ${fieldExpr}) > ${threshold}`;
        }
    }

    override buildFuzzyRelevanceOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        fieldRefs: Expression<any>[],
        search: string,
        sort: SortOrder,
        mode: FuzzyFilterOptions['mode'],
        unaccent: boolean,
    ): SelectQueryBuilder<any, any, any> {
        const valueExpr = this.normalizeForTrigram(sql.val(search), unaccent);
        const buildSimilarity = (fieldRef: Expression<any>) => {
            const fieldExpr = this.normalizeForTrigram(fieldRef, unaccent);
            switch (mode) {
                case 'simple':
                    return sql`similarity(${fieldExpr}, ${valueExpr})`;
                case 'word':
                    return sql`word_similarity(${valueExpr}, ${fieldExpr})`;
                case 'strictWord':
                    return sql`strict_word_similarity(${valueExpr}, ${fieldExpr})`;
            }
        };

        if (fieldRefs.length === 1) {
            return query.orderBy(buildSimilarity(fieldRefs[0]!), sort);
        }
        const similarities = fieldRefs.map((ref) => buildSimilarity(ref));
        return query.orderBy(sql`GREATEST(${sql.join(similarities)})`, sort);
    }

    override buildFullTextFilter(fieldRef: Expression<any>, payload: unknown): Expression<SqlBool> {
        // When `config` is provided we bind it via sql.val + an inline ::regconfig
        // cast (parameterized, no string concatenation). When omitted we emit the
        // single-arg forms `to_tsvector(field)` / `to_tsquery(query)` so Postgres
        // falls back to the database-level `default_text_search_config`.
        // `to_tsquery` throws at execution on syntax error; we don't pre-validate.
        const options = this.normalizeFullTextOptions(payload);
        const query = sql.val(options.search);
        if (options.config === undefined) {
            return sql<SqlBool>`to_tsvector(${fieldRef}) @@ to_tsquery(${query})`;
        }
        const cfg = sql.val(options.config);
        return sql<SqlBool>`to_tsvector(${cfg}::regconfig, ${fieldRef}) @@ to_tsquery(${cfg}::regconfig, ${query})`;
    }

    /**
     * Validate the user-provided `fts` filter payload. When `config` is omitted
     * it stays `undefined` so {@link buildFullTextFilter} can emit the no-regconfig
     * SQL form and let Postgres fall back to `default_text_search_config`.
     */
    private normalizeFullTextOptions(value: unknown): FullTextFilterOptions {
        invariant(
            value !== null && typeof value === 'object' && !Array.isArray(value),
            'fts filter must be an object with at least a "search" field',
        );
        const raw = value as Record<string, unknown>;
        invariant(
            typeof raw['search'] === 'string' && (raw['search'] as string).length > 0,
            'fts.search must be a non-empty string',
        );
        if (raw['config'] !== undefined) {
            invariant(
                typeof raw['config'] === 'string' && (raw['config'] as string).length > 0,
                'fts.config must be a non-empty string',
            );
        }
        return {
            search: raw['search'] as string,
            config: raw['config'] as string | undefined,
        };
    }

    override buildFtsRelevanceOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        fieldRefs: Expression<any>[],
        search: string,
        config: string | undefined,
        sort: SortOrder,
    ): SelectQueryBuilder<any, any, any> {
        const q = sql.val(search);

        // Document expression: a single field, or `concat_ws` of all fields when
        // multi-field. The single-field path coalesces NULL → '' so `ts_rank`
        // returns 0.0 (not NULL) for NULL-valued rows, matching the null-skipping
        // behavior `concat_ws` already provides on the multi-field path.
        // Multi-field uses a single ts_rank over the combined document (matches
        // Prisma; ensures AND queries match terms spread across fields).
        const document =
            fieldRefs.length === 1 ? sql`coalesce(${fieldRefs[0]!}, '')` : sql`concat_ws(' ', ${sql.join(fieldRefs)})`;

        if (config === undefined) {
            // No regconfig — Postgres uses default_text_search_config.
            return query.orderBy(sql`ts_rank(to_tsvector(${document}), to_tsquery(${q}))`, sort);
        }
        const cfg = sql.val(config);
        return query.orderBy(
            sql`ts_rank(to_tsvector(${cfg}::regconfig, ${document}), to_tsquery(${cfg}::regconfig, ${q}))`,
            sort,
        );
    }

    // #endregion
}

/**
 * Resolved options for the `fts` full-text filter (Postgres-only). `config` is
 * left `undefined` when the user didn't supply one — `buildFullTextFilter` then
 * emits `to_tsvector(field)` / `to_tsquery(query)` without a regconfig argument
 * so Postgres falls back to the database-level `default_text_search_config`.
 */
type FullTextFilterOptions = {
    search: string;
    config: string | undefined;
};
