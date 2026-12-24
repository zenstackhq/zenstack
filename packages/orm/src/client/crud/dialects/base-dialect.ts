import { enumerate, invariant, isPlainObject, lowerCaseFirst } from '@zenstackhq/common-helpers';
import type { BuiltinType, DataSourceProviderType, FieldDef, GetModels, ModelDef, SchemaDef } from '@zenstackhq/schema';
import type {
    AliasableExpression,
    Expression,
    ExpressionBuilder,
    ExpressionWrapper,
    OperationNode,
    SqlBool,
    ValueNode,
} from 'kysely';
import { expressionBuilder, sql, type SelectQueryBuilder } from 'kysely';
import { match, P } from 'ts-pattern';
import { AnyNullClass, DbNullClass, JsonNullClass } from '../../../common-types';
import type { OrArray } from '../../../utils/type-utils';
import { AggregateOperators, DELEGATE_JOINED_FIELD_PREFIX, LOGICAL_COMBINATORS } from '../../constants';
import type { ClientContract } from '../../contract';
import type {
    BooleanFilter,
    BytesFilter,
    DateTimeFilter,
    FindArgs,
    OrderBy,
    NullsOrder,
    SortOrder,
    StringFilter,
} from '../../crud-types';
import { createConfigError, createInvalidInputError, createNotSupportedError } from '../../errors';
import type { ClientOptions } from '../../options';
import {
    aggregate,
    buildJoinPairs,
    ensureArray,
    flattenCompoundUniqueFilters,
    getDelegateDescendantModels,
    getEnumValueMappings,
    getManyToManyRelation,
    getModelFields,
    getRelationForeignKeyFieldPairs,
    isEnum,
    isPrimitiveTypeDef,
    isTypeDef,
    makeDefaultOrderBy,
    requireField,
    requireIdFields,
    requireModel,
    requireTypeDef,
    tmpAlias,
    wrapEnumConversion,
} from '../../query-utils';

/**
 * Arguments for constructing a CRUD dialect: either the client executing the queries — schema
 * and options are derived from it, and it's handed to computed field implementations — or a
 * standalone schema/options pair for uses that have no client (e.g. output transformation).
 */
export type CrudDialectArgs<Schema extends SchemaDef> =
    | [client: ClientContract<Schema>]
    | [schema: Schema, options: ClientOptions<Schema>];

export abstract class BaseCrudDialect<Schema extends SchemaDef> {
    protected eb = expressionBuilder<any, any>();

    protected readonly schema: Schema;
    protected readonly options: ClientOptions<Schema>;

    /**
     * The client executing the query. Unset only when the dialect was constructed from a
     * standalone schema/options pair, in which case it cannot evaluate computed fields.
     */
    protected readonly client: ClientContract<Schema> | undefined;

    constructor(...args: CrudDialectArgs<Schema>) {
        if (args.length === 1) {
            const [client] = args;
            this.client = client;
            this.schema = client.$schema;
            this.options = client.$options;
        } else {
            [this.schema, this.options] = args;
            this.client = undefined;
        }
    }

    // #region capability flags1

    /**
     * Whether the dialect supports updating with a limit on the number of updated rows.
     */
    abstract get supportsUpdateWithLimit(): boolean;

    /**
     * Whether the dialect supports deleting with a limit on the number of deleted rows.
     */
    abstract get supportsDeleteWithLimit(): boolean;

    /**
     * Whether the dialect supports DISTINCT ON.
     */
    abstract get supportsDistinctOn(): boolean;

    /**
     * Whether the dialect support inserting with `DEFAULT` as field value.
     */
    abstract get supportsDefaultAsFieldValue(): boolean;

    /**
     * Whether the dialect supports the RETURNING clause in INSERT/UPDATE/DELETE statements.
     */
    abstract get supportsReturning(): boolean;

    /**
     * Whether the dialect supports `INSERT INTO ... DEFAULT VALUES` syntax.
     */
    abstract get supportsInsertDefaultValues(): boolean;

    /**
     * How to perform insert ignore operation.
     */
    abstract get insertIgnoreMethod(): 'onConflict' | 'ignore';

    // #endregion

    // #region value transformation

    /**
     * Transforms input value before sending to database.
     *
     * `fieldDef` is optional so existing callers that don't have it stay
     * source-compatible. Dialects can use it to inspect `@db.*` native-type
     * attributes (e.g. to format `@db.Time` values as `HH:MM:SS` rather than
     * full ISO timestamps).
     */
    transformInput(value: unknown, _type: BuiltinType, _forArrayField: boolean, _fieldDef?: FieldDef) {
        return value;
    }

    /**
     * Transforms output value received from database.
     */
    transformOutput(value: unknown, _type: BuiltinType, _array: boolean) {
        return value;
    }

    // #endregion

    // #region common query builders

    buildSelectModel(model: string, modelAlias: string) {
        const modelDef = requireModel(this.schema, model);
        let result = this.eb.selectFrom(model === modelAlias ? model : `${model} as ${modelAlias}`);
        // join all delegate bases
        let joinBase = modelDef.baseModel;
        while (joinBase) {
            result = this.buildDelegateJoin(model, modelAlias, joinBase, result);
            joinBase = requireModel(this.schema, joinBase).baseModel;
        }
        return result;
    }

    buildFilterSortTake(
        model: string,
        args: FindArgs<Schema, GetModels<Schema>, any, true>,
        query: SelectQueryBuilder<any, any, {}>,
        modelAlias: string,
    ) {
        let result = query;

        // where
        if (args.where) {
            result = result.where(() => this.buildFilter(model, modelAlias, args?.where));
        }

        // skip && take
        let negateOrderBy = false;
        const skip = args.skip;
        let take = args.take;
        if (take !== undefined && take < 0) {
            negateOrderBy = true;
            take = -take;
        }
        result = this.buildSkipTake(result, skip, take);

        // distinct
        let distinctFields: string[] = [];
        if ('distinct' in args && (args as any).distinct) {
            distinctFields = ensureArray((args as any).distinct) as string[];
            if (this.supportsDistinctOn) {
                result = result.distinctOn(distinctFields.map((f) => this.eb.ref(`${modelAlias}.${f}`)));
            } else {
                throw createNotSupportedError(`"distinct" is not supported by "${this.schema.provider.type}" provider`);
            }
        }

        // orderBy
        // Some dialects (e.g., postgres) requires DISTINCT ON expressions to match the leftmost ORDER BY expressions.
        // Prepend distinct fields only when the user-supplied orderBy doesn't already satisfy this.
        let effectiveOrderBy = args.orderBy;
        if (args.cursor) {
            // Use the same effective key sequence for ORDER BY and the cursor
            // predicate, including when optional keys were all omitted.
            const keys = ensureArray(args.orderBy ?? []).flatMap((item) =>
                Object.entries(item)
                    .filter(([, value]) => value !== undefined)
                    .map(([key, value]) => ({ [key]: value })),
            );
            effectiveOrderBy = (keys.length ? keys : makeDefaultOrderBy(this.schema, model)) as typeof args.orderBy;
        }
        if (distinctFields.length > 0 && this.supportsDistinctOn) {
            const existingOrderBy = enumerate(effectiveOrderBy).filter((o) => Object.keys(o as object).length > 0);
            const alreadySatisfied = distinctFields.every(
                (f, i) => i < existingOrderBy.length && Object.keys(existingOrderBy[i] as object)[0] === f,
            );
            if (existingOrderBy.length > 0 && !alreadySatisfied) {
                const prependedOrderBy = distinctFields.map((f) => ({ [f]: 'asc' })) as any[];
                effectiveOrderBy = [...prependedOrderBy, ...existingOrderBy];
            }
        }
        result = this.buildOrderBy(result, model, modelAlias, effectiveOrderBy, negateOrderBy, take);

        if (args.cursor) {
            if (effectiveOrderBy) {
                const offendingKey = enumerate(effectiveOrderBy)
                    .map((ob: any) => {
                        if (typeof ob !== 'object' || ob === null) return undefined;
                        if ('_fuzzyRelevance' in ob) return '_fuzzyRelevance';
                        if ('_ftsRelevance' in ob) return '_ftsRelevance';
                        // a parameterized computed field orders by `{ args, sort }`; its sort
                        // key is not a real column, so it can't participate in a cursor compare
                        const argsEntry = Object.entries(ob).find(
                            ([, v]) => v !== null && typeof v === 'object' && 'args' in (v as object),
                        );
                        if (argsEntry) return argsEntry[0];
                        return undefined;
                    })
                    .find((k) => k !== undefined);
                if (offendingKey) {
                    // TODO: revisit this limitation
                    throw createNotSupportedError(
                        `cursor pagination cannot be combined with "${offendingKey}" ordering`,
                    );
                }
            }
            result = this.buildCursorFilter(
                model,
                result,
                args.cursor,
                effectiveOrderBy as OrArray<Record<string, SortOrder>> | undefined,
                negateOrderBy,
                modelAlias,
            );
        }
        return result;
    }

    buildFilter(model: string, modelAlias: string, where: boolean | object | undefined) {
        if (where === true || where === undefined) {
            return this.true();
        }

        if (where === false) {
            return this.false();
        }

        let result = this.true();
        const _where = flattenCompoundUniqueFilters(this.schema, model, where);

        for (const [key, payload] of Object.entries(_where)) {
            if (payload === undefined) {
                continue;
            }

            if (key.startsWith('$')) {
                continue;
            }

            if (this.isLogicalCombinator(key)) {
                result = this.and(result, this.buildCompositeFilter(model, modelAlias, key, payload));
                continue;
            }

            const fieldDef = requireField(this.schema, model, key);

            if (fieldDef.relation) {
                result = this.and(result, this.buildRelationFilter(model, modelAlias, key, fieldDef, payload));
            } else {
                // a parameterized computed field carries its query-time `args` alongside the filter
                // operators; pull them out so they reach the implementation, and filter on the rest
                let computedArgs: unknown;
                let filterPayload = payload;
                if (
                    fieldDef.computed &&
                    fieldDef.params &&
                    payload &&
                    typeof payload === 'object' &&
                    'args' in payload
                ) {
                    computedArgs = (payload as any).args;
                    const { args: _args, ...rest } = payload as any;
                    filterPayload = rest;
                }
                // if the field is from a base model, build a reference from that model
                const fieldRef = this.fieldRef(
                    fieldDef.originModel ?? model,
                    key,
                    this.delegateFieldAlias(model, modelAlias, fieldDef),
                    true,
                    computedArgs,
                );
                if (fieldDef.array) {
                    result = this.and(result, this.buildArrayFilter(fieldRef, fieldDef, filterPayload));
                } else {
                    result = this.and(result, this.buildPrimitiveFilter(fieldRef, fieldDef, filterPayload));
                }
            }
        }

        // call expression builder and combine the results
        if ('$expr' in _where && typeof _where['$expr'] === 'function') {
            result = this.and(result, _where['$expr'](this.eb, { modelAlias }));
        }

        return result;
    }

    private buildCursorFilter(
        model: string,
        query: SelectQueryBuilder<any, any, any>,
        cursor: object,
        orderBy: OrArray<Record<string, SortOrder>> | undefined,
        negateOrderBy: boolean,
        modelAlias: string,
    ) {
        const orderByItems = ensureArray(orderBy ?? []).flatMap((obj) =>
            Object.entries<SortOrder | { sort: SortOrder; nulls?: NullsOrder }>(obj),
        );

        const subQueryAlias = `${model}$cursor$sub`;
        const cursorFilter = this.buildFilter(model, subQueryAlias, cursor);

        let result = query;
        const filters: ExpressionWrapper<any, any, any>[] = [];

        for (let i = orderByItems.length - 1; i >= 0; i--) {
            const andFilters: ExpressionWrapper<any, any, any>[] = [];

            for (let j = 0; j <= i; j++) {
                const [field, order] = orderByItems[j]!;
                // A tie on a prefix must be decided by the next key. Only the full tuple includes the cursor.
                const sort = typeof order === 'string' ? order : order.sort;
                const nulls = typeof order === 'object' ? order.nulls : undefined;
                const ascending = this.negateSort(sort, negateOrderBy) === 'asc';
                const inclusive = i === orderByItems.length - 1;
                const op = j < i ? '=' : ascending ? (inclusive ? '>=' : '>') : inclusive ? '<=' : '<';
                // Fields inherited from a delegate base live on the base table, which is
                // joined under `delegateJoinAlias`. See buildSelectModel/buildDelegateJoin.
                const fieldDef = requireField(this.schema, model, field);
                const outerAlias = this.delegateFieldAlias(model, modelAlias, fieldDef);
                const subSelectAlias = this.delegateFieldAlias(model, subQueryAlias, fieldDef);
                const value = this.eb.ref(`${outerAlias}.${field}`);
                const cursorField = `${subSelectAlias}.${field}`;
                const cursorRow = this.buildSelectModel(model, subQueryAlias).select(cursorField).where(cursorFilter);
                const comparison = this.eb(value, op, cursorRow);
                if (!fieldDef.optional) {
                    andFilters.push(comparison);
                    continue;
                }

                // EXISTS distinguishes a NULL sort key from a missing cursor row.
                const alternatives = [comparison];
                const rowNull = this.eb(value, 'is', null);
                const cursorNull = this.eb.exists(cursorRow.where(cursorField, 'is', null));
                if (j < i || inclusive) {
                    alternatives.push(this.eb.and([rowNull, cursorNull]));
                }
                if (j === i) {
                    // PostgreSQL sorts NULL high, SQLite and MySQL sort it low.
                    const nullsFirst = nulls
                        ? this.negateNulls(nulls, negateOrderBy) === 'first'
                        : ascending !== (this.provider === 'postgresql');
                    alternatives.push(
                        nullsFirst
                            ? this.eb.and([this.eb(value, 'is not', null), cursorNull])
                            : this.eb.and([rowNull, this.eb.exists(cursorRow.where(cursorField, 'is not', null))]),
                    );
                }
                andFilters.push(this.eb.or(alternatives));
            }

            filters.push(this.eb.and(andFilters));
        }

        result = result.where((eb) => eb.or(filters));

        return result;
    }

    private isLogicalCombinator(key: string): key is (typeof LOGICAL_COMBINATORS)[number] {
        return LOGICAL_COMBINATORS.includes(key as any);
    }

    protected buildCompositeFilter(
        model: string,
        modelAlias: string,
        key: (typeof LOGICAL_COMBINATORS)[number],
        payload: any,
    ): Expression<SqlBool> {
        // Normalize payload: ensure array, remove empty objects and objects with
        // only undefined fields values
        const normalizedPayload = enumerate(payload).filter((el) => {
            if (typeof el === 'object' && el !== null && !Array.isArray(el)) {
                const entries = Object.entries(el);
                return entries.some(([, v]) => v !== undefined);
            } else {
                return true;
            }
        });

        const normalizedFilters = normalizedPayload.map((el) => this.buildFilter(model, modelAlias, el));

        return match(key)
            .with('AND', () => {
                if (normalizedFilters.length === 0) {
                    // AND of no conditions is a no-op, return true
                    return this.true();
                }
                return this.and(...normalizedFilters);
            })
            .with('OR', () => {
                if (normalizedFilters.length === 0) {
                    // OR of no conditions is always false, return false
                    return this.false();
                }
                return this.or(...normalizedFilters);
            })
            .with('NOT', () => {
                if (normalizedFilters.length === 0) {
                    // NOT of no conditions is a no-op, return true
                    return this.true();
                }
                return this.not(...normalizedFilters);
            })
            .exhaustive();
    }

    private buildRelationFilter(model: string, modelAlias: string, field: string, fieldDef: FieldDef, payload: any) {
        if (!fieldDef.array) {
            return this.buildToOneRelationFilter(model, modelAlias, field, fieldDef, payload);
        } else {
            return this.buildToManyRelationFilter(model, modelAlias, field, fieldDef, payload);
        }
    }

    private buildToOneRelationFilter(
        model: string,
        modelAlias: string,
        field: string,
        fieldDef: FieldDef,
        payload: any,
    ): Expression<SqlBool> {
        if (payload === null) {
            const { ownedByModel, keyPairs } = getRelationForeignKeyFieldPairs(this.schema, model, field);

            if (ownedByModel && !fieldDef.originModel) {
                // can be short-circuited to FK null check
                return this.and(...keyPairs.map(({ fk }) => this.eb(this.eb.ref(`${modelAlias}.${fk}`), 'is', null)));
            } else {
                // translate it to `{ is: null }` filter
                return this.buildToOneRelationFilter(model, modelAlias, field, fieldDef, { is: null });
            }
        }

        const joinAlias = tmpAlias(`${modelAlias}$${field}`);
        const joinPairs = buildJoinPairs(
            this.schema,
            model,
            // if field is from a base, use the base model to join
            this.delegateFieldAlias(model, modelAlias, fieldDef),
            field,
            joinAlias,
        );
        // use `buildSelectModel` so that delegate base tables are joined - the filter may
        // reference fields inherited from a base, which live on the base table
        const baseJoin = this.buildSelectModel(fieldDef.type, joinAlias)
            .select(this.eb.lit(1).as('_'))
            .where(() =>
                this.and(...joinPairs.map(([left, right]) => this.eb(this.eb.ref(left), '=', this.eb.ref(right)))),
            );

        const existsSelect = (extraFilter?: () => Expression<SqlBool>) => {
            const q = extraFilter ? baseJoin.where(extraFilter) : baseJoin;
            return this.buildExistsExpression(q);
        };

        const conditions: Expression<SqlBool>[] = [];

        if ('is' in payload || 'isNot' in payload) {
            if ('is' in payload) {
                if (payload.is === null) {
                    // check if not found
                    conditions.push(this.eb.not(existsSelect()));
                } else {
                    // check if found that matches the filter
                    conditions.push(existsSelect(() => this.buildFilter(fieldDef.type, joinAlias, payload.is)));
                }
            }

            if ('isNot' in payload) {
                if (payload.isNot === null) {
                    // check if found
                    conditions.push(existsSelect());
                } else {
                    conditions.push(
                        this.or(
                            // no related row
                            this.eb.not(existsSelect()),
                            // related row exists but doesn't match the filter
                            this.eb.not(existsSelect(() => this.buildFilter(fieldDef.type, joinAlias, payload.isNot))),
                        ),
                    );
                }
            }
        } else {
            conditions.push(existsSelect(() => this.buildFilter(fieldDef.type, joinAlias, payload)));
        }

        return this.and(...conditions);
    }

    private buildToManyRelationFilter(
        model: string,
        modelAlias: string,
        field: string,
        fieldDef: FieldDef,
        payload: any,
    ) {
        // null check needs to be converted to fk "is null" checks
        if (payload === null) {
            return this.eb(this.eb.ref(`${modelAlias}.${field}`), 'is', null);
        }

        const relationModel = fieldDef.type;

        // evaluating the filter involves creating an inner select,
        // give it an alias to avoid conflict
        const relationFilterSelectAlias = tmpAlias(`${modelAlias}$${field}$flt`);

        const buildPkFkWhereRefs = (eb: ExpressionBuilder<any, any>) => {
            const m2m = getManyToManyRelation(this.schema, model, field);
            if (m2m) {
                // many-to-many relation

                const modelIdFields = requireIdFields(this.schema, model);
                invariant(modelIdFields.length === 1, 'many-to-many relation must have exactly one id field');
                const relationIdFields = requireIdFields(this.schema, relationModel);
                invariant(relationIdFields.length === 1, 'many-to-many relation must have exactly one id field');

                return eb(
                    this.eb.ref(`${relationFilterSelectAlias}.${relationIdFields[0]}`),
                    'in',
                    eb
                        .selectFrom(m2m.joinTable)
                        .select(`${m2m.joinTable}.${m2m.otherFkName}`)
                        .whereRef(
                            this.eb.ref(`${m2m.joinTable}.${m2m.parentFkName}`),
                            '=',
                            this.eb.ref(`${modelAlias}.${modelIdFields[0]}`),
                        ),
                );
            } else {
                const relationKeyPairs = getRelationForeignKeyFieldPairs(this.schema, model, field);

                let result = this.true();
                for (const { fk, pk } of relationKeyPairs.keyPairs) {
                    if (relationKeyPairs.ownedByModel) {
                        result = this.and(
                            result,
                            eb(
                                this.eb.ref(`${modelAlias}.${fk}`),
                                '=',
                                this.eb.ref(`${relationFilterSelectAlias}.${pk}`),
                            ),
                        );
                    } else {
                        result = this.and(
                            result,
                            eb(
                                this.eb.ref(`${modelAlias}.${pk}`),
                                '=',
                                this.eb.ref(`${relationFilterSelectAlias}.${fk}`),
                            ),
                        );
                    }
                }
                return result;
            }
        };

        let result = this.true();

        for (const [key, subPayload] of Object.entries(payload)) {
            if (!subPayload) {
                continue;
            }

            const existsSelect = (negate: boolean) => {
                const filter = this.buildFilter(relationModel, relationFilterSelectAlias, subPayload);
                const innerQuery = this.buildSelectModel(relationModel, relationFilterSelectAlias)
                    .select(this.eb.lit(1).as('_'))
                    .where(buildPkFkWhereRefs(this.eb))
                    .where(() => (negate ? this.eb.not(filter) : filter));
                return this.buildExistsExpression(innerQuery);
            };

            switch (key) {
                case 'some': {
                    result = this.and(result, existsSelect(false));
                    break;
                }

                case 'every': {
                    result = this.and(result, this.eb.not(existsSelect(true)));
                    break;
                }

                case 'none': {
                    result = this.and(result, this.eb.not(existsSelect(false)));
                    break;
                }
            }
        }

        return result;
    }

    private buildArrayFilter(fieldRef: Expression<any>, fieldDef: FieldDef, payload: any) {
        const clauses: Expression<SqlBool>[] = [];
        const fieldType = fieldDef.type as BuiltinType;

        for (const [key, _value] of Object.entries(payload)) {
            if (_value === undefined) {
                continue;
            }

            invariant(fieldDef.array, 'Field must be an array type to build array filter');
            const value = this.transformInput(_value, fieldType, true, fieldDef);

            let receiver = fieldRef;
            if (isEnum(this.schema, fieldType)) {
                // cast enum array to `text[]` for type compatibility
                receiver = this.eb.cast(fieldRef, sql.raw('text[]'));
            }

            const buildArray = (value: unknown) => {
                invariant(Array.isArray(value), 'Array filter value must be an array');
                return this.buildArrayValue(
                    value.map((v) => this.eb.val(v)),
                    fieldType,
                );
            };

            switch (key) {
                case 'equals': {
                    clauses.push(this.eb(receiver, '=', buildArray(value)));
                    break;
                }

                case 'has': {
                    clauses.push(this.buildArrayContains(receiver, this.eb.val(value), fieldType));
                    break;
                }

                case 'hasEvery': {
                    clauses.push(this.buildArrayHasEvery(receiver, buildArray(value)));
                    break;
                }

                case 'hasSome': {
                    clauses.push(this.buildArrayHasSome(receiver, buildArray(value)));
                    break;
                }

                case 'isEmpty': {
                    clauses.push(this.eb(fieldRef, value === true ? '=' : '!=', this.eb.val([])));
                    break;
                }

                default: {
                    throw createInvalidInputError(`Invalid array filter key: ${key}`);
                }
            }
        }

        return this.and(...clauses);
    }

    buildPrimitiveFilter(fieldRef: Expression<any>, fieldDef: FieldDef, payload: any) {
        if (payload === null) {
            return this.eb(fieldRef, 'is', null);
        }

        if (isEnum(this.schema, fieldDef.type)) {
            return this.buildEnumFilter(fieldRef, fieldDef, payload);
        }

        let type = fieldDef.type;

        if (isTypeDef(this.schema, fieldDef.type)) {
            if (isPrimitiveTypeDef(this.schema, fieldDef.type)) {
                type = this.schema['typeDefs']![fieldDef.type]!['base']!;
            } else {
                if (
                    payload instanceof DbNullClass ||
                    payload instanceof JsonNullClass ||
                    payload instanceof AnyNullClass
                ) {
                    // null sentinel passed directly (e.g. where: { field: DbNull }) — treat like { equals: sentinel }
                    return this.buildJsonValueFilterClause(fieldRef, payload);
                }
                return this.buildJsonFilter(fieldRef, payload, fieldDef);
            }
        }

        return match(type as BuiltinType)
            .with('String', () => this.buildStringFilter(fieldRef, payload, fieldDef))
            .with(P.union('Int', 'Float', 'Decimal', 'BigInt'), (type) =>
                this.buildNumberFilter(fieldRef, type, payload),
            )
            .with('Boolean', () => this.buildBooleanFilter(fieldRef, payload))
            .with('DateTime', () => this.buildDateTimeFilter(fieldRef, payload))
            .with('Bytes', () => this.buildBytesFilter(fieldRef, payload))
            .with('Json', () => this.buildJsonFilter(fieldRef, payload, fieldDef))
            .with('Unsupported', () => {
                throw createInvalidInputError(`Unsupported field cannot be used in filters`);
            })
            .exhaustive();
    }

    private buildJsonFilter(receiver: Expression<any>, filter: any, fieldDef: FieldDef): any {
        invariant(filter && typeof filter === 'object', 'Json filter payload must be an object');

        if (
            [
                'path',
                'equals',
                'not',
                'string_contains',
                'string_starts_with',
                'string_ends_with',
                'array_contains',
                'array_starts_with',
                'array_ends_with',
            ].some((k) => k in filter)
        ) {
            return this.buildPlainJsonFilter(receiver, filter);
        } else if (isTypeDef(this.schema, fieldDef.type)) {
            return this.buildTypedJsonFilter(receiver, filter, fieldDef.type, !!fieldDef.array);
        } else {
            throw createInvalidInputError(`Invalid JSON filter payload`);
        }
    }

    private buildPlainJsonFilter(receiver: Expression<any>, filter: any) {
        const clauses: Expression<SqlBool>[] = [];

        const path = filter.path;
        const jsonReceiver = this.buildJsonPathSelection(receiver, path);
        const stringReceiver = this.castText(jsonReceiver);

        const mode = filter.mode ?? 'default';
        invariant(mode === 'default' || mode === 'insensitive', 'Invalid JSON filter mode');

        for (const [key, value] of Object.entries(filter)) {
            switch (key) {
                case 'equals': {
                    clauses.push(this.buildJsonValueFilterClause(jsonReceiver, value));
                    break;
                }
                case 'not': {
                    clauses.push(this.eb.not(this.buildJsonValueFilterClause(jsonReceiver, value)));
                    break;
                }
                case 'string_contains': {
                    invariant(typeof value === 'string', 'string_contains value must be a string');
                    clauses.push(this.buildJsonStringFilter(stringReceiver, key, value, mode));
                    break;
                }
                case 'string_starts_with': {
                    invariant(typeof value === 'string', 'string_starts_with value must be a string');
                    clauses.push(this.buildJsonStringFilter(stringReceiver, key, value, mode));
                    break;
                }
                case 'string_ends_with': {
                    invariant(typeof value === 'string', 'string_ends_with value must be a string');
                    clauses.push(this.buildJsonStringFilter(stringReceiver, key, value, mode));
                    break;
                }
                case 'array_contains': {
                    clauses.push(this.buildJsonArrayFilter(jsonReceiver, key, value));
                    break;
                }
                case 'array_starts_with': {
                    clauses.push(this.buildJsonArrayFilter(jsonReceiver, key, value));
                    break;
                }
                case 'array_ends_with': {
                    clauses.push(this.buildJsonArrayFilter(jsonReceiver, key, value));
                    break;
                }
                case 'path':
                case 'mode':
                    // already handled
                    break;
                default:
                    throw createInvalidInputError(`Invalid JSON filter key: ${key}`);
            }
        }
        return this.and(...clauses);
    }

    private buildTypedJsonFilter(receiver: Expression<any>, filter: any, typeDefName: string, array: boolean) {
        if (array) {
            return this.buildTypedJsonArrayFilter(receiver, filter, typeDefName);
        } else {
            return this.buildTypeJsonNonArrayFilter(receiver, filter, typeDefName);
        }
    }

    private buildTypedJsonArrayFilter(receiver: Expression<any>, filter: any, typeDefName: string) {
        invariant(filter && typeof filter === 'object', 'Typed JSON array filter payload must be an object');

        const makeExistsPred = (filter: any) =>
            this.buildJsonArrayExistsPredicate(receiver, (elem) =>
                this.buildTypedJsonFilter(elem, filter, typeDefName, false),
            );

        const makeExistsNegatedPred = (filter: any) =>
            this.buildJsonArrayExistsPredicate(receiver, (elem) =>
                this.eb.not(this.buildTypedJsonFilter(elem, filter, typeDefName, false)),
            );

        const clauses: Expression<SqlBool>[] = [];

        for (const [key, value] of Object.entries(filter)) {
            if (!value || typeof value !== 'object') {
                continue;
            }
            switch (key) {
                case 'some':
                    clauses.push(makeExistsPred(value));
                    break;

                case 'none':
                    clauses.push(this.eb.not(makeExistsPred(value)));
                    break;

                case 'every':
                    clauses.push(this.eb.not(makeExistsNegatedPred(value)));
                    break;

                default:
                    invariant(false, `Invalid typed JSON array filter key: ${key}`);
            }
        }
        return this.and(...clauses);
    }

    private buildTypeJsonNonArrayFilter(
        receiver: Expression<any>,
        filter: any,
        typeDefName: string,
    ): Expression<SqlBool> {
        const clauses: Expression<SqlBool>[] = [];

        if (filter === null) {
            return this.eb(receiver, '=', this.transformInput(null, 'Json', false));
        }

        invariant(filter && typeof filter === 'object', 'Typed JSON filter payload must be an object');

        if ('is' in filter || 'isNot' in filter) {
            // is / isNot filters
            if ('is' in filter && filter.is && typeof filter.is === 'object') {
                clauses.push(this.buildTypedJsonFilter(receiver, filter.is, typeDefName, false));
            }

            if ('isNot' in filter && filter.isNot && typeof filter.isNot === 'object') {
                clauses.push(this.eb.not(this.buildTypedJsonFilter(receiver, filter.isNot, typeDefName, false)));
            }
        } else {
            // direct field filters
            const typeDef = requireTypeDef(this.schema, typeDefName);
            for (const [key, value] of Object.entries(filter)) {
                const fieldDef = typeDef.fields[key];
                invariant(fieldDef, `Field "${key}" not found in type definition "${typeDefName}"`);
                const fieldReceiver = this.buildJsonPathSelection(receiver, `$.${key}`);
                if (isTypeDef(this.schema, fieldDef.type) && !isPrimitiveTypeDef(this.schema, fieldDef.type)) {
                    clauses.push(this.buildTypedJsonFilter(fieldReceiver, value, fieldDef.type, !!fieldDef.array));
                } else {
                    if (fieldDef.array) {
                        clauses.push(this.buildArrayFilter(fieldReceiver, fieldDef, value));
                    } else {
                        const effectiveType = isPrimitiveTypeDef(this.schema, fieldDef.type)
                            ? this.schema.typeDefs![fieldDef.type]!.base!
                            : fieldDef.type;
                        let _receiver = fieldReceiver;
                        if (effectiveType === 'String' || isEnum(this.schema, effectiveType)) {
                            // trim quotes for string and enum fields (enums are stored as JSON strings)
                            _receiver = this.trimTextQuotes(this.castText(fieldReceiver));
                        }
                        clauses.push(this.buildPrimitiveFilter(_receiver, fieldDef, value));
                    }
                }
            }
        }
        return this.and(...clauses);
    }

    private buildJsonValueFilterClause(lhs: Expression<any>, value: unknown) {
        if (value instanceof DbNullClass) {
            return this.eb(lhs, 'is', null);
        } else if (value instanceof JsonNullClass) {
            return this.eb.and([
                this.eb(lhs, '=', this.transformInput(null, 'Json', false)),
                this.eb(lhs, 'is not', null),
            ]);
        } else if (value instanceof AnyNullClass) {
            // AnyNull matches both DB NULL and JSON null
            return this.eb.or([this.eb(lhs, 'is', null), this.eb(lhs, '=', this.transformInput(null, 'Json', false))]);
        } else {
            return this.buildJsonEqualityFilter(lhs, value);
        }
    }

    protected buildJsonEqualityFilter(lhs: Expression<any>, rhs: unknown) {
        return this.buildValueFilter(lhs, 'Json', rhs);
    }

    private buildValueFilter(lhs: Expression<any>, type: BuiltinType, rhs: unknown) {
        if (rhs === undefined) {
            // undefined filter is no-op, always true
            return this.true();
        }

        if (rhs === null) {
            // null comparison
            return this.eb(lhs, 'is', null);
        }

        return this.eb(lhs, '=', this.transformInput(rhs, type, false));
    }

    private buildStandardFilter(
        type: BuiltinType,
        payload: any,
        lhs: Expression<any>,
        getRhs: (value: unknown) => any,
        recurse: (value: unknown) => Expression<SqlBool>,
        throwIfInvalid = false,
        onlyForKeys: string[] | undefined = undefined,
        excludeKeys: string[] = [],
    ) {
        if (payload === null || !isPlainObject(payload)) {
            return {
                conditions: [this.buildValueFilter(lhs, type, payload)],
                consumedKeys: [],
            };
        }

        const conditions: Expression<SqlBool>[] = [];
        const consumedKeys: string[] = [];

        for (const [op, value] of Object.entries(payload)) {
            if (onlyForKeys && !onlyForKeys.includes(op)) {
                continue;
            }
            if (excludeKeys.includes(op)) {
                continue;
            }
            if (value === undefined) {
                continue;
            }
            const rhs = Array.isArray(value) ? value.map(getRhs) : getRhs(value);
            const condition = match(op)
                .with('equals', () => (rhs === null ? this.eb(lhs, 'is', null) : this.eb(lhs, '=', rhs)))
                .with('in', () => {
                    invariant(Array.isArray(rhs), 'right hand side must be an array');
                    if (rhs.length === 0) {
                        return this.false();
                    } else {
                        return this.eb(lhs, 'in', rhs);
                    }
                })
                .with('notIn', () => {
                    invariant(Array.isArray(rhs), 'right hand side must be an array');
                    if (rhs.length === 0) {
                        return this.true();
                    } else {
                        return this.eb.not(this.eb(lhs, 'in', rhs));
                    }
                })
                .with('lt', () => this.eb(lhs, '<', rhs))
                .with('lte', () => this.eb(lhs, '<=', rhs))
                .with('gt', () => this.eb(lhs, '>', rhs))
                .with('gte', () => this.eb(lhs, '>=', rhs))
                .with('between', () => {
                    invariant(Array.isArray(rhs), 'right hand side must be an array');
                    invariant(rhs.length === 2, 'right hand side must have a length of 2');
                    const [start, end] = rhs;
                    return this.eb.and([this.eb(lhs, '>=', start), this.eb(lhs, '<=', end)]);
                })
                .with('not', () => this.eb.not(recurse(value)))
                // aggregations
                .with(P.union(...AggregateOperators), (op) => {
                    const innerResult = this.buildStandardFilter(
                        type,
                        value,
                        aggregate(this.eb, lhs, op),
                        getRhs,
                        recurse,
                        throwIfInvalid,
                    );
                    consumedKeys.push(...innerResult.consumedKeys);
                    return this.and(...innerResult.conditions);
                })
                .otherwise(() => {
                    if (throwIfInvalid) {
                        throw createInvalidInputError(`Invalid filter key: ${op}`);
                    } else {
                        return undefined;
                    }
                });

            if (condition) {
                conditions.push(condition);
                consumedKeys.push(op);
            }
        }

        return { conditions, consumedKeys };
    }

    private buildStringFilter(fieldRef: Expression<any>, payload: StringFilter<true, boolean>, fieldDef?: FieldDef) {
        let mode: 'default' | 'insensitive' | undefined;
        if (payload && typeof payload === 'object' && 'mode' in payload) {
            mode = payload.mode;
        }

        const { conditions, consumedKeys } = this.buildStandardFilter(
            'String',
            payload,
            mode === 'insensitive' ? this.eb.fn('lower', [fieldRef]) : fieldRef,
            (value) => this.prepStringCasing(this.eb, value, mode),
            (value) => this.buildStringFilter(fieldRef, value as StringFilter<true, boolean>, fieldDef),
        );

        if (payload && typeof payload === 'object') {
            for (const [key, value] of Object.entries(payload)) {
                if (key === 'mode' || consumedKeys.includes(key)) {
                    continue;
                }

                if (value === undefined) {
                    continue;
                }

                if (key === 'fuzzy') {
                    invariant(
                        fieldDef?.fuzzy === true,
                        `field "${fieldDef?.name ?? '<unknown>'}" is not fuzzy-searchable; add the \`@fuzzy\` attribute to use the \`fuzzy\` filter`,
                    );
                    conditions.push(this.buildFuzzyFilter(fieldRef, this.normalizeFuzzyOptions(value)));
                    continue;
                }

                if (key === 'fts') {
                    invariant(
                        fieldDef?.fullText === true,
                        `field "${fieldDef?.name ?? '<unknown>'}" is not full-text-searchable; add the \`@fullText\` attribute to use the \`fts\` filter`,
                    );
                    conditions.push(this.buildFullTextFilter(fieldRef, value));
                    continue;
                }

                invariant(typeof value === 'string', `${key} value must be a string`);

                const escapedValue = this.escapeLikePattern(value);
                const condition = match(key)
                    .with('contains', () => this.buildStringLike(fieldRef, `%${escapedValue}%`, mode === 'insensitive'))
                    .with('startsWith', () =>
                        this.buildStringLike(fieldRef, `${escapedValue}%`, mode === 'insensitive'),
                    )
                    .with('endsWith', () => this.buildStringLike(fieldRef, `%${escapedValue}`, mode === 'insensitive'))
                    .otherwise(() => {
                        throw createInvalidInputError(`Invalid string filter key: ${key}`);
                    });

                if (condition) {
                    conditions.push(condition);
                }
            }
        }

        return this.and(...conditions);
    }

    private buildJsonStringFilter(
        receiver: Expression<any>,
        operation: 'string_contains' | 'string_starts_with' | 'string_ends_with',
        value: string,
        mode: 'default' | 'insensitive',
    ) {
        // build LIKE pattern based on operation, note that receiver is quoted
        const escapedValue = this.escapeLikePattern(value);
        const pattern = match(operation)
            .with('string_contains', () => `"%${escapedValue}%"`)
            .with('string_starts_with', () => `"${escapedValue}%"`)
            .with('string_ends_with', () => `"%${escapedValue}"`)
            .exhaustive();

        return this.buildStringLike(receiver, pattern, mode === 'insensitive');
    }

    private escapeLikePattern(pattern: string) {
        return pattern.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    }

    private buildStringLike(receiver: Expression<any>, pattern: string, insensitive: boolean) {
        const { supportsILike } = this.getStringCasingBehavior();
        const op = insensitive && supportsILike ? 'ilike' : 'like';
        return sql<SqlBool>`${receiver} ${sql.raw(op)} ${sql.val(pattern)} escape ${sql.val('\\')}`;
    }

    private prepStringCasing(
        eb: ExpressionBuilder<any, any>,
        value: unknown,
        mode: 'default' | 'insensitive' | undefined,
    ): any {
        if (!mode || mode === 'default') {
            return value === null ? value : sql.val(value);
        }

        if (typeof value === 'string') {
            return eb.fn('lower', [sql.val(value)]);
        } else if (Array.isArray(value)) {
            return value.map((v) => this.prepStringCasing(eb, v, mode));
        } else {
            return value === null ? null : sql.val(value);
        }
    }

    private buildNumberFilter(fieldRef: Expression<any>, type: BuiltinType, payload: any) {
        const { conditions } = this.buildStandardFilter(
            type,
            payload,
            fieldRef,
            (value) => this.transformInput(value, type, false),
            (value) => this.buildNumberFilter(fieldRef, type, value),
        );
        return this.and(...conditions);
    }

    private buildBooleanFilter(fieldRef: Expression<any>, payload: BooleanFilter<boolean, boolean>) {
        const { conditions } = this.buildStandardFilter(
            'Boolean',
            payload,
            fieldRef,
            (value) => this.transformInput(value, 'Boolean', false),
            (value) => this.buildBooleanFilter(fieldRef, value as BooleanFilter<boolean, boolean>),
            true,
            ['equals', 'not'],
        );
        return this.and(...conditions);
    }

    private buildDateTimeFilter(fieldRef: Expression<any>, payload: DateTimeFilter<boolean, boolean>) {
        const { conditions } = this.buildStandardFilter(
            'DateTime',
            payload,
            fieldRef,
            (value) => this.transformInput(value, 'DateTime', false),
            (value) => this.buildDateTimeFilter(fieldRef, value as DateTimeFilter<boolean, boolean>),
            true,
        );
        return this.and(...conditions);
    }

    private buildBytesFilter(fieldRef: Expression<any>, payload: BytesFilter<boolean, boolean>) {
        const conditions = this.buildStandardFilter(
            'Bytes',
            payload,
            fieldRef,
            (value) => this.transformInput(value, 'Bytes', false),
            (value) => this.buildBytesFilter(fieldRef, value as BytesFilter<boolean, boolean>),
            true,
            ['equals', 'in', 'notIn', 'not'],
        );
        return this.and(...conditions.conditions);
    }

    private buildEnumFilter(fieldRef: Expression<any>, fieldDef: FieldDef, payload: any) {
        const conditions = this.buildStandardFilter(
            'String',
            payload,
            fieldRef,
            (value) => value,
            (value) => this.buildEnumFilter(fieldRef, fieldDef, value),
            true,
            ['equals', 'in', 'notIn', 'not'],
        );
        return this.and(...conditions.conditions);
    }

    buildOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        modelAlias: string,
        orderBy: OrArray<OrderBy<Schema, GetModels<Schema>, boolean, boolean>> | undefined,
        negated: boolean,
        take: number | undefined,
    ) {
        if (!orderBy) {
            return query;
        }

        let result = query;

        const buildFieldRef = (model: string, field: string, modelAlias: string, computedArgs?: unknown) => {
            const fieldDef = requireField(this.schema, model, field);
            return fieldDef.originModel
                ? this.fieldRef(
                      fieldDef.originModel,
                      field,
                      this.delegateJoinAlias(model, modelAlias, fieldDef.originModel),
                      true,
                      computedArgs,
                  )
                : this.fieldRef(model, field, modelAlias, true, computedArgs);
        };

        enumerate(orderBy).forEach((orderBy, index) => {
            for (const [field, value] of Object.entries<any>(orderBy)) {
                if (!value) {
                    continue;
                }

                // _fuzzyRelevance ordering
                if (field === '_fuzzyRelevance') {
                    result = this.applyFuzzyRelevanceOrderBy(result, model, modelAlias, value, negated, buildFieldRef);
                    continue;
                }

                // _ftsRelevance ordering
                if (field === '_ftsRelevance') {
                    result = this.applyFtsRelevanceOrderBy(result, model, modelAlias, value, negated, buildFieldRef);
                    continue;
                }

                // aggregations
                if (['_count', '_avg', '_sum', '_min', '_max'].includes(field)) {
                    result = this.applyAggregationOrderBy(
                        result,
                        model,
                        modelAlias,
                        field as AggregateOperators,
                        value,
                        negated,
                        buildFieldRef,
                    );
                    continue;
                }

                const fieldDef = requireField(this.schema, model, field);

                if (!fieldDef.relation) {
                    result = this.applyScalarOrderBy(result, model, modelAlias, field, value, negated, buildFieldRef);
                } else {
                    result = this.applyRelationOrderBy(
                        result,
                        model,
                        modelAlias,
                        field,
                        fieldDef,
                        value,
                        negated,
                        take,
                        index,
                    );
                }
            }
        });

        return result;
    }

    private applyRelationOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        modelAlias: string,
        field: string,
        fieldDef: FieldDef,
        value: any,
        negated: boolean,
        take: number | undefined,
        index: number,
    ): SelectQueryBuilder<any, any, any> {
        const relationModel = fieldDef.type;

        if (fieldDef.array) {
            // order by to-many relation
            if (typeof value !== 'object') {
                throw createInvalidInputError(`invalid orderBy value for field "${field}"`);
            }
            if ('_count' in value) {
                invariant(
                    value._count === 'asc' || value._count === 'desc',
                    'invalid orderBy value for field "_count"',
                );
                const sort = this.negateSort(value._count, negated);
                return query.orderBy((eb) => {
                    const subQueryAlias = tmpAlias(`${modelAlias}$ob$${field}$ct`);
                    let subQuery = this.buildSelectModel(relationModel, subQueryAlias);
                    const joinPairs = buildJoinPairs(this.schema, model, modelAlias, field, subQueryAlias);
                    subQuery = subQuery.where(() =>
                        this.and(...joinPairs.map(([left, right]) => eb(this.eb.ref(left), '=', this.eb.ref(right)))),
                    );
                    subQuery = subQuery.select(() => eb.fn.count(eb.lit(1)).as('_count'));
                    return subQuery;
                }, sort);
            }
            return query;
        }

        // order by to-one relation
        const joinAlias = tmpAlias(`${modelAlias}$ob$${index}`);
        let joined = query.leftJoin(`${relationModel} as ${joinAlias}`, (join) => {
            const joinPairs = buildJoinPairs(
                this.schema,
                model,
                // if field is from a base, use the base model to join
                this.delegateFieldAlias(model, modelAlias, fieldDef),
                field,
                joinAlias,
            );
            return join.on((eb) =>
                this.and(...joinPairs.map(([left, right]) => eb(this.eb.ref(left), '=', this.eb.ref(right)))),
            );
        });
        // join delegate bases so that the ordering can reference inherited fields
        let joinBase = requireModel(this.schema, relationModel).baseModel;
        while (joinBase) {
            joined = this.buildDelegateJoin(relationModel, joinAlias, joinBase, joined);
            joinBase = requireModel(this.schema, joinBase).baseModel;
        }
        return this.buildOrderBy(joined, relationModel, joinAlias, value, negated, take);
    }

    private applyScalarOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        modelAlias: string,
        field: string,
        value: any,
        negated: boolean,
        buildFieldRef: (model: string, field: string, modelAlias: string, computedArgs?: unknown) => Expression<any>,
    ): SelectQueryBuilder<any, any, any> {
        // a parameterized computed field carries its query-time args alongside `sort`/`nulls`
        const computedArgs = value && typeof value === 'object' && 'args' in value ? value.args : undefined;
        const fieldRef = buildFieldRef(model, field, modelAlias, computedArgs);
        if (value === 'asc' || value === 'desc') {
            return query.orderBy(fieldRef, this.negateSort(value, negated));
        }
        if (typeof value === 'object' && 'sort' in value && (value.sort === 'asc' || value.sort === 'desc')) {
            const sort = this.negateSort(value.sort, negated);
            if (value.nulls === 'first' || value.nulls === 'last') {
                return this.buildOrderByField(query, fieldRef, sort, this.negateNulls(value.nulls, negated));
            } else {
                return query.orderBy(fieldRef, sort);
            }
        }
        return query;
    }

    private applyAggregationOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        modelAlias: string,
        field: AggregateOperators,
        value: any,
        negated: boolean,
        buildFieldRef: (model: string, field: string, modelAlias: string, computedArgs?: unknown) => Expression<any>,
    ): SelectQueryBuilder<any, any, any> {
        if (!isPlainObject(value)) {
            throw createInvalidInputError(`invalid orderBy value for field "${field}"`);
        }
        let result = query;
        for (const [k, v] of Object.entries<any>(value)) {
            // entry value is either a plain sort order, or an object carrying `sort`/`nulls` and
            // the query-time `args` of a parameterized computed field
            const sort = isPlainObject(v) ? v['sort'] : v;
            if (sort !== 'asc' && sort !== 'desc') {
                throw createInvalidInputError(`invalid orderBy value for field "${field}"`);
            }
            const computedArgs = isPlainObject(v) && 'args' in v ? v['args'] : undefined;
            const aggExpr = aggregate(this.eb, buildFieldRef(model, k, modelAlias, computedArgs), field);
            const nulls = isPlainObject(v) ? v['nulls'] : undefined;
            result =
                nulls === 'first' || nulls === 'last'
                    ? this.buildOrderByField(result, aggExpr, this.negateSort(sort, negated), nulls)
                    : result.orderBy(aggExpr, this.negateSort(sort, negated));
        }
        return result;
    }

    private applyFuzzyRelevanceOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        modelAlias: string,
        value: any,
        negated: boolean,
        buildFieldRef: (model: string, field: string, modelAlias: string) => Expression<any>,
    ): SelectQueryBuilder<any, any, any> {
        invariant(
            typeof value === 'object' && 'fields' in value && 'search' in value && 'sort' in value,
            'invalid orderBy value for "_fuzzyRelevance"',
        );
        invariant(
            Array.isArray(value.fields) && value.fields.length > 0,
            '_fuzzyRelevance.fields must be a non-empty array',
        );
        invariant(value.sort === 'asc' || value.sort === 'desc', 'invalid sort value for "_fuzzyRelevance"');
        invariant(
            typeof value.search === 'string' && value.search.length > 0,
            '_fuzzyRelevance.search must be a non-empty string',
        );
        const mode = value.mode ?? 'simple';
        invariant(
            mode === 'simple' || mode === 'word' || mode === 'strictWord',
            '_fuzzyRelevance.mode must be "simple", "word" or "strictWord"',
        );
        const unaccent = value.unaccent ?? false;
        invariant(typeof unaccent === 'boolean', '_fuzzyRelevance.unaccent must be a boolean');
        for (const fieldName of value.fields as string[]) {
            const fieldDef = requireField(this.schema, model, fieldName);
            invariant(
                fieldDef.fuzzy === true,
                `field "${fieldName}" is not fuzzy-searchable; add the \`@fuzzy\` attribute to use it in \`_fuzzyRelevance\``,
            );
        }
        const fieldRefs = (value.fields as string[]).map((f) => buildFieldRef(model, f, modelAlias));
        return this.buildFuzzyRelevanceOrderBy(
            query,
            fieldRefs,
            value.search,
            this.negateSort(value.sort, negated),
            mode,
            unaccent,
        );
    }

    private applyFtsRelevanceOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        modelAlias: string,
        value: any,
        negated: boolean,
        buildFieldRef: (model: string, field: string, modelAlias: string) => Expression<any>,
    ): SelectQueryBuilder<any, any, any> {
        invariant(
            typeof value === 'object' && 'fields' in value && 'search' in value && 'sort' in value,
            'invalid orderBy value for "_ftsRelevance"',
        );
        invariant(
            Array.isArray(value.fields) && value.fields.length > 0,
            '_ftsRelevance.fields must be a non-empty array',
        );
        invariant(value.sort === 'asc' || value.sort === 'desc', 'invalid sort value for "_ftsRelevance"');
        invariant(
            typeof value.search === 'string' && value.search.length > 0,
            '_ftsRelevance.search must be a non-empty string',
        );
        if (value.config !== undefined) {
            invariant(
                typeof value.config === 'string' && value.config.length > 0,
                '_ftsRelevance.config must be a non-empty string',
            );
        }
        const config = value.config as string | undefined;
        for (const fieldName of value.fields as string[]) {
            const fieldDef = requireField(this.schema, model, fieldName);
            invariant(
                fieldDef.fullText === true,
                `field "${fieldName}" is not full-text-searchable; add the \`@fullText\` attribute to use it in \`_ftsRelevance\``,
            );
        }
        const fieldRefs = (value.fields as string[]).map((f) => buildFieldRef(model, f, modelAlias));
        return this.buildFtsRelevanceOrderBy(
            query,
            fieldRefs,
            value.search,
            config,
            this.negateSort(value.sort, negated),
        );
    }

    buildSelectAllFields(
        model: string,
        query: SelectQueryBuilder<any, any, any>,
        omit: Record<string, boolean | undefined> | undefined | null,
        modelAlias: string,
        options?: {
            /**
             * When false, query-level, client-level, and schema-level omit settings are all
             * ignored for the model's own fields and every field is selected. Omission is
             * still applied to the JSON packed from delegate descendants, since those fields
             * are never referenced by joins or ordering and the packed JSON is copied to
             * the final result as-is.
             */
            applyOmit?: boolean;
        },
    ) {
        let result = query;
        const applyOmit = options?.applyOmit ?? true;

        for (const fieldDef of getModelFields(this.schema, model, { inherited: true, computed: true })) {
            if (applyOmit && this.shouldOmitField(omit, model, fieldDef.name)) {
                continue;
            }
            // parameterized computed fields can't be auto-selected — they require
            // query-time args, so they're only usable in `orderBy`
            if (fieldDef.computed && fieldDef.params) {
                continue;
            }
            result = this.buildSelectField(result, model, modelAlias, fieldDef.name);
        }

        // select all fields from delegate descendants and pack into a JSON field `$delegate$Model`
        const descendants = getDelegateDescendantModels(this.schema, model);
        for (const subModel of descendants) {
            result = this.buildDelegateJoin(model, modelAlias, subModel.name, result);
            const subModelAlias = this.delegateJoinAlias(model, modelAlias, subModel.name);
            result = result.select(() => {
                const jsonObject: Record<string, Expression<any>> = {};
                for (const fieldDef of getModelFields(this.schema, subModel.name, { computed: true })) {
                    if (this.shouldOmitField(omit, subModel.name, fieldDef.name)) {
                        continue;
                    }
                    // parameterized computed fields require query-time args; not auto-selected
                    if (fieldDef.computed && fieldDef.params) {
                        continue;
                    }
                    jsonObject[fieldDef.name] = this.fieldRef(subModel.name, fieldDef.name, subModelAlias);
                }
                return this.buildJsonObject(jsonObject).as(`${DELEGATE_JOINED_FIELD_PREFIX}${subModel.name}`);
            });
        }

        return result;
    }

    shouldOmitField(omit: unknown, model: string, field: string) {
        // query-level
        if (omit && typeof omit === 'object' && typeof (omit as any)[field] === 'boolean') {
            return (omit as any)[field];
        }

        // client-level: check both uncapitalized (current) and original (backward compat) model name
        const uncapModel = lowerCaseFirst(model);
        const omitConfig =
            (this.options.omit as Record<string, any> | undefined)?.[uncapModel] ??
            (this.options.omit as Record<string, any> | undefined)?.[model];
        if (omitConfig && typeof omitConfig === 'object' && typeof omitConfig[field] === 'boolean') {
            return omitConfig[field];
        }

        // schema-level
        const fieldDef = requireField(this.schema, model, field);
        return !!fieldDef.omit;
    }

    protected buildModelSelect(
        model: GetModels<Schema>,
        subQueryAlias: string,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
        selectAllFields: boolean,
    ) {
        let subQuery = this.buildSelectModel(model, subQueryAlias);

        if (selectAllFields) {
            // omission (query-level, client-level, or schema-level) is intentionally not
            // applied here: this select feeds a derived subquery whose columns are needed by
            // nested relation joins (PK/FK fields) and by ordering of the aggregated result,
            // and the outer JSON object projection handles omission on its own
            subQuery = this.buildSelectAllFields(model, subQuery, undefined, subQueryAlias, { applyOmit: false });
        }

        if (payload && typeof payload === 'object') {
            subQuery = this.buildFilterSortTake(model, payload, subQuery, subQueryAlias);
        }

        return subQuery;
    }

    buildSelectField(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        modelAlias: string,
        field: string,
        computedArgs?: unknown,
    ): SelectQueryBuilder<any, any, any> {
        const fieldDef = requireField(this.schema, model, field);

        // if field is defined on a delegate base, it's selected from the joined base table
        const fieldModel = fieldDef.originModel ?? model;
        const alias = this.delegateFieldAlias(model, modelAlias, fieldDef);

        // `computedArgs` is set for a parameterized computed field selected via `select`/`include`
        return query.select(() => this.fieldRef(fieldModel, field, alias, true, computedArgs).as(field));
    }

    buildDelegateJoin(
        thisModel: string,
        thisModelAlias: string,
        otherModel: string,
        query: SelectQueryBuilder<any, any, any>,
    ) {
        const idFields = requireIdFields(this.schema, thisModel);
        const otherModelAlias = this.delegateJoinAlias(thisModel, thisModelAlias, otherModel);
        const table = otherModelAlias === otherModel ? otherModel : `${otherModel} as ${otherModelAlias}`;
        query = query.leftJoin(table, (qb) => {
            for (const idField of idFields) {
                qb = qb.onRef(`${thisModelAlias}.${idField}`, '=', `${otherModelAlias}.${idField}`);
            }
            return qb;
        });
        return query;
    }

    /**
     * Gets the alias under which a delegate base or sub model is joined to a model selected as `modelAlias`.
     * A model selected under its own name (a top-level query) has them joined under their own model names.
     * A model selected under another alias (a relation subquery) has them joined under aliases derived from
     * it, so they never shadow a table of an enclosing query in the same delegate hierarchy.
     */
    delegateJoinAlias(model: string, modelAlias: string, joinedModel: string) {
        return modelAlias === model ? joinedModel : tmpAlias(`${modelAlias}$${joinedModel}`);
    }

    /**
     * Gets the alias of the table holding a field of a model selected as `modelAlias`: the joined base
     * table for a field inherited from a delegate base, otherwise the model's own table.
     */
    delegateFieldAlias(model: string, modelAlias: string, fieldDef: FieldDef) {
        return fieldDef.originModel ? this.delegateJoinAlias(model, modelAlias, fieldDef.originModel) : modelAlias;
    }

    buildCountJson(model: string, eb: ExpressionBuilder<any, any>, parentAlias: string, payload: any) {
        const modelDef = requireModel(this.schema, model);
        const toManyRelations = Object.entries(modelDef.fields).filter(([, field]) => field.relation && field.array);

        const selections =
            payload === true
                ? {
                      select: toManyRelations.reduce(
                          (acc, [field]) => {
                              acc[field] = true;
                              return acc;
                          },
                          {} as Record<string, boolean>,
                      ),
                  }
                : payload;

        const jsonObject: Record<string, Expression<any>> = {};

        for (const [field, value] of Object.entries(selections.select)) {
            const fieldDef = requireField(this.schema, model, field);
            const fieldModel = fieldDef.type as GetModels<Schema>;
            let fieldCountQuery: SelectQueryBuilder<any, any, any>;

            // Use a unique alias for the subquery to avoid ambiguous references when
            // fieldModel === model (self-referential relation on a delegate model)
            const subQueryAlias = tmpAlias(`${parentAlias}$_${field}$count`);

            // join conditions
            const m2m = getManyToManyRelation(this.schema, model, field);
            if (m2m) {
                // many-to-many relation, count the join table
                fieldCountQuery = this.buildModelSelect(fieldModel, subQueryAlias, value as any, false)
                    .innerJoin(m2m.joinTable, (join) =>
                        join
                            .onRef(`${m2m.joinTable}.${m2m.otherFkName}`, '=', `${subQueryAlias}.${m2m.otherPKName}`)
                            .onRef(`${m2m.joinTable}.${m2m.parentFkName}`, '=', `${parentAlias}.${m2m.parentPKName}`),
                    )
                    .select(eb.fn.countAll().as(`_count$${field}`));
            } else {
                // build a nested query to count the number of records in the relation
                fieldCountQuery = this.buildModelSelect(fieldModel, subQueryAlias, value as any, false).select(
                    eb.fn.countAll().as(`_count$${field}`),
                );

                // join conditions
                const joinPairs = buildJoinPairs(this.schema, model, parentAlias, field, subQueryAlias);
                for (const [left, right] of joinPairs) {
                    fieldCountQuery = fieldCountQuery.whereRef(left, '=', right);
                }
            }

            jsonObject[field] = fieldCountQuery;
        }

        return this.buildJsonObject(jsonObject);
    }

    // #endregion

    // #region utils

    private negateNulls(nulls: NullsOrder, negated: boolean): NullsOrder {
        return negated ? (nulls === 'first' ? 'last' : 'first') : nulls;
    }

    protected negateSort(sort: SortOrder, negated: boolean) {
        return negated ? (sort === 'asc' ? 'desc' : 'asc') : sort;
    }

    public true(): Expression<SqlBool> {
        return this.eb.lit<SqlBool>(this.transformInput(true, 'Boolean', false) as boolean);
    }

    public false(): Expression<SqlBool> {
        return this.eb.lit<SqlBool>(this.transformInput(false, 'Boolean', false) as boolean);
    }

    public isTrue(expression: Expression<SqlBool>) {
        const node = expression.toOperationNode();
        if (node.kind !== 'ValueNode') {
            return false;
        }
        return (node as ValueNode).value === true || (node as ValueNode).value === 1;
    }

    public isFalse(expression: Expression<SqlBool>) {
        const node = expression.toOperationNode();
        if (node.kind !== 'ValueNode') {
            return false;
        }
        return (node as ValueNode).value === false || (node as ValueNode).value === 0;
    }

    and(...args: Expression<SqlBool>[]) {
        const nonTrueArgs = args.filter((arg) => !this.isTrue(arg));
        if (nonTrueArgs.length === 0) {
            return this.true();
        } else if (nonTrueArgs.length === 1) {
            return nonTrueArgs[0]!;
        } else {
            return this.eb.and(nonTrueArgs);
        }
    }

    or(...args: Expression<SqlBool>[]) {
        const nonFalseArgs = args.filter((arg) => !this.isFalse(arg));
        if (nonFalseArgs.length === 0) {
            return this.false();
        } else if (nonFalseArgs.length === 1) {
            return nonFalseArgs[0]!;
        } else {
            return this.eb.or(nonFalseArgs);
        }
    }

    not(...args: Expression<SqlBool>[]) {
        return this.eb.not(this.and(...args));
    }

    fieldRef(model: string, field: string, modelAlias?: string, inlineComputedField = true, computedArgs?: unknown) {
        const fieldDef = requireField(this.schema, model, field);

        if (!fieldDef.computed) {
            // regular field
            return this.eb.ref(modelAlias ? `${modelAlias}.${field}` : field);
        } else {
            // computed field
            if (!inlineComputedField) {
                return this.eb.ref(modelAlias ? `${modelAlias}.${field}` : field);
            }
            let computer: Function | undefined;
            if ('computedFields' in this.options) {
                const computedFields = this.options.computedFields as Record<string, any>;
                // check both uncapitalized (current) and original (backward compat) model name
                const computedModel = fieldDef.originModel ?? model;
                computer =
                    computedFields?.[lowerCaseFirst(computedModel)]?.[field] ??
                    computedFields?.[computedModel]?.[field];
            }
            if (!computer) {
                throw createConfigError(`Computed field "${field}" implementation not provided for model "${model}"`);
            }
            // every query issued through the ORM builds the dialect from a client, and a dialect
            // built from a standalone schema/options pair never inlines computed fields
            invariant(this.client, `computed field "${field}" of model "${model}" needs a client to be evaluated`);
            // `computedArgs` is the query-time args of a parameterized computed field (undefined
            // otherwise), forwarded as the implementation's 3rd argument. The result is parenthesized
            // as it gets embedded into larger expressions: `where: { isMine: true }` → `(<expr>) = $n`.
            return this.eb.parens(computer(this.eb, { modelAlias, client: this.client }, computedArgs));
        }
    }

    protected canJoinWithoutNestedSelect(
        modelDef: ModelDef,
        payload: boolean | FindArgs<Schema, GetModels<Schema>, any, true>,
    ) {
        if (Object.values(modelDef.fields).some((f) => f.computed)) {
            // computed fields require explicit select
            return false;
        }

        if (modelDef.baseModel || modelDef.isDelegate) {
            // delegate models require upward/downward joins
            return false;
        }

        if (
            typeof payload === 'object' &&
            (payload.orderBy ||
                payload.skip !== undefined ||
                payload.take !== undefined ||
                payload.cursor ||
                (payload as any).distinct)
        ) {
            // ordering/pagination/distinct needs to be handled before joining
            return false;
        }

        return true;
    }

    // #endregion

    /**
     * Builds an EXISTS expression from an inner SELECT query.
     * Can be overridden by dialects that need special handling (e.g., MySQL wraps
     * in a derived table to avoid "can't specify target table for update in FROM clause").
     */
    protected buildExistsExpression(innerQuery: SelectQueryBuilder<any, any, any>): Expression<SqlBool> {
        return this.eb.exists(innerQuery);
    }

    /**
     * Whether enum columns compare with text. Otherwise (e.g. native enum types that don't) comparing
     * enum values as text needs a conversion even when the stored values are the member names.
     */
    protected get enumsComparableWithText() {
        return true;
    }

    /**
     * Converts an expression yielding enum values in database representation (e.g. an enum column) to
     * the corresponding member names, as text. The name mapper resolves the conversion when the query is
     * executed, and turns comparisons with values (or another such expression of the same enum) back
     * into comparisons of database values, so they stay index-friendly.
     *
     * No conversion is needed when the stored values already are the member names as text: the enum has
     * no `@map`-ed members, and the database compares enum columns with text. Conversions are only made
     * otherwise, and a name mapper must be in use to resolve them (see `ZenStackQueryExecutor`).
     */
    buildEnumName(enumType: string, operand: OperationNode, array = false): OperationNode {
        const hasMappedValues = Object.keys(getEnumValueMappings(this.schema, enumType).toDbValue).length > 0;
        if (!hasMappedValues && this.enumsComparableWithText) {
            return operand;
        }
        return wrapEnumConversion(enumType, operand, array);
    }

    // #region abstract methods

    abstract get provider(): DataSourceProviderType;

    /**
     * Builds selection for a relation field.
     */
    abstract buildRelationSelection(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        relationField: string,
        parentAlias: string,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
    ): SelectQueryBuilder<any, any, any>;

    /**
     * Builds skip and take clauses.
     */
    abstract buildSkipTake(
        query: SelectQueryBuilder<any, any, any>,
        skip: number | undefined,
        take: number | undefined,
    ): SelectQueryBuilder<any, any, any>;

    /**
     * Builds an Kysely expression that returns a JSON object for the given key-value pairs.
     */
    abstract buildJsonObject(value: Record<string, Expression<unknown>>): AliasableExpression<unknown>;

    /**
     * Builds an Kysely expression that returns the length of an array.
     */
    abstract buildArrayLength(array: Expression<unknown>): AliasableExpression<number>;

    /**
     * Builds an array value expression.
     */
    abstract buildArrayValue(values: Expression<unknown>[], elemType: string): AliasableExpression<unknown>;

    /**
     * Builds an expression that checks if an array contains a single value.
     */
    abstract buildArrayContains(
        field: Expression<unknown>,
        value: Expression<unknown>,
        elemType?: string,
    ): AliasableExpression<SqlBool>;

    /**
     * Builds an expression that checks if an array contains all values from another array.
     */
    abstract buildArrayHasEvery(field: Expression<unknown>, values: Expression<unknown>): AliasableExpression<SqlBool>;

    /**
     * Builds an expression that checks if an array overlaps with another array.
     */
    abstract buildArrayHasSome(field: Expression<unknown>, values: Expression<unknown>): AliasableExpression<SqlBool>;

    /**
     * Casts the given expression to an integer type.
     */
    abstract castInt<T extends Expression<any>>(expression: T): T;

    /**
     * Casts the given expression to a text type.
     */
    abstract castText<T extends Expression<any>>(expression: T): T;

    /**
     * Casts the given expression to the database's JSON type, so that its JSON operators and functions
     * apply to it.
     */
    abstract castJson<T extends Expression<any>>(expression: T): T;

    /**
     * Trims double quotes from the start and end of a text expression.
     */
    abstract trimTextQuotes<T extends Expression<string>>(expression: T): T;

    /*
     * Gets the string casing behavior for the dialect.
     */
    abstract getStringCasingBehavior(): { supportsILike: boolean; likeCaseSensitive: boolean };

    /**
     * Builds a VALUES table and select all fields from it.
     */
    abstract buildValuesTableSelect(fields: FieldDef[], rows: unknown[][]): SelectQueryBuilder<any, any, any>;

    /**
     * Builds a binary comparison expression between two operands.
     */
    buildComparison(
        left: Expression<unknown>,
        _leftFieldDef: FieldDef | undefined,
        op: string,
        right: Expression<unknown>,
        _rightFieldDef: FieldDef | undefined,
    ): Expression<SqlBool> {
        return this.eb(left, op as any, right) as Expression<SqlBool>;
    }

    /**
     * Builds a JSON path selection expression.
     */
    protected abstract buildJsonPathSelection(receiver: Expression<any>, path: string | undefined): Expression<any>;

    /**
     * Builds a JSON array filter expression.
     */
    protected abstract buildJsonArrayFilter(
        receiver: Expression<any>,
        operation: 'array_contains' | 'array_starts_with' | 'array_ends_with',
        value: unknown,
    ): Expression<SqlBool>;

    /**
     * Builds a JSON array exists predicate (returning if any element matches the filter).
     */
    protected abstract buildJsonArrayExistsPredicate(
        receiver: Expression<any>,
        buildFilter: (elem: Expression<any>) => Expression<SqlBool>,
    ): Expression<SqlBool>;

    /**
     * Builds an ORDER BY clause for a field with NULLS FIRST/LAST support.
     */
    protected abstract buildOrderByField(
        query: SelectQueryBuilder<any, any, any>,
        field: Expression<unknown>,
        sort: SortOrder,
        nulls: 'first' | 'last',
    ): SelectQueryBuilder<any, any, any>;

    /**
     * Builds a fuzzy search filter for a string field using PostgreSQL `pg_trgm`.
     * The selected SQL form (operator vs. function, with/without `unaccent`) depends
     * on the resolved options.
     */
    abstract buildFuzzyFilter(fieldRef: Expression<any>, options: FuzzyFilterOptions): Expression<SqlBool>;

    /**
     * Builds an ORDER BY clause that sorts by fuzzy relevance to a search term.
     */
    abstract buildFuzzyRelevanceOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        fieldRefs: Expression<any>[],
        search: string,
        sort: SortOrder,
        mode: FuzzyFilterOptions['mode'],
        unaccent: boolean,
    ): SelectQueryBuilder<any, any, any>;

    /**
     * Validate the user-provided fuzzy filter payload and apply defaults so dialects
     * always receive a fully-resolved {@link FuzzyFilterOptions} value.
     */
    protected normalizeFuzzyOptions(value: unknown): FuzzyFilterOptions {
        invariant(
            value !== null && typeof value === 'object' && !Array.isArray(value),
            'fuzzy filter must be an object with at least a "search" field',
        );
        const raw = value as Record<string, unknown>;
        invariant(
            typeof raw['search'] === 'string' && raw['search'].length > 0,
            'fuzzy.search must be a non-empty string',
        );
        const mode = raw['mode'] ?? 'simple';
        invariant(
            mode === 'simple' || mode === 'word' || mode === 'strictWord',
            'fuzzy.mode must be "simple", "word" or "strictWord"',
        );
        const threshold = raw['threshold'];
        if (threshold !== undefined) {
            invariant(
                typeof threshold === 'number' && threshold >= 0 && threshold <= 1,
                'fuzzy.threshold must be a number between 0 and 1',
            );
        }
        const unaccent = raw['unaccent'] ?? false;
        invariant(typeof unaccent === 'boolean', 'fuzzy.unaccent must be a boolean');
        return {
            search: raw['search'],
            mode: mode as FuzzyFilterOptions['mode'],
            threshold: threshold as number | undefined,
            unaccent,
        };
    }

    /**
     * Builds a full-text-search filter for a string field. Receives the raw
     * user-supplied filter payload — dialects validate/normalize it themselves
     * (the shape is provider-specific; only Postgres supports this filter).
     */
    abstract buildFullTextFilter(fieldRef: Expression<any>, payload: unknown): Expression<SqlBool>;

    /**
     * Builds an ORDER BY clause that sorts by full-text-search relevance to a search term.
     */
    abstract buildFtsRelevanceOrderBy(
        query: SelectQueryBuilder<any, any, any>,
        fieldRefs: Expression<any>[],
        search: string,
        config: string | undefined,
        sort: SortOrder,
    ): SelectQueryBuilder<any, any, any>;

    // #endregion
}

/**
 * Resolved options for a fuzzy filter passed to a dialect. `mode` and `unaccent`
 * are always populated (defaults: `mode='simple'`, `unaccent=false`, applied by
 * `normalizeFuzzyOptions`); `threshold` is optional and switches the SQL from
 * operator form (`%`, `<%`, `<<%`) to function form (`similarity() > threshold`).
 */
export type FuzzyFilterOptions = {
    search: string;
    mode: 'simple' | 'word' | 'strictWord';
    threshold?: number;
    unaccent: boolean;
};
