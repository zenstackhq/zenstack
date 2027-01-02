import { URI, type LangiumDocuments, type ValidationAcceptor } from 'langium';
import fs from 'node:fs';
import path from 'node:path';
import { STD_LIB_MODULE_NAME } from '../constants';
import { isDataSource, isPlugin, type Model, type Plugin } from '../generated/ast';
import type { LibraryDocuments } from '../library-documents';
import {
    getAllDeclarationsIncludingImports,
    getPluginDocuments,
    resolveImport,
    resolveTransitiveImports,
} from '../utils';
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

        // Top-level names must be unique across the schema, the standard library, and plugins,
        // whatever the kinds of the two declarations.
        const libraryNames = isUserSchema ? this.getLibraryNames(model) : new Set<string>();

        for (const declaration of model.declarations) {
            if (importedNames.has(declaration.name)) {
                accept('error', `A ${declaration.name} already exists in an imported module`, {
                    node: declaration,
                    property: 'name',
                });
            } else if (libraryNames.has(declaration.name)) {
                accept('error', `"${declaration.name}" is already declared by ZenStack or a plugin`, {
                    node: declaration,
                    property: 'name',
                });
            }
        }

        if (isUserSchema) {
            this.validatePluginNames(model, importedModels, accept);
            this.validateDataSources(model, accept);
        }
    }

    /**
     * Gets the names declared by the standard library.
     */
    private getStdLibNames() {
        return new Set(
            this.documents.all
                .filter(
                    (doc) =>
                        this.libraryDocuments.isLibraryDocument(doc.uri) &&
                        doc.uri.path.endsWith(`/${STD_LIB_MODULE_NAME}`),
                )
                .flatMap((doc) => (doc.parseResult.value as Model).declarations.map((decl) => decl.name))
                .toArray(),
        );
    }

    /**
     * Gets the names declared by the standard library and by the plugins of any schema that
     * `model` is part of. Plugins of unrelated projects in the same workspace are left out.
     */
    private getLibraryNames(model: Model) {
        const names = this.getStdLibNames();
        this.documents.all
            .filter((doc) => this.libraryDocuments.isRequestedDocument(doc.uri))
            .flatMap((doc) => (doc.parseResult.value as Model).declarations)
            .forEach((decl) => names.add(decl.name));

        // the schema can be an imported file, whose plugins are declared by the file importing it
        const schemas = this.documents.all
            .filter((doc) => !this.libraryDocuments.isLibraryDocument(doc.uri))
            .map((doc) => doc.parseResult.value as Model)
            .toArray()
            .map((root) => [root, ...resolveTransitiveImports(this.documents, root)])
            .filter((files) => files.includes(model));

        const checkedFiles = new Set<string>();
        for (const file of new Set(schemas.flat())) {
            for (const plugin of file.declarations.filter(isPlugin)) {
                for (const pluginModel of this.getPluginModels(file, plugin, checkedFiles)) {
                    pluginModel.declarations.forEach((decl) => names.add(decl.name));
                }
            }
        }
        return names;
    }

    /**
     * Reports plugins whose top-level names clash with the standard library or with another plugin
     * used by the schema.
     */
    private validatePluginNames(model: Model, importedModels: Model[], accept: ValidationAcceptor) {
        const declaredNames = this.getStdLibNames();
        const checkedFiles = new Set<string>();

        for (const current of [model, ...importedModels]) {
            for (const plugin of current.declarations.filter(isPlugin)) {
                // a plugin declared in an imported file is reported on the import that leads to it
                const node = current === model ? plugin : this.findImportLeadingTo(model, current);
                for (const pluginModel of this.getPluginModels(current, plugin, checkedFiles)) {
                    for (const { name } of pluginModel.declarations) {
                        if (declaredNames.has(name)) {
                            accept(
                                'error',
                                `"${name}" declared by plugin "${plugin.name}" is already declared by ZenStack or another plugin`,
                                { node },
                            );
                        }
                    }
                    pluginModel.declarations.forEach((decl) => declaredNames.add(decl.name));
                }
            }
        }
    }

    /**
     * Gets the first import of `model` that leads to `target`.
     */
    private findImportLeadingTo(model: Model, target: Model) {
        const leading = model.imports.find((imp) => {
            const imported = resolveImport(this.documents, imp);
            return (
                imported && (imported === target || resolveTransitiveImports(this.documents, imported).includes(target))
            );
        });
        return leading ?? model.imports[0]!;
    }

    /**
     * Gets the loaded documents of a plugin that aren't in `checkedFiles` yet, and adds them to it.
     */
    private getPluginModels(model: Model, plugin: Plugin, checkedFiles: Set<string>) {
        const uri = model.$document?.uri;
        if (uri?.scheme !== 'file') {
            return [];
        }

        return getPluginDocuments({ ...model, declarations: [plugin] }, uri.fsPath).flatMap((file) => {
            const document = this.documents.getDocument(URI.file(path.resolve(file)));
            if (!document) {
                return [];
            }
            // the same file can be reached through different paths, e.g., symlinked packages
            const realPath = fs.realpathSync(file);
            if (checkedFiles.has(realPath)) {
                return [];
            }
            checkedFiles.add(realPath);
            return [document.parseResult.value as Model];
        });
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
