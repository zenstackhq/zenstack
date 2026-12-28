import fs from 'node:fs';
import path from 'node:path';
import { API, ModuleKind, ModuleResolutionKind } from 'typescript/async';

/**
 * Detects the file extension that should be appended to relative imports in
 * generated TypeScript, by inspecting the nearest `tsconfig.json` to the given
 * directory.
 *
 * Returns `'.js'` when the project uses native ESM module resolution
 * (`node16`/`nodenext`), which requires explicit extensions on relative imports.
 * Returns `undefined` for `bundler`/`node` resolution (where extensionless
 * imports are the idiomatic, maximally-compatible form) or when no tsconfig is
 * found.
 */
export async function detectImportFileExtension(fromDir: string): Promise<string | undefined> {
    const configPath = findConfigFile(fromDir);
    if (!configPath) {
        return undefined;
    }

    // resolve `extends` chains and module/moduleResolution defaults
    const api = new API();
    let options;
    try {
        options = (await api.parseConfigFile(configPath)).options;
    } catch {
        return undefined;
    } finally {
        await api.close();
    }

    // Prefer an explicit `moduleResolution`; when it's omitted, TypeScript derives
    // it from `module`, so fall back to inspecting the module kind ourselves.
    let moduleResolution = options.moduleResolution;
    if (moduleResolution === undefined) {
        switch (options.module) {
            case ModuleKind.Node16:
            case ModuleKind.Node18:
            case ModuleKind.Node20:
            case ModuleKind.NodeNext:
                moduleResolution = ModuleResolutionKind.NodeNext;
                break;
            default:
                break;
        }
    }

    // node16/nodenext resolution requires explicit extensions on relative imports
    if (moduleResolution === ModuleResolutionKind.Node16 || moduleResolution === ModuleResolutionKind.NodeNext) {
        return '.js';
    }

    return undefined;
}

/**
 * Finds the nearest `tsconfig.json`, searching from the given directory upwards.
 */
function findConfigFile(fromDir: string): string | undefined {
    let dir = path.resolve(fromDir);
    while (true) {
        const candidate = path.join(dir, 'tsconfig.json');
        // must be a file: a directory named `tsconfig.json` is skipped
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
            return candidate;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            return undefined;
        }
        dir = parent;
    }
}
