/**
 * A thin adapter over the TypeScript 7 (native) AST factory and printer APIs.
 *
 * TypeScript 7 no longer ships the JavaScript compiler API (`ts.factory`, `ts.createPrinter`, ...).
 * AST nodes are built with the standalone factory from `typescript/ast/factory`, and printed by the
 * native compiler through the IPC-based API in `typescript/async`. This module exposes the subset the
 * code generator needs, keeping call signatures close to the classic `ts.factory` ones.
 */

import {
    NodeFlags,
    SyntaxKind,
    TokenFlags,
    type BindingName,
    type CallExpression,
    type ClassElement,
    type CommentKind,
    type EntityName,
    type Expression,
    type HeritageClause,
    type Identifier,
    type ImportClause,
    type ImportSpecifier,
    type MemberName,
    type ModifierLike,
    type ModuleExportName,
    type NamedImportBindings,
    type Node,
    type PropertyAssignment,
    type PropertyName,
    type Statement,
    type TokenSyntaxKind,
    type TypeAliasDeclaration,
    type TypeNode,
    type TypeParameterDeclaration,
    type VariableDeclaration,
    type VariableStatement,
} from 'typescript/ast';
import * as f from 'typescript/ast/factory';
import { API } from 'typescript/async';

export { NodeFlags, SyntaxKind };
export type {
    CallExpression,
    ClassElement,
    Expression,
    PropertyAssignment,
    Statement,
    TypeAliasDeclaration,
    TypeNode,
    VariableStatement,
};

const ident = <T>(name: string | T) => (typeof name === 'string' ? f.createIdentifier(name) : name);

export const factory = {
    createIdentifier: f.createIdentifier,
    createNodeArray: f.createNodeArray,
    createObjectLiteralExpression: f.createObjectLiteralExpression,
    createArrayLiteralExpression: f.createArrayLiteralExpression,
    createAsExpression: f.createAsExpression,
    createPrefixUnaryExpression: f.createPrefixUnaryExpression,
    createNewExpression: f.createNewExpression,
    createKeywordTypeNode: f.createKeywordTypeNode,
    createTypeOperatorNode: f.createTypeOperatorNode,
    createArrayTypeNode: f.createArrayTypeNode,
    createIndexedAccessTypeNode: f.createIndexedAccessTypeNode,
    createLiteralTypeNode: f.createLiteralTypeNode,
    createExpressionWithTypeArguments: f.createExpressionWithTypeArguments,
    createHeritageClause: f.createHeritageClause,
    createNamedImports: f.createNamedImports,
    createVariableStatement: f.createVariableStatement,
    createVariableDeclarationList: f.createVariableDeclarationList,

    createModifier: <K extends TokenSyntaxKind>(kind: K) => f.createToken(kind),
    createTrue: () => f.createKeywordExpression(SyntaxKind.TrueKeyword),
    createFalse: () => f.createKeywordExpression(SyntaxKind.FalseKeyword),
    createNull: () => f.createKeywordExpression(SyntaxKind.NullKeyword),

    createStringLiteral: (text: string) => f.createStringLiteral(text, TokenFlags.None),
    createNumericLiteral: (value: string | number) => f.createNumericLiteral(String(value), TokenFlags.None),

    createPropertyAssignment: (name: string | PropertyName, initializer: Expression) =>
        f.createPropertyAssignment(undefined, ident(name), undefined, undefined, initializer),

    createPropertyAccessExpression: (expression: Expression, name: string | MemberName) =>
        f.createPropertyAccessExpression(expression, undefined, ident(name), NodeFlags.None),

    createCallExpression: (
        expression: Expression,
        typeArguments: readonly TypeNode[] | undefined,
        args: readonly Expression[],
    ) => f.createCallExpression(expression, undefined, typeArguments, args, NodeFlags.None),

    createTypeReferenceNode: (typeName: string | EntityName, typeArguments?: readonly TypeNode[]) =>
        f.createTypeReferenceNode(ident(typeName), typeArguments),

    createTypeQueryNode: (exprName: EntityName, typeArguments?: readonly TypeNode[]) =>
        f.createTypeQueryNode(exprName, typeArguments),

    createTypeParameterDeclaration: (
        modifiers: readonly ModifierLike[] | undefined,
        name: string | Identifier,
        constraint?: TypeNode,
        defaultType?: TypeNode,
    ) => f.createTypeParameterDeclaration(modifiers, ident(name), constraint, undefined, defaultType),

    createTypeAliasDeclaration: (
        modifiers: readonly ModifierLike[] | undefined,
        name: string | Identifier,
        typeParameters: readonly TypeParameterDeclaration[] | undefined,
        type: TypeNode,
    ) => f.createTypeAliasDeclaration(modifiers, ident(name), typeParameters, type),

    createVariableDeclaration: (
        name: string | BindingName,
        exclamationToken?: undefined,
        type?: TypeNode,
        initializer?: Expression,
    ): VariableDeclaration => f.createVariableDeclaration(ident(name), exclamationToken, type, initializer),

    createPropertyDeclaration: (
        modifiers: readonly ModifierLike[] | undefined,
        name: string | PropertyName,
        postfixToken: undefined,
        type: TypeNode | undefined,
        initializer: Expression | undefined,
    ) => f.createPropertyDeclaration(modifiers, ident(name), postfixToken, type, initializer),

    createClassDeclaration: (
        modifiers: readonly ModifierLike[] | undefined,
        name: string | Identifier,
        typeParameters: readonly TypeParameterDeclaration[] | undefined,
        heritageClauses: readonly HeritageClause[] | undefined,
        members: readonly ClassElement[],
    ) => f.createClassDeclaration(modifiers, ident(name), typeParameters, heritageClauses, members),

    createImportSpecifier: (
        isTypeOnly: boolean,
        propertyName: ModuleExportName | undefined,
        name: Identifier,
    ): ImportSpecifier => f.createImportSpecifier(isTypeOnly, propertyName, name),

    createImportClause: (
        isTypeOnly: boolean | undefined,
        name: Identifier | undefined,
        namedBindings: NamedImportBindings | undefined,
    ): ImportClause => f.createImportClause(isTypeOnly ? SyntaxKind.TypeKeyword : undefined, name, namedBindings),

    createImportDeclaration: (
        modifiers: readonly ModifierLike[] | undefined,
        importClause: ImportClause | undefined,
        moduleSpecifier: Expression,
    ) => f.createImportDeclaration(modifiers, importClause, moduleSpecifier),
};

type SyntheticComment = { kind: CommentKind; text: string; hasTrailingNewLine: boolean };

// comments are attached to nodes through the printer's emit context, which only exists while
// printing, so they're recorded here and applied in `printStatements`
const leadingComments = new WeakMap<Node, SyntheticComment[]>();

/**
 * Attaches a leading comment to a node. The comment is emitted when the node is printed with
 * {@link printStatements}.
 */
export function addSyntheticLeadingComment<T extends Node>(
    node: T,
    kind: CommentKind,
    text: string,
    hasTrailingNewLine = false,
): T {
    const comments = leadingComments.get(node) ?? [];
    comments.push({ kind, text, hasTrailingNewLine });
    leadingComments.set(node, comments);
    return node;
}

/**
 * Prints a list of statements as the content of a TypeScript source file.
 */
export async function printStatements(statements: readonly Statement[]): Promise<string> {
    // the async API is used because the sync one relies on Node.js internals that
    // other runtimes (e.g. Bun) don't implement
    const api = new API();
    try {
        const emitContext = api.printer.createEmitContext();
        const printed: string[] = [];
        for (const statement of statements) {
            for (const comment of leadingComments.get(statement) ?? []) {
                emitContext.addSyntheticLeadingComment(
                    statement,
                    comment.kind,
                    comment.text,
                    comment.hasTrailingNewLine,
                    false,
                );
            }
            printed.push(await api.printer.printNode(statement, { emitContext }));
        }
        return printed.join('\n') + '\n';
    } finally {
        await api.close();
    }
}
