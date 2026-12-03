import { invariant } from '@zenstackhq/common-helpers';
import type { FieldDef, GetModels, SchemaDef } from '@zenstackhq/schema';
import { type AliasableExpression, type Expression, type ExpressionBuilder, type SelectQueryBuilder } from 'kysely';
import { DELEGATE_JOINED_FIELD_PREFIX } from '../../constants';
import type { FindArgs, NullsOrder, SortOrder } from '../../crud-types';
import {
    buildJoinPairs,
    ensureArray,
    getDelegateDescendantModels,
    getManyToManyRelation,
    isRelationField,
    requireField,
    requireIdFields,
    requireModel,
    tmpAlias,
} from '../../query-utils';
import { BaseCrudDialect } from './base-dialect';

/**
 * Base class for dialects that support lateral joins (MySQL and PostgreSQL).
 * Contains common logic for building relation selections using lateral joins and JSON aggregation.
 */
export abstract class LateralJoinDialectBase<Schema extends SchemaDef> extends BaseCrudDialect<Schema> {
    /**
     * Builds an array aggregation expression.
     */
    protected abstract buildArrayAgg(
        arg: Expression<any>,
        orderBy?: { expr: Expression<any>; sort: SortOrder; nulls?: NullsOrder }[],
    ): AliasableExpression<any>;

    override buildRelationSelection(
        query: SelectQueryBuilder<any, any, any>,
        model: string,
        relationField: string,
        parentAlias: string,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
    ): SelectQueryBuilder<any, any, any> {
        const relationResultName = tmpAlias(`${parentAlias}$${relationField}`);
        const joinedQuery = this.buildRelationJSON(
            model,
            query,
            relationField,
            parentAlias,
            payload,
            relationResultName,
        );
        return joinedQuery.select(`${relationResultName}.$data as ${relationField}`);
    }

    private buildRelationJSON(
        model: string,
        qb: SelectQueryBuilder<any, any, any>,
        relationField: string,
        parentAlias: string,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
        resultName: string,
    ) {
        const relationFieldDef = requireField(this.schema, model, relationField);
        const relationModel = relationFieldDef.type as GetModels<Schema>;

        return qb.leftJoinLateral(
            (eb) => {
                const relationSelectName = tmpAlias(`${resultName}$sub`);
                const relationModelDef = requireModel(this.schema, relationModel);
                const materializeFields = !this.canJoinWithoutNestedSelect(relationModelDef, payload);

                let tbl: SelectQueryBuilder<any, any, any>;

                if (!materializeFields) {
                    // build join directly
                    tbl = this.buildModelSelect(relationModel, relationSelectName, payload, false);

                    // parent join filter
                    tbl = this.buildRelationJoinFilter(
                        tbl,
                        model,
                        relationField,
                        relationModel,
                        relationSelectName,
                        parentAlias,
                    );
                } else {
                    // join with a nested query
                    tbl = eb.selectFrom(() => {
                        let subQuery = this.buildModelSelect(relationModel, `${relationSelectName}$t`, payload, true);

                        // parent join filter
                        subQuery = this.buildRelationJoinFilter(
                            subQuery,
                            model,
                            relationField,
                            relationModel,
                            `${relationSelectName}$t`,
                            parentAlias,
                        );

                        if (typeof payload !== 'object' || payload.take === undefined) {
                            // force adding a limit otherwise the ordering is ignored by some databases
                            // during JSON array aggregation
                            subQuery = subQuery.limit(Number.MAX_SAFE_INTEGER);
                        }

                        return subQuery.as(relationSelectName);
                    });
                }

                // select relation result
                tbl = this.buildRelationObjectSelect(
                    relationModel,
                    relationSelectName,
                    relationFieldDef,
                    tbl,
                    payload,
                    resultName,
                    materializeFields,
                );

                // add nested joins for each relation
                tbl = this.buildRelationJoins(tbl, relationModel, relationSelectName, payload, resultName);

                // alias the join table
                return tbl.as(resultName);
            },
            (join) => join.onTrue(),
        );
    }

    private buildRelationJoinFilter(
        query: SelectQueryBuilder<any, any, {}>,
        model: string,
        relationField: string,
        relationModel: GetModels<Schema>,
        relationModelAlias: string,
        parentAlias: string,
    ) {
        const m2m = getManyToManyRelation(this.schema, model, relationField);
        if (m2m) {
            // many-to-many relation
            const parentIds = requireIdFields(this.schema, model);
            const relationIds = requireIdFields(this.schema, relationModel);
            invariant(parentIds.length === 1, 'many-to-many relation must have exactly one id field');
            invariant(relationIds.length === 1, 'many-to-many relation must have exactly one id field');
            query = query.where((eb) =>
                eb(
                    eb.ref(`${relationModelAlias}.${relationIds[0]}`),
                    'in',
                    eb
                        .selectFrom(m2m.joinTable)
                        .select(`${m2m.joinTable}.${m2m.otherFkName}`)
                        .whereRef(`${parentAlias}.${parentIds[0]}`, '=', `${m2m.joinTable}.${m2m.parentFkName}`),
                ),
            );
        } else {
            const joinPairs = buildJoinPairs(this.schema, model, parentAlias, relationField, relationModelAlias);
            query = query.where((eb) =>
                this.and(...joinPairs.map(([left, right]) => eb(this.eb.ref(left), '=', this.eb.ref(right)))),
            );
        }
        return query;
    }

    private buildRelationObjectSelect(
        relationModel: string,
        relationModelAlias: string,
        relationFieldDef: FieldDef,
        qb: SelectQueryBuilder<any, any, any>,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
        parentResultName: string,
        materializeFields: boolean,
    ) {
        qb = qb.select((eb) => {
            const objArgs = this.buildRelationObjectArgs(
                relationModel,
                relationModelAlias,
                eb,
                payload,
                parentResultName,
                materializeFields,
            );

            if (relationFieldDef.array) {
                const orderBy = this.buildRelationOrderByExpressions(relationModel, relationModelAlias, payload);
                return this.buildArrayAgg(this.buildJsonObject(objArgs), orderBy).as('$data');
            } else {
                return this.buildJsonObject(objArgs).as('$data');
            }
        });

        return qb;
    }

    /**
     * Extracts scalar `orderBy` clauses from the relation payload and maps them to
     * the array-aggregation ordering format.
     *
     * For to-many relations aggregated into a JSON array (via lateral joins), this
     * lets us preserve a stable ordering by passing `{ expr, sort, nulls? }` into
     * the dialect's `buildArrayAgg` implementation.
     */
    private buildRelationOrderByExpressions(
        model: string,
        modelAlias: string,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
    ): { expr: Expression<any>; sort: SortOrder; nulls?: NullsOrder }[] | undefined {
        if (payload === true || !payload.orderBy) {
            return undefined;
        }

        type ScalarSortValue = SortOrder | { sort: SortOrder; nulls?: NullsOrder };
        const items: { expr: Expression<any>; sort: SortOrder; nulls?: NullsOrder }[] = [];

        for (const orderBy of ensureArray(payload.orderBy)) {
            for (const [field, value] of Object.entries(orderBy) as [string, ScalarSortValue | undefined][]) {
                if (!value || requireField(this.schema, model, field).relation) {
                    continue;
                }

                const expr = this.fieldRef(model, field, modelAlias);
                let sort = typeof value === 'string' ? value : value.sort;
                if (payload.take !== undefined && payload.take < 0) {
                    // negative `take` requires negated sorting, and the result order
                    // will be corrected during post-read processing
                    sort = this.negateSort(sort, true);
                }
                if (typeof value === 'string') {
                    items.push({ expr, sort });
                } else {
                    items.push({ expr, sort, nulls: value.nulls });
                }
            }
        }

        return items.length > 0 ? items : undefined;
    }

    private buildRelationObjectArgs(
        relationModel: string,
        relationModelAlias: string,
        eb: ExpressionBuilder<any, any>,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
        parentResultName: string,
        materializeFields: boolean,
    ) {
        const relationModelDef = requireModel(this.schema, relationModel);
        const relationFieldRef = (field: string) =>
            this.jsonFieldRef(relationModel, field, relationModelAlias, { enumNamesMaterialized: materializeFields });
        const objArgs: Record<string, Expression<unknown>> = {};

        const descendantModels = getDelegateDescendantModels(this.schema, relationModel);
        if (descendantModels.length > 0) {
            // select all JSONs built from delegate descendants
            Object.assign(
                objArgs,
                ...descendantModels.map((subModel) => ({
                    [`${DELEGATE_JOINED_FIELD_PREFIX}${subModel.name}`]: eb.ref(
                        `${DELEGATE_JOINED_FIELD_PREFIX}${subModel.name}`,
                    ),
                })),
            );
        }

        if (payload === true || !payload.select) {
            // select all scalar fields except for omitted
            const omit = typeof payload === 'object' ? payload.omit : undefined;

            Object.assign(
                objArgs,
                ...Object.entries(relationModelDef.fields)
                    .filter(([, value]) => !value.relation)
                    // a parameterized computed field is never auto-returned (it needs args)
                    .filter(([, value]) => !(value.computed && value.params))
                    .filter(([name]) => !this.shouldOmitField(omit, relationModel, name))
                    .map(([field]) => ({
                        [field]: relationFieldRef(field),
                    })),
            );
        } else if (payload.select) {
            // select specific fields
            Object.assign(
                objArgs,
                ...Object.entries<any>(payload.select)
                    .filter(([, value]) => value)
                    .map(([field, value]) => {
                        if (field === '_count') {
                            const subJson = this.buildCountJson(
                                relationModel as GetModels<Schema>,
                                eb,
                                relationModelAlias,
                                value,
                            );
                            return { [field]: subJson };
                        } else {
                            const fieldDef = requireField(this.schema, relationModel, field);
                            const fieldValue = fieldDef.relation
                                ? // reference the synthesized JSON field
                                  eb.ref(`${parentResultName}$${field}.$data`)
                                : fieldDef.computed && fieldDef.params
                                  ? // parameterized computed field: inline the computer with its
                                    // query-time args (correlates to the relation's real columns)
                                    this.fieldRef(relationModel, field, relationModelAlias, true, (value as any).args)
                                  : // reference a plain field
                                    relationFieldRef(field);
                            return { [field]: fieldValue };
                        }
                    }),
            );
        }

        if (typeof payload === 'object' && (payload as any).include && typeof (payload as any).include === 'object') {
            // include relation fields

            Object.assign(
                objArgs,
                ...Object.entries<any>((payload as any).include)
                    .filter(([, value]) => value)
                    .map(([field, value]) => {
                        if (field === '_count') {
                            return {
                                [field]: this.buildCountJson(
                                    relationModel as GetModels<Schema>,
                                    eb,
                                    relationModelAlias,
                                    value,
                                ),
                            };
                        }
                        const fieldDef = requireField(this.schema, relationModel, field);
                        if (fieldDef.computed && fieldDef.params) {
                            // parameterized computed field included on the relation: inline with args
                            return {
                                [field]: this.fieldRef(
                                    relationModel,
                                    field,
                                    relationModelAlias,
                                    true,
                                    (value as any).args,
                                ),
                            };
                        }
                        return { [field]: eb.ref(`${parentResultName}$${field}.$data`) };
                    }),
            );
        }

        return objArgs;
    }

    private buildRelationJoins(
        query: SelectQueryBuilder<any, any, any>,
        relationModel: string,
        relationModelAlias: string,
        payload: true | FindArgs<Schema, GetModels<Schema>, any, true>,
        parentResultName: string,
    ) {
        let result = query;
        if (typeof payload === 'object') {
            const selectInclude = (payload as any).include ?? payload.select;
            if (selectInclude && typeof selectInclude === 'object') {
                Object.entries<any>(selectInclude)
                    .filter(([, value]) => value)
                    .filter(([field]) => isRelationField(this.schema, relationModel, field))
                    .forEach(([field, value]) => {
                        result = this.buildRelationJSON(
                            relationModel,
                            result,
                            field,
                            relationModelAlias,
                            value,
                            `${parentResultName}$${field}`,
                        );
                    });
            }
        }
        return result;
    }
}
