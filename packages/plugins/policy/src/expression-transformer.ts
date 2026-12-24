import { invariant } from '@zenstackhq/common-helpers';
import {
    getCrudDialect,
    QueryUtils,
    SchemaUtils,
    type BaseCrudDialect,
    type ClientContract,
    type CRUD_EXT,
    type ZModelFunction,
} from '@zenstackhq/orm';
import type {
    BinaryExpression,
    BinaryOperator,
    BindingExpression,
    BuiltinType,
    FieldDef,
    GetModels,
    LiteralExpression,
    MemberExpression,
    FunctionDef,
    ParamDef,
    UnaryExpression,
} from '@zenstackhq/orm/schema';
import {
    ExpressionUtils,
    type ArrayExpression,
    type CallExpression,
    type EnumValueExpression,
    type Expression,
    type FieldExpression,
    type SchemaDef,
} from '@zenstackhq/orm/schema';
import {
    AliasNode,
    AndNode,
    BinaryOperationNode,
    ColumnNode,
    createQueryId,
    createSelectQueryBuilder,
    type SelectQueryBuilder,
    type SqlBool,
    expressionBuilder,
    ExpressionWrapper,
    FromNode,
    FunctionNode,
    IdentifierNode,
    NOOP_QUERY_EXECUTOR,
    OperatorNode,
    OrNode,
    ParensNode,
    ReferenceNode,
    SelectionNode,
    SelectQueryNode,
    sql,
    TableNode,
    UnaryOperationNode,
    ValueListNode,
    ValueNode,
    WhereNode,
    type OperandExpression,
    type OperationNode,
} from 'kysely';
import { match } from 'ts-pattern';
import { ExpressionEvaluator } from './expression-evaluator';
import { CollectionPredicateOperator } from './types';
import {
    conjunction,
    createUnsupportedError,
    disjunction,
    falseNode,
    isBeforeInvocation,
    logicalNot,
    rejectParameterizedComputedField,
    trueNode,
} from './utils';

type BindingScope = Record<string, { type: string; alias: string; value?: any }>;

/**
 * Context for transforming a policy expression
 */
export type ExpressionTransformerContext = {
    /**
     * The current model or type name fields should be resolved against
     */
    modelOrType: string;

    /**
     * The alias name that should be used to address a model
     */
    alias?: string;

    /**
     * The CRUD operation
     */
    operation: CRUD_EXT;

    /**
     * In case of transforming a collection predicate's LHS, the compiled RHS filter expression
     */
    memberFilter?: OperationNode;

    /**
     * In case of transforming a collection predicate's LHS, the field name to select as the predicate result
     */
    memberSelect?: SelectionNode;

    /**
     * In case of transforming a collection predicate's LHS, wraps the innermost relation subquery with
     * `exists` or `not exists` so the predicate is evaluated as a semi-join instead of an aggregate
     */
    memberExists?: 'exists' | 'not exists';

    /**
     * In case of transforming a collection predicate's LHS, the table alias to use for the innermost
     * relation (the one the predicate filter is compiled against)
     */
    memberAlias?: string;

    /**
     * The value object that fields should be evaluated against
     */
    contextValue?: Record<string, any>;

    /**
     * Additional named collection predicate bindings available during transformation
     */
    bindingScope?: BindingScope;

    /**
     * The model or type name that `this` keyword refers to
     */
    thisType: string;

    /**
     * The table alias name used to compile `this` keyword
     */
    thisAlias?: string;

    /**
     * Whether `this` is the entity being created, read from the input `VALUES` table built by the
     * policy handler (see `enforcePreCreatePolicyForRows`) rather than from stored rows
     */
    thisIsCreateInput?: boolean;

    /**
     * Inside the body of a function implemented in ZModel, the arguments its parameters are bound
     * to, each with the context of the call, where it's compiled
     */
    params?: Record<string, ParamBinding>;
};

/**
 * An argument of a call of a function implemented in ZModel, bound to a parameter. It's compiled
 * where the parameter is read, but in the context of the call, so that it means what it does there.
 */
type ParamBinding = {
    // the argument, or null for an omitted optional one
    arg: Expression;
    context: ExpressionTransformerContext;
    param: ParamDef;
};

// built-in functions that `ExpressionEvaluator` evaluates
const EVALUATED_BUILTINS = ['auth', 'currentModel', 'currentOperation'];

// a registry of expression handlers marked with @expr
const expressionHandlers = new Map<string, PropertyDescriptor>();

// expression handler decorator
function expr(kind: Expression['kind']) {
    return function (_target: unknown, _propertyKey: string, descriptor: PropertyDescriptor) {
        if (!expressionHandlers.get(kind)) {
            expressionHandlers.set(kind, descriptor);
        }
        return descriptor;
    };
}

/**
 * Utility for transforming a ZModel expression into a Kysely OperationNode.
 */
export class ExpressionTransformer<Schema extends SchemaDef> {
    // counter for allocating unique relation table aliases
    private aliasCounter = 0;

    private readonly dialect: BaseCrudDialect<Schema>;
    private readonly eb = expressionBuilder<any, any>();

    constructor(private readonly client: ClientContract<Schema>) {
        this.dialect = getCrudDialect(this.client);
    }

    get schema() {
        return this.client.$schema;
    }

    get clientOptions() {
        return this.client.$options;
    }

    get auth() {
        return this.client.$auth;
    }

    get authType() {
        if (!this.schema.authType) {
            invariant(false, 'Schema does not have an "authType" specified');
        }
        return this.schema.authType!;
    }

    transform(expression: Expression, context: ExpressionTransformerContext): OperationNode {
        const followed = this.followParam(expression, context);
        if (followed.expr !== expression) {
            // a function parameter, or a member of one: compile the argument where it's passed
            return this.transform(followed.expr, followed.context);
        }

        const handler = expressionHandlers.get(expression.kind);
        if (!handler) {
            throw new Error(`Unsupported expression kind: ${expression.kind}`);
        }
        const result = handler.value.call(this, expression, context);
        invariant('kind' in result, `expression handler must return an OperationNode: transforming ${expression.kind}`);
        return result;
    }

    @expr('literal')
    // @ts-expect-error
    private _literal(expr: LiteralExpression) {
        return this.transformValue(
            expr.value,
            typeof expr.value === 'string' ? 'String' : typeof expr.value === 'boolean' ? 'Boolean' : 'Int',
        );
    }

    @expr('enum')
    // @ts-expect-error
    private _enum(expr: EnumValueExpression) {
        return this.transformValue(expr.value, expr.type as BuiltinType);
    }

    @expr('array')
    // @ts-expect-error
    private _array(expr: ArrayExpression, context: ExpressionTransformerContext) {
        return this.dialect
            .buildArrayValue(
                expr.items.map((item) => new ExpressionWrapper(this.transform(item, context))),
                expr.type,
            )
            .toOperationNode();
    }

    @expr('field')
    private _field(expr: FieldExpression, context: ExpressionTransformerContext) {
        if (context.contextValue) {
            // if we're transforming against a value object, fields should be evaluated directly
            const fieldDef = QueryUtils.requireField(this.schema, context.modelOrType, expr.field);
            return this.transformValue(context.contextValue[expr.field], fieldDef.type as BuiltinType);
        }

        const fieldDef = QueryUtils.requireField(this.schema, context.modelOrType, expr.field);
        if (!fieldDef.relation) {
            return this.createColumnRef(expr.field, context);
        } else {
            const { memberFilter, memberSelect, memberExists, memberAlias, ...restContext } = context;
            const relation = this.transformRelationAccess(expr.field, fieldDef.type, restContext, memberAlias);
            return this.finalizeMemberSubquery(
                {
                    ...relation,
                    where: this.mergeWhere(relation.where, memberFilter),
                    selections: memberSelect ? [memberSelect] : relation.selections,
                },
                memberExists,
            );
        }
    }

    // wraps the innermost collection-predicate subquery with `exists`/`not exists` if requested
    private finalizeMemberSubquery(
        node: SelectQueryNode,
        memberExists: 'exists' | 'not exists' | undefined,
    ): OperationNode {
        if (!memberExists) {
            return node;
        }
        return UnaryOperationNode.create(OperatorNode.create(memberExists), node);
    }

    private mergeWhere(where: WhereNode | undefined, memberFilter: OperationNode | undefined) {
        if (!where) {
            return WhereNode.create(memberFilter ?? trueNode(this.dialect));
        }
        if (!memberFilter) {
            return where;
        }
        return WhereNode.create(conjunction(this.dialect, [where.where, memberFilter]));
    }

    @expr('null')
    // @ts-ignore
    private _null() {
        return ValueNode.createImmediate(null);
    }

    @expr('binary')
    // @ts-ignore
    private _binary(expr: BinaryExpression, context: ExpressionTransformerContext) {
        if (expr.op === '&&') {
            return conjunction(this.dialect, [this.transform(expr.left, context), this.transform(expr.right, context)]);
        } else if (expr.op === '||') {
            return disjunction(this.dialect, [this.transform(expr.left, context), this.transform(expr.right, context)]);
        }

        const op = expr.op;

        if (op === '?' || op === '!' || op === '^') {
            return this.transformCollectionPredicate(expr, context);
        }

        // An operand that reads a function's parameter is the argument, read where the function is
        // called. The operands are compiled each in its own context.
        const { expr: left, context: leftContext } = this.followParam(expr.left, context);
        const { expr: right, context: rightContext } = this.followParam(expr.right, context);
        if (isBeforeInvocation(left) || isBeforeInvocation(right)) {
            // a parameter given `before()`, compared as a whole
            this.rejectWholeBefore();
        }

        if (this.isAuthCall(left) || this.isAuthCall(right)) {
            // `auth()` is the same everywhere, so the other operand's context is used
            return this.transformAuthBinary(
                ExpressionUtils.binary(left, op, right),
                this.isAuthCall(left) ? rightContext : leftContext,
            );
        }

        const isWholeRow = (e: Expression) => ExpressionUtils.isThis(e) || ExpressionUtils.isBinding(e);
        if (
            (op === '==' || op === '!=') &&
            ((isWholeRow(left) && ExpressionUtils.isNull(right)) || (ExpressionUtils.isNull(left) && isWholeRow(right)))
        ) {
            // A row, `this` or a collection predicate's item, is never null. A function implemented in ZModel
            // that checks a model parameter for null reaches this when it's given one of them.
            return this.transformValue(op === '!=', 'Boolean');
        }

        if ((op === '==' || op === '!=') && !ExpressionUtils.isNull(left) && !ExpressionUtils.isNull(right)) {
            // Relations are compared by their ids (see `normalizeBinaryOperationOperands`), but a whole row,
            // `this` or a collection predicate's item, can't be compared yet. A function implemented in
            // ZModel that compares model parameters reaches this when it's given one of them.
            const wholeRow = isWholeRow(left) ? left : isWholeRow(right) ? right : undefined;
            if (wholeRow) {
                throw createUnsupportedError(
                    `Unsupported comparison in policy of model "${context.modelOrType}": ` +
                        `${ExpressionUtils.isThis(wholeRow) ? '`this`' : 'a collection predicate item'} can only be compared with \`auth()\` or null`,
                );
            }
        }

        // Enums are compared by member names, like in ORM filters and validation: values carry names, and
        // enum fields read from tables are converted to names (see `buildFieldRef`). The ORM turns the
        // common shapes back into comparisons of database values so that they stay index-friendly.
        const normalizedLeft = this.normalizeBinaryOperand(left, leftContext);
        const normalizedRight = this.normalizeBinaryOperand(right, rightContext);
        // compound operands are parenthesized, for every kind of comparison below
        const leftNode = this.parenthesizeOperand(this.transform(normalizedLeft, leftContext));

        if (op === 'in') {
            if (this.isNullNode(leftNode) || ExpressionUtils.isNull(right)) {
                // a null value is in no list, and a list from an omitted optional argument of a
                // function implemented in ZModel has no items
                return this.transformValue(false, 'Boolean');
            } else {
                if (this.isLiteralArray(normalizedRight)) {
                    // `in` with a list of literal values, e.g. `field in [1, 2, 3]` or
                    // `field in [ENUM_A, ENUM_B]`: emit a plain SQL `IN (...)` list on every
                    // dialect (instead of a dialect-specific array value) so that it stays
                    // index-friendly
                    if (normalizedRight.items.length === 0) {
                        return this.transformValue(false, 'Boolean');
                    }
                    return BinaryOperationNode.create(
                        leftNode,
                        OperatorNode.create('in'),
                        ValueListNode.create(normalizedRight.items.map((item) => this.transform(item, rightContext))),
                    );
                }

                const rightNode = this.parenthesizeOperand(this.transform(normalizedRight, rightContext));
                if (this.isNullNode(rightNode)) {
                    // A missing list, e.g. a list field missing from `auth()`, or `auth()` itself when
                    // nobody is signed in: whether the value is in it is unknown, so the result is null,
                    // and stays null when negated. (`= any(null)` would be null on PostgreSQL too, but
                    // SQLite and MySQL have no `any()`.)
                    return ValueNode.createImmediate(null);
                }
                if (ValueListNode.is(rightNode)) {
                    // simple `in` operator with a list of values, e.g. `field in [auth().x, 2]`
                    return BinaryOperationNode.create(leftNode, OperatorNode.create('in'), rightNode);
                } else {
                    // array contains, e.g. `field in arrayField`, `field in this.relation.arrayField` or
                    // `field in auth().arrayField` (array values are only lists on SQLite and MySQL)
                    if (SelectQueryNode.is(rightNode)) {
                        // RHS is a correlated subquery selecting an array column (e.g.
                        // `this.relation.arrayField`). As a scalar subquery it yields the
                        // array value, so membership must be tested with array-contains.
                        // `= ANY((subquery))` would instead treat the subquery as a row-set
                        // and compare the scalar against whole array rows (type error on pg).
                        const rightFieldDef = this.getFieldDefFromFieldRef(normalizedRight, rightContext);
                        return this.dialect
                            .buildArrayContains(
                                new ExpressionWrapper(rightNode),
                                new ExpressionWrapper(leftNode),
                                rightFieldDef?.type,
                            )
                            .toOperationNode();
                    }

                    // an array field of this model, or an array value
                    return BinaryOperationNode.create(
                        leftNode,
                        OperatorNode.create('='),
                        FunctionNode.create('any', [rightNode]),
                    );
                }
            }
        }

        const rightNode = this.parenthesizeOperand(this.transform(normalizedRight, rightContext));
        if (this.isNullNode(rightNode)) {
            return this.transformNullCheck(leftNode, expr.op);
        } else if (this.isNullNode(leftNode)) {
            return this.transformNullCheck(rightNode, expr.op);
        } else {
            const leftFieldDef = this.getFieldDefFromFieldRef(normalizedLeft, leftContext);
            const rightFieldDef = this.getFieldDefFromFieldRef(normalizedRight, rightContext);
            // Map ZModel operator to SQL operator string
            const sqlOp = op === '==' ? '=' : op;
            return this.dialect
                .buildComparison(
                    new ExpressionWrapper(leftNode),
                    leftFieldDef,
                    sqlOp,
                    new ExpressionWrapper(rightNode),
                    rightFieldDef,
                )
                .toOperationNode();
        }
    }

    // Wraps a compound operand of a comparison in parentheses, e.g. `(a or b) = false`: Kysely emits
    // `a or b = false`, which SQL reads as `a or (b = false)` (likewise with `in` and `is null`). A
    // function's body is such an operand when it's compared, as is a parenthesized expression written
    // in place. Values are left as they are: constant rules are detected from them.
    private parenthesizeOperand(node: OperationNode) {
        return AndNode.is(node) || OrNode.is(node) || UnaryOperationNode.is(node) || BinaryOperationNode.is(node)
            ? ParensNode.create(node)
            : node;
    }

    private transformNullCheck(expr: OperationNode, operator: BinaryOperator) {
        if (operator === '==' || operator === '!=') {
            // equality checks against null
            if (ValueNode.is(expr)) {
                if (expr.value === null) {
                    return operator === '==' ? trueNode(this.dialect) : falseNode(this.dialect);
                } else {
                    return operator === '==' ? falseNode(this.dialect) : trueNode(this.dialect);
                }
            } else {
                return operator === '=='
                    ? BinaryOperationNode.create(expr, OperatorNode.create('is'), ValueNode.createImmediate(null))
                    : BinaryOperationNode.create(expr, OperatorNode.create('is not'), ValueNode.createImmediate(null));
            }
        } else {
            // otherwise any comparison with null is null
            return ValueNode.createImmediate(null);
        }
    }

    private isLiteralArray(expr: Expression): expr is ArrayExpression {
        return expr.kind === 'array' && expr.items.every((item) => item.kind === 'literal' || item.kind === 'enum');
    }

    private normalizeBinaryOperand(expr: Expression, context: ExpressionTransformerContext) {
        // If relation fields are used directly in a comparison, normalize both sides to the
        // first id field (used for multiple). This applies whether the relation is SQL-backed
        // or carried as an auth/binding value object through a collection predicate, so a
        // comparison like `relation == binding.relation` reduces to `relation.id == binding.relation.id`.
        const relDef = this.getFieldDefFromFieldRef(expr, context);
        if (!relDef?.relation) {
            return expr;
        }
        const idFields = QueryUtils.requireIdFields(this.schema, relDef.type);
        return this.appendIdOrForeignKey(expr, idFields[0]!, context);
    }

    private transformCollectionPredicate(expr: BinaryExpression, context: ExpressionTransformerContext) {
        this.ensureCollectionPredicateOperator(expr.op);

        // A collection read from a function's parameter is the argument, read where the function is
        // called. The predicate itself is compiled in the function's body.
        const { expr: left, context: leftContext } = this.followParam(expr.left, context);
        if (ExpressionUtils.isNull(left)) {
            if (this.isReadFromOmittedTypeDef(expr.left, context)) {
                // A collection read from an omitted custom type value is null, like one read from a
                // missing value of `auth()`.
                return ValueNode.createImmediate(null);
            }
            // A collection from an omitted optional argument (or a relation of an omitted row) has no
            // items: none of them matches, and every one of them does.
            return this.transformValue(expr.op !== '?', 'Boolean');
        }
        if (ExpressionUtils.isMember(left) && isBeforeInvocation(left.receiver)) {
            // A collection read from `before()`, e.g. `post.comments?[...]` in the body of a function
            // called with `before()` for `post`. `before()` is a join of the row's own columns from
            // before the update, so its relations can't be iterated. The validator rejects
            // `before().comments?[...]` written in place, but can't see through a call. (Lists of
            // custom type values, i.e. JSON fields of the row, aren't supported in collection
            // predicates yet either.)
            throw createUnsupportedError(
                `\`before().${left.members.join('.')}\` is read, but only fields of the row itself can be read from \`before()\``,
            );
        }
        if (isBeforeInvocation(left)) {
            // `before()` itself as the collection, through a parameter iterated in a body: it's a
            // single row, which can only be read field by field
            this.rejectWholeBefore();
        }

        // Evaluate the collection as a value when it comes from `auth()` or when we're already
        // iterating a value tree. `this`-rooted collections are excluded: they are relations on
        // the `@@allow` model and must be resolved via SQL joins, not the in-memory value tree.
        // Collections rooted at a binding whose item is a row of an enclosing relation predicate
        // are excluded for the same reason.
        if (
            this.isAuthMember(left) ||
            (leftContext.contextValue &&
                !this.isThisRootedMember(left) &&
                !this.isSqlBackedBindingCollection(left, leftContext))
        ) {
            invariant(
                ExpressionUtils.isMember(left) || ExpressionUtils.isField(left),
                'expected member or field expression',
            );

            // LHS of the expression is evaluated as a value
            const evaluator = new ExpressionEvaluator();
            const receiver = evaluator.evaluate(left, {
                thisValue: leftContext.contextValue,
                auth: this.auth,
                bindingScope: this.getEvaluationBindingScope(leftContext.bindingScope),
                operation: leftContext.operation,
                thisType: leftContext.thisType,
            });

            // get LHS's type
            const baseType = this.isAuthMember(left)
                ? this.authType
                : ExpressionUtils.isMember(left) && ExpressionUtils.isBinding(left.receiver)
                  ? // an item of an enclosing collection predicate, whose type is the binding's
                    this.requireBindingScope(left.receiver, leftContext).type
                  : leftContext.modelOrType;
            const memberType = this.getMemberType(baseType, left);

            // transform the entire expression with a value LHS and the correct context type
            return this.transformValueCollectionPredicate(
                receiver,
                left === expr.left ? expr : ExpressionUtils.binary(left, expr.op, expr.right, expr.binding),
                { ...context, modelOrType: memberType },
            );
        }

        // otherwise, transform the expression with relation joins

        invariant(
            ExpressionUtils.isField(left) || ExpressionUtils.isMember(left),
            'left operand must be field or member access',
        );

        let newContextModel: string;
        const fieldDef = this.getFieldDefFromFieldRef(left, leftContext);
        if (fieldDef) {
            invariant(fieldDef.relation, `field is not a relation: ${JSON.stringify(left)}`);
            newContextModel = fieldDef.type;
        } else {
            invariant(
                ExpressionUtils.isMember(left) &&
                    (ExpressionUtils.isField(left.receiver) || ExpressionUtils.isBinding(left.receiver)),
                'left operand must be member access with field receiver',
            );
            if (ExpressionUtils.isField(left.receiver)) {
                // collection is a field access, context model is the field's type
                const fieldDef = QueryUtils.requireField(this.schema, leftContext.modelOrType, left.receiver.field);
                newContextModel = fieldDef.type;
            } else {
                // collection is a binding reference, get type from binding scope
                const binding = this.requireBindingScope(left.receiver, leftContext);
                newContextModel = binding.type;
            }

            for (const member of left.members) {
                const memberDef = QueryUtils.requireField(this.schema, newContextModel, member);
                newContextModel = memberDef.type;
            }
        }

        // alias of the innermost relation table that the predicate filter is compiled against; relation
        // tables are always given a unique alias so that they never shadow an enclosing table (which
        // matters for self-relations and for nested predicates traversing the same relation)
        const memberAlias = this.newRelationAlias(this.getLastMemberName(left));

        const bindingScope = expr.binding
            ? {
                  ...(context.bindingScope ?? {}),
                  [expr.binding]: { type: newContextModel, alias: memberAlias },
              }
            : context.bindingScope;

        let predicateFilter = this.transform(expr.right, {
            ...context,
            modelOrType: newContextModel,
            alias: memberAlias,
            // binding values (if any) remain available through `bindingScope`
            contextValue: undefined,
            bindingScope: bindingScope,
        });

        if (expr.op === '!') {
            predicateFilter = logicalNot(this.dialect, predicateFilter);
        }

        // `?` (some) => exists(select 1 ... where filter)
        // `!` (all)  => not exists(select 1 ... where not filter)
        // `^` (none) => not exists(select 1 ... where filter)
        // `exists` lets the database plan the predicate as a semi-join that can use indexes and
        // stop at the first match, unlike a correlated `count(1) > 0` aggregate
        const memberExists = match(expr.op)
            .with('?', () => 'exists' as const)
            .with('!', () => 'not exists' as const)
            .with('^', () => 'not exists' as const)
            .exhaustive();

        return this.transform(left, {
            ...leftContext,
            memberSelect: SelectionNode.create(
                AliasNode.create(ValueNode.createImmediate(1), IdentifierNode.create('_')),
            ),
            memberExists,
            memberFilter: predicateFilter,
            memberAlias,
        });
    }

    private getLastMemberName(expr: Expression) {
        if (ExpressionUtils.isField(expr)) {
            return expr.field;
        }
        invariant(ExpressionUtils.isMember(expr) && expr.members.length > 0, 'expected field or member expression');
        return expr.members[expr.members.length - 1]!;
    }

    /**
     * Allocates a table alias for a relation subquery, unique within this transformer. Aliasing every
     * relation subquery avoids the related table shadowing an enclosing one when the relation points
     * back to the same model (self-relation), including across nested collection predicates.
     * The counter is per transformer instance so the same policy always compiles to the same SQL.
     *
     * The alias is marked as a temp alias so the query executor compacts it (or at least shortens
     * it when it exceeds the database's identifier length limit), preventing PostgreSQL's 63-byte
     * truncation from collapsing two aliases derived from a long field name into the same name.
     */
    private newRelationAlias(field: string) {
        return QueryUtils.tmpAlias(`${field}$${++this.aliasCounter}`);
    }

    private ensureCollectionPredicateOperator(op: BinaryOperator): asserts op is CollectionPredicateOperator {
        invariant(CollectionPredicateOperator.includes(op as any), 'expected "?" or "!" or "^" operator');
    }

    private transformValueCollectionPredicate(
        receiver: any,
        expr: BinaryExpression,
        context: ExpressionTransformerContext,
    ) {
        if (!receiver) {
            return ValueNode.createImmediate(null);
        }

        this.ensureCollectionPredicateOperator(expr.op);

        // Parameters of a function implemented in ZModel are evaluated when their arguments don't depend on
        // where the function is called, so that the predicate is evaluated like when it's written in place
        // of the call.
        const params = this.evaluateValueParams(context);
        const visitor = new SchemaUtils.MatchingExpressionVisitor(
            (e) => ExpressionUtils.isThis(e) || (ExpressionUtils.isParam(e) && !Object.hasOwn(params, e.name)),
        );
        // functions are implemented as SQL, so a predicate calling one can't be evaluated directly;
        // neither can a predicate reading an item of an enclosing relation predicate, which only
        // exists in SQL
        if (
            !visitor.find(expr.right) &&
            !this.readsSqlBackedBinding(expr, context) &&
            !this.callsSqlFunction(expr.right)
        ) {
            // Right side only refers to the value tree, evaluate directly as an optimization. The collection
            // is the receiver already read, as it may have been read where a function was called (through a
            // parameter), in a context other than this one. (`$receiver` can't be a parameter's name.)
            const value = new ExpressionEvaluator().evaluate(
                ExpressionUtils.binary(ExpressionUtils.param('$receiver'), expr.op, expr.right, expr.binding),
                {
                    auth: this.auth,
                    thisValue: context.contextValue,
                    bindingScope: this.getEvaluationBindingScope(context.bindingScope),
                    params: Object.assign(Object.create(null), params, { $receiver: receiver }),
                    functions: this.schema.functions,
                    operation: context.operation,
                    thisType: context.thisType,
                },
            );
            return this.transformValue(value, 'Boolean');
        } else {
            // right side refers to `this`, need expand into a real filter
            // e.g.: `auth().profiles?[age == this.age], where `this` refer to the containing model
            invariant(Array.isArray(receiver), 'array value is expected');

            // for each LHS element, transform RHS
            // e.g.: `auth().profiles[age == this.age]`, each `auth().profiles` element (which is a value)
            // is used to build an expression for the RHS `age == this.age`
            // the transformation happens recursively for nested collection predicates
            const components = receiver.map((item) => {
                const bindingScope = expr.binding
                    ? {
                          ...(context.bindingScope ?? {}),
                          [expr.binding]: {
                              type: context.modelOrType,
                              alias: context.thisAlias ?? context.modelOrType,
                              value: item,
                          },
                      }
                    : context.bindingScope;

                return this.transform(expr.right, {
                    operation: context.operation,
                    thisType: context.thisType,
                    thisAlias: context.thisAlias,
                    thisIsCreateInput: context.thisIsCreateInput,
                    modelOrType: context.modelOrType,
                    contextValue: item,
                    bindingScope: bindingScope,
                    params: context.params,
                });
            });

            // compose the components based on the operator
            return (
                match(expr.op)
                    // some
                    .with('?', () => disjunction(this.dialect, components))
                    // every
                    .with('!', () => conjunction(this.dialect, components))
                    // none
                    .with('^', () => logicalNot(this.dialect, disjunction(this.dialect, components)))
                    .exhaustive()
            );
        }
    }

    // evaluates the parameters whose arguments are values that don't depend on where the function is
    // called: literals, `auth()` and what's read from it, `currentModel()`, `currentOperation()`, lists
    // of them, and calls of functions implemented in ZModel with such arguments that `ExpressionEvaluator`
    // can evaluate
    private evaluateValueParams(context: ExpressionTransformerContext) {
        const result: Record<string, unknown> = Object.create(null);
        for (const [name, binding] of Object.entries(context.params ?? {})) {
            const { expr, context: argContext } = this.followParam(ExpressionUtils.param(name), context);
            if (ExpressionUtils.isNull(expr)) {
                if (this.isOmittedNull(binding.param)) {
                    result[name] = null;
                }
            } else if (this.isContextFreeValue(expr)) {
                result[name] = new ExpressionEvaluator().evaluate(expr, {
                    auth: this.auth,
                    functions: this.schema.functions,
                    operation: argContext.operation,
                    // the model `currentModel()` returns where the argument is passed (see `transformCall`)
                    thisType: argContext.contextValue !== undefined ? argContext.thisType : argContext.modelOrType,
                });
            }
        }
        return result;
    }

    private isContextFreeValue(expr: Expression) {
        return !new SchemaUtils.MatchingExpressionVisitor(
            (e) =>
                ExpressionUtils.isThis(e) ||
                ExpressionUtils.isField(e) ||
                ExpressionUtils.isBinding(e) ||
                ExpressionUtils.isParam(e) ||
                (ExpressionUtils.isCall(e) && this.callsSqlFunction(e)),
        ).find(expr);
    }

    private getMemberType(receiverType: string, expr: MemberExpression | FieldExpression) {
        if (ExpressionUtils.isField(expr)) {
            const fieldDef = QueryUtils.requireField(this.schema, receiverType, expr.field);
            return fieldDef.type;
        } else {
            let currType = receiverType;
            for (const member of expr.members) {
                const fieldDef = QueryUtils.requireField(this.schema, currType, member);
                currType = fieldDef.type;
            }
            return currType;
        }
    }

    private transformAuthBinary(expr: BinaryExpression, context: ExpressionTransformerContext) {
        if (expr.op !== '==' && expr.op !== '!=') {
            throw createUnsupportedError(
                `Unsupported operator for \`auth()\` in policy of model "${context.modelOrType}": ${expr.op}`,
            );
        }

        let authExpr: Expression;
        let other: Expression;
        if (this.isAuthCall(expr.left)) {
            authExpr = expr.left;
            other = expr.right;
        } else {
            authExpr = expr.right;
            other = expr.left;
        }

        if (ExpressionUtils.isNull(other)) {
            return this.transformValue(expr.op === '==' ? !this.auth : !!this.auth, 'Boolean');
        } else {
            const authModel = QueryUtils.getModel(this.schema, this.authType);
            if (!authModel) {
                throw createUnsupportedError(
                    `Unsupported use of \`auth()\` in policy of model "${context.modelOrType}", comparing with \`auth()\` is only possible when auth type is a model`,
                );
            }

            const idFields = Object.values(authModel.fields)
                .filter((f) => f.id)
                .map((f) => f.name);
            invariant(idFields.length > 0, 'auth type model must have at least one id field');

            // convert `auth() == other` into `auth().id == other.id`, or `auth().id == other's fk`
            // when `other` is a to-one relation owning the foreign key
            const conditions = idFields.map((fieldName) =>
                ExpressionUtils.binary(
                    ExpressionUtils.member(authExpr, [fieldName]),
                    '==',
                    this.appendIdOrForeignKey(other, fieldName, context),
                ),
            );
            let result = this.buildAnd(conditions);
            if (expr.op === '!=') {
                result = this.buildLogicalNot(result);
            }
            return this.transform(result, context);
        }
    }

    private makeOrAppendMember(other: Expression, fieldName: string): Expression {
        if (ExpressionUtils.isMember(other)) {
            return ExpressionUtils.member(other.receiver, [...other.members, fieldName]);
        } else {
            return ExpressionUtils.member(other, [fieldName]);
        }
    }

    /**
     * Appends `idField` to a relation expression, i.e. `relation` -> `relation.id`. When the relation
     * is SQL-backed, to-one, and owns the foreign key referencing `idField`, the terminal hop is
     * replaced with the foreign key column instead (`relation.id` -> `relationId`), which avoids a
     * correlated subquery into the related table that would only read back the same value.
     */
    private appendIdOrForeignKey(
        relationExpr: Expression,
        idField: string,
        context: ExpressionTransformerContext,
    ): Expression {
        if (this.isSqlBackedRef(relationExpr, context)) {
            const resolved = this.resolveFieldRef(relationExpr, context);
            const relation = resolved?.fieldDef.relation;
            if (relation && !resolved.fieldDef.array && relation.fields && relation.references) {
                const idx = relation.references.indexOf(idField);
                const fk = idx >= 0 ? relation.fields[idx] : undefined;
                if (fk) {
                    return this.replaceLastMember(relationExpr, fk);
                }
            }
        }
        return this.makeOrAppendMember(relationExpr, idField);
    }

    // replaces the terminal segment of a field/member expression with `fieldName`
    private replaceLastMember(expr: Expression, fieldName: string): Expression {
        if (ExpressionUtils.isMember(expr)) {
            return ExpressionUtils.member(expr.receiver, [...expr.members.slice(0, -1), fieldName]);
        } else {
            invariant(ExpressionUtils.isField(expr), 'expected field or member expression');
            return ExpressionUtils.field(fieldName);
        }
    }

    // whether a field/member expression is compiled to SQL column references (as opposed to
    // being evaluated against an in-memory value tree, e.g. `auth()` members or value bindings)
    private isSqlBackedRef(expr: Expression, context: ExpressionTransformerContext): boolean {
        if (ExpressionUtils.isField(expr)) {
            return !context.contextValue;
        }
        if (ExpressionUtils.isMember(expr)) {
            if (ExpressionUtils.isThis(expr.receiver)) {
                return true;
            }
            if (ExpressionUtils.isField(expr.receiver)) {
                return !context.contextValue;
            }
            if (ExpressionUtils.isBinding(expr.receiver)) {
                return context.bindingScope?.[expr.receiver.name]?.value === undefined;
            }
        }
        return false;
    }

    // whether `expr` is a collection read from a binding whose item is a row of an enclosing relation
    // predicate (only known in SQL), rather than an in-memory value binding
    private isSqlBackedBindingCollection(expr: Expression, context: ExpressionTransformerContext): boolean {
        if (!ExpressionUtils.isMember(expr) || !ExpressionUtils.isBinding(expr.receiver)) {
            return false;
        }
        const scope = context.bindingScope;
        const binding = scope && Object.hasOwn(scope, expr.receiver.name) ? scope[expr.receiver.name] : undefined;
        return !!binding && binding.value === undefined;
    }

    // whether the right-hand side of the value collection predicate `expr` reads a binding whose item
    // is a row of an enclosing relation predicate. `expr.binding` and the bindings of nested collection
    // predicates shadow enclosing bindings of the same name in their right-hand side.
    private readsSqlBackedBinding(expr: BinaryExpression, context: ExpressionTransformerContext): boolean {
        const scope = context.bindingScope;
        if (!scope) {
            return false;
        }
        const shadowed: string[] = expr.binding ? [expr.binding] : [];
        let found = false;
        const visitor = new (class extends SchemaUtils.ExpressionVisitor {
            protected override visitBinary(e: BinaryExpression) {
                const left = this.visit(e.left);
                if (left?.abort) {
                    return left;
                }
                if (!e.binding) {
                    return this.visit(e.right);
                }
                shadowed.push(e.binding);
                const right = this.visit(e.right);
                shadowed.pop();
                return right;
            }

            protected override visitBinding(e: BindingExpression) {
                const binding = Object.hasOwn(scope, e.name) ? scope[e.name] : undefined;
                if (binding && binding.value === undefined && !shadowed.includes(e.name)) {
                    found = true;
                    return { abort: true } as const;
                }
                return undefined;
            }
        })();
        visitor.visit(expr.right);
        return found;
    }

    private transformValue(value: unknown, type: BuiltinType): OperationNode {
        if (value === true) {
            return trueNode(this.dialect);
        } else if (value === false) {
            return falseNode(this.dialect);
        } else if (Array.isArray(value)) {
            return this.dialect
                .buildArrayValue(
                    value.map((v) => new ExpressionWrapper(this.transformValue(v, type))),
                    type,
                )
                .toOperationNode();
        } else {
            const transformed = this.dialect.transformInput(value, type, false) ?? null;
            if (transformed === null || (typeof transformed !== 'string' && typeof transformed !== 'object')) {
                // null and simple non-string primitives can be immediate values
                return ValueNode.createImmediate(transformed);
            } else {
                // strings, and values like binary data that can't be written into the SQL text
                return ValueNode.create(transformed);
            }
        }
    }

    @expr('unary')
    // @ts-ignore
    private _unary(expr: UnaryExpression, context: ExpressionTransformerContext) {
        // only '!' operator for now
        invariant(expr.op === '!', 'only "!" operator is supported');
        return logicalNot(this.dialect, this.transform(expr.operand, context));
    }

    @expr('call')
    // @ts-ignore
    private _call(expr: CallExpression, context: ExpressionTransformerContext) {
        if (isBeforeInvocation(expr)) {
            // a parameter given `before()`, read as a whole
            this.rejectWholeBefore();
        }
        const funcDef = this.getOwn(this.schema.functions, expr.function);
        if (funcDef?.body) {
            return this.transformFunctionBody(funcDef, expr, context);
        }
        const result = this.transformCall(expr, context);
        return result.toOperationNode();
    }

    private rejectWholeBefore(): never {
        throw createUnsupportedError(
            "Only fields of the row itself can be read from `before()`, it can't be used as a whole",
        );
    }

    /**
     * Compiles a call of a function implemented in ZModel: its body, with its parameters bound to
     * the call's arguments. An argument is compiled where the body reads it, in the context of the
     * call, so that it means there what it means where it's passed.
     */
    private transformFunctionBody(funcDef: FunctionDef, expr: CallExpression, context: ExpressionTransformerContext) {
        // drop the collection predicate settings of the enclosing expression
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { memberFilter, memberSelect, memberExists, memberAlias, ...callContext } = context;
        // without a prototype, so that any name is an own property (e.g. `__proto__`)
        const params: Record<string, ParamBinding> = Object.create(null);
        funcDef.params.forEach((param, i) => {
            // an omitted optional argument is null
            params[param.name] = {
                arg: expr.args?.[i] ?? ExpressionUtils._null(),
                context: callContext,
                param,
            };
        });
        invariant(funcDef.body, 'function has no body');
        // The body reads no fields of its own outside of collection predicates, and sees none of the
        // caller's collection predicate bindings.
        return this.transform(funcDef.body, {
            ...callContext,
            // Called on an item of a collection predicate over a value, the model in scope is the
            // policy's (see `transformCall`), which the body keeps after dropping the item.
            ...(context.contextValue !== undefined ? { modelOrType: context.thisType, alias: context.thisAlias } : {}),
            contextValue: undefined,
            bindingScope: undefined,
            params,
        });
    }

    /**
     * Resolves an expression that reads a parameter of a function implemented in ZModel, i.e., the
     * parameter or a member of it, to the argument (or a member of it) and the context it's compiled
     * in, following parameters passed on to other functions. Other expressions are returned as is.
     */
    private followParam(
        expr: Expression,
        context: ExpressionTransformerContext,
    ): { expr: Expression; context: ExpressionTransformerContext } {
        if (ExpressionUtils.isParam(expr)) {
            const param = this.getOwn(context.params, expr.name);
            invariant(param, `parameter not found: ${expr.name}`);
            return this.followParam(param.arg, param.context);
        } else if (ExpressionUtils.isMember(expr)) {
            const receiver = this.followParam(expr.receiver, context);
            if (receiver.expr !== expr.receiver) {
                if (ExpressionUtils.isNull(receiver.expr)) {
                    // a member of an omitted optional argument
                    return receiver;
                }
                return {
                    expr: ExpressionUtils.isMember(receiver.expr)
                        ? ExpressionUtils.member(receiver.expr.receiver, [...receiver.expr.members, ...expr.members])
                        : ExpressionUtils.member(receiver.expr, expr.members),
                    context: receiver.context,
                };
            }
        }
        return { expr, context };
    }

    private transformCall(expr: CallExpression, context: ExpressionTransformerContext) {
        const func = this.getFunctionImpl(expr.function);
        const customFuncDef = this.getOwn(this.schema.functions, expr.function);
        if (!func) {
            throw createUnsupportedError(
                customFuncDef
                    ? `Custom function "${expr.function}" is declared in the schema but doesn't have an implementation. ` +
                          `Please provide one in the "functions" option of the client.`
                    : `Function not implemented: ${expr.function}`,
            );
        }

        // arguments that read a function's parameters are compiled where the function is called
        const followedArgs = (expr.args ?? []).map((arg) => this.followParam(arg, context));

        let args: unknown[];
        if (customFuncDef) {
            args = followedArgs.map((arg, i) =>
                this.transformCustomFunctionArg(arg.expr, customFuncDef.params[i], arg.context),
            );
        } else {
            // array functions compare elements, so enum fields are compared by member names like in `_binary`
            const compares = ['has', 'hasSome', 'hasEvery'].includes(expr.function);
            args = followedArgs.map((arg) => this.transformCallArg(arg.expr, arg.context, compares));
        }

        const functionContext = {
            client: this.client,
            // The model in scope: inside a collection predicate over a relation, it's the model of the
            // items. Items of a collection predicate over a value aren't rows of a model in scope, so
            // it's the model of the policy, like when `ExpressionEvaluator` evaluates the predicate.
            model: (context.contextValue !== undefined ? context.thisType : context.modelOrType) as GetModels<Schema>,
            operation: context.operation,
        };
        const result = func(
            this.eb,
            args as Parameters<ZModelFunction<Schema>>[1],
            {
                ...functionContext,
                // Custom functions don't get `dialect` or `modelAlias`: they read the current row
                // through their arguments.
                ...(customFuncDef ? {} : { dialect: this.dialect, modelAlias: context.alias ?? context.modelOrType }),
            } as Parameters<ZModelFunction<Schema>>[2],
        );

        if (customFuncDef) {
            const node = result.toOperationNode();
            // Wrap the result in parentheses so that operator precedence can't change its meaning
            // when it's combined with the rest of the policy, e.g. `a OR b` followed by `AND c`.
            // Plain values are left unwrapped: constant `true`/`false` rules are detected from them.
            return new ExpressionWrapper(ValueNode.is(node) || ParensNode.is(node) ? node : ParensNode.create(node));
        }
        return result;
    }

    private getFunctionImpl(functionName: string) {
        // check built-in functions and implementations of custom functions
        let func = this.getOwn(
            this.clientOptions.functions as Record<string, ZModelFunction<Schema>> | undefined,
            functionName,
        );
        if (!func) {
            // check plugins
            for (const plugin of this.clientOptions.plugins ?? []) {
                func = this.getOwn(plugin.functions, functionName) as unknown as ZModelFunction<Schema> | undefined;
                if (func) {
                    break;
                }
            }
        }
        return func;
    }

    // whether the type is a custom type whose values are JSON objects
    private isTypedJson(type: string) {
        return QueryUtils.isTypeDef(this.schema, type) && !QueryUtils.isPrimitiveTypeDef(this.schema, type);
    }

    // looks up by name without reaching inherited members like `toString`
    private getOwn<T>(map: Record<string, T> | undefined, name: string): T | undefined {
        return map && Object.hasOwn(map, name) ? map[name] : undefined;
    }

    private transformCallArg(
        arg: Expression,
        context: ExpressionTransformerContext,
        compared = false,
    ): OperandExpression<any> {
        if (ExpressionUtils.isField(arg) && !context.contextValue) {
            // Field references are passed as-is, without translating to joins, etc. They're qualified
            // with their table: one passed to a function's parameter can be read in a subquery of its
            // body, where an unqualified name could refer to a column of the subquery's table.
            const alias = context.alias ?? context.modelOrType;
            const fieldDef = QueryUtils.getField(this.schema, context.modelOrType, arg.field);
            if (fieldDef?.computed) {
                // a computed field is an expression, inlined like where it's read in a comparison
                return new ExpressionWrapper(
                    this.buildFieldRef(context.modelOrType, arg.field, alias, { storedValues: compared }),
                );
            }
            if (fieldDef?.originModel && fieldDef.originModel !== context.modelOrType && !fieldDef.relation) {
                // a field inherited from a delegate base model is in the base table (which yields enum
                // member names, like `buildFieldRef`)
                return new ExpressionWrapper(
                    this.buildDelegateBaseFieldSelect(context.modelOrType, alias, arg.field, fieldDef.originModel),
                );
            }
            const ref = this.eb.ref(`${alias}.${arg.field}`);
            if (compared && fieldDef && !this.readsCreateInput(context)) {
                return new ExpressionWrapper(this.asEnumName(fieldDef, ref.toOperationNode()));
            }
            return ref;
        } else {
            return new ExpressionWrapper(this.transform(arg, context));
        }
    }

    // #region custom function arguments

    // Checks if the expression calls a function that `ExpressionEvaluator` can't evaluate: any but `auth()`,
    // `currentModel()`, `currentOperation()`, and functions implemented in ZModel whose bodies call none,
    // with no omitted arguments that aren't null there (see `isOmittedNull`).
    private callsSqlFunction(expr: Expression): boolean {
        return new SchemaUtils.MatchingExpressionVisitor((e) => {
            if (!ExpressionUtils.isCall(e) || EVALUATED_BUILTINS.includes(e.function)) {
                return false;
            }
            const funcDef = this.getOwn(this.schema.functions, e.function);
            return (
                !funcDef?.body ||
                funcDef.params.slice(e.args?.length ?? 0).some((param) => !this.isOmittedNull(param)) ||
                this.callsSqlFunction(funcDef.body)
            );
        }).find(expr);
    }

    // whether the collection is read from a parameter of a custom type, e.g. `p.tags` (with `p` omitted)
    private isReadFromOmittedTypeDef(expr: Expression, context: ExpressionTransformerContext) {
        if (!ExpressionUtils.isMember(expr) || !ExpressionUtils.isParam(expr.receiver)) {
            return false;
        }
        const binding = this.getOwn(context.params, expr.receiver.name);
        return !!binding && this.isTypedJson(binding.param.type);
    }

    // Whether an omitted optional argument of the parameter is evaluated in JavaScript as null, like a
    // missing value of `auth()`. Compiled as SQL, an omitted list is a collection with no items, and an
    // omitted row one whose fields are all null, with no related rows: `ExpressionEvaluator` can't tell
    // them from null.
    private isOmittedNull(param: ParamDef) {
        return !param.array && !QueryUtils.getModel(this.schema, param.type);
    }

    /**
     * Transforms an argument of a custom function into what its implementation receives, as determined
     * by the declared parameter type: a model is passed as a handle for reading the row's fields, a
     * list of models as a handle for querying the rows, and anything else as a SQL expression. A
     * parameter of type "Any" takes the argument by the argument's own type.
     */
    private transformCustomFunctionArg(
        arg: Expression,
        param: ParamDef | undefined,
        context: ExpressionTransformerContext,
    ): unknown {
        // drop the collection predicate settings of the enclosing expression
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { memberFilter, memberSelect, memberExists, memberAlias, ...argContext } = context;

        if (param?.type === 'Any') {
            // "Any" takes the argument as its own type says: a row as a handle, a custom type value as
            // JSON, and anything else as a SQL expression
            const objectType = this.resolveObjectType(arg, argContext);
            if (objectType) {
                param = { ...param, type: objectType.type, array: objectType.array };
            }
        }

        if (param && QueryUtils.getModel(this.schema, param.type)) {
            if (ExpressionUtils.isNull(arg)) {
                // No row, e.g. an omitted optional argument of a function implemented in ZModel. Like
                // `auth()` when nobody is signed in, it's a row whose fields are all null.
                return param.array
                    ? this.makeModelListArgFromValue(param.type, null)
                    : this.makeModelArgFromValue(param.type, null);
            }
            if (isBeforeInvocation(arg)) {
                return this.makeModelArgFromBefore(param.type, arg, argContext);
            }
            const valueSource = this.resolveValueSource(arg, argContext);
            if (param.array) {
                return valueSource
                    ? this.makeModelListArgFromValue(param.type, valueSource.value)
                    : this.makeModelListArgFromRelation(param.type, arg, argContext);
            } else {
                return valueSource
                    ? this.makeModelArgFromValue(param.type, valueSource.value)
                    : this.makeModelArgFromQuery(param.type, arg, argContext);
            }
        }

        if (param && this.isTypedJson(param.type)) {
            // Custom type values are passed as JSON:
            // - from `auth()`: a JSON parameter
            // - from a field: the column, cast to JSON. The cast is needed when the row isn't read
            //   from a table (the entity being created, `before()`), where the value is JSON text.
            const valueSource = this.resolveValueSource(arg, argContext);
            return valueSource
                ? new ExpressionWrapper(this.transformJsonValue(valueSource.value))
                : this.dialect.castJson(this.transformArgExpression(arg, argContext));
        }

        const objectType = this.resolveObjectType(arg, argContext);
        if (objectType) {
            // a model or custom type value needs a parameter declared with that type, or "Any"
            throw createUnsupportedError(
                param
                    ? `A value of model or custom type "${objectType.type}" is passed to parameter "${param.name}" declared as "${param.type}". ` +
                          `Declare the parameter with the model or custom type to receive it.`
                    : `A value of model or custom type "${objectType.type}" is passed as an extra argument that the function doesn't declare.`,
            );
        }

        if (param?.array && ExpressionUtils.isArray(arg) && arg.items.length === 0) {
            // an empty list literal has no element type, so use the parameter's
            return this.dialect.buildArrayValue([], param.type);
        }

        // Scalar arguments are compiled like any other policy expression: columns are qualified with
        // their table, inherited fields are read from the delegate base table, and enum fields are
        // converted to member names.
        return this.transformArgExpression(arg, argContext);
    }

    // compiles an expression passed to a custom function
    private transformArgExpression(expr: Expression, context: ExpressionTransformerContext) {
        return new ExpressionWrapper(this.transform(expr, context));
    }

    // The model or custom type of an argument that is a row, a list of rows, or a custom type value,
    // e.g. `this`, `auth()`, a relation or a JSON field. Undefined for a scalar.
    private resolveObjectType(
        arg: Expression,
        context: ExpressionTransformerContext,
    ): { type: string; array: boolean } | undefined {
        let type: string;
        let members: string[];
        if (ExpressionUtils.isThis(arg)) {
            return { type: context.thisType, array: false };
        } else if (this.isAuthCall(arg)) {
            return { type: this.authType, array: false };
        } else if (ExpressionUtils.isBinding(arg)) {
            return { type: this.requireBindingScope(arg, context).type, array: false };
        } else if (ExpressionUtils.isField(arg)) {
            type = context.modelOrType;
            members = [arg.field];
        } else if (ExpressionUtils.isMember(arg)) {
            if (ExpressionUtils.isThis(arg.receiver)) {
                type = context.thisType;
                members = arg.members;
            } else if (this.isAuthCall(arg.receiver)) {
                type = this.authType;
                members = arg.members;
            } else if (ExpressionUtils.isBinding(arg.receiver)) {
                type = this.requireBindingScope(arg.receiver, context).type;
                members = arg.members;
            } else if (ExpressionUtils.isField(arg.receiver)) {
                type = context.modelOrType;
                members = [arg.receiver.field, ...arg.members];
            } else {
                return undefined;
            }
        } else {
            return undefined;
        }

        let array = false;
        for (const member of members) {
            const fieldDef = QueryUtils.requireField(this.schema, type, member);
            type = fieldDef.type;
            array = !!fieldDef.array;
        }
        return QueryUtils.getModel(this.schema, type) ||
            (QueryUtils.isTypeDef(this.schema, type) && !QueryUtils.isPrimitiveTypeDef(this.schema, type))
            ? { type, array }
            : undefined;
    }

    /**
     * Resolves an expression that is read from a plain value instead of from the database: `auth()`,
     * its members, and fields of a value that a collection predicate is iterating. Returns `undefined`
     * if the expression is read from the database.
     */
    private resolveValueSource(arg: Expression, context: ExpressionTransformerContext): { value: unknown } | undefined {
        if (this.isAuthCall(arg)) {
            return { value: this.auth };
        }

        if (ExpressionUtils.isField(arg)) {
            return context.contextValue ? { value: context.contextValue[arg.field] } : undefined;
        }

        if (ExpressionUtils.isBinding(arg)) {
            // an item of a collection predicate over a value, e.g. `auth().memberships`
            const scope = this.requireBindingScope(arg, context);
            return scope.value !== undefined ? { value: scope.value } : undefined;
        }

        if (ExpressionUtils.isMember(arg)) {
            let root: any;
            if (this.isAuthCall(arg.receiver)) {
                root = this.auth;
            } else if (ExpressionUtils.isBinding(arg.receiver)) {
                const scope = this.requireBindingScope(arg.receiver, context);
                if (scope.value === undefined) {
                    return undefined;
                }
                root = scope.value;
            } else if (ExpressionUtils.isField(arg.receiver) && context.contextValue) {
                root = context.contextValue[arg.receiver.field];
            } else {
                return undefined;
            }
            return { value: arg.members.reduce((curr, member) => curr?.[member], root) };
        }

        return undefined;
    }

    // appends a member to an expression that refers to a row
    private appendMember(expr: Expression, member: string): Expression {
        return ExpressionUtils.isMember(expr)
            ? ExpressionUtils.member(expr.receiver, [...expr.members, member])
            : ExpressionUtils.member(expr, [member]);
    }

    private requireCustomFunctionArgField(model: string, field: string, kind: 'field' | 'relation') {
        const fieldDef = QueryUtils.getField(this.schema, model, field);
        if (!fieldDef) {
            throw createUnsupportedError(`Field "${field}" doesn't exist in model "${model}"`);
        }
        if (kind === 'field' && fieldDef.relation) {
            throw createUnsupportedError(
                `Field "${field}" of model "${model}" is a relation, use "relation('${field}')" to access it`,
            );
        }
        if (kind === 'relation' && !fieldDef.relation) {
            throw createUnsupportedError(
                `Field "${field}" of model "${model}" is not a relation, use "field('${field}')" to access it`,
            );
        }
        return fieldDef;
    }

    /**
     * Makes the handle for a model-typed argument that is read from the database: `this`, a to-one
     * relation, or a chain of those. Its fields are compiled the same way as member accesses.
     */
    private makeModelArgFromQuery(model: string, expr: Expression, context: ExpressionTransformerContext) {
        return {
            model,
            field: (name: string) => {
                this.requireCustomFunctionArgField(model, name, 'field');
                return this.transformArgExpression(this.appendMember(expr, name), context);
            },
            relation: (name: string): unknown => {
                const fieldDef = this.requireCustomFunctionArgField(model, name, 'relation');
                const relationExpr = this.appendMember(expr, name);
                return fieldDef.array
                    ? this.makeModelListArgFromRelation(fieldDef.type, relationExpr, context)
                    : this.makeModelArgFromQuery(fieldDef.type, relationExpr, context);
            },
        };
    }

    /**
     * Makes the handle for `before()` passed as a model-typed argument: the entity as it was before
     * the update, which only has its own (scalar) fields.
     */
    private makeModelArgFromBefore(model: string, expr: Expression, context: ExpressionTransformerContext) {
        return {
            model,
            field: (name: string) => {
                const fieldDef = this.requireCustomFunctionArgField(model, name, 'field');
                // the values are loaded with enum fields already read as member names
                const value = this.transformArgExpression(this.appendMember(expr, name), context);
                // and with JSON as text
                return this.isTypedJson(fieldDef.type) ? this.dialect.castJson(value) : value;
            },
            relation: (name: string): unknown => {
                this.requireCustomFunctionArgField(model, name, 'relation');
                throw createUnsupportedError(
                    `Relation "${name}" can't be read from "before()": only the entity's own fields are available as they were before the update.`,
                );
            },
        };
    }

    /**
     * Makes the handle for a model-typed argument that is a plain value: `auth()` or a member of it, or
     * null for no row, like an omitted optional argument.
     */
    private makeModelArgFromValue(model: string, value: any) {
        return {
            model,
            field: (name: string) => {
                const fieldDef = this.requireCustomFunctionArgField(model, name, 'field');
                return new ExpressionWrapper(this.transformFieldValue(value?.[name], fieldDef));
            },
            relation: (name: string): unknown => {
                const fieldDef = this.requireCustomFunctionArgField(model, name, 'relation');
                return fieldDef.array
                    ? this.makeModelListArgFromValue(fieldDef.type, value?.[name])
                    : this.makeModelArgFromValue(fieldDef.type, value?.[name]);
            },
        };
    }

    /**
     * Makes the handle for a model-list-typed argument that is a to-many relation.
     */
    private makeModelListArgFromRelation(model: string, expr: Expression, context: ExpressionTransformerContext) {
        return {
            model,
            query: (alias?: string) => this.buildRelationListQueryBuilder(expr, context, this.resolveListAlias(alias)),
        };
    }

    /**
     * Default alias for the rows returned by a model list's `query()`. The `$` keeps it from
     * clashing with a model name.
     */
    private static readonly DEFAULT_LIST_ALIAS = '$query';

    // Gets the alias for the rows of a model list's `query()`. A custom alias must be a plain
    // identifier that isn't a model name, so it can't clash with the row being checked (which is
    // referred to by its model name, or by a generated alias containing `$`).
    private resolveListAlias(alias: string | undefined) {
        if (alias === undefined) {
            return ExpressionTransformer.DEFAULT_LIST_ALIAS;
        }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias) || QueryUtils.getModel(this.schema, alias)) {
            throw createUnsupportedError(
                `"${alias}" can't be used as the alias of a model list's query: ` +
                    `it has to be an identifier other than the name of a model.`,
            );
        }
        return alias;
    }

    private toSelectQueryBuilder(queryNode: SelectQueryNode) {
        return createSelectQueryBuilder({
            queryId: createQueryId(),
            executor: NOOP_QUERY_EXECUTOR,
            queryNode,
        }) as SelectQueryBuilder<any, any, any>;
    }

    /**
     * Builds the query builder returned by `query()` for a to-many relation, with the rows aliased
     * as `alias`.
     */
    private buildRelationListQueryBuilder(expr: Expression, context: ExpressionTransformerContext, alias: string) {
        const relationModel = this.resolveRelationListModel(expr, context);
        const modelDef = QueryUtils.requireModel(this.schema, relationModel);
        const fields = QueryUtils.getModelFields(this.schema, relationModel, { inherited: true });

        // The model's table can be queried directly unless:
        // - polymorphism: inherited fields live in the delegate base models' tables
        // - enum mapping: an enum column stores `@map`-ed values instead of member names
        const inheritsFields = !!modelDef.baseModel;
        const convertsEnums = fields.some((fieldDef) => {
            // `asEnumName` returns the column as is when its stored values need no conversion
            const column = ColumnNode.create(fieldDef.name);
            return this.asEnumName(fieldDef, column) !== column;
        });
        if (!inheritsFields && !convertsEnums) {
            // Query the table directly. Wrapping it in a subquery would keep PostgreSQL from
            // planning an `EXISTS` over it as a join.
            const query = this.buildRelationListQuery(expr, context, alias);
            return this.toSelectQueryBuilder(query);
        }

        // polymorphism: join the base models' tables
        const tableAlias = this.newRelationAlias('list');
        let rows = this.toSelectQueryBuilder(this.buildRelationListQuery(expr, context, tableAlias));
        for (let base = modelDef.baseModel; base; base = QueryUtils.requireModel(this.schema, base).baseModel) {
            rows = this.dialect.buildDelegateJoin(relationModel, tableAlias, base, rows);
        }

        // select every field under its own name, and use the result as a derived table
        rows = rows.select(
            fields.map((fieldDef) => {
                // polymorphism: an inherited field is read from the joined table of its base model
                const table = this.dialect.delegateFieldAlias(relationModel, tableAlias, fieldDef);
                const column = this.dialect.fieldRef(fieldDef.originModel ?? relationModel, fieldDef.name, table);
                // enum mapping: an enum field is read as member names
                const value = this.asEnumName(fieldDef, column.toOperationNode());
                return new ExpressionWrapper(value).as(fieldDef.name);
            }),
        );
        return this.eb.selectFrom(rows.as(alias));
    }

    // gets the row that a chain of relations starts from, and the relations to follow from it
    private resolveRelationListPath(expr: Expression, context: ExpressionTransformerContext) {
        if (ExpressionUtils.isField(expr)) {
            return { fromModel: context.modelOrType, fromAlias: context.alias, members: [expr.field] };
        }
        invariant(ExpressionUtils.isMember(expr), 'expected field or member expression');
        if (ExpressionUtils.isThis(expr.receiver)) {
            return { fromModel: context.thisType, fromAlias: context.thisAlias, members: expr.members };
        }
        if (ExpressionUtils.isBinding(expr.receiver)) {
            const scope = this.requireBindingScope(expr.receiver, context);
            return { fromModel: scope.type, fromAlias: scope.alias, members: expr.members };
        }
        invariant(ExpressionUtils.isField(expr.receiver), 'expected receiver to be a field expression');
        return {
            fromModel: context.modelOrType,
            fromAlias: context.alias,
            members: [expr.receiver.field, ...expr.members],
        };
    }

    // gets the model that a chain of relations ends at
    private resolveRelationListModel(expr: Expression, context: ExpressionTransformerContext) {
        const { fromModel, members } = this.resolveRelationListPath(expr, context);
        return members.reduce((model, member) => QueryUtils.requireField(this.schema, model, member).type, fromModel);
    }

    // builds `SELECT FROM <relation model> AS <relationAlias> WHERE <join condition with the owning row>`
    private buildRelationListQuery(
        expr: Expression,
        context: ExpressionTransformerContext,
        relationAlias: string,
    ): SelectQueryNode {
        const { fromModel, fromAlias, members } = this.resolveRelationListPath(expr, context);

        const toBuilder = (queryNode: SelectQueryNode) => this.toSelectQueryBuilder(queryNode);
        const existsIn = (query: SelectQueryBuilder<any, any, any>) =>
            this.eb.exists(query.select(sql.lit(1).as('$exists')));

        // For a chain like `a.b.items`, the query selects from the last relation (`items`). The
        // relations before it (always to-one) become nested `EXISTS` conditions, so only the last
        // relation's columns are visible to the implementation:
        //
        //   FROM <last> WHERE EXISTS (
        //     SELECT FROM <previous> WHERE <previous joins last> AND EXISTS (
        //       ... SELECT FROM <first> WHERE <first joins the row being checked>))
        let model = fromModel;
        let alias = fromAlias;
        let path: SelectQueryBuilder<any, any, any> | undefined;

        for (const [index, member] of members.entries()) {
            const fieldDef = QueryUtils.requireField(this.schema, model, member);
            const isLast = index === members.length - 1;
            const hopAlias = isLast ? relationAlias : this.newRelationAlias(member);
            const hopContext = { ...context, modelOrType: model, alias, contextValue: undefined };
            const hop = this.transformRelationAccess(member, fieldDef.type, hopContext, hopAlias);

            if (!path) {
                // first relation: joined with the row being checked
                path = toBuilder(hop);
            } else if (!hop.joins?.length) {
                // move the join condition into the previous relation's query
                invariant(hop.where, 'expected a join condition');
                path = toBuilder({ ...hop, where: undefined }).where(
                    existsIn(path.where(new ExpressionWrapper<any, any, SqlBool>(hop.where.where))),
                );
            } else {
                // A many-to-many relation is joined through its join table, so its condition can't
                // be moved. Match the rows by id instead.
                const matchAlias = this.newRelationAlias(member);
                let match = toBuilder(this.transformRelationAccess(member, fieldDef.type, hopContext, matchAlias));
                for (const idField of QueryUtils.requireIdFields(this.schema, fieldDef.type)) {
                    match = match.whereRef(`${matchAlias}.${idField}`, '=', `${hopAlias}.${idField}`);
                }
                path = this.eb
                    .selectFrom(`${fieldDef.type} as ${hopAlias}`)
                    .where(existsIn(path.where(existsIn(match))));
            }

            model = fieldDef.type;
            alias = hopAlias;
        }

        invariant(path, 'expected at least one relation');
        return path.toOperationNode();
    }

    /**
     * Makes the handle for a model-list-typed argument that is a plain value: a list from `auth()`, or
     * null for no rows, like an omitted optional argument. The items are queried from a `VALUES`
     * table holding their non-relation fields.
     */
    private makeModelListArgFromValue(model: string, value: unknown) {
        return {
            model,
            query: (alias?: string) => {
                const items: any[] = Array.isArray(value) ? value : [];
                const modelDef = QueryUtils.requireModel(this.schema, model);
                const fields = Object.values(modelDef.fields).filter((f) => !f.relation && !f.computed);
                const toRow = (item: any) =>
                    fields.map((f) => {
                        const fieldValue = item?.[f.name];
                        return fieldValue === undefined || fieldValue === null
                            ? null
                            : this.dialect.transformInput(fieldValue, f.type as BuiltinType, !!f.array, f);
                    });
                // a values table needs at least one row
                const rows = items.length > 0 ? items.map(toRow) : [toRow(undefined)];
                // select the columns by name, so the rows look the same as a relation's
                const valuesAlias = this.newRelationAlias(model);
                const values = this.eb
                    .selectFrom(this.dialect.buildValuesTableSelect(fields, rows).as(valuesAlias))
                    .select(fields.map((f) => sql.ref(`${valuesAlias}.${f.name}`).as(f.name)));
                return this.eb.selectFrom(
                    (items.length > 0 ? values : values.where(sql.lit(false))).as(this.resolveListAlias(alias)),
                );
            },
        };
    }

    // transforms the value of a field of a plain object
    private transformFieldValue(value: unknown, fieldDef: FieldDef): OperationNode {
        if (value === undefined || value === null) {
            return ValueNode.createImmediate(null);
        }
        if (
            QueryUtils.isTypeDef(this.schema, fieldDef.type) &&
            !QueryUtils.isPrimitiveTypeDef(this.schema, fieldDef.type)
        ) {
            return this.transformJsonValue(value);
        }
        return this.transformValue(value, fieldDef.type as BuiltinType);
    }

    // Turns a custom type value into a JSON parameter. It's cast to JSON (even when null) so that
    // the database's JSON operators work on it.
    private transformJsonValue(value: unknown): OperationNode {
        const json = value === undefined || value === null ? sql.lit(null) : sql.val(JSON.stringify(value));
        return this.dialect.castJson(json).toOperationNode();
    }

    // #endregion

    @expr('member')
    // @ts-ignore
    private _member(expr: MemberExpression, context: ExpressionTransformerContext) {
        if (ExpressionUtils.isBinding(expr.receiver)) {
            // if the binding has a plain value in the scope, evaluate directly
            const scope = this.requireBindingScope(expr.receiver, context);
            if (scope.value !== undefined) {
                return this.valueMemberAccess(scope.value, expr, scope.type);
            }
        }

        // `auth()` member access
        if (this.isAuthCall(expr.receiver)) {
            return this.valueMemberAccess(this.auth, expr, this.authType);
        }

        // member of a field of the value being evaluated, e.g., `user.name` of an item of `auth().memberships`
        if (ExpressionUtils.isField(expr.receiver) && context.contextValue) {
            const fieldDef = QueryUtils.requireField(this.schema, context.modelOrType, expr.receiver.field);
            return this.valueMemberAccess(context.contextValue[expr.receiver.field], expr, fieldDef.type);
        }

        // `before()` member access
        if (isBeforeInvocation(expr.receiver)) {
            // policy handler creates a join table named `$before` using entity value before update,
            // we can directly reference the column from there
            invariant(context.operation === 'post-update', 'before() can only be used in post-update policy');
            if (
                expr.members.length > 1 ||
                QueryUtils.getField(this.schema, context.thisType, expr.members[0]!)?.relation
            ) {
                // checked by the validator, except for a parameter given `before()` in a function's body
                throw createUnsupportedError(
                    `\`before().${expr.members.join('.')}\` is read, but only fields of the row itself can be read from \`before()\``,
                );
            }
            return ReferenceNode.create(ColumnNode.create(expr.members[0]!), TableNode.create('$before'));
        }

        invariant(
            ExpressionUtils.isField(expr.receiver) ||
                ExpressionUtils.isThis(expr.receiver) ||
                ExpressionUtils.isBinding(expr.receiver),
            'expect receiver to be field expression, collection predicate binding, or "this"',
        );

        let members = expr.members;
        let receiver: OperationNode;
        let receiverAlias: string;
        let startType: string | undefined;
        const { memberFilter, memberSelect, memberExists, memberAlias, ...restContext } = context;

        if (ExpressionUtils.isThis(expr.receiver)) {
            if (expr.members.length === 1) {
                // `this.relation` case, equivalent to field access; keep memberFilter/memberSelect
                // so `_field` can build the collection-predicate subquery (count/filter)
                return this._field(ExpressionUtils.field(expr.members[0]!), {
                    ...context,
                    alias: context.thisAlias,
                    modelOrType: context.thisType,
                    thisType: context.thisType,
                    contextValue: undefined,
                });
            } else {
                // transform the first segment into a relation access, then continue with the rest of
                // the members; root the chain at the correct context model (thisType/thisAlias)
                const firstMemberFieldDef = QueryUtils.requireField(this.schema, context.thisType, expr.members[0]!);
                receiverAlias = this.newRelationAlias(expr.members[0]!);
                receiver = this.transformRelationAccess(
                    expr.members[0]!,
                    firstMemberFieldDef.type,
                    {
                        ...restContext,
                        alias: context.thisAlias,
                        modelOrType: context.thisType,
                        contextValue: undefined,
                    },
                    receiverAlias,
                );
                members = expr.members.slice(1);
                // startType should be the type of the relation access
                startType = firstMemberFieldDef.type;
            }
        } else if (ExpressionUtils.isBinding(expr.receiver)) {
            if (expr.members.length === 1) {
                const bindingScope = this.requireBindingScope(expr.receiver, context);
                // `binding.relation` case, equivalent to field access
                return this._field(ExpressionUtils.field(expr.members[0]!), {
                    ...context,
                    modelOrType: bindingScope.type,
                    alias: bindingScope.alias,
                    thisType: context.thisType,
                    contextValue: undefined,
                });
            } else {
                // transform the first segment into a relation access, then continue with the rest of the members
                const bindingScope = this.requireBindingScope(expr.receiver, context);
                const firstMemberFieldDef = QueryUtils.requireField(this.schema, bindingScope.type, expr.members[0]!);
                receiverAlias = this.newRelationAlias(expr.members[0]!);
                receiver = this.transformRelationAccess(
                    expr.members[0]!,
                    firstMemberFieldDef.type,
                    {
                        ...restContext,
                        modelOrType: bindingScope.type,
                        alias: bindingScope.alias,
                    },
                    receiverAlias,
                );
                members = expr.members.slice(1);
                // startType should be the type of the relation access
                startType = firstMemberFieldDef.type;
            }
        } else {
            // field receiver, pass the alias to use for the relation table via `memberAlias`
            invariant(ExpressionUtils.isField(expr.receiver), 'expected receiver to be a field expression');
            receiverAlias = this.newRelationAlias(expr.receiver.field);
            receiver = this.transform(expr.receiver, { ...restContext, memberAlias: receiverAlias });
        }

        invariant(SelectQueryNode.is(receiver), 'expected receiver to be select query');

        if (startType === undefined) {
            if (ExpressionUtils.isField(expr.receiver)) {
                const receiverField = QueryUtils.requireField(this.schema, context.modelOrType, expr.receiver.field);
                startType = receiverField.type;
            } else {
                // "this." case - already handled above if members were sliced
                startType = context.thisType;
            }
        }

        // traverse forward to collect member types and assign table aliases for each hop
        const memberFields: { fromModel: string; fromAlias: string; fieldDef: FieldDef; alias: string }[] = [];
        let currType = startType;
        let currAlias = receiverAlias;
        for (const member of members) {
            const fieldDef = QueryUtils.requireField(this.schema, currType, member);
            const alias = fieldDef.relation ? this.newRelationAlias(member) : currAlias;
            memberFields.push({ fieldDef, fromModel: currType, fromAlias: currAlias, alias });
            currType = fieldDef.type;
            currAlias = alias;
        }

        let currNode: OperationNode | undefined = undefined;

        for (let i = members.length - 1; i >= 0; i--) {
            const member = members[i]!;
            const { fieldDef, fromModel, fromAlias, alias } = memberFields[i]!;

            if (fieldDef.relation) {
                const relation = this.transformRelationAccess(
                    member,
                    fieldDef.type,
                    {
                        ...restContext,
                        modelOrType: fromModel,
                        alias: fromAlias,
                    },
                    // the innermost relation uses the alias the collection predicate filter (if any)
                    // was compiled against
                    i === members.length - 1 ? (memberAlias ?? alias) : alias,
                );

                if (currNode) {
                    const outer: SelectQueryNode = {
                        ...relation,
                        selections: [
                            SelectionNode.create(AliasNode.create(currNode, IdentifierNode.create(members[i + 1]!))),
                        ],
                    };
                    currNode = outer;
                } else {
                    // inner most member, merge with member filter from the context
                    currNode = this.finalizeMemberSubquery(
                        {
                            ...relation,
                            where: this.mergeWhere(relation.where, memberFilter),
                            selections: memberSelect ? [memberSelect] : relation.selections,
                        },
                        memberExists,
                    );
                }
            } else {
                invariant(i === members.length - 1, 'plain field access must be the last segment');
                invariant(!currNode, 'plain field access must be the last segment');

                currNode = this.buildFieldRef(fromModel, member, fromAlias);
            }
        }

        return {
            ...receiver,
            selections: [SelectionNode.create(AliasNode.create(currNode!, IdentifierNode.create('_')))],
        };
    }

    private requireBindingScope(expr: BindingExpression, context: ExpressionTransformerContext) {
        const binding = context.bindingScope?.[expr.name];
        invariant(binding, `binding not found: ${expr.name}`);
        return binding;
    }

    private valueMemberAccess(receiver: any, expr: MemberExpression, receiverType: string): OperationNode {
        if (!receiver) {
            return ValueNode.createImmediate(null);
        }

        invariant(expr.members.length > 0, 'member expression must have at least one member');

        let curr: any = receiver;
        let currType = receiverType;
        for (let i = 0; i < expr.members.length; i++) {
            const field = expr.members[i]!;
            curr = curr?.[field];
            if (curr === undefined) {
                curr = ValueNode.createImmediate(null);
                break;
            }
            currType = QueryUtils.requireField(this.schema, currType, field).type;
            if (i === expr.members.length - 1) {
                // last segment (which is the value), make sure it's transformed
                curr = this.transformValue(curr, currType as BuiltinType);
            }
        }
        return curr;
    }

    /**
     * Builds a `SELECT ... FROM <relationModel> AS <relationAlias> WHERE <join condition>` subquery
     * for accessing relation `field` from the current context model. The related table is always
     * aliased so that it never shadows the outer table (which matters for self-relations).
     */
    private transformRelationAccess(
        field: string,
        relationModel: string,
        context: ExpressionTransformerContext,
        relationAlias = this.newRelationAlias(field),
    ): SelectQueryNode {
        const m2m = QueryUtils.getManyToManyRelation(this.schema, context.modelOrType, field);
        if (m2m) {
            return this.transformManyToManyRelationAccess(m2m, context, relationAlias);
        }

        const fromModel = context.modelOrType;
        const relationFieldDef = QueryUtils.requireField(this.schema, fromModel, field);
        const { keyPairs, ownedByModel } = QueryUtils.getRelationForeignKeyFieldPairs(this.schema, fromModel, field);

        let condition: OperationNode;
        if (ownedByModel) {
            // `fromModel` owns the fk

            condition = conjunction(
                this.dialect,
                keyPairs.map(({ fk, pk }) => {
                    let fkRef: OperationNode = ReferenceNode.create(
                        ColumnNode.create(fk),
                        TableNode.create(context.alias ?? fromModel),
                    );
                    let pkRef: OperationNode = ReferenceNode.create(
                        ColumnNode.create(pk),
                        TableNode.create(relationAlias),
                    );
                    if (relationFieldDef.originModel && relationFieldDef.originModel !== fromModel) {
                        // the fk is looked up like other inherited fields, which yields enum member names,
                        // so the referenced key is compared by names too
                        fkRef = this.buildDelegateBaseFieldSelect(
                            fromModel,
                            context.alias ?? fromModel,
                            fk,
                            relationFieldDef.originModel,
                        );
                        pkRef = this.asEnumName(QueryUtils.requireField(this.schema, relationModel, pk), pkRef);
                    }
                    return BinaryOperationNode.create(fkRef, OperatorNode.create('='), pkRef);
                }),
            );
        } else {
            // `relationModel` owns the fk
            condition = conjunction(
                this.dialect,
                keyPairs.map(({ fk, pk }) =>
                    BinaryOperationNode.create(
                        ReferenceNode.create(ColumnNode.create(pk), TableNode.create(context.alias ?? fromModel)),
                        OperatorNode.create('='),
                        ReferenceNode.create(ColumnNode.create(fk), TableNode.create(relationAlias)),
                    ),
                ),
            );
        }

        return {
            kind: 'SelectQueryNode',
            from: FromNode.create([
                AliasNode.create(TableNode.create(relationModel), IdentifierNode.create(relationAlias)),
            ]),
            where: WhereNode.create(condition),
        };
    }

    private transformManyToManyRelationAccess(
        m2m: NonNullable<ReturnType<typeof QueryUtils.getManyToManyRelation>>,
        context: ExpressionTransformerContext,
        relationAlias: string,
    ) {
        const eb = expressionBuilder<any, any>();
        // alias the join table too so that nested traversals through the same relation don't shadow
        const joinTableAlias = `${relationAlias}$join`;
        const relationQuery = eb
            .selectFrom(`${m2m.otherModel} as ${relationAlias}`)
            // inner join with join table and additionally filter by the parent model
            .innerJoin(`${m2m.joinTable} as ${joinTableAlias}`, (join) =>
                join
                    // relation model pk to join table fk
                    .onRef(`${relationAlias}.${m2m.otherPKName}`, '=', `${joinTableAlias}.${m2m.otherFkName}`)
                    // parent model pk to join table fk
                    .onRef(
                        `${joinTableAlias}.${m2m.parentFkName}`,
                        '=',
                        `${context.alias ?? context.modelOrType}.${m2m.parentPKName}`,
                    ),
            );
        return relationQuery.toOperationNode();
    }

    private createColumnRef(column: string, context: ExpressionTransformerContext) {
        return this.buildFieldRef(context.modelOrType, column, context.alias ?? context.modelOrType, {
            // the create input carries enum member names already
            storedValues: !this.readsCreateInput(context),
        });
    }

    /**
     * Builds a reference to a scalar field of `model` whose table is aliased as `modelAlias`.
     * Handles regular columns, `@computed` fields (inlined via the dialect), and fields inherited
     * from a delegate base model (looked up from the base table with a correlated subquery).
     */
    private buildFieldRef(
        model: string,
        field: string,
        modelAlias: string,
        { storedValues = true }: { storedValues?: boolean } = {},
    ): OperationNode {
        const fieldDef = QueryUtils.requireField(this.schema, model, field);

        rejectParameterizedComputedField(fieldDef, model);

        if (!fieldDef.originModel || fieldDef.originModel === model) {
            const ref = fieldDef.computed
                ? this.dialect.fieldRef(model, field, modelAlias).toOperationNode()
                : ReferenceNode.create(ColumnNode.create(field), TableNode.create(modelAlias));
            // enums are compared by member names (see `_binary`)
            return storedValues ? this.asEnumName(fieldDef, ref) : ref;
        }

        // For inherited fields in delegate sub-types, use a correlated subquery against the
        // base table. For create operations the VALUES table contains the sub-type's own
        // fields and its id FK, so the subquery can look up the base record (already inserted
        // in the same transaction) to resolve inherited field values correctly.
        return this.buildDelegateBaseFieldSelect(model, modelAlias, field, fieldDef.originModel);
    }

    // convert transformer's binding scope to equivalent expression evaluator binding scope
    private getEvaluationBindingScope(scope?: BindingScope) {
        if (!scope) {
            return undefined;
        }

        const result: Record<string, any> = {};
        for (const [key, value] of Object.entries(scope)) {
            if (value.value !== undefined) {
                result[key] = value.value;
            }
        }

        return Object.keys(result).length > 0 ? result : undefined;
    }

    private buildDelegateBaseFieldSelect(model: string, modelAlias: string, field: string, baseModel: string) {
        const idFields = QueryUtils.requireIdFields(this.client.$schema, model);
        return {
            kind: 'SelectQueryNode',
            from: FromNode.create([TableNode.create(baseModel)]),
            selections: [
                // the base model owns the field, so a computed field is evaluated against the base table
                SelectionNode.create(this.buildFieldRef(baseModel, field, baseModel) as SelectionNode['selection']),
            ],
            where: WhereNode.create(
                conjunction(
                    this.dialect,
                    idFields.map((idField) =>
                        BinaryOperationNode.create(
                            ReferenceNode.create(ColumnNode.create(idField), TableNode.create(baseModel)),
                            OperatorNode.create('='),
                            ReferenceNode.create(ColumnNode.create(idField), TableNode.create(modelAlias)),
                        ),
                    ),
                ),
            ),
        } satisfies SelectQueryNode;
    }

    private isAuthCall(value: unknown): value is CallExpression {
        return ExpressionUtils.isCall(value) && value.function === 'auth';
    }

    private isAuthMember(expr: Expression) {
        return ExpressionUtils.isMember(expr) && this.isAuthCall(expr.receiver);
    }

    private isThisRootedMember(expr: Expression) {
        return ExpressionUtils.isMember(expr) && ExpressionUtils.isThis(expr.receiver);
    }

    private isNullNode(node: OperationNode) {
        return ValueNode.is(node) && node.value === null;
    }

    private buildLogicalNot(result: Expression): Expression {
        return ExpressionUtils.unary('!', result);
    }

    private buildAnd(conditions: BinaryExpression[]): Expression {
        if (conditions.length === 0) {
            return ExpressionUtils.literal(true);
        } else if (conditions.length === 1) {
            return conditions[0]!;
        } else {
            return conditions.reduce((acc, condition) => ExpressionUtils.binary(acc, '&&', condition));
        }
    }

    // converts stored values of an enum field to member names (a no-op for other fields); computed fields
    // aren't converted: the ORM takes what their expression yields as member names (it doesn't map them)
    private asEnumName(fieldDef: FieldDef, node: OperationNode) {
        return QueryUtils.isEnum(this.schema, fieldDef.type) && !fieldDef.computed
            ? this.dialect.buildEnumName(fieldDef.type, node, !!fieldDef.array)
            : node;
    }

    /**
     * Whether fields resolve against the entity being created (see `thisIsCreateInput`), whose input
     * values carry enum member names rather than stored values. That's the case at the top level of
     * the rule, for bare fields and `this.field`; inside a collection predicate (incl. on
     * self-relations, which are aliased differently) fields refer to stored rows.
     */
    private readsCreateInput(context: ExpressionTransformerContext) {
        return (
            !!context.thisIsCreateInput &&
            context.modelOrType === context.thisType &&
            context.alias === context.thisAlias
        );
    }

    private getFieldDefFromFieldRef(expr: Expression, context: ExpressionTransformerContext): FieldDef | undefined {
        return this.resolveFieldRef(expr, context)?.fieldDef;
    }

    // resolves a field/member expression to the terminal field's definition together with the
    // model that declares it
    private resolveFieldRef(
        expr: Expression,
        context: ExpressionTransformerContext,
    ): { model: string; fieldDef: FieldDef } | undefined {
        // `this.foo` references belong to `thisType` (the outer model in collection-predicate
        // contexts); everything else uses `modelOrType`.
        const model =
            ExpressionUtils.isMember(expr) && ExpressionUtils.isThis(expr.receiver)
                ? context.thisType
                : context.modelOrType;

        const resolveField = (currModel: string, field: string) => {
            const fieldDef = QueryUtils.getField(this.schema, currModel, field);
            return fieldDef ? { model: currModel, fieldDef } : undefined;
        };

        // walks a chain of member names from `startModel`, treating all but the last segment as
        // relation hops, and returns the terminal field's FieldDef; returns undefined if any
        // segment is missing or an intermediate hop is not a relation.
        const walkRelationChain = (startModel: string, members: string[]) => {
            let currModel = startModel;
            for (let i = 0; i < members.length - 1; i++) {
                const hopDef = QueryUtils.getField(this.schema, currModel, members[i]!);
                if (!hopDef?.relation) return undefined;
                currModel = hopDef.type;
            }
            return resolveField(currModel, members[members.length - 1]!);
        };

        if (ExpressionUtils.isField(expr)) {
            return resolveField(model, expr.field);
        } else if (ExpressionUtils.isMember(expr)) {
            if (ExpressionUtils.isThis(expr.receiver)) {
                // `this.<...>.field` chain rooted at the `this` model.
                return walkRelationChain(model, expr.members);
            } else if (ExpressionUtils.isBinding(expr.receiver)) {
                // `binding.<...>.field` chain rooted at a collection-predicate binding.
                const binding = this.requireBindingScope(expr.receiver, context);
                return walkRelationChain(binding.type, expr.members);
            } else if (ExpressionUtils.isField(expr.receiver)) {
                // relation chain access (e.g. `owner.id`, `user.profile.uuid_field`): the field
                // receiver is the first hop, so native-type info (@db.*) on the terminal field is
                // available for casting in buildComparison.
                return walkRelationChain(model, [expr.receiver.field, ...expr.members]);
            } else if (this.isAuthCall(expr.receiver)) {
                // `auth().<...>.field` chain rooted at the auth model. Resolving the terminal
                // field lets buildComparison see matching native types on both sides (e.g.
                // `userId == auth().id` with both `@db.Uuid`) and skip casting the column,
                // which would otherwise defeat index usage.
                return walkRelationChain(this.authType, expr.members);
            }
        }
        return undefined;
    }
}
