import type { LangiumDocuments, ValidationAcceptor } from 'langium';
import { isDataSource, isFunctionDecl, type Model } from '../generated/ast';
import type { LibraryDocuments } from '../library-documents';
import { getAllDeclarationsIncludingImports, resolveImport, resolveTransitiveImports } from '../utils';
import { validateDuplicatedDeclarations, type AstValidator } from './common';

/**
 * Validates toplevel schema.
 */
export default class SchemaValidator implements AstValidator<Model> {
    constructor(
        protected readonly documents: LangiumDocuments,
        protected readonly libraryDocuments: LibraryDocuments,
    ) {}

    validate(model: Model, accept: ValidationAcceptor) {
        this.validateImports(model, accept);
        validateDuplicatedDeclarations(model, model.declarations, accept);

        const importedModels = resolveTransitiveImports(this.documents, model);

        const importedNames = new Set(importedModels.flatMap((m) => m.declarations.map((d) => d.name)));

        const isUserSchema = !this.libraryDocuments.isLibraryDocument(model.$document?.uri);

        // Function names must be unique across the schema, the standard library, and plugins,
        // because calls and implementations are matched by name only.
        const libraryFunctionNames = new Set(
            isUserSchema && model.declarations.some(isFunctionDecl)
                ? this.documents.all
                      .filter((doc) => this.libraryDocuments.isLibraryDocument(doc.uri))
                      .flatMap((doc) => (doc.parseResult.value as Model).declarations.filter(isFunctionDecl))
                      .map((decl) => decl.name)
                      .toArray()
                : [],
        );

        for (const declaration of model.declarations) {
            if (importedNames.has(declaration.name)) {
                accept('error', `A ${declaration.name} already exists in an imported module`, {
                    node: declaration,
                    property: 'name',
                });
            } else if (isFunctionDecl(declaration) && libraryFunctionNames.has(declaration.name)) {
                accept('error', `A function named "${declaration.name}" is already declared by ZenStack or a plugin`, {
                    node: declaration,
                    property: 'name',
                });
            }
        }

        if (isUserSchema) {
            this.validateDataSources(model, accept);
        }
    }

    private async validateDataSources(model: Model, accept: ValidationAcceptor) {
        const dataSources = (await getAllDeclarationsIncludingImports(this.documents, model)).filter((d) =>
            isDataSource(d),
        );
        if (dataSources.length > 1) {
            accept('error', 'Multiple datasource declarations are not allowed', { node: dataSources[1]! });
        }
    }

    private validateImports(model: Model, accept: ValidationAcceptor) {
        model.imports.forEach((imp) => {
            const importedModel = resolveImport(this.documents, imp);
            if (!importedModel) {
                const importPath = imp.path.endsWith('.zmodel') ? imp.path : `${imp.path}.zmodel`;
                accept('error', `Cannot find model file ${importPath}`, {
                    node: imp,
                });
            }
        });
    }
}
