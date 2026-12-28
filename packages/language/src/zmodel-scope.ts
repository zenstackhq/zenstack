import {
    AstUtils,
    Cancellation,
    DefaultScopeComputation,
    DefaultScopeProvider,
    EMPTY_SCOPE,
    MultiMap,
    StreamScope,
    UriUtils,
    interruptAndCheck,
    type AstNode,
    type AstNodeDescription,
    type LangiumCoreServices,
    type LangiumDocument,
    type ReferenceInfo,
    type Scope,
} from 'langium';
import { match } from 'ts-pattern';
import {
    AttributeArg,
    BinaryExpr,
    DataModel,
    Expression,
    MemberAccessExpr,
    isAttributeArg,
    isCollectionPredicateBinding,
    isDataField,
    isDataFieldAttribute,
    isDataModel,
    isEnumField,
    isFunctionDecl,
    isFunctionParam,
    isInvocationExpr,
    isMemberAccessExpr,
    isModel,
    isReferenceExpr,
    isThisExpr,
    isTypeDef,
} from './ast';
import { PLUGIN_MODULE_NAME, STD_LIB_MODULE_NAME } from './constants';
import {
    getAllFields,
    getAllLoadedAndReachableDataModelsAndTypeDefs,
    getAuthDecl,
    getRecursiveBases,
    isAuthInvocation,
    isBeforeInvocation,
    isCollectionPredicate,
    resolveImportUri,
} from './utils';

/**
 * Custom Langium ScopeComputation implementation which adds enum fields into global scope
 */
export class ZModelScopeComputation extends DefaultScopeComputation {
    constructor(private readonly services: LangiumCoreServices) {
        super(services);
    }

    override async collectExportedSymbols(
        document: LangiumDocument<AstNode>,
        cancelToken?: Cancellation.CancellationToken | undefined,
    ): Promise<AstNodeDescription[]> {
        const result = await super.collectExportedSymbols(document, cancelToken);

        // add enum fields so they can be globally resolved across modules
        for (const node of AstUtils.streamAllContents(document.parseResult.value)) {
            if (cancelToken) {
                await interruptAndCheck(cancelToken);
            }
            if (isEnumField(node)) {
                const desc = this.services.workspace.AstNodeDescriptionProvider.createDescription(
                    node,
                    node.name,
                    document,
                );
                result.push(desc);
            }
        }

        return result;
    }

    protected override addLocalSymbol(
        node: AstNode,
        document: LangiumDocument<AstNode>,
        symbols: MultiMap<AstNode, AstNodeDescription>,
    ) {
        super.addLocalSymbol(node, document, symbols);
        if (isDataModel(node) || isTypeDef(node)) {
            // add base fields to the scope recursively
            const bases = getRecursiveBases(node, true, this.services.shared.workspace.LangiumDocuments);
            for (const base of bases) {
                for (const field of base.fields) {
                    symbols.add(node, this.descriptions.createDescription(field, this.nameProvider.getName(field)));
                }
            }
        }
    }
}

export class ZModelScopeProvider extends DefaultScopeProvider {
    constructor(private readonly services: LangiumCoreServices) {
        super(services);
    }

    protected override getGlobalScope(referenceType: string, context: ReferenceInfo): Scope {
        const model = AstUtils.getContainerOfType(context.container, isModel);
        if (!model) {
            return EMPTY_SCOPE;
        }

        const importedUris = model.imports.map(resolveImportUri).filter((url) => !!url);

        const importedElements = this.indexManager.allElements(referenceType).filter(
            (des) =>
                // allow current document
                UriUtils.equals(des.documentUri, model.$document?.uri) ||
                // allow stdlib
                des.documentUri.path.endsWith(STD_LIB_MODULE_NAME) ||
                // allow plugin models
                des.documentUri.path.endsWith(PLUGIN_MODULE_NAME) ||
                // allow imported documents
                importedUris.some((importedUri) => UriUtils.equals(des.documentUri, importedUri)),
        );
        return new StreamScope(importedElements);
    }

    override getScope(context: ReferenceInfo): Scope {
        if (isMemberAccessExpr(context.container) && context.container.operand && context.property === 'member') {
            return this.getMemberAccessScope(context);
        }

        if (isReferenceExpr(context.container) && context.property === 'target') {
            // when reference expression is resolved inside a collection predicate, the scope is the collection
            const containerCollectionPredicate = getCollectionPredicateContext(context.container);
            if (containerCollectionPredicate) {
                return this.getCollectionPredicateScope(context, containerCollectionPredicate);
            }

            // @relation(fields: [], references: [])
            // `references` should include the target model's fields instead of the current model's
            const targetModel = this.getTransitiveFieldReferenceTargetModel(context);
            if (targetModel) {
                return this.getTransitiveFieldReferenceScope(targetModel);
            }
        }

        return super.getScope(context);
    }

    private getMemberAccessScope(context: ReferenceInfo) {
        const referenceType = this.reflection.getReferenceType(context);
        const globalScope = this.getGlobalScope(referenceType, context);
        const node = context.container as MemberAccessExpr;

        // typedef's fields are only added to the scope for values read from `auth()` (see `readsTypeDefValue`)
        // or if the member access resides inside a typedef
        const allowTypeDefScope =
            this.readsTypeDefValue(node.operand) || !!AstUtils.getContainerOfType(node, isTypeDef);

        return match(node.operand)
            .when(isReferenceExpr, (operand) => {
                // operand is a reference, it can only be a model/type-def field
                const ref = operand.target.ref;
                return match(ref)
                    .when(isDataField, (r) =>
                        // build a scope with model/typedef members
                        this.createScopeForContainer(r.type.reference?.ref, globalScope, allowTypeDefScope),
                    )
                    .when(isCollectionPredicateBinding, (r) =>
                        // build a scope from the collection predicate's collection, whose items are
                        // custom type values if it's read from `auth()` or a custom type parameter
                        this.createScopeForCollectionPredicateCollection(
                            r.$container.left,
                            globalScope,
                            allowTypeDefScope,
                        ),
                    )
                    .when(isFunctionParam, (r) =>
                        // a parameter of a function, referenced in its body: build a scope with the
                        // members of its model or custom type
                        r.type.array
                            ? EMPTY_SCOPE
                            : this.createScopeForContainer(r.type.reference?.ref, globalScope, true),
                    )
                    .otherwise(() => EMPTY_SCOPE);
            })
            .when(isMemberAccessExpr, (operand) => {
                // operand is a member access, it must be resolved to a non-array model/typedef type
                const ref = operand.member.ref;
                if (isDataField(ref) && !ref.type.array) {
                    return this.createScopeForContainer(ref.type.reference?.ref, globalScope, allowTypeDefScope);
                }
                return EMPTY_SCOPE;
            })
            .when(isThisExpr, () => {
                // operand is `this`, resolve to the containing model
                return this.createScopeForContainingModel(node, globalScope);
            })
            .when(isInvocationExpr, (operand) => {
                // deal with member access from `auth()` and `future()

                if (isAuthInvocation(operand)) {
                    // resolve to `User` or `@@auth` decl
                    return this.createScopeForAuth(node, globalScope);
                }

                if (isBeforeInvocation(operand)) {
                    // resolve `before()` to the containing model
                    return this.createScopeForContainingModel(node, globalScope);
                }
                return EMPTY_SCOPE;
            })
            .otherwise(() => EMPTY_SCOPE);
    }

    private getCollectionPredicateScope(context: ReferenceInfo, collectionPredicate: BinaryExpr): Scope {
        // walk up to collect all collection predicate bindings, which are all available in the scope
        let currPredicate: BinaryExpr | undefined = collectionPredicate;
        const bindingStack: AstNode[] = [];
        while (currPredicate) {
            if (currPredicate.binding) {
                bindingStack.unshift(currPredicate.binding);
            }
            currPredicate = AstUtils.getContainerOfType(currPredicate.$container, isCollectionPredicate);
        }

        const globalScope = this.getGlobalScope(this.reflection.getReferenceType(context), context);
        const collection = collectionPredicate.left;

        // TODO: full support of typedef member access
        // typedef's fields are only added to the scope for values read from `auth()` (see `readsTypeDefValue`)
        const allowTypeDefScope = this.readsTypeDefValue(collection);

        const funcDecl = AstUtils.getContainerOfType(collectionPredicate, isFunctionDecl);
        if (funcDecl) {
            // Inside a function's body, names are looked up in: bindings -> the function's parameters ->
            // the collection's fields -> global scope. The parameters are names the body declares, so
            // they take precedence over the fields of the items, which are reachable through a binding.
            const collectionScope = this.createScopeForCollectionPredicateCollection(
                collection,
                globalScope,
                allowTypeDefScope,
            );
            const paramsScope = this.createScopeForNodes(funcDecl.params, collectionScope);
            return bindingStack.reduce((scope, binding) => this.createScopeForNodes([binding], scope), paramsScope);
        }

        // build a scope chain: global scope -> bindings' scope -> collection scope
        const parentScope = bindingStack.reduce(
            (scope, binding) => this.createScopeForNodes([binding], scope),
            globalScope,
        );

        const collectionScope = this.createScopeForCollectionPredicateCollection(
            collection,
            parentScope,
            allowTypeDefScope,
        );

        return collectionScope;
    }

    // Whether the expression reads a custom type value whose members are in scope: one read from `auth()`,
    // or from a custom type parameter of a function (which holds a value read from `auth()`, checked where
    // the function is called), directly, through members, or as an item of a collection predicate over a
    // collection read from one (through its binding, or a field of it read without one). A custom type field of a model is a JSON column instead, which policies
    // don't read.
    private readsTypeDefValue(expr: Expression): boolean {
        let curr: Expression = expr;
        while (isMemberAccessExpr(curr)) {
            curr = curr.operand;
        }
        if (isAuthInvocation(curr)) {
            return true;
        }
        if (!isReferenceExpr(curr)) {
            return false;
        }
        const ref = curr.target.ref;
        if (isCollectionPredicateBinding(ref)) {
            return this.readsTypeDefValue(ref.$container.left);
        }
        if (isDataField(ref)) {
            // a field read without a binding in a collection predicate is a field of its items
            const predicate = this.getEnclosingCollectionPredicate(curr);
            return !!predicate && this.readsTypeDefValue(predicate.left);
        }
        return isFunctionParam(ref) && isTypeDef(ref.type.reference?.ref);
    }

    // gets the innermost collection predicate whose predicate (right side) contains the node
    private getEnclosingCollectionPredicate(node: AstNode) {
        let child = node;
        for (let parent = node.$container; parent; child = parent, parent = parent.$container) {
            if (isCollectionPredicate(parent) && parent.right === child) {
                return parent;
            }
        }
        return undefined;
    }

    private createScopeForCollectionPredicateCollection(
        collection: Expression,
        globalScope: Scope,
        allowTypeDefScope: boolean,
    ) {
        return match(collection)
            .when(isReferenceExpr, (expr) => {
                // collection is a reference - model or typedef field
                const ref = expr.target.ref;
                if (isDataField(ref)) {
                    return this.createScopeForContainer(ref.type.reference?.ref, globalScope, allowTypeDefScope);
                }
                if (isFunctionParam(ref)) {
                    // a list parameter of a function, referenced in its body
                    return this.createScopeForContainer(ref.type.reference?.ref, globalScope, true);
                }
                return EMPTY_SCOPE;
            })
            .when(isMemberAccessExpr, (expr) => {
                // collection is a member access, it can only be resolved to a model or typedef field
                const ref = expr.member.ref;
                if (isDataField(ref)) {
                    return this.createScopeForContainer(ref.type.reference?.ref, globalScope, allowTypeDefScope);
                }
                return EMPTY_SCOPE;
            })
            .when(isInvocationExpr, (expr) => {
                const returnTypeDecl = expr.function.ref?.returnType.reference?.ref;
                if (isDataModel(returnTypeDecl)) {
                    return this.createScopeForContainer(returnTypeDecl, globalScope, allowTypeDefScope);
                } else {
                    return EMPTY_SCOPE;
                }
            })
            .when(isAuthInvocation, (expr) => {
                return this.createScopeForAuth(expr, globalScope);
            })
            .otherwise(() => EMPTY_SCOPE);
    }

    private getTransitiveFieldReferenceScope(dm: DataModel) {
        return this.createScope(
            getAllFields(dm).map((field) => this.descriptions.createDescription(field, field.name)),
        );
    }

    private getTransitiveFieldReferenceTargetModel(context: ReferenceInfo) {
        let current: AstNode | undefined = context.container;
        while (current) {
            if (isAttributeArg(current)) {
                const attr = current.$container;
                if (!isDataFieldAttribute(attr)) {
                    return undefined;
                }

                const decl = attr.decl.ref;
                if (!decl) {
                    return undefined;
                }

                const param = current.name
                    ? decl.params.find((p) => p.name === (current as AttributeArg).name)
                    : decl.params[attr.args.indexOf(current)];
                if (param?.type?.type !== 'TransitiveFieldReference') {
                    return undefined;
                }

                const field = attr.$container;
                if (!isDataField(field)) {
                    return undefined;
                }

                const targetType = field.type?.reference?.ref;
                return isDataModel(targetType) ? targetType : undefined;
            }
            current = current.$container;
        }
        return undefined;
    }

    private createScopeForContainingModel(node: AstNode, globalScope: Scope) {
        const model = AstUtils.getContainerOfType(node, isDataModel);
        if (model) {
            return this.createScopeForContainer(model, globalScope);
        } else {
            return EMPTY_SCOPE;
        }
    }

    private createScopeForContainer(node: AstNode | undefined, globalScope: Scope, includeTypeDefScope = false) {
        if (isDataModel(node)) {
            return this.createScopeForNodes(getAllFields(node), globalScope);
        } else if (includeTypeDefScope && isTypeDef(node)) {
            return this.createScopeForNodes(node.fields, globalScope);
        } else {
            return EMPTY_SCOPE;
        }
    }

    private createScopeForAuth(node: AstNode, globalScope: Scope) {
        // get all data models and type defs from loaded and reachable documents
        const decls = getAllLoadedAndReachableDataModelsAndTypeDefs(
            this.services.shared.workspace.LangiumDocuments,
            AstUtils.getContainerOfType(node, isDataModel),
        );

        const authDecl = getAuthDecl(decls);
        if (authDecl) {
            return this.createScopeForContainer(authDecl, globalScope, true);
        } else {
            return EMPTY_SCOPE;
        }
    }
}

function getCollectionPredicateContext(node: AstNode) {
    let curr: AstNode | undefined = node;
    while (curr) {
        if (curr.$container && isCollectionPredicate(curr.$container) && curr.$containerProperty === 'right') {
            return curr.$container;
        }
        curr = curr.$container;
    }
    return undefined;
}
