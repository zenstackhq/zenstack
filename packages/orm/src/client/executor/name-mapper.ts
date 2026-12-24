import { invariant } from '@zenstackhq/common-helpers';
import type { EnumField, FieldDef, ModelDef, SchemaDef } from '@zenstackhq/schema';
import {
    AliasNode,
    BinaryOperationNode,
    CastNode,
    CaseWhenBuilder,
    ColumnNode,
    ColumnUpdateNode,
    DeleteQueryNode,
    expressionBuilder,
    ExpressionWrapper,
    FromNode,
    FunctionNode,
    IdentifierNode,
    InsertQueryNode,
    type OperationNode,
    OperationNodeTransformer,
    OperatorNode,
    type OrderByItemNode,
    ParensNode,
    PrimitiveValueListNode,
    type QueryId,
    RawNode,
    ReferenceNode,
    ReturningNode,
    SelectAllNode,
    SelectionNode,
    SelectQueryNode,
    type SimpleReferenceExpressionNode,
    TableNode,
    UpdateQueryNode,
    ValueListNode,
    ValueNode,
    ValuesNode,
    sql,
} from 'kysely';
import type { ClientContract } from '../contract';
import { getCrudDialect } from '../crud/dialects';
import type { BaseCrudDialect } from '../crud/dialects/base-dialect';
import {
    extractFieldName,
    extractModelName,
    getEnum,
    getEnumValueMappings,
    getField,
    getManyToManyRelation,
    getModel,
    getModelFields,
    isEnum,
    isEnumMemberName,
    stripAlias,
    unwrapEnumConversion,
    type EnumConversion,
} from '../query-utils';

type Scope = {
    model?: string;
    alias?: OperationNode;
    namesMapped?: boolean; // true means fields referring to this scope have their names already mapped
    columns?: string[]; // for a subquery, the names of the columns it selects that could be determined
};

type SelectionNodeChild = SimpleReferenceExpressionNode | AliasNode | SelectAllNode;

// operators whose result is preserved when both sides are converted between enum names and database
// values, since each member has a single database value
const ENUM_COMPARISON_OPERATORS = new Set(['=', '==', '!=', '<>', 'in', 'not in', 'is', 'is not', '@>', '<@', '&&']);

export class QueryNameMapper extends OperationNodeTransformer {
    private readonly modelToTableMap = new Map<string, string>();
    private readonly fieldToColumnMap = new Map<string, string>();
    private readonly enumTypeMap = new Map<string, string>();
    // Maps implicit many-to-many join table names to their PostgreSQL schema
    private readonly joinTableSchemaMap = new Map<string, string>();
    private readonly scopes: Scope[] = [];
    private readonly dialect: BaseCrudDialect<SchemaDef>;

    constructor(private readonly client: ClientContract<SchemaDef>) {
        super();
        this.dialect = getCrudDialect(client);
        for (const [modelName, modelDef] of Object.entries(client.$schema.models)) {
            const mappedName = this.getMappedName(modelDef);
            if (mappedName) {
                this.modelToTableMap.set(modelName, mappedName);
            }

            for (const fieldDef of getModelFields(this.schema, modelName)) {
                const mappedName = this.getMappedName(fieldDef);
                if (mappedName) {
                    this.fieldToColumnMap.set(`${modelName}.${fieldDef.name}`, mappedName);
                }
            }
        }

        for (const [enumName, enumDef] of Object.entries(client.$schema.enums ?? {})) {
            const mappedName = this.getMappedName(enumDef);
            if (mappedName) {
                this.enumTypeMap.set(enumName, mappedName);
            }
        }

        // Build a map from implicit many-to-many join table names to their PostgreSQL schema.
        // Join tables live in the schema of the alphabetically-first model in the relation
        // (matching Prisma's convention for both naming and placement).
        if (client.$schema.provider.type === 'postgresql') {
            for (const modelName of Object.keys(client.$schema.models)) {
                for (const fieldDef of getModelFields(this.schema, modelName, { relations: true })) {
                    const m2m = getManyToManyRelation(this.schema, modelName, fieldDef.name);
                    if (m2m && !this.joinTableSchemaMap.has(m2m.joinTable)) {
                        // Use the schema of whichever model comes first alphabetically —
                        // that is where Prisma creates the join table.
                        const owningModel = [modelName, m2m.otherModel].sort()[0]!;
                        this.joinTableSchemaMap.set(m2m.joinTable, this.getTableSchema(owningModel) ?? 'public');
                    }
                }
            }
        }
    }

    private get schema() {
        return this.client.$schema;
    }

    // #region overrides

    protected override transformSelectQuery(node: SelectQueryNode, queryId?: QueryId) {
        if (!node.from?.froms) {
            return super.transformSelectQuery(node, queryId);
        }

        // process "from" clauses
        const processedFroms = node.from.froms.map((from) => this.processSelectTable(from));

        // process "join" clauses, note that "from" and previous joins need to be added as scopes since join conditions
        // can refer to "from" tables and previous joins
        const processedJoins: ReturnType<typeof this.processSelectTable>[] = [];
        const cumulativeScopes = [...processedFroms.map(({ scope }) => scope)];
        for (const join of node.joins ?? []) {
            const processedJoin = this.withScopes(cumulativeScopes, () => this.processSelectTable(join.table));
            processedJoins.push(processedJoin);
            cumulativeScopes.push(processedJoin.scope);
        }

        // merge the scopes of froms and joins since they're all visible in the query body

        return this.withScopes(cumulativeScopes, () => {
            // transform join clauses, "on" is transformed within the scopes
            const joins = node.joins
                ? node.joins.map((join, i) => ({
                      ...join,
                      table: processedJoins[i]!.node,
                      on: this.transformNode(join.on),
                  }))
                : undefined;
            const selections = this.processSelectQuerySelections(node);

            // "from", "joins" and "selections" are already transformed above, don't transform
            // them again, otherwise nested subqueries are processed exponentially many times
            const baseResult = super.transformSelectQuery(
                { ...node, from: undefined, joins: undefined, selections: undefined },
                queryId,
            );

            return {
                ...baseResult,
                from: FromNode.create(processedFroms.map((f) => f.node)),
                joins,
                selections,
            };
        });
    }

    protected override transformInsertQuery(node: InsertQueryNode, queryId?: QueryId) {
        if (!node.into) {
            return super.transformInsertQuery(node, queryId);
        }

        const model = extractModelName(node.into);
        invariant(model, 'InsertQueryNode must have a model name in the "into" clause');

        return this.withScope({ model }, () => {
            const baseResult = super.transformInsertQuery(node, queryId);
            let values = baseResult.values;
            if (node.columns && values) {
                // process enum values with name mapping
                values = this.processEnumMappingForColumns(model, node.columns, values);
            }
            return {
                ...baseResult,
                // map table name
                into: this.processTableRef(node.into!),
                values,
            } satisfies InsertQueryNode;
        });
    }

    private isOperationNode(value: unknown): value is OperationNode {
        return !!value && typeof value === 'object' && 'kind' in value;
    }

    protected override transformReturning(node: ReturningNode) {
        return {
            kind: node.kind,
            // map column names in returning selections (include returningAll)
            selections: this.processSelections(node.selections),
        };
    }

    protected override transformOrderByItem(node: OrderByItemNode, queryId?: QueryId) {
        const result = super.transformOrderByItem(node, queryId);
        return { ...result, orderBy: this.qualifyShadowedOrderByRef(result.orderBy) };
    }

    // When a column's enum type has `@map`-ed values, selecting it emits a computed
    // `CASE ... END AS "column"` projection. In SQL, an unqualified `ORDER BY column` resolves
    // to that output alias rather than the underlying column, silently switching the sort from
    // native enum order to alphabetical order of the mapped-back labels. Re-qualify such
    // references with their resolved table/alias so they keep pointing at the real column.
    private qualifyShadowedOrderByRef(node: OperationNode): OperationNode {
        let columnName: string | undefined;
        if (ReferenceNode.is(node) && ColumnNode.is(node.column) && !node.table) {
            columnName = node.column.column.name;
        } else if (ColumnNode.is(node)) {
            columnName = node.column.name;
        }
        if (!columnName) {
            return node;
        }

        const scope = this.resolveFieldFromScopes(columnName);
        if (!scope?.model) {
            return node;
        }

        // we're inspecting a post-transform name: a renamed field's reference has already been
        // rewritten to its column name, so if the resolved field's column differs from the name
        // we're holding, the resolution is a name collision with an unrelated (renamed) field —
        // qualifying based on it could point at the wrong table
        if (this.mapFieldName(scope.model, columnName) !== columnName) {
            return node;
        }

        // and only when the enum-value mapping actually rewrites the projection
        const fieldDef = getField(this.schema, scope.model, columnName);
        const enumDef = fieldDef && getEnum(this.schema, fieldDef.type);
        if (!enumDef || Object.keys(getEnumValueMappings(this.schema, enumDef.name).toDbValue).length === 0) {
            return node;
        }

        const tableName =
            scope.alias && IdentifierNode.is(scope.alias) ? scope.alias.name : this.mapTableName(scope.model);
        return ReferenceNode.create(ColumnNode.create(columnName), TableNode.create(tableName));
    }

    protected override transformReference(node: ReferenceNode, queryId?: QueryId) {
        if (!ColumnNode.is(node.column)) {
            return super.transformReference(node, queryId);
        }

        // resolve the reference to a field from outer scopes
        const scope = this.resolveFieldFromScopes(node.column.column.name, node.table?.table.identifier.name);
        if (scope && !scope.namesMapped && scope.model) {
            // map column name and table name as needed
            const mappedFieldName = this.mapFieldName(scope.model, node.column.column.name);

            // map table name depending on how it is resolved
            let mappedTableName = node.table?.table.identifier.name;
            if (mappedTableName) {
                if (scope.alias && IdentifierNode.is(scope.alias) && scope.alias.name === mappedTableName) {
                    // table name is resolved to an alias, no mapping needed
                } else if (scope.model === mappedTableName) {
                    // table name is resolved to a model, map the name as needed
                    mappedTableName = this.mapTableName(scope.model);
                }
            }
            return ReferenceNode.create(
                ColumnNode.create(mappedFieldName),
                mappedTableName ? this.createTableNode(mappedTableName, undefined) : undefined,
            );
        } else {
            // no name mapping needed
            return node;
        }
    }

    protected override transformColumn(node: ColumnNode, queryId?: QueryId) {
        const scope = this.resolveFieldFromScopes(node.column.name);
        if (!scope || scope.namesMapped || !scope.model) {
            return super.transformColumn(node, queryId);
        }
        const mappedName = this.mapFieldName(scope.model, node.column.name);
        return ColumnNode.create(mappedName);
    }

    protected override transformBinaryOperation(node: BinaryOperationNode, queryId?: QueryId) {
        const optimized = this.optimizeEnumComparison(node);
        if (optimized) {
            // operands are already in database representation
            return super.transformBinaryOperation(optimized, queryId);
        }

        // transform enum name mapping for enum values used inside binary operations
        //   1. simple value: column = EnumValue
        //   2. list value: column IN [EnumValue, EnumValue2]

        // note: Kysely only allows column ref on the left side of a binary operation

        if (
            ReferenceNode.is(node.leftOperand) &&
            ColumnNode.is(node.leftOperand.column) &&
            (ValueNode.is(node.rightOperand) ||
                PrimitiveValueListNode.is(node.rightOperand) ||
                ValueListNode.is(node.rightOperand))
        ) {
            const columnNode = node.leftOperand.column;

            // resolve field from scope in case it's not directly qualified with a table name
            const resolvedScope = this.resolveFieldFromScopes(
                columnNode.column.name,
                node.leftOperand.table?.table.identifier.name,
            );

            if (resolvedScope?.model) {
                const valueNode = node.rightOperand;
                let resultValue: OperationNode = valueNode;

                if (ValueNode.is(valueNode)) {
                    resultValue = this.processEnumMappingForValue(
                        resolvedScope.model,
                        columnNode,
                        valueNode,
                    ) as OperationNode;
                } else if (PrimitiveValueListNode.is(valueNode)) {
                    resultValue = PrimitiveValueListNode.create(
                        this.processEnumMappingForValues(
                            resolvedScope.model,
                            valueNode.values.map(() => columnNode),
                            valueNode.values,
                        ),
                    );
                } else if (ValueListNode.is(valueNode)) {
                    // list value: column IN (EnumValue, EnumValue2)
                    resultValue = ValueListNode.create(
                        valueNode.values.map((v) =>
                            ValueNode.is(v)
                                ? (this.processEnumMappingForValue(
                                      resolvedScope.model!,
                                      columnNode,
                                      v,
                                  ) as OperationNode)
                                : v,
                        ),
                    );
                }

                return super.transformBinaryOperation(
                    {
                        ...node,
                        rightOperand: resultValue,
                    },
                    queryId,
                );
            }
        }

        return super.transformBinaryOperation(node, queryId);
    }

    /**
     * Comparisons involving enum values converted to names (see `BaseCrudDialect.buildEnumName`) are correct
     * but can't use indexes. Since each member has a single database value, the common shapes are
     * turned back into comparisons of database values:
     * - `name(x) op name(y)` (same enum) → `x op y`
     * - `name(x) op 'NAME'` (also value lists and arrays) → `x op 'value'`
     * - `'NAME' = any(name(x))` and `name(x) = any(name(y))` → `'value' = any(x)` and `x = any(y)`
     * - `name(x) = any(['NAME'])` → `x = any(['value'])`
     *
     * `name(x)` is an enum conversion, or an expression that only passes conversions on (see
     * {@link unwrapEnumNames}), e.g. `(select name(x) from ...)` or `ARRAY[name(x)]`.
     *
     * Values in database representation are passed as untyped parameters, so that they're typed by
     * the expression they're compared with (e.g. a native enum column).
     *
     * Returns `undefined` for other shapes, e.g. comparisons with values that aren't member names or
     * with expressions yielding names, which are then computed on names.
     */
    private optimizeEnumComparison(node: BinaryOperationNode): BinaryOperationNode | undefined {
        if (!OperatorNode.is(node.operator) || !ENUM_COMPARISON_OPERATORS.has(node.operator.operator)) {
            return undefined;
        }
        const optimizeOperands = (a: OperationNode, b: OperationNode): [OperationNode, OperationNode] | undefined => {
            const anyArg = this.unwrapAny(b);
            if (anyArg) {
                // `a = any(array)`; the array isn't looked for in a subquery, which `any` takes as a set of rows
                const scalar = this.unwrapEnumNames(a);
                const array = unwrapEnumConversion(anyArg);
                let operands: [OperationNode, OperationNode] | undefined;
                if (array?.array) {
                    // `name(x) = any(name(y))` or `'NAME' = any(name(y))`
                    const left = scalar
                        ? scalar.enumType === array.enumType && !scalar.array
                            ? scalar.operand
                            : undefined
                        : this.toEnumDbValue(array.enumType, a);
                    operands = left && [left, array.operand];
                } else if (!array && scalar && !scalar.array) {
                    // `name(x) = any(['NAME'])`
                    const values = this.toEnumDbValue(scalar.enumType, anyArg);
                    operands = values && [scalar.operand, values];
                }
                return operands && [operands[0], FunctionNode.create('any', [operands[1]])];
            }

            const conversion = this.unwrapEnumNames(a);
            if (!conversion) {
                return undefined;
            }
            const other = this.unwrapEnumNames(b);
            if (other) {
                return other.enumType === conversion.enumType && other.array === conversion.array
                    ? [conversion.operand, other.operand]
                    : undefined;
            }
            const dbValue = this.toEnumDbValue(conversion.enumType, b);
            return dbValue ? [conversion.operand, dbValue] : undefined;
        };

        const operands = optimizeOperands(node.leftOperand, node.rightOperand);
        if (operands) {
            return { ...node, leftOperand: operands[0], rightOperand: operands[1] };
        }
        const swapped = optimizeOperands(node.rightOperand, node.leftOperand);
        if (swapped) {
            return { ...node, leftOperand: swapped[1], rightOperand: swapped[0] };
        }
        return undefined;
    }

    // the argument of `any(...)`, if the node is one
    private unwrapAny(node: OperationNode) {
        return FunctionNode.is(node) && node.func === 'any' && node.arguments.length === 1
            ? node.arguments[0]
            : undefined;
    }

    /**
     * Converts values holding member names of the enum to database values: a value (scalar or array),
     * a list of values, or an array constructor of values (see {@link getArrayConstructorValues}),
     * which is turned into an array value. Returns `undefined` if the node is anything else or holds a
     * string that isn't a member name.
     */
    private toEnumDbValue(enumType: string, node: OperationNode): OperationNode | undefined {
        const { toDbValue } = getEnumValueMappings(this.schema, enumType);
        const convert = (value: unknown): { value: unknown } | undefined => {
            if (value === null) {
                return { value };
            }
            if (Array.isArray(value)) {
                const items = value.map(convert);
                return items.every((item) => item !== undefined)
                    ? { value: items.map((item) => item!.value) }
                    : undefined;
            }
            return isEnumMemberName(this.schema, enumType, value) ? { value: toDbValue[value] ?? value } : undefined;
        };

        if (ValueNode.is(node)) {
            const converted = convert(node.value);
            // keep immediate values (e.g. `null` in `is null`) immediate
            return (
                converted &&
                (node.immediate ? ValueNode.createImmediate(converted.value) : ValueNode.create(converted.value))
            );
        }
        if (ValueListNode.is(node)) {
            const items = node.values.map((v) => (ValueNode.is(v) ? this.toEnumDbValue(enumType, v) : undefined));
            return items.every((item) => item !== undefined)
                ? ValueListNode.create(items as OperationNode[])
                : undefined;
        }
        const arrayValues = this.getArrayConstructorValues(node);
        if (arrayValues) {
            const converted = convert(arrayValues);
            // the constructor's (text) array type is dropped, the values are typed by the other operand
            return converted && ValueNode.create(converted.value);
        }
        return undefined;
    }

    /**
     * If the node yields enum member names only by converting database values (see
     * `BaseCrudDialect.buildEnumName`), returns the enum, and the node with the conversions removed,
     * yielding the database values instead:
     * - an enum conversion: its operand
     * - a subquery selecting such an expression, e.g. a field read through a relation or from a
     *   delegate base model: the subquery selecting the database values
     * - an array constructor of such (scalar) expressions of one enum, e.g. `ARRAY[name(x)]`: the
     *   constructor of the database values, without its (text) array type. PostgreSQL only: no other
     *   dialect builds array constructors (see {@link getArrayConstructorElements})
     *
     * Returns `undefined` for anything else.
     */
    private unwrapEnumNames(node: OperationNode): EnumConversion | undefined {
        const conversion = unwrapEnumConversion(node);
        if (conversion) {
            return conversion;
        }

        if (SelectQueryNode.is(node)) {
            if (node.selections?.length !== 1 || node.setOperations?.length) {
                return undefined;
            }
            const { alias, node: selected } = stripAlias(node.selections[0]!.selection);
            const inner = this.unwrapEnumNames(selected);
            if (!inner) {
                return undefined;
            }
            // the parentheses keep the selection from being taken as a field selected for the query's
            // result, which is mapped to member names (see `processEnumSelection`)
            const selection = this.wrapAlias(ParensNode.create(inner.operand), alias);
            const operand: SelectQueryNode = {
                ...node,
                selections: [SelectionNode.create(selection as SelectionNodeChild)],
            };
            return { ...inner, operand };
        }

        // PostgreSQL only: `ARRAY[...]` is PostgreSQL syntax, matched and rebuilt here in the form its
        // dialect emits. Other dialects never produce it, so this branch isn't reached for them.
        const elements = this.getArrayConstructorElements(node);
        if (elements && elements.length > 0) {
            const inners = elements.map((element) => this.unwrapEnumNames(element));
            const enumType = inners[0]?.enumType;
            if (!inners.every((inner) => inner && !inner.array && inner.enumType === enumType)) {
                return undefined;
            }
            const operands = inners.map((inner) => inner!.operand);
            return {
                enumType: enumType!,
                array: true,
                operand: RawNode.create(
                    ['ARRAY[', ']'],
                    [RawNode.create(operands.map((_, i) => (i === 0 ? '' : ',')).concat(''), operands)],
                ),
            };
        }

        return undefined;
    }

    /**
     * The values of an array constructor of values (see {@link getArrayConstructorElements});
     * `undefined` if the node is anything else, e.g. has elements that aren't values.
     */
    private getArrayConstructorValues(node: OperationNode): unknown[] | undefined {
        const elements = this.getArrayConstructorElements(node);
        return elements?.every((element) => ValueNode.is(element))
            ? elements.map((element) => (element as ValueNode).value)
            : undefined;
    }

    /**
     * The elements of an array constructor as the (PostgreSQL) dialect builds them: `ARRAY[e]`
     * (`buildArrayContains`) and `CAST(ARRAY[e1, e2, ...] AS type[])` (`buildArrayValue`); `undefined`
     * if the node is anything else.
     *
     * PostgreSQL only: this matches the raw SQL fragments of `PostgresCrudDialect`, and has to be kept
     * in sync with them. Other dialects have no array constructor, so it never matches for them.
     */
    private getArrayConstructorElements(node: OperationNode): OperationNode[] | undefined {
        const constructor = CastNode.is(node) ? node.expression : node;
        if (
            !RawNode.is(constructor) ||
            constructor.sqlFragments.length !== 2 ||
            constructor.sqlFragments[0] !== 'ARRAY[' ||
            constructor.sqlFragments[1] !== ']' ||
            constructor.parameters.length !== 1
        ) {
            return undefined;
        }
        const elements: OperationNode[] = [];
        // a single element, or elements joined by `sql.join`: a raw node interleaving them with `,` raw nodes
        const collect = (element: OperationNode) => {
            const joined =
                RawNode.is(element) && element.sqlFragments.every((fragment) => fragment === '' || fragment === ',');
            if (joined) {
                element.parameters.forEach(collect);
            } else {
                elements.push(element);
            }
        };
        collect(constructor.parameters[0]!);
        return elements;
    }

    protected override transformFunction(node: FunctionNode, queryId?: QueryId) {
        const conversion = unwrapEnumConversion(node);
        if (!conversion) {
            return super.transformFunction(node, queryId);
        }
        // an enum conversion created by `BaseCrudDialect.buildEnumName` (not optimized away by
        // `optimizeEnumComparison`) yields member names as text; the operand is mapped first (column names)
        const operand = this.transformNode(conversion.operand, queryId);
        const { toName } = getEnumValueMappings(this.schema, conversion.enumType);
        if (Object.keys(toName).length > 0) {
            return this.buildEnumMapping(operand, toName, conversion.array) as any;
        }
        // names are the database values, only the (native enum) type is changed; enum arrays are only
        // supported on PostgreSQL
        const eb = expressionBuilder();
        const text = conversion.array
            ? eb.cast(new ExpressionWrapper(operand), sql.raw('text[]'))
            : this.dialect.castText(new ExpressionWrapper(operand));
        return text.toOperationNode() as any;
    }

    // builds `CASE WHEN x = 'from' THEN 'to' ... ELSE x END` (applied to each element for arrays, keeping a
    // NULL array NULL)
    private buildEnumMapping(operand: OperationNode, mapping: Readonly<Record<string, string>>, array: boolean) {
        const eb = expressionBuilder();
        // for arrays, the CASE is applied to each element `t` of the unnested array
        const subject = new ExpressionWrapper(array ? ColumnNode.create('t') : operand);
        let caseWhen: CaseWhenBuilder<any, any, any, any> | undefined;
        for (const [from, to] of Object.entries(mapping)) {
            caseWhen = caseWhen
                ? caseWhen.when(subject, '=', from).then(to)
                : eb.case().when(subject, '=', from).then(to);
        }
        // unmapped values are kept as is; the explicit cast to "text" is needed to address postgres's
        // case-when type inference issue (the result would otherwise be typed as the native enum)
        const caseNode = caseWhen!.else(this.dialect.castText(subject)).end().toOperationNode();
        if (!array) {
            return caseNode;
        }
        // `ARRAY(SELECT ...)` alone would turn a NULL array into an empty one
        return RawNode.create(
            ['CASE WHEN ', ' IS NULL THEN NULL ELSE ARRAY(SELECT ', ' FROM unnest(', ') AS t) END'],
            [operand, caseNode, operand],
        );
    }

    protected override transformUpdateQuery(node: UpdateQueryNode, queryId?: QueryId) {
        if (!node.table) {
            return super.transformUpdateQuery(node, queryId);
        }

        const { alias, node: innerTable } = stripAlias(node.table);
        if (!innerTable || !TableNode.is(innerTable)) {
            return super.transformUpdateQuery(node);
        }

        const model = extractModelName(innerTable);
        invariant(model, 'UpdateQueryNode must have a model name in the "table" clause');

        return this.withScope({ model, alias }, () => {
            const baseResult = super.transformUpdateQuery(node, queryId);

            // process enum value mappings in update set values
            const updates = baseResult.updates?.map((update, i) => {
                if (ColumnNode.is(update.column)) {
                    // fetch original column that doesn't have name mapping applied
                    const origColumn = node.updates![i]!.column as ColumnNode;
                    return ColumnUpdateNode.create(
                        update.column,
                        this.processEnumMappingForValue(model, origColumn, update.value) as OperationNode,
                    );
                } else {
                    return update;
                }
            });

            return {
                ...baseResult,
                updates,
                // map table name
                table: this.wrapAlias(this.processTableRef(innerTable), alias),
            };
        });
    }

    protected override transformDeleteQuery(node: DeleteQueryNode, queryId?: QueryId) {
        // all "from" nodes are pushed as scopes
        const scopes: Scope[] = node.from.froms.map((node) => {
            const { alias, node: innerNode } = stripAlias(node);
            return {
                model: extractModelName(innerNode),
                alias,
                namesMapped: false,
            };
        });

        // process name mapping in each "from"
        const froms = node.from.froms.map((from) => {
            const { alias, node: innerNode } = stripAlias(from);
            if (TableNode.is(innerNode!)) {
                // map table name
                return this.wrapAlias(this.processTableRef(innerNode), alias);
            } else {
                return super.transformNode(from, queryId);
            }
        });

        return this.withScopes(scopes, () => {
            return {
                ...super.transformDeleteQuery(node, queryId),
                from: FromNode.create(froms),
            };
        });
    }

    // #endregion

    // #region utils

    private processSelectQuerySelections(node: SelectQueryNode) {
        const selections: SelectionNode[] = [];
        for (const selection of node.selections ?? []) {
            const processedSelections: { originalField?: string; selection: SelectionNode }[] = [];
            if (SelectAllNode.is(selection.selection)) {
                // expand `selectAll` to all fields if any source of the query has names or enum values to
                // map, sources that need no mapping are kept as `source.*`
                const needsMapping = ({ model, namesMapped }: Scope) =>
                    !!model && (!namesMapped || this.modelUsesEnumWithMappedValues(model));
                const sources = this.scopes.slice(-(node.from!.froms.length + (node.joins?.length ?? 0)));
                if (sources.some(needsMapping)) {
                    // expand
                    for (const source of sources) {
                        if (needsMapping(source)) {
                            processedSelections.push(...this.createSelectAllFields(source.model!, source.alias));
                        } else if (source.alias && IdentifierNode.is(source.alias)) {
                            processedSelections.push({
                                selection: SelectionNode.createSelectAllFromTable(TableNode.create(source.alias.name)),
                            });
                        }
                    }
                } else {
                    // preserve
                    processedSelections.push({
                        originalField: undefined,
                        selection: super.transformSelection(selection),
                    });
                }
            } else if (ReferenceNode.is(selection.selection) || ColumnNode.is(selection.selection)) {
                // map column name and add/preserve alias
                const transformed = this.transformNode(selection.selection);

                // field name without applying name mapping
                const originalField = extractFieldName(selection.selection);

                if (AliasNode.is(transformed)) {
                    // keep the alias if there's one
                    processedSelections.push({ originalField, selection: SelectionNode.create(transformed) });
                } else {
                    // otherwise use an alias to preserve the original field name
                    const fieldName = extractFieldName(transformed);
                    if (fieldName !== originalField) {
                        processedSelections.push({
                            originalField,
                            selection: SelectionNode.create(
                                this.wrapAlias(
                                    transformed,
                                    originalField ? IdentifierNode.create(originalField) : undefined,
                                ),
                            ),
                        });
                    } else {
                        processedSelections.push({
                            originalField,
                            selection: SelectionNode.create(transformed),
                        });
                    }
                }
            } else {
                const { node: innerNode } = stripAlias(selection.selection);
                processedSelections.push({
                    originalField: extractFieldName(innerNode),
                    selection: super.transformSelection(selection),
                });
            }

            // process enum value mapping
            const enumProcessedSelections = processedSelections.map(({ originalField, selection }) => {
                if (!originalField) {
                    return selection;
                } else {
                    return SelectionNode.create(this.processEnumSelection(selection.selection, originalField));
                }
            });
            selections.push(...enumProcessedSelections);
        }

        return selections;
    }

    private resolveFieldFromScopes(name: string, qualifier?: string) {
        for (let i = this.scopes.length - 1; i >= 0; i--) {
            const scope = this.scopes[i]!;
            if (qualifier) {
                // if the field as a qualifier, the qualifier must match the scope's
                // alias if any, or model if no alias
                if (scope.alias) {
                    if (scope.alias && IdentifierNode.is(scope.alias) && scope.alias.name === qualifier) {
                        // scope has an alias that matches the qualifier
                        return scope;
                    } else {
                        // scope has an alias but it doesn't match the qualifier
                        continue;
                    }
                } else if (scope.model) {
                    if (scope.model === qualifier) {
                        // scope has a model that matches the qualifier
                        return scope;
                    } else {
                        // scope has a model but it doesn't match the qualifier
                        continue;
                    }
                }
            } else {
                // if the field has no qualifier, match with model name
                if (scope.model) {
                    const modelDef = getModel(this.schema, scope.model);
                    if (!modelDef) {
                        continue;
                    }
                    if (getModelFields(this.schema, scope.model).some((f) => f.name === name)) {
                        return scope;
                    }
                } else if (scope.columns?.includes(name)) {
                    // The name is a column of this subquery. Stop here, so it isn't mistaken for a
                    // same-named field of a model in an outer scope.
                    return scope;
                }
            }
        }
        return undefined;
    }

    private pushScope(scope: Scope) {
        this.scopes.push(scope);
    }

    private withScope<T>(scope: Scope, fn: (...args: unknown[]) => T): T {
        this.pushScope(scope);
        try {
            return fn();
        } finally {
            this.scopes.pop();
        }
    }

    private withScopes<T>(scopes: Scope[], fn: (...args: unknown[]) => T): T {
        scopes.forEach((s) => this.pushScope(s));
        try {
            return fn();
        } finally {
            scopes.forEach(() => this.scopes.pop());
        }
    }

    private wrapAlias<T extends OperationNode>(node: T, alias: OperationNode | undefined) {
        return alias ? AliasNode.create(node, alias) : node;
    }

    private processTableRef(node: TableNode) {
        if (!node) {
            return node;
        }
        if (!TableNode.is(node)) {
            return super.transformNode(node);
        }
        const mappedName = this.mapTableName(node.table.identifier.name);
        const tableSchema = this.getTableSchema(node.table.identifier.name);
        return this.createTableNode(mappedName, tableSchema);
    }

    private getMappedName(def: ModelDef | FieldDef | EnumField) {
        const mapAttr = def.attributes?.find((attr) => attr.name === '@@map' || attr.name === '@map');
        if (mapAttr) {
            const nameArg = mapAttr.args?.find((arg) => arg.name === 'name');
            if (nameArg && nameArg.value.kind === 'literal') {
                return nameArg.value.value as string;
            }
        }
        return undefined;
    }

    private mapFieldName(model: string, field: string): string {
        const mappedName = this.fieldToColumnMap.get(`${model}.${field}`);
        if (mappedName) {
            return mappedName;
        } else {
            return field;
        }
    }

    private mapTableName(tableName: string): string {
        const mappedName = this.modelToTableMap.get(tableName);
        if (mappedName) {
            return mappedName;
        } else {
            return tableName;
        }
    }

    private hasMappedColumns(modelName: string) {
        return [...this.fieldToColumnMap.keys()].some((key) => key.startsWith(modelName + '.'));
    }

    // convert a "from" node to a nested query if there are columns with name mapping
    private processSelectTable(node: OperationNode): { node: OperationNode; scope: Scope } {
        const { alias, node: innerNode } = stripAlias(node);
        if (innerNode && TableNode.is(innerNode)) {
            // if the selection is a table, map its name and create alias to preserve model name,
            // mark the scope as names NOT mapped if the model has field name mappings, so that
            // inner transformations will map column names
            const modelName = innerNode.table.identifier.name;
            const mappedName = this.mapTableName(modelName);
            const finalAlias = alias ?? (mappedName !== modelName ? IdentifierNode.create(modelName) : undefined);
            const tableSchema = this.getTableSchema(modelName);
            return {
                node: this.wrapAlias(this.createTableNode(mappedName, tableSchema), finalAlias),
                scope: {
                    alias: alias ?? IdentifierNode.create(modelName),
                    model: modelName,
                    namesMapped: !this.hasMappedColumns(modelName),
                },
            };
        } else {
            // otherwise, it's an alias or a sub-query, in which case the inner field names are
            // already mapped, so we just create a scope with the alias and mark names mapped
            return {
                node: super.transformNode(node),
                scope: {
                    alias,
                    model: undefined,
                    namesMapped: true,
                    columns: innerNode ? this.getSelectedColumns(innerNode) : undefined,
                },
            };
        }
    }

    // gets the names of the columns a subquery selects, as far as they can be read from the query
    // (`*` and unnamed expressions are skipped)
    private getSelectedColumns(node: OperationNode): string[] {
        if (!SelectQueryNode.is(node)) {
            return [];
        }
        const columns: string[] = [];
        for (const { selection } of node.selections ?? []) {
            let name: string | undefined;
            if (AliasNode.is(selection)) {
                name = IdentifierNode.is(selection.alias) ? selection.alias.name : undefined;
            } else if (!SelectAllNode.is(selection)) {
                name = extractFieldName(selection);
            }
            if (name) {
                columns.push(name);
            }
        }
        return columns;
    }

    private getTableSchema(model: string) {
        if (this.schema.provider.type !== 'postgresql') {
            return undefined;
        }
        // Implicit many-to-many join tables (e.g. _AToB) are not represented as models.
        // Their schema is pre-computed in the constructor from the models they join.
        if (!this.schema.models[model]) {
            return this.joinTableSchemaMap.get(model) ?? 'public';
        }
        let schema = this.schema.provider.defaultSchema ?? 'public';
        const schemaAttr = this.schema.models[model].attributes?.find((attr) => attr.name === '@@schema');
        if (schemaAttr) {
            const mapArg = schemaAttr.args?.find((arg) => arg.name === 'map');
            if (mapArg && mapArg.value.kind === 'literal') {
                schema = mapArg.value.value as string;
            }
        }
        return schema;
    }

    private createSelectAllFields(model: string, alias: OperationNode | undefined) {
        return getModelFields(this.schema, model).map((fieldDef) => {
            const columnName = this.mapFieldName(model, fieldDef.name);
            const columnRef = ReferenceNode.create(
                ColumnNode.create(columnName),
                alias && IdentifierNode.is(alias) ? TableNode.create(alias.name) : undefined,
            );
            if (columnName !== fieldDef.name) {
                const aliased = AliasNode.create(columnRef, IdentifierNode.create(fieldDef.name));
                return { originalField: fieldDef.name, selection: SelectionNode.create(aliased) };
            } else {
                return { originalField: fieldDef.name, selection: SelectionNode.create(columnRef) };
            }
        });
    }

    private processSelections(selections: readonly SelectionNode[]) {
        const result: SelectionNode[] = [];
        selections.forEach((selection) => {
            if (SelectAllNode.is(selection.selection)) {
                // expand "select *" to a list of selections if name mapping is needed
                const processed = this.processSelectAll(selection.selection);
                if (Array.isArray(processed)) {
                    // expanded and names mapped
                    result.push(...processed.map((s) => SelectionNode.create(s)));
                } else {
                    // not expanded
                    result.push(SelectionNode.create(processed));
                }
            } else {
                result.push(SelectionNode.create(this.processSelection(selection.selection)));
            }
        });
        return result;
    }

    private processSelection(node: SelectionNodeChild) {
        const { alias, node: innerNode } = stripAlias(node);
        const originalField = extractFieldName(innerNode);
        let result = super.transformNode(node);

        if (originalField) {
            // process enum value mapping
            result = this.processEnumSelection(result, originalField);
        }

        if (!AliasNode.is(result)) {
            const addAlias = alias ?? (originalField ? IdentifierNode.create(originalField) : undefined);
            if (addAlias) {
                result = this.wrapAlias(result, addAlias);
            }
        }
        return result;
    }

    private processSelectAll(node: SelectAllNode) {
        const scope = this.requireCurrentScope();
        if (!scope.model || !(this.hasMappedColumns(scope.model) || this.modelUsesEnumWithMappedValues(scope.model))) {
            // no name mapping needed, preserve the select all
            return super.transformSelectAll(node);
        }

        // expand select all to a list of selections with name mapping
        return getModelFields(this.schema, scope.model).map((fieldDef) => {
            const columnName = this.mapFieldName(scope.model!, fieldDef.name);
            const columnRef = ReferenceNode.create(ColumnNode.create(columnName));

            // process enum value mapping
            const enumProcessed = this.processEnumSelection(columnRef, fieldDef.name);

            return columnName !== fieldDef.name && !AliasNode.is(enumProcessed)
                ? this.wrapAlias(enumProcessed, IdentifierNode.create(fieldDef.name))
                : enumProcessed;
        });
    }

    private createTableNode(tableName: string, schemaName: string | undefined) {
        return schemaName ? TableNode.createWithSchema(schemaName, tableName) : TableNode.create(tableName);
    }

    private requireCurrentScope() {
        const scope = this.scopes[this.scopes.length - 1];
        invariant(scope, 'No scope available');
        return scope;
    }

    // #endregion

    // #region enum value mapping

    private modelUsesEnumWithMappedValues(model: string) {
        const modelDef = getModel(this.schema, model);
        if (!modelDef) {
            return false;
        }
        return getModelFields(this.schema, model).some((fieldDef) => {
            const enumDef = getEnum(this.schema, fieldDef.type);
            if (!enumDef) {
                return false;
            }
            return Object.values(enumDef.fields ?? {}).some((f) => f.attributes?.some((attr) => attr.name === '@map'));
        });
    }

    private processEnumMappingForColumns(
        model: string,
        columns: readonly ColumnNode[],
        values: OperationNode,
    ): OperationNode {
        if (ValuesNode.is(values)) {
            return ValuesNode.create(
                values.values.map((valueItems) => {
                    if (PrimitiveValueListNode.is(valueItems)) {
                        return PrimitiveValueListNode.create(
                            this.processEnumMappingForValues(model, columns, valueItems.values),
                        );
                    } else {
                        return ValueListNode.create(
                            this.processEnumMappingForValues(model, columns, valueItems.values) as OperationNode[],
                        );
                    }
                }),
            );
        } else if (PrimitiveValueListNode.is(values)) {
            return PrimitiveValueListNode.create(this.processEnumMappingForValues(model, columns, values.values));
        } else {
            return values;
        }
    }

    private processEnumMappingForValues(model: string, columns: readonly ColumnNode[], values: readonly unknown[]) {
        const result: unknown[] = [];
        for (let i = 0; i < columns.length; i++) {
            const value = values[i];
            if (value === null || value === undefined) {
                result.push(value);
                continue;
            }
            result.push(this.processEnumMappingForValue(model, columns[i]!, value));
        }
        return result;
    }

    private processEnumMappingForValue(model: string, column: ColumnNode, value: unknown) {
        const fieldDef = getField(this.schema, model, column.column.name);
        if (!fieldDef) {
            return value;
        }
        if (!isEnum(this.schema, fieldDef.type)) {
            return value;
        }

        const enumDef = getEnum(this.schema, fieldDef.type);
        if (!enumDef) {
            return value;
        }

        const enumValueMapping = getEnumValueMappings(this.schema, enumDef.name).toDbValue;
        if (this.isOperationNode(value) && ValueNode.is(value) && typeof value.value === 'string') {
            const mappedValue = enumValueMapping[value.value];
            if (mappedValue) {
                return ValueNode.create(mappedValue);
            }
        } else if (typeof value === 'string') {
            const mappedValue = enumValueMapping[value];
            if (mappedValue) {
                return mappedValue;
            }
        } else if (
            this.isOperationNode(value) &&
            ValueNode.is(value) &&
            Array.isArray(value.value) &&
            value.value.every((v) => typeof v === 'string')
        ) {
            return ValueNode.create(value.value.map((v) => enumValueMapping[v] ?? v));
        } else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
            return value.map((v) => enumValueMapping[v] ?? v);
        }

        return value;
    }

    private processEnumSelection(selection: SelectionNodeChild, fieldName: string) {
        const { alias, node } = stripAlias(selection);
        const fieldScope = this.resolveFieldFromScopes(
            fieldName,
            ReferenceNode.is(node) ? node.table?.table?.identifier.name : undefined,
        );
        if (!fieldScope || !fieldScope.model) {
            return selection;
        }
        const aliasName = alias && IdentifierNode.is(alias) ? alias.name : fieldName;

        const fieldDef = getField(this.schema, fieldScope.model, fieldName);
        if (!fieldDef) {
            return selection;
        }
        const enumDef = getEnum(this.schema, fieldDef.type);
        if (!enumDef) {
            return selection;
        }
        const { toName } = getEnumValueMappings(this.schema, enumDef.name);
        if (Object.keys(toName).length === 0) {
            return selection;
        }

        const mapped = this.buildEnumMapping(node, toName, !!fieldDef.array);
        return (
            aliasName ? new ExpressionWrapper(mapped).as(aliasName).toOperationNode() : mapped
        ) as SelectionNodeChild;
    }

    // #endregion
}
