import { AstUtils, type ValidationAcceptor } from 'langium';
import {
    FunctionDecl,
    isEnum,
    isFunctionDecl,
    isInvocationExpr,
    isNullExpr,
    isObjectExpr,
    isThisExpr,
} from '../generated/ast';
import { ExpressionContext } from '../constants';
import {
    getFunctionExpressionContext,
    isBeforeInvocation,
    mapBuiltinTypeToExpressionType,
    typeAssignable,
} from '../utils';
import { validateAttributeApplication } from './attribute-application-validator';
import type { LibraryDocuments } from '../library-documents';
import type { AstValidator } from './common';

/**
 * Validates function declarations.
 */
export default class FunctionDeclValidator implements AstValidator<FunctionDecl> {
    constructor(private readonly libraryDocuments: LibraryDocuments) {}

    validate(funcDecl: FunctionDecl, accept: ValidationAcceptor) {
        funcDecl.attributes.forEach((attr) => validateAttributeApplication(attr, accept));

        const isLibraryFunction = this.libraryDocuments.isLibraryDocument(AstUtils.getDocument(funcDecl).uri);

        const validReturnType = isLibraryFunction || this.validateReturnType(funcDecl, accept);

        if (funcDecl.body) {
            if (isLibraryFunction) {
                // only the functions of the user's schema are generated into it: a body given anywhere
                // else would be silently ignored, with calls going to a TypeScript implementation
                accept('error', 'a function declared by a plugin cannot be implemented in ZModel', {
                    node: funcDecl.body,
                });
            } else {
                this.validateBody(funcDecl, validReturnType, accept);
            }
        }
    }

    // A function of the user's schema is evaluated to a single SQL value, so it must return one
    // value of a scalar or enum type, or "Any" (only if implemented in TypeScript), whose result isn't
    // type checked where it's used.
    private validateReturnType(funcDecl: FunctionDecl, accept: ValidationAcceptor) {
        const returnType = funcDecl.returnType;
        const returnDecl = returnType.reference?.ref;
        if (returnType.array || (returnDecl && !isEnum(returnDecl))) {
            accept('error', 'a function can only return a scalar or enum type, not a list, a model or a custom type', {
                node: returnType,
            });
            return false;
        }
        if (funcDecl.body && returnType.type === 'Any') {
            // what's returned would be whatever the body gives, e.g. a row passed in, which can't be
            // checked where the function is called
            accept('error', 'a function implemented in ZModel must declare the type it returns, not `Any`', {
                node: returnType,
            });
            return false;
        }
        return true;
    }

    private validateBody(funcDecl: FunctionDecl, validReturnType: boolean, accept: ValidationAcceptor) {
        const body = funcDecl.body!;

        // A body is evaluated where the function is called, so it can only read what its
        // parameters receive. Rows are passed in as model arguments instead.
        for (const node of AstUtils.streamAst(body)) {
            if (isThisExpr(node)) {
                accept('error', '`this` cannot be used in a function body, pass it as an argument instead', {
                    node,
                });
            } else if (isBeforeInvocation(node)) {
                accept('error', '`before()` cannot be used in a function body, pass it as an argument instead', {
                    node,
                });
            } else if (isObjectExpr(node)) {
                // not supported in compiled schemas
                accept('error', 'object expressions cannot be used in a function body', { node });
            }
        }

        // A body is expanded where the function is called in an access policy, and nowhere else.
        const contexts = getFunctionExpressionContext(funcDecl);
        if (contexts.length !== 1 || contexts[0] !== ExpressionContext.AccessPolicy) {
            const contextAttr = funcDecl.attributes.find((attr) => attr.decl.$refText === '@@@expressionContext');
            accept('error', 'a function implemented in ZModel can only be used in access policies', {
                node: contextAttr ?? funcDecl,
            });
        }

        if (validReturnType) {
            this.validateBodyType(funcDecl, accept);
        }

        const cycle = this.findCallCycle(funcDecl);
        if (cycle) {
            accept('error', `a function cannot call itself, directly or indirectly: ${cycle.join(' -> ')}`, {
                node: funcDecl,
                property: 'name',
            });
        }
    }

    private validateBodyType(funcDecl: FunctionDecl, accept: ValidationAcceptor) {
        const body = funcDecl.body!;
        const bodyType = body.$resolvedType;
        if (!bodyType?.decl) {
            // unresolved expressions are reported by the expression validator
            return;
        }

        if (isNullExpr(body)) {
            // `null` can be returned as any type
            return;
        }

        const returnType = funcDecl.returnType;
        const returnRef = returnType.reference?.ref;
        // the return type is a single scalar or enum value, checked by `validateReturnType`
        let assignable: boolean;
        if (bodyType.array) {
            assignable = false;
        } else if (isEnum(returnRef)) {
            assignable = bodyType.decl === returnRef;
        } else {
            assignable =
                !!returnType.type &&
                typeof bodyType.decl === 'string' &&
                typeAssignable(
                    mapBuiltinTypeToExpressionType(returnType.type),
                    mapBuiltinTypeToExpressionType(bodyType.decl),
                    body,
                );
        }

        if (!assignable) {
            accept('error', 'the function body is not assignable to the declared return type', { node: body });
        }
    }

    // finds a chain of calls that leads from the function back to itself
    private findCallCycle(funcDecl: FunctionDecl) {
        // functions whose calls were all followed without reaching `funcDecl`
        const explored = new Set<FunctionDecl>();
        const visit = (curr: FunctionDecl, path: FunctionDecl[]): FunctionDecl[] | undefined => {
            if (!curr.body || explored.has(curr)) {
                return undefined;
            }
            for (const node of AstUtils.streamAst(curr.body)) {
                if (!isInvocationExpr(node)) {
                    continue;
                }
                const callee = node.function.ref;
                if (!isFunctionDecl(callee)) {
                    continue;
                }
                if (callee === funcDecl) {
                    return [...path, callee];
                }
                if (!path.includes(callee)) {
                    // a cycle not involving `funcDecl` is reported on its own functions
                    const found = visit(callee, [...path, callee]);
                    if (found) {
                        return found;
                    }
                }
            }
            explored.add(curr);
            return undefined;
        };
        return visit(funcDecl, [funcDecl])?.map((f) => f.name);
    }
}
