import { invariant } from '@zenstackhq/common-helpers';
import type { BaseCrudDialect, ClientContract, CRUD_EXT, ProceedKyselyQueryFunction } from '@zenstackhq/orm';
import { getCrudDialect, QueryUtils, RejectedByPolicyReason, SchemaUtils } from '@zenstackhq/orm';
import {
    ExpressionUtils,
    type Expression,
    type CallExpression,
    type MemberExpression,
    type SchemaDef,
} from '@zenstackhq/orm/schema';
import {
    AliasNode,
    AndNode,
    BinaryOperationNode,
    CastNode,
    DataTypeNode,
    ColumnNode,
    DefaultInsertValueNode,
    DeleteQueryNode,
    expressionBuilder,
    ExpressionWrapper,
    FromNode,
    IdentifierNode,
    InsertQueryNode,
    JoinNode,
    OperationNodeTransformer,
    OperatorNode,
    ParensNode,
    PrimitiveValueListNode,
    RawNode,
    ReferenceNode,
    ReturningNode,
    SelectAllNode,
    SelectionNode,
    SelectQueryNode,
    sql,
    TableNode,
    UpdateQueryNode,
    ValueListNode,
    ValueNode,
    ValuesNode,
    WhereNode,
    type OperationNode,
    type QueryResult,
    type RootOperationNode,
} from 'kysely';
import { match } from 'ts-pattern';
import { ColumnCollector } from './column-collector';
import { ExpressionTransformer } from './expression-transformer';
import type { PolicyPluginOptions } from './options';
import type { Policy, PolicyOperation } from './types';
import {
    buildIsFalse,
    conjunction,
    createRejectedByPolicyError,
    createUnsupportedError,
    disjunction,
    falseNode,
    getTableName,
    isBeforeInvocation,
    isFalseNode,
    isTrueNode,
    logicalNot,
    rejectParameterizedComputedField,
    trueNode,
} from './utils';

export type CrudQueryNode = SelectQueryNode | InsertQueryNode | UpdateQueryNode | DeleteQueryNode;

export type MutationQueryNode = InsertQueryNode | UpdateQueryNode | DeleteQueryNode;

type FieldLevelPolicyOperations = Exclude<CRUD_EXT, 'create' | 'delete'>;

export class PolicyHandler<Schema extends SchemaDef> extends OperationNodeTransformer {
    private readonly dialect: BaseCrudDialect<Schema>;
    private readonly eb = expressionBuilder<any, any>();

    constructor(
        private readonly client: ClientContract<Schema>,
        private readonly options: PolicyPluginOptions = {},
    ) {
        super();
        this.dialect = getCrudDialect(this.client);
    }

    // #region main entry point

    async handle(node: RootOperationNode, proceed: ProceedKyselyQueryFunction) {
        if (!this.isCrudQueryNode(node)) {
            if (this.options.dangerouslyAllowRawSql && RawNode.is(node as never)) {
                return proceed(node);
            }
            // non-CRUD queries are not allowed
            throw createRejectedByPolicyError(
                undefined,
                RejectedByPolicyReason.OTHER,
                'non-CRUD queries are not allowed',
            );
        }

        if (!this.isMutationQueryNode(node)) {
            // transform and proceed with read directly
            return proceed(this.transformNode(node));
        }

        const { mutationModel } = this.getMutationModel(node);

        // reject non-existing model
        this.tryRejectNonexistentModel(mutationModel);

        // #region Pre mutation work

        // create
        if (InsertQueryNode.is(node)) {
            await this.preCreateCheck(mutationModel, node, proceed);
        }

        // update
        if (UpdateQueryNode.is(node)) {
            await this.preUpdateCheck(mutationModel, node, proceed);
        }

        // upsert: an insert that updates the rows it conflicts with (`ON CONFLICT ... DO UPDATE` or
        // `ON DUPLICATE KEY UPDATE`) is checked like an update of those rows
        const conflictUpdate = InsertQueryNode.is(node) ? this.getConflictUpdate(mutationModel, node) : undefined;
        if (conflictUpdate) {
            await this.checkFieldUpdatePolicies(
                mutationModel,
                conflictUpdate.updatedFields,
                conflictUpdate.getConflictFilter,
                proceed,
            );
        }

        // delete
        if (DeleteQueryNode.is(node)) {
            await this.preDeleteCheck(mutationModel, node, proceed);
        }

        // post-update: load before-update entities if needed
        const needsPostUpdateCheck = UpdateQueryNode.is(node) && this.hasPostUpdatePolicies(mutationModel);
        let beforeUpdateInfo: Awaited<ReturnType<typeof this.loadBeforeUpdateEntities>> | undefined;
        if (needsPostUpdateCheck) {
            beforeUpdateInfo = await this.loadBeforeUpdateEntities(
                mutationModel,
                node.where,
                proceed,
                // force load pre-update entities if dialect doesn't support returning,
                // so we can rely on pre-update ids to read back updated entities
                !this.dialect.supportsReturning,
            );
        }

        // post-update for conflict updates: load the rows that will be updated, i.e. the existing rows the
        // inserted rows conflict with that pass the update policy (the same filter the conflict update applies)
        let conflictBeforeUpdateInfo: Awaited<ReturnType<typeof this.loadBeforeUpdateEntities>> | undefined;
        if (conflictUpdate && this.hasPostUpdatePolicies(mutationModel)) {
            const idFields = QueryUtils.requireIdFields(this.client.$schema, mutationModel);
            if (conflictUpdate.updatedFields.some((f) => idFields.includes(f))) {
                throw createRejectedByPolicyError(
                    mutationModel,
                    RejectedByPolicyReason.OTHER,
                    'If you have post-update policies on a model, updating id fields is not supported.',
                );
            }
            conflictBeforeUpdateInfo = await this.loadBeforeUpdateEntities(
                mutationModel,
                WhereNode.create(conflictUpdate.getConflictFilter()),
                proceed,
                // always load: the ids identify the updated rows after the mutation
                true,
            );
        }

        // #endregion

        // #region mutation execution

        const result = await proceed(this.transformNode(node));

        // #endregion

        // #region Post mutation work

        if ((result.numAffectedRows ?? 0) > 0 && needsPostUpdateCheck) {
            await this.postUpdateCheck(mutationModel, beforeUpdateInfo, result, proceed);
        }

        if (conflictBeforeUpdateInfo && conflictBeforeUpdateInfo.rows.length > 0) {
            // all rows updated on conflict must satisfy post-update policies, otherwise the mutation (run in a
            // transaction) is rolled back
            await this.checkPostUpdatePolicies(
                mutationModel,
                conflictBeforeUpdateInfo,
                conflictBeforeUpdateInfo.rows,
                conflictBeforeUpdateInfo.rows.length,
                proceed,
            );
        }

        // #endregion

        // #region Read back

        if (!node.returning || this.onlyReturningId(node)) {
            // no need to check read back
            return this.postProcessMutationResult(result, node);
        } else {
            const readBackResult = await this.processReadBack(node, result, proceed);
            if (readBackResult.rows.length !== result.rows.length) {
                throw createRejectedByPolicyError(
                    mutationModel,
                    RejectedByPolicyReason.CANNOT_READ_BACK,
                    'result is not allowed to be read back',
                );
            }
            return readBackResult;
        }

        // #endregion
    }

    /**
     * For an insert that updates the rows it conflicts with, returns the updated fields and a builder for a filter
     * matching those existing rows.
     */
    private getConflictUpdate(model: string, node: InsertQueryNode) {
        const updates = node.onConflict?.updates ?? node.onDuplicateKey?.updates;
        if (!updates || updates.length === 0) {
            return undefined;
        }
        const updatedFields = updates
            .map((u) => (ColumnNode.is(u.column) ? u.column.column.name : undefined))
            .filter((f): f is string => !!f);
        let conflictFilter: OperationNode | undefined;
        return {
            updatedFields,
            // built lazily, only when policies need it
            getConflictFilter: () => (conflictFilter ??= this.buildConflictFilter(model, node)),
        };
    }

    /**
     * Builds a filter matching the existing rows that the rows of an insert conflict with: rows whose conflict
     * target columns equal an inserted row's values. The conflict target is the `ON CONFLICT` columns, or for
     * `ON DUPLICATE KEY UPDATE` (where any unique constraint triggers the update) every unique constraint covered
     * by the inserted columns.
     */
    private buildConflictFilter(model: string, node: InsertQueryNode): OperationNode {
        if (!node.values || !ValuesNode.is(node.values)) {
            throw createUnsupportedError(
                'An insert that updates conflicting rows must use a list of values when the model has update policies',
            );
        }

        const columns = node.columns?.map((c) => c.column.name) ?? [];
        const onConflictColumns = node.onConflict?.columns?.map((c) => c.column.name);
        const targets =
            onConflictColumns && onConflictColumns.length > 0
                ? [onConflictColumns]
                : QueryUtils.getUniqueFields(this.client.$schema, model)
                      .map((uf) => ('def' in uf ? [uf.name] : Object.keys(uf.defs)))
                      .filter((fields) => fields.every((f) => columns.includes(f)));

        const rowFilters: OperationNode[] = [];
        for (const row of node.values.values) {
            const values: readonly OperationNode[] = ValueListNode.is(row)
                ? row.values
                : (row as PrimitiveValueListNode).values.map((v) => ValueNode.create(v));
            for (const target of targets) {
                const conditions: OperationNode[] = [];
                for (const field of target) {
                    const value = values[columns.indexOf(field)];
                    if (!value || DefaultInsertValueNode.is(value)) {
                        // a generated value can't be matched against existing rows
                        break;
                    }
                    conditions.push(
                        BinaryOperationNode.create(
                            ReferenceNode.create(ColumnNode.create(field), TableNode.create(model)),
                            OperatorNode.create('='),
                            value,
                        ),
                    );
                }
                if (conditions.length === target.length) {
                    rowFilters.push(conjunction(this.dialect, conditions));
                }
            }
        }
        return disjunction(this.dialect, rowFilters);
    }

    private async preCreateCheck(mutationModel: string, node: InsertQueryNode, proceed: ProceedKyselyQueryFunction) {
        const isManyToManyJoinTable = this.isManyToManyJoinTable(mutationModel);
        let needCheckPreCreate = true;

        // many-to-many join table is not a model so can't have policies on it
        if (!isManyToManyJoinTable) {
            // check constant policies
            const constCondition = this.tryGetConstantPolicy(mutationModel, 'create');
            if (constCondition === true) {
                needCheckPreCreate = false;
            } else if (constCondition === false) {
                throw createRejectedByPolicyError(mutationModel, RejectedByPolicyReason.NO_ACCESS);
            }
        }

        if (needCheckPreCreate) {
            await this.enforcePreCreatePolicy(node, mutationModel, isManyToManyJoinTable, proceed);
        }
    }

    private async preUpdateCheck(mutationModel: string, node: UpdateQueryNode, proceed: ProceedKyselyQueryFunction) {
        const fieldsToUpdate =
            node.updates
                ?.map((u) => (ColumnNode.is(u.column) ? u.column.column.name : undefined))
                .filter((f): f is string => !!f) ?? [];
        await this.checkFieldUpdatePolicies(
            mutationModel,
            fieldsToUpdate,
            () => node.where?.where ?? trueNode(this.dialect),
            proceed,
        );
    }

    /**
     * Rejects the update if any row it targets (rows matching `getTargetFilter` and the model-level update
     * policy) violates the field-level update policies of the fields to update.
     */
    private async checkFieldUpdatePolicies(
        mutationModel: string,
        fieldsToUpdate: string[],
        getTargetFilter: () => OperationNode,
        proceed: ProceedKyselyQueryFunction,
    ) {
        // check if any rows will be filtered out by field-level update policies, and reject the whole update if so
        const fieldUpdatePolicies = fieldsToUpdate.map((f) => this.buildFieldPolicyFilter(mutationModel, f, 'update'));

        // filter combining field-level update policies
        const fieldLevelFilter = conjunction(this.dialect, fieldUpdatePolicies);
        if (isTrueNode(fieldLevelFilter)) {
            return;
        }

        // model-level update policy filter
        const modelLevelFilter = this.buildPolicyFilter(mutationModel, undefined, 'update');

        // filter combining model-level update policy and the update's target rows
        const updateFilter = conjunction(this.dialect, [modelLevelFilter, getTargetFilter()]);

        // check if any rows violate field-level policies: satisfying update filter but not field-level filter:
        // `SELECT 1 FROM <table> WHERE <updateFilter> AND NOT <fieldLevelFilter>`
        const violatingRowsQuery = this.eb
            .selectFrom(mutationModel)
            .select(this.eb.lit(1).as('_'))
            .where(
                () =>
                    new ExpressionWrapper(
                        conjunction(this.dialect, [updateFilter, logicalNot(this.dialect, fieldLevelFilter)]),
                    ),
            );

        const preUpdateResult = await proceed(
            // `SELECT EXISTS(violatingRowsQuery) AS $condition`
            {
                kind: 'SelectQueryNode',
                selections: [
                    SelectionNode.create(
                        AliasNode.create(
                            this.eb.exists(violatingRowsQuery).toOperationNode(),
                            IdentifierNode.create('$condition'),
                        ),
                    ),
                ],
            } satisfies SelectQueryNode,
        );
        if (preUpdateResult.rows[0].$condition) {
            throw createRejectedByPolicyError(
                mutationModel,
                RejectedByPolicyReason.NO_ACCESS,
                'some rows cannot be updated due to field policies',
            );
        }
    }

    /**
     * Deleting rows from an implicit many-to-many join table requires both participant sides to be
     * updatable. Unlike inserts (which are explicitly rejected by {@link enforcePreCreatePolicyForManyToManyJoinTable}),
     * a delete would otherwise just be silently filtered down to zero rows and report success. See issue #2752.
     */
    private async preDeleteCheck(mutationModel: string, node: DeleteQueryNode, proceed: ProceedKyselyQueryFunction) {
        const m2m = this.resolveManyToManyJoinTable(mutationModel);
        if (!m2m) {
            return;
        }

        // the join table's fk columns are constrained by literal values for the sides that the
        // delete explicitly targets; only those sides can be checked upfront
        const sides = [
            { column: 'A', model: m2m.firstModel, field: m2m.firstField, idField: m2m.firstIdField },
            { column: 'B', model: m2m.secondModel, field: m2m.secondField, idField: m2m.secondIdField },
        ]
            .map((side) => ({ ...side, values: this.extractConstrainedValues(node.where?.where, side.column) }))
            .filter((side) => side.values !== undefined);

        if (sides.length === 0) {
            return;
        }

        // For each side, count the constrained participants that are updatable. A plain
        // `SELECT <filter> ... IN (...)` would return one row per matching participant, which
        // scalar subquery positions reject on some databases and which would only verify a single
        // participant on others. Aggregating to a single `COUNT(*)` row verifies every participant:
        // a participant is only counted if it exists and is updatable, so any missing or
        // non-updatable participant lowers the count below the number of distinct values.
        const result = await proceed({
            kind: 'SelectQueryNode',
            selections: sides.map((side, index) =>
                SelectionNode.create(
                    AliasNode.create(
                        this.eb
                            .selectFrom(side.model)
                            .where(this.eb(this.eb.ref(`${side.model}.${side.idField}`), 'in', side.values!))
                            .where(() => new ExpressionWrapper(this.buildM2mSidePolicyFilter(side.model, side.field)))
                            .select((eb) => eb.fn('COUNT', [eb.lit(1)]).as('_'))
                            .toOperationNode(),
                        IdentifierNode.create(`$condition${index}`),
                    ),
                ),
            ),
        } satisfies SelectQueryNode);

        for (const [index, side] of sides.entries()) {
            const distinctValues = new Set(side.values!).size;
            const updatableCount = Number(result.rows[0]?.[`$condition${index}`] ?? 0);
            if (updatableCount < distinctValues) {
                throw createRejectedByPolicyError(
                    side.model,
                    RejectedByPolicyReason.NO_ACCESS,
                    `many-to-many relation participant model "${side.model}" not updatable`,
                );
            }
        }
    }

    /**
     * Finds the literal values that `column` is constrained to by a top-level conjunction of the
     * given where clause, or `undefined` if there's no such constraint. Supports both `=` and `IN`
     * operators.
     *
     * E.g., given the where clause `("A" = 1 AND "B" IN (2, 3))`, extracting column "A" returns
     * `[1]`, and extracting column "B" returns `[2, 3]`.
     */
    private extractConstrainedValues(node: OperationNode | undefined, column: string): unknown[] | undefined {
        if (!node) {
            return undefined;
        }

        if (ParensNode.is(node)) {
            return this.extractConstrainedValues(node.node, column);
        }

        if (AndNode.is(node)) {
            return (
                this.extractConstrainedValues(node.left, column) ?? this.extractConstrainedValues(node.right, column)
            );
        }

        if (!BinaryOperationNode.is(node)) {
            return undefined;
        }

        if (!OperatorNode.is(node.operator)) {
            return undefined;
        }

        const { leftOperand, rightOperand } = node;
        if (!ReferenceNode.is(leftOperand) || !ColumnNode.is(leftOperand.column)) {
            return undefined;
        }
        if (leftOperand.column.column.name !== column) {
            return undefined;
        }

        if (node.operator.operator === '=') {
            if (!ValueNode.is(rightOperand) || rightOperand.value === null || rightOperand.value === undefined) {
                return undefined;
            }
            return [rightOperand.value];
        }

        if (node.operator.operator === 'in') {
            if (PrimitiveValueListNode.is(rightOperand)) {
                const values = rightOperand.values.filter((v) => v !== null && v !== undefined);
                return values.length > 0 ? values : undefined;
            }
            if (ValueListNode.is(rightOperand)) {
                const values = rightOperand.values.filter(
                    (v): v is ValueNode => ValueNode.is(v) && v.value !== null && v.value !== undefined,
                );
                return values.length > 0 ? values.map((v) => v.value) : undefined;
            }
            return undefined;
        }

        return undefined;
    }

    private async postUpdateCheck(
        model: string,
        beforeUpdateInfo: Awaited<ReturnType<typeof this.loadBeforeUpdateEntities>>,
        updateResult: QueryResult<any>,
        proceed: ProceedKyselyQueryFunction,
    ) {
        let postUpdateRows: Record<string, unknown>[];
        if (this.dialect.supportsReturning) {
            // if dialect supports returning, use returned rows directly
            postUpdateRows = updateResult.rows;
        } else {
            // otherwise, need to read back updated rows using pre-update ids

            invariant(beforeUpdateInfo, 'beforeUpdateInfo must be defined for dialects not supporting returning');

            const idConditions = this.buildIdConditions(model, beforeUpdateInfo!.rows);
            const idFields = QueryUtils.requireIdFields(this.client.$schema, model);
            const postUpdateQuery: SelectQueryNode = {
                kind: 'SelectQueryNode',
                from: FromNode.create([TableNode.create(model)]),
                where: WhereNode.create(idConditions),
                selections: idFields.map((field) => SelectionNode.create(ColumnNode.create(field))),
            };
            const postUpdateQueryResult = await proceed(postUpdateQuery);
            postUpdateRows = postUpdateQueryResult.rows;
        }

        if (beforeUpdateInfo) {
            // verify if before-update rows and post-update rows still id-match
            if (beforeUpdateInfo.rows.length !== postUpdateRows.length) {
                throw createRejectedByPolicyError(
                    model,
                    RejectedByPolicyReason.OTHER,
                    'Before-update and after-update rows do not match. If you have post-update policies on a model, updating id fields is not supported.',
                );
            }
            const idFields = QueryUtils.requireIdFields(this.client.$schema, model);
            for (const postRow of postUpdateRows) {
                const beforeRow = beforeUpdateInfo.rows.find((r) => idFields.every((f) => r[f] === postRow[f]));
                if (!beforeRow) {
                    throw createRejectedByPolicyError(
                        model,
                        RejectedByPolicyReason.OTHER,
                        'Before-update and after-update rows do not match. If you have post-update policies on a model, updating id fields is not supported.',
                    );
                }
            }
        }

        await this.checkPostUpdatePolicies(
            model,
            beforeUpdateInfo,
            postUpdateRows,
            Number(updateResult.numAffectedRows ?? 0),
            proceed,
        );
    }

    /**
     * Rejects the mutation if not all `expectedCount` updated rows, identified by the ids in `postUpdateRows`,
     * satisfy the post-update policies.
     */
    private async checkPostUpdatePolicies(
        model: string,
        beforeUpdateInfo: Awaited<ReturnType<typeof this.loadBeforeUpdateEntities>>,
        postUpdateRows: Record<string, unknown>[],
        expectedCount: number,
        proceed: ProceedKyselyQueryFunction,
    ) {
        // entities updated filter
        const idConditions = this.buildIdConditions(model, postUpdateRows);

        // post-update policy filter
        const postUpdateFilter = this.buildPolicyFilter(model, undefined, 'post-update');

        // read the post-update row with filter applied

        const eb = expressionBuilder<any, any>();

        // before update table is joined if fields from `before()` are used in post-update policies
        const needsBeforeUpdateJoin = !!beforeUpdateInfo?.fields;

        let beforeUpdateTable: SelectQueryNode | undefined = undefined;

        if (needsBeforeUpdateJoin) {
            // create a `SELECT column1 as field1, column2 as field2, ... FROM (VALUES (...))` table for before-update rows
            const fieldDefs = beforeUpdateInfo.fields!.map((name) =>
                QueryUtils.requireField(this.client.$schema, model, name),
            );
            const rows = beforeUpdateInfo.rows.map((r) => beforeUpdateInfo!.fields!.map((f) => r[f]));
            beforeUpdateTable = this.dialect.buildValuesTableSelect(fieldDefs, rows).toOperationNode();
        }

        const postUpdateQuery = eb
            .selectFrom(model)
            .select(() => [eb(eb.fn('COUNT', [eb.lit(1)]), '=', expectedCount).as('$condition')])
            .where(() => new ExpressionWrapper(conjunction(this.dialect, [idConditions, postUpdateFilter])))
            .$if(needsBeforeUpdateJoin, (qb) =>
                qb.leftJoin(
                    () => new ExpressionWrapper(beforeUpdateTable!).as('$before'),
                    (join) => {
                        const idFields = QueryUtils.requireIdFields(this.client.$schema, model);
                        return idFields.reduce((acc, f) => acc.onRef(`${model}.${f}`, '=', `$before.${f}`), join);
                    },
                ),
            );

        const postUpdateResult = await proceed(postUpdateQuery.toOperationNode());
        if (!postUpdateResult.rows[0]?.$condition) {
            throw createRejectedByPolicyError(
                model,
                RejectedByPolicyReason.NO_ACCESS,
                'some or all updated rows failed to pass post-update policy check',
            );
        }
    }

    // #endregion

    // #region Transformations

    protected override transformSelectQuery(node: SelectQueryNode) {
        if (!node.from) {
            return super.transformSelectQuery(node);
        }

        // reject non-existing tables
        this.tryRejectNonexistingTables(node.from.froms);

        let result = super.transformSelectQuery(node);

        const hasFieldLevelPolicies = node.from.froms.some((table) => {
            const extractedTable = this.extractTableName(table);
            if (extractedTable) {
                return this.hasFieldLevelPolicies(extractedTable.model, 'read');
            } else {
                return false;
            }
        });

        if (hasFieldLevelPolicies) {
            // when a select query involves field-level policies, we build a nested query selecting all fields guarded with:
            //    CASE WHEN <field policy> THEN <field> ELSE NULL END
            // model-level policies are also applied at this nested query level

            const updatedFroms: OperationNode[] = [];
            for (const table of result.from!.froms) {
                const extractedTable = this.extractTableName(table);
                if (extractedTable?.model && QueryUtils.getModel(this.client.$schema, extractedTable.model)) {
                    const { query } = this.createSelectAllFieldsWithPolicies(
                        extractedTable.model,
                        extractedTable.alias,
                        'read',
                    );
                    updatedFroms.push(query);
                } else {
                    // keep the original from
                    updatedFroms.push(table);
                }
            }
            result = { ...result, from: FromNode.create(updatedFroms) };
        } else {
            // when there's no field-level policies, we merge model-level policy filters into where clause directly
            // for generating simpler SQL

            let whereNode = result.where;
            const policyFilter = this.createPolicyFilterForFrom(result.from);
            if (policyFilter && !isTrueNode(policyFilter)) {
                whereNode = WhereNode.create(
                    whereNode?.where ? conjunction(this.dialect, [whereNode.where, policyFilter]) : policyFilter,
                );
            }
            result = { ...result, where: whereNode };
        }

        return result;
    }

    protected override transformJoin(node: JoinNode) {
        const table = this.extractTableName(node.table);
        if (!table) {
            // unable to extract table name, can be a subquery, which will be handled when nested transformation happens
            return super.transformJoin(node);
        }

        // reject non-existing model
        this.tryRejectNonexistentModel(table.model);

        if (!QueryUtils.getModel(this.client.$schema, table.model)) {
            // not a defined model, could be m2m join table, keep as is
            return super.transformJoin(node);
        }

        const result = super.transformJoin(node);

        const { hasPolicies, query: nestedQuery } = this.createSelectAllFieldsWithPolicies(
            table.model,
            table.alias,
            'read',
        );

        // join table has no policies, keep it as is
        if (!hasPolicies) {
            return result;
        }

        // otherwise replace it with the nested query guarded with policies
        return {
            ...result,
            table: nestedQuery,
        };
    }

    protected override transformInsertQuery(node: InsertQueryNode) {
        // pre-insert check is done in `handle()`

        let processedNode = node;

        let onConflict = node.onConflict;
        if (onConflict?.updates) {
            // for "on conflict do update", we need to apply policy filter to the "where" clause
            const { mutationModel, alias } = this.getMutationModel(node);
            const filter = this.buildPolicyFilter(mutationModel, alias, 'update');
            if (onConflict.updateWhere) {
                onConflict = {
                    ...onConflict,
                    updateWhere: WhereNode.create(conjunction(this.dialect, [onConflict.updateWhere.where, filter])),
                };
            } else {
                onConflict = {
                    ...onConflict,
                    updateWhere: WhereNode.create(filter),
                };
            }
            processedNode = { ...node, onConflict };
        }

        let onDuplicateKey = node.onDuplicateKey;
        if (onDuplicateKey?.updates) {
            // for "on duplicate key update", we need to wrap updates in IF(filter, newValue, oldValue)
            // so that updates only happen when the policy filter is satisfied
            const { mutationModel } = this.getMutationModel(node);

            // Build the filter without alias, but will still contain model name as table reference
            const filterWithTableRef = this.buildPolicyFilter(mutationModel, undefined, 'update');

            // Strip table references from the filter since ON DUPLICATE KEY UPDATE doesn't support them
            const filter = this.stripTableReferences(filterWithTableRef, mutationModel);

            // transform each update to: IF(filter, newValue, oldValue)
            const wrappedUpdates = onDuplicateKey.updates.map((update) => {
                // For each column update, wrap it with IF condition
                // IF(filter, newValue, columnName) - columnName references the existing row value
                const columnName = ColumnNode.is(update.column) ? update.column.column.name : undefined;
                if (!columnName) {
                    // keep original update if we can't extract column name
                    return update;
                }

                // Create the wrapped value: IF(filter, newValue, columnName)
                // In MySQL's ON DUPLICATE KEY UPDATE context:
                // - VALUES(col) = the value from the INSERT statement
                // - col = the existing row value before update
                const wrappedValue =
                    sql`IF(${new ExpressionWrapper(filter)}, ${new ExpressionWrapper(update.value)}, ${sql.ref(columnName)})`.toOperationNode();

                return {
                    ...update,
                    value: wrappedValue,
                };
            });

            onDuplicateKey = {
                ...onDuplicateKey,
                updates: wrappedUpdates,
            };
            processedNode = { ...processedNode, onDuplicateKey };
        }

        const result = super.transformInsertQuery(processedNode);

        // if any field is to be returned, we select ID fields here which will be used
        // for reading back post-insert
        let returning = result.returning;
        if (returning) {
            const { mutationModel } = this.getMutationModel(node);
            const idFields = QueryUtils.requireIdFields(this.client.$schema, mutationModel);
            returning = ReturningNode.create(idFields.map((f) => SelectionNode.create(ColumnNode.create(f))));
        }

        return {
            ...result,
            returning,
        };
    }

    protected override transformUpdateQuery(node: UpdateQueryNode) {
        const result = super.transformUpdateQuery(node);
        const { mutationModel, alias } = this.getMutationModel(node);
        let filter = this.buildPolicyFilter(mutationModel, alias, 'update');

        if (node.from) {
            // reject non-existing tables
            this.tryRejectNonexistingTables(node.from.froms);

            // for update with from (join), we need to merge join tables' policy filters to the "where" clause
            const joinFilter = this.createPolicyFilterForFrom(node.from);
            if (joinFilter) {
                filter = conjunction(this.dialect, [filter, joinFilter]);
            }
        }

        let returning = result.returning;

        // regarding returning:
        // 1. if fields are to be returned, we only select id fields here which will be used for reading back
        //    post-update
        // 2. if there are post-update policies, we need to make sure id fields are selected for joining with
        //    before-update rows

        if (this.dialect.supportsReturning && (returning || this.hasPostUpdatePolicies(mutationModel))) {
            const idFields = QueryUtils.requireIdFields(this.client.$schema, mutationModel);
            returning = ReturningNode.create(idFields.map((f) => SelectionNode.create(ColumnNode.create(f))));
        }

        return {
            ...result,
            where: WhereNode.create(result.where ? conjunction(this.dialect, [result.where.where, filter]) : filter),
            returning,
        };
    }

    protected override transformDeleteQuery(node: DeleteQueryNode) {
        const result = super.transformDeleteQuery(node);
        const { mutationModel, alias } = this.getMutationModel(node);
        let filter = this.buildPolicyFilter(mutationModel, alias, 'delete');

        if (node.using) {
            // reject non-existing tables
            this.tryRejectNonexistingTables(node.using.tables);

            // for delete with using (join), we need to merge join tables' policy filters to the "where" clause
            const joinFilter = this.createPolicyFilterForTables(node.using.tables);
            if (joinFilter) {
                filter = conjunction(this.dialect, [filter, joinFilter]);
            }
        }

        return {
            ...result,
            where: WhereNode.create(result.where ? conjunction(this.dialect, [result.where.where, filter]) : filter),
        };
    }

    // #endregion

    // #region post-update

    private async loadBeforeUpdateEntities(
        model: string,
        where: WhereNode | undefined,
        proceed: ProceedKyselyQueryFunction,
        forceLoad: boolean = false,
    ) {
        const beforeUpdateAccessFields = this.getFieldsAccessForBeforeUpdatePolicies(model);
        if (!forceLoad && (!beforeUpdateAccessFields || beforeUpdateAccessFields.length === 0)) {
            return undefined;
        }

        // combine update's where with policy filter
        const policyFilter = this.buildPolicyFilter(model, model, 'update');
        const combinedFilter = where ? conjunction(this.dialect, [where.where, policyFilter]) : policyFilter;
        const selections = beforeUpdateAccessFields ?? QueryUtils.requireIdFields(this.client.$schema, model);

        // Always qualify each column with its owning table. For delegate sub-models,
        // fields inherited from the base live in the base table and must be joined in.
        const baseModelsToJoin = new Set<string>();
        const selectionNodes = selections.map((f) => {
            const fieldDef = QueryUtils.getField(this.client.$schema, model, f);
            const owningTable = fieldDef?.originModel ?? model;
            if (fieldDef?.originModel) {
                baseModelsToJoin.add(fieldDef.originModel);
            }
            if (fieldDef?.computed) {
                // parameterized computed fields can't be evaluated without query-time args
                rejectParameterizedComputedField(fieldDef, model);
                // computed fields aren't physical columns, inline the computed expression
                return SelectionNode.create(
                    AliasNode.create(
                        this.dialect.fieldRef(owningTable, f, owningTable).toOperationNode(),
                        IdentifierNode.create(f),
                    ),
                );
            }
            return SelectionNode.create(ReferenceNode.create(ColumnNode.create(f), TableNode.create(owningTable)));
        });

        const idFields = QueryUtils.requireIdFields(this.client.$schema, model);
        const joins: JoinNode[] = Array.from(baseModelsToJoin).map((baseModel) =>
            JoinNode.createWithOn(
                'LeftJoin',
                TableNode.create(baseModel),
                conjunction(
                    this.dialect,
                    idFields.map((idField) =>
                        BinaryOperationNode.create(
                            ReferenceNode.create(ColumnNode.create(idField), TableNode.create(model)),
                            OperatorNode.create('='),
                            ReferenceNode.create(ColumnNode.create(idField), TableNode.create(baseModel)),
                        ),
                    ),
                ),
            ),
        );

        const query: SelectQueryNode = {
            kind: 'SelectQueryNode',
            from: FromNode.create([TableNode.create(model)]),
            joins: joins.length > 0 ? joins : undefined,
            where: WhereNode.create(combinedFilter),
            selections: selectionNodes,
        };
        const result = await proceed(query);
        return { fields: beforeUpdateAccessFields, rows: result.rows };
    }

    private getFieldsAccessForBeforeUpdatePolicies(model: string) {
        const policies = this.getModelPolicies(model, 'post-update');
        if (policies.length === 0) {
            return undefined;
        }

        const fields = new Set<string>();
        // parameterized computed fields can't be evaluated without query-time args
        const allFields = QueryUtils.getModelFields(this.client.$schema, model, {
            inherited: true,
            computed: true,
        }).filter((f) => !(f.computed && f.params));
        const fieldCollector = new (class extends SchemaUtils.ExpressionVisitor {
            protected override visitMember(e: MemberExpression): void {
                if (isBeforeInvocation(e.receiver)) {
                    invariant(e.members.length === 1, 'before() can only be followed by a scalar field access');
                    fields.add(e.members[0]!);
                }
                super.visitMember(e);
            }

            protected override visitCall(e: CallExpression): void {
                if (e.args?.some((arg) => isBeforeInvocation(arg))) {
                    // `before()` is passed to a custom function as a whole. We can't know which
                    // fields the implementation reads, so load all of them.
                    allFields.forEach((f) => fields.add(f.name));
                }
                super.visitCall(e);
            }
        })();

        for (const policy of policies) {
            fieldCollector.visit(policy.condition);
        }

        if (fields.size === 0) {
            return undefined;
        }

        // make sure id fields are included
        QueryUtils.requireIdFields(this.client.$schema, model).forEach((f) => fields.add(f));

        return Array.from(fields).sort();
    }

    private hasPostUpdatePolicies(model: string) {
        const policies = this.getModelPolicies(model, 'post-update');
        return policies.length > 0;
    }

    // #endregion

    // #region field-level policies

    private createSelectAllFieldsWithPolicies(
        model: string,
        alias: string | undefined,
        operation: FieldLevelPolicyOperations,
    ) {
        let hasPolicies = false;
        const modelDef = QueryUtils.requireModel(this.client.$schema, model);

        let selections: SelectionNode[] = [];
        for (const fieldDef of Object.values(modelDef.fields).filter(
            // exclude relation/computed/inherited fields
            (f) => !f.relation && !f.computed && !f.originModel,
        )) {
            const { hasPolicies: fieldHasPolicies, selection } = this.createFieldSelectionWithPolicy(
                model,
                fieldDef.name,
                operation,
            );
            hasPolicies = hasPolicies || fieldHasPolicies;
            selections.push(selection);
        }

        if (!hasPolicies) {
            // if there're no field-level policies, simplify to select all
            selections = [SelectionNode.create(SelectAllNode.create())];
        }

        const modelPolicyFilter = this.buildPolicyFilter(model, model, operation);
        if (!isTrueNode(modelPolicyFilter)) {
            hasPolicies = true;
        }

        const nestedQuery: SelectQueryNode = {
            kind: 'SelectQueryNode',
            from: FromNode.create([TableNode.create(model)]),
            where: isTrueNode(modelPolicyFilter) ? undefined : WhereNode.create(modelPolicyFilter),
            selections,
        };

        return {
            hasPolicies,
            query: AliasNode.create(ParensNode.create(nestedQuery), IdentifierNode.create(alias ?? model)),
        };
    }

    private createFieldSelectionWithPolicy(model: string, field: string, operation: FieldLevelPolicyOperations) {
        const filter = this.buildFieldPolicyFilter(model, field, operation);
        if (isTrueNode(filter)) {
            return { hasPolicies: false, selection: SelectionNode.create(ColumnNode.create(field)) };
        }
        const eb = expressionBuilder<any, any>();
        // CASE WHEN <filter> THEN <field> ELSE NULL END
        const selection = eb
            .case()
            .when(new ExpressionWrapper(filter))
            .then(eb.ref(field))
            .else(null)
            .end()
            .as(field)
            .toOperationNode();
        return { hasPolicies: true, selection: SelectionNode.create(selection) };
    }

    private hasFieldLevelPolicies(model: string, operation: FieldLevelPolicyOperations) {
        const modelDef = QueryUtils.getModel(this.client.$schema, model);
        if (!modelDef) {
            return false;
        }
        return Object.keys(modelDef.fields).some((field) => this.getFieldPolicies(model, field, operation).length > 0);
    }

    private buildFieldPolicyFilter(model: string, field: string, operation: FieldLevelPolicyOperations) {
        const policies = this.getFieldPolicies(model, field, operation);

        const allows = policies
            .filter((policy) => policy.kind === 'allow')
            .map((policy) => this.compilePolicyCondition(model, model, operation, policy));

        const denies = policies
            .filter((policy) => policy.kind === 'deny')
            .map((policy) => this.compilePolicyCondition(model, model, operation, policy));

        // 'post-update' is by default allowed, other operations are by default denied
        let combinedPolicy: OperationNode;

        if (allows.length === 0) {
            // field access is allowed by default
            combinedPolicy = trueNode(this.dialect);
        } else {
            // or(...allows)
            combinedPolicy = disjunction(this.dialect, allows);
        }

        // and(...!denies)
        if (denies.length !== 0) {
            const combinedDenies = conjunction(
                this.dialect,
                denies.map((d) => buildIsFalse(d, this.dialect)),
            );
            // or(...allows) && and(...!denies)
            combinedPolicy = conjunction(this.dialect, [combinedPolicy, combinedDenies]);
        }

        return combinedPolicy;
    }

    /**
     * Builds the update policy filter for one side of an implicit many-to-many relation.
     *
     * If the relation field declares field-level `update` policies, they take precedence over
     * the model-level policy for this side; otherwise the model-level `update` policy applies
     * (preserving the pre-existing behavior).
     */
    private buildM2mSidePolicyFilter(model: string, field: string): OperationNode {
        const fieldPolicies = this.getFieldPolicies(model, field, 'update');
        if (fieldPolicies.length > 0) {
            return this.buildFieldPolicyFilter(model, field, 'update');
        }
        return this.buildPolicyFilter(model, undefined, 'update');
    }

    // #endregion

    // #region helpers

    private onlyReturningId(node: MutationQueryNode) {
        if (!node.returning) {
            return true;
        }
        const { mutationModel } = this.getMutationModel(node);
        const idFields = QueryUtils.requireIdFields(this.client.$schema, mutationModel);

        if (node.returning.selections.some((s) => SelectAllNode.is(s.selection))) {
            const modelDef = QueryUtils.requireModel(this.client.$schema, mutationModel);
            if (Object.keys(modelDef.fields).some((f) => !idFields.includes(f))) {
                // there are fields other than ID fields
                return false;
            } else {
                // select all but model only has ID fields
                return true;
            }
        }

        // analyze selected columns
        const collector = new ColumnCollector();
        const selectedColumns = collector.collect(node.returning);
        return selectedColumns.every((c) => idFields.includes(c));
    }

    private async enforcePreCreatePolicy(
        node: InsertQueryNode,
        mutationModel: string,
        isManyToManyJoinTable: boolean,
        proceed: ProceedKyselyQueryFunction,
    ) {
        const fields = node.columns?.map((c) => c.column.name) ?? [];
        const valueRows = node.values ? this.unwrapCreateValueRows(node.values, fields) : [[]];

        if (isManyToManyJoinTable) {
            for (const values of valueRows) {
                await this.enforcePreCreatePolicyForManyToManyJoinTable(
                    mutationModel,
                    fields,
                    values.map((v) => v.node),
                    proceed,
                );
            }
            return;
        }

        // the filter is evaluated against the input rows (see `enforcePreCreatePolicyForRows`)
        const filter = this.buildPolicyFilter(mutationModel, undefined, 'create', { createInput: true });
        if (isTrueNode(filter)) {
            return;
        }
        if (isFalseNode(filter) && valueRows.length > 0) {
            // no row can satisfy a filter that folds to `false`, so there's nothing to ask the database
            throw createRejectedByPolicyError(mutationModel, RejectedByPolicyReason.NO_ACCESS);
        }

        await this.enforcePreCreatePolicyForRows(
            mutationModel,
            fields,
            valueRows.map((values) => values.map((v) => v.node)),
            filter,
            proceed,
        );
    }

    private async enforcePreCreatePolicyForManyToManyJoinTable(
        tableName: string,
        fields: string[],
        values: OperationNode[],
        proceed: ProceedKyselyQueryFunction,
    ) {
        const m2m = this.resolveManyToManyJoinTable(tableName);
        invariant(m2m);

        // m2m create requires both sides to be updatable
        invariant(fields.includes('A') && fields.includes('B'), 'many-to-many join table must have A and B fk fields');

        const aIndex = fields.indexOf('A');
        const aNode = values[aIndex]!;
        const bIndex = fields.indexOf('B');
        const bNode = values[bIndex]!;
        invariant(ValueNode.is(aNode) && ValueNode.is(bNode), 'A and B values must be ValueNode');

        const aValue = aNode.value;
        const bValue = bNode.value;
        invariant(aValue !== null && aValue !== undefined, 'A value cannot be null or undefined');
        invariant(bValue !== null && bValue !== undefined, 'B value cannot be null or undefined');

        const eb = expressionBuilder<any, any>();

        const filterA = this.buildM2mSidePolicyFilter(m2m.firstModel, m2m.firstField);
        const queryA = eb
            .selectFrom(m2m.firstModel)
            .where(eb(eb.ref(`${m2m.firstModel}.${m2m.firstIdField}`), '=', aValue))
            .select(() => new ExpressionWrapper(filterA).as('_'));

        const filterB = this.buildM2mSidePolicyFilter(m2m.secondModel, m2m.secondField);
        const queryB = eb
            .selectFrom(m2m.secondModel)
            .where(eb(eb.ref(`${m2m.secondModel}.${m2m.secondIdField}`), '=', bValue))
            .select(() => new ExpressionWrapper(filterB).as('_'));

        // select both conditions in one query
        const queryNode: SelectQueryNode = {
            kind: 'SelectQueryNode',
            selections: [
                SelectionNode.create(AliasNode.create(queryA.toOperationNode(), IdentifierNode.create('$conditionA'))),
                SelectionNode.create(AliasNode.create(queryB.toOperationNode(), IdentifierNode.create('$conditionB'))),
            ],
        };

        const result = await proceed(queryNode);
        if (!result.rows[0]?.$conditionA) {
            throw createRejectedByPolicyError(
                m2m.firstModel,
                RejectedByPolicyReason.NO_ACCESS,
                `many-to-many relation participant model "${m2m.firstModel}" not updatable`,
            );
        }
        if (!result.rows[0]?.$conditionB) {
            throw createRejectedByPolicyError(
                m2m.secondModel,
                RejectedByPolicyReason.NO_ACCESS,
                `many-to-many relation participant model "${m2m.secondModel}" not updatable`,
            );
        }
    }

    private async enforcePreCreatePolicyForRows(
        model: string,
        fields: string[],
        rows: OperationNode[][],
        filter: OperationNode,
        proceed: ProceedKyselyQueryFunction,
    ) {
        const allFields = QueryUtils.getModelFields(this.client.$schema, model, { inherited: true });
        const fieldIndices = allFields.map((def) => fields.indexOf(def.name));

        // NULL literals rather than parameters: the check has to fit the INSERT's parameter limit
        const allRows = rows.map((values) =>
            fieldIndices.map((index) => (index >= 0 ? new ExpressionWrapper(values[index]!) : this.eb.lit(null))),
        );

        // create a `SELECT column1 as field1, column2 as field2, ... FROM (VALUES (...), ...)` table for policy evaluation
        const valuesTable = this.dialect.buildValuesTableSelect(allFields, allRows);

        // Every row must satisfy the filter. Counting the rows that do (rather than looking for one
        // that doesn't) also rejects rows whose filter evaluates to NULL.
        // `SELECT COUNT(1) = <row count> AS $condition FROM (VALUES ...) AS t(column1, column2, ...) WHERE <filter>`
        const preCreateQuery = this.eb
            .selectFrom(valuesTable.as(model))
            .select(this.eb(this.eb.fn('COUNT', [this.eb.lit(1)]), '=', this.eb.lit(rows.length)).as('$condition'))
            .where(() => new ExpressionWrapper(filter));

        const result = await proceed(preCreateQuery.toOperationNode());
        if (!result.rows[0]?.$condition) {
            throw createRejectedByPolicyError(model, RejectedByPolicyReason.NO_ACCESS);
        }
    }

    private unwrapCreateValueRows(node: OperationNode, fields: string[]) {
        // Whether row items are operation nodes is determined by the row node's kind:
        // `ValueListNode` items are always nodes, `PrimitiveValueListNode` items are always
        // raw values. Never inspect an item's shape, because user data (e.g., Json values)
        // may legitimately carry a `kind` key.
        if (ValuesNode.is(node)) {
            return node.values.map((v) => this.unwrapCreateValueRow(v.values, fields, ValueListNode.is(v)));
        } else if (PrimitiveValueListNode.is(node)) {
            return [this.unwrapCreateValueRow(node.values, fields, false)];
        } else {
            invariant(false, `Unexpected node kind: ${node.kind} for unwrapping create values`);
        }
    }

    private unwrapCreateValueRow(data: readonly unknown[], fields: string[], itemsAreNodes: boolean) {
        invariant(data.length === fields.length, 'data length must match fields length');
        const result: { node: OperationNode; raw: unknown }[] = [];
        for (let i = 0; i < data.length; i++) {
            const item = data[i]!;
            if (itemsAreNodes) {
                const itemNode = item as OperationNode;
                if (DefaultInsertValueNode.is(itemNode)) {
                    // inlined like the DEFAULT keyword it replaces, so it binds no parameter
                    result.push({ node: ValueNode.createImmediate(null), raw: null });
                    continue;
                }
                // Node items were built by the ORM from already-transformed input, so they're used
                // as is: transforming them again would double-encode values (e.g. Json strings).
                // Some dialects wrap the value in a cast, e.g. MySQL's `CAST(? AS JSON)` for Json
                // fields, or `CAST('null' AS JSON)` for `JsonNull`. Only constants are accepted: the
                // check and the insert evaluate the item separately, so a non-constant expression
                // (e.g. `CAST(random() AS INTEGER)`) could pass the check with one value and be
                // inserted with another.
                if (!isConstantInsertValue(itemNode)) {
                    throw createUnsupportedError(
                        `Non-constant value for field "${fields[i]}" is not supported when the inserted row must be checked against create policies`,
                    );
                }
                const valueNode = CastNode.is(itemNode) ? itemNode.expression : itemNode;
                result.push({ node: itemNode, raw: ValueNode.is(valueNode) ? valueNode.value : undefined });
            } else {
                // raw items are the same values the insert will bind, so they're used as is: the
                // policy check must see exactly what gets inserted (transforming them again would
                // double-encode values, e.g. Json strings)
                result.push({ node: ValueNode.create(item), raw: item });
            }
        }
        return result;
    }

    private tryGetConstantPolicy(model: string, operation: PolicyOperation) {
        const policies = this.getModelPolicies(model, operation);
        if (!policies.some((p) => p.kind === 'allow')) {
            // no allow -> unconditional deny
            return false;
        } else if (
            // unconditional deny
            policies.some((p) => p.kind === 'deny' && this.isTrueExpr(p.condition))
        ) {
            return false;
        } else if (
            // unconditional allow
            !policies.some((p) => p.kind === 'deny') &&
            policies.some((p) => p.kind === 'allow' && this.isTrueExpr(p.condition))
        ) {
            return true;
        } else {
            return undefined;
        }
    }

    private isTrueExpr(expr: Expression) {
        return ExpressionUtils.isLiteral(expr) && expr.value === true;
    }

    private async processReadBack(node: CrudQueryNode, result: QueryResult<any>, proceed: ProceedKyselyQueryFunction) {
        if (result.rows.length === 0) {
            return result;
        }

        if (!this.isMutationQueryNode(node) || !node.returning) {
            return result;
        }

        // do a select (with policy) in place of returning
        const { mutationModel } = this.getMutationModel(node);
        const idConditions = this.buildIdConditions(mutationModel, result.rows);
        const policyFilter = this.buildPolicyFilter(mutationModel, undefined, 'read');

        const select: SelectQueryNode = {
            kind: 'SelectQueryNode',
            from: FromNode.create([TableNode.create(mutationModel)]),
            where: WhereNode.create(conjunction(this.dialect, [idConditions, policyFilter])),
            selections: node.returning.selections,
        };
        const selectResult = await proceed(select);
        return selectResult;
    }

    private buildIdConditions(table: string, rows: any[]): OperationNode {
        const idFields = QueryUtils.requireIdFields(this.client.$schema, table);
        return disjunction(
            this.dialect,
            rows.map((row) =>
                conjunction(
                    this.dialect,
                    idFields.map((field) =>
                        BinaryOperationNode.create(
                            ReferenceNode.create(ColumnNode.create(field), TableNode.create(table)),
                            OperatorNode.create('='),
                            ValueNode.create(row[field]),
                        ),
                    ),
                ),
            ),
        );
    }

    private getMutationModel(node: InsertQueryNode | UpdateQueryNode | DeleteQueryNode) {
        const r = match(node)
            .when(InsertQueryNode.is, (node) => ({
                mutationModel: getTableName(node.into)!,
                alias: undefined,
            }))
            .when(UpdateQueryNode.is, (node) => {
                if (!node.table) {
                    invariant(false, 'Update query must have a table');
                }
                const r = this.extractTableName(node.table);
                return r ? { mutationModel: r.model, alias: r.alias } : undefined;
            })
            .when(DeleteQueryNode.is, (node) => {
                if (node.from.froms.length !== 1) {
                    throw createUnsupportedError('Only one from table is supported for delete');
                }
                const r = this.extractTableName(node.from.froms[0]!);
                return r ? { mutationModel: r.model, alias: r.alias } : undefined;
            })
            .exhaustive();
        if (!r) {
            invariant(false, `Unable to get table name for query node: ${node}`);
        }
        return r;
    }

    private isCrudQueryNode(node: RootOperationNode): node is CrudQueryNode {
        return (
            SelectQueryNode.is(node) || InsertQueryNode.is(node) || UpdateQueryNode.is(node) || DeleteQueryNode.is(node)
        );
    }

    private isMutationQueryNode(node: RootOperationNode): node is MutationQueryNode {
        return InsertQueryNode.is(node) || UpdateQueryNode.is(node) || DeleteQueryNode.is(node);
    }

    /**
     * Builds the filter for the model's policies for the operation. With `createInput`, the model's
     * fields are read from the input rows of a create (see `enforcePreCreatePolicyForRows`) rather than
     * from stored rows.
     */
    buildPolicyFilter(
        model: string,
        alias: string | undefined,
        operation: CRUD_EXT,
        { createInput = false }: { createInput?: boolean } = {},
    ): OperationNode {
        // first check if it's a many-to-many join table, and if so, handle specially
        const m2mFilter = this.getModelPolicyFilterForManyToManyJoinTable(model, alias, operation);
        if (m2mFilter) {
            return m2mFilter;
        }

        const policies = this.getModelPolicies(model, operation);

        const allows = policies
            .filter((policy) => policy.kind === 'allow')
            .map((policy) => this.compilePolicyCondition(model, alias, operation, policy, createInput));

        const denies = policies
            .filter((policy) => policy.kind === 'deny')
            .map((policy) => this.compilePolicyCondition(model, alias, operation, policy, createInput));

        // 'post-update' is by default allowed, other operations are by default denied
        let combinedPolicy: OperationNode;

        if (allows.length === 0) {
            // no allow rules
            if (operation === 'post-update') {
                // post-update is allowed if no allow rules are defined
                combinedPolicy = trueNode(this.dialect);
            } else {
                // other operations are denied by default
                combinedPolicy = falseNode(this.dialect);
            }
        } else {
            // or(...allows)
            combinedPolicy = disjunction(this.dialect, allows);
        }

        // and(...!denies)
        if (denies.length !== 0) {
            const combinedDenies = conjunction(
                this.dialect,
                denies.map((d) => buildIsFalse(d, this.dialect)),
            );
            // or(...allows) && and(...!denies)
            combinedPolicy = conjunction(this.dialect, [combinedPolicy, combinedDenies]);
        }

        return combinedPolicy;
    }

    private extractTableName(node: OperationNode): { model: string; alias?: string } | undefined {
        if (TableNode.is(node)) {
            return { model: node.table.identifier.name };
        }
        if (AliasNode.is(node)) {
            const inner = this.extractTableName(node.node);
            if (!inner) {
                return undefined;
            }
            return {
                model: inner.model,
                alias: IdentifierNode.is(node.alias) ? node.alias.name : undefined,
            };
        } else {
            // this can happen for subqueries, which will be handled when nested
            // transformation happens
            return undefined;
        }
    }

    private createPolicyFilterForFrom(node: FromNode | undefined) {
        if (!node) {
            return undefined;
        }
        return this.createPolicyFilterForTables(node.froms);
    }

    private createPolicyFilterForTables(tables: readonly OperationNode[]) {
        return tables.reduce<OperationNode | undefined>((acc, table) => {
            const extractResult = this.extractTableName(table);
            if (extractResult) {
                const { model, alias } = extractResult;
                const filter = this.buildPolicyFilter(model, alias, 'read');
                return acc ? conjunction(this.dialect, [acc, filter]) : filter;
            }
            return acc;
        }, undefined);
    }

    private compilePolicyCondition(
        model: string,
        alias: string | undefined,
        operation: CRUD_EXT,
        policy: Policy,
        createInput = false,
    ) {
        return new ExpressionTransformer(this.client).transform(policy.condition, {
            modelOrType: model,
            thisType: model, // type name for `this`, never changed during the entire transformation
            thisAlias: alias, // alias for `this`, never changed during the entire transformation
            thisIsCreateInput: createInput,
            alias,
            operation,
        });
    }

    private getModelPolicies(model: string, operation: PolicyOperation) {
        const modelDef = QueryUtils.requireModel(this.client.$schema, model);
        const result: Policy[] = [];

        const extractOperations = (expr: Expression) => {
            invariant(ExpressionUtils.isLiteral(expr), 'expecting a literal');
            invariant(typeof expr.value === 'string', 'expecting a string literal');
            return expr.value
                .split(',')
                .filter((v) => !!v)
                .map((v) => v.trim()) as PolicyOperation[];
        };

        if (modelDef.attributes) {
            result.push(
                ...modelDef.attributes
                    .filter((attr) => attr.name === '@@allow' || attr.name === '@@deny')
                    .map(
                        (attr) =>
                            ({
                                kind: attr.name === '@@allow' ? 'allow' : 'deny',
                                operations: extractOperations(attr.args![0]!.value),
                                condition: attr.args![1]!.value,
                            }) as const,
                    )
                    .filter(
                        (policy) =>
                            (operation !== 'post-update' && policy.operations.includes('all')) ||
                            policy.operations.includes(operation),
                    ),
            );
        }
        return result;
    }

    private getFieldPolicies(model: string, field: string, operation: FieldLevelPolicyOperations) {
        const fieldDef = QueryUtils.requireField(this.client.$schema, model, field);
        const result: Policy[] = [];

        const extractOperations = (expr: Expression) => {
            invariant(ExpressionUtils.isLiteral(expr), 'expecting a literal');
            invariant(typeof expr.value === 'string', 'expecting a string literal');
            return expr.value
                .split(',')
                .filter((v) => !!v)
                .map((v) => v.trim()) as PolicyOperation[];
        };

        if (fieldDef.attributes) {
            result.push(
                ...fieldDef.attributes
                    .filter((attr) => attr.name === '@allow' || attr.name === '@deny')
                    .map(
                        (attr) =>
                            ({
                                kind: attr.name === '@allow' ? 'allow' : 'deny',
                                operations: extractOperations(attr.args![0]!.value),
                                condition: attr.args![1]!.value,
                            }) as const,
                    )
                    .filter((policy) => policy.operations.includes('all') || policy.operations.includes(operation)),
            );
        }
        return result;
    }

    private resolveManyToManyJoinTable(tableName: string) {
        // O(1) lookup backed by a per-schema index (built once); previously this scanned
        // the entire schema on every call for every table. See issue #2715.
        const endpoints = QueryUtils.getManyToManyJoinTable(this.client.$schema, tableName);
        if (!endpoints) {
            return undefined;
        }

        const sortedRecord = [
            {
                model: endpoints.model,
                field: endpoints.field,
            },
            {
                model: endpoints.otherModel,
                field: endpoints.otherField,
            },
        ].sort(this.manyToManySorter);

        const firstIdFields = QueryUtils.requireIdFields(this.client.$schema, sortedRecord[0]!.model);
        const secondIdFields = QueryUtils.requireIdFields(this.client.$schema, sortedRecord[1]!.model);
        invariant(
            firstIdFields.length === 1 && secondIdFields.length === 1,
            'only single-field id is supported for implicit many-to-many join table',
        );

        return {
            firstModel: sortedRecord[0]!.model,
            firstField: sortedRecord[0]!.field,
            firstIdField: firstIdFields[0]!,
            secondModel: sortedRecord[1]!.model,
            secondField: sortedRecord[1]!.field,
            secondIdField: secondIdFields[0]!,
        };
    }

    private manyToManySorter(a: { model: string; field: string }, b: { model: string; field: string }): number {
        // the implicit m2m join table's "A", "B" fk fields' order is determined
        // by model name's sort order, and when identical (for self-relations),
        // field name's sort order
        return a.model !== b.model ? a.model.localeCompare(b.model) : a.field.localeCompare(b.field);
    }

    private isManyToManyJoinTable(tableName: string) {
        return !!this.resolveManyToManyJoinTable(tableName);
    }

    private getModelPolicyFilterForManyToManyJoinTable(
        tableName: string,
        alias: string | undefined,
        operation: PolicyOperation,
    ): OperationNode | undefined {
        const m2m = this.resolveManyToManyJoinTable(tableName);
        if (!m2m) {
            return undefined;
        }

        // join table's permission:
        //   - read: requires both sides to be readable
        //   - mutation: requires both sides to be updatable, honoring field-level update policies
        //     on the relation fields when declared (see buildM2mSidePolicyFilter)

        const isRead = operation === 'read';
        const joinTable = alias ?? tableName;

        const aQuery = this.eb
            .selectFrom(m2m.firstModel)
            .whereRef(`${m2m.firstModel}.${m2m.firstIdField}`, '=', `${joinTable}.A`)
            .select(() =>
                new ExpressionWrapper(
                    isRead
                        ? this.buildPolicyFilter(m2m.firstModel, undefined, 'read')
                        : this.buildM2mSidePolicyFilter(m2m.firstModel, m2m.firstField),
                ).as('$conditionA'),
            );

        const bQuery = this.eb
            .selectFrom(m2m.secondModel)
            .whereRef(`${m2m.secondModel}.${m2m.secondIdField}`, '=', `${joinTable}.B`)
            .select(() =>
                new ExpressionWrapper(
                    isRead
                        ? this.buildPolicyFilter(m2m.secondModel, undefined, 'read')
                        : this.buildM2mSidePolicyFilter(m2m.secondModel, m2m.secondField),
                ).as('$conditionB'),
            );

        return this.eb.and([aQuery, bQuery]).toOperationNode();
    }

    private tryRejectNonexistentModel(model: string) {
        if (!QueryUtils.hasModel(this.client.$schema, model) && !this.isManyToManyJoinTable(model)) {
            throw createRejectedByPolicyError(model, RejectedByPolicyReason.NO_ACCESS);
        }
    }

    private tryRejectNonexistingTables(tables: readonly OperationNode[]) {
        for (const table of tables) {
            const extractResult = this.extractTableName(table);
            if (extractResult) {
                this.tryRejectNonexistentModel(extractResult.model);
            }
        }
    }

    // correction to kysely mutation result may be needed because we might have added
    // returning clause to the query and caused changes to the result shape
    private postProcessMutationResult(result: QueryResult<any>, node: MutationQueryNode) {
        if (node.returning) {
            return result;
        } else {
            return {
                ...result,
                rows: [],
                numAffectedRows: result.numAffectedRows ?? BigInt(result.rows.length),
            };
        }
    }

    // strips table references from an OperationNode
    private stripTableReferences(node: OperationNode, modelName: string): OperationNode {
        return new TableReferenceStripper().strip(node, modelName);
    }
}

class TableReferenceStripper extends OperationNodeTransformer {
    private tableName: string = '';

    strip(node: OperationNode, tableName: string) {
        this.tableName = tableName;
        return this.transformNode(node);
    }

    protected override transformReference(node: ReferenceNode) {
        if (ColumnNode.is(node.column) && node.table?.table.identifier.name === this.tableName) {
            // strip the table part
            return ReferenceNode.create(this.transformNode(node.column));
        }
        return super.transformReference(node);
    }

    // #endregion
}

/**
 * Whether an insert value node is a constant: a value, a literal (`sql.lit(...)`, which Kysely builds
 * as a raw node with no SQL text around its child), or a cast of one to a plain data type.
 */
function isConstantInsertValue(node: OperationNode): boolean {
    if (ValueNode.is(node)) {
        return true;
    }
    if (CastNode.is(node)) {
        // the data type can be raw SQL (`sql.raw(...)`), which could hide a non-constant expression
        return DataTypeNode.is(node.dataType) && isConstantInsertValue(node.expression);
    }
    if (RawNode.is(node)) {
        return node.sqlFragments.every((f) => f === '') && node.parameters.every(isConstantInsertValue);
    }
    return false;
}
