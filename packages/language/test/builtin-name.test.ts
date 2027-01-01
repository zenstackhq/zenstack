import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDocument } from '../src';
import { loadSchema, loadSchemaWithError } from './utils';

const prelude = `
datasource db {
    provider = 'postgresql'
    url      = 'postgres://localhost/db'
}
`;

describe('Names declared by ZenStack or a plugin', () => {
    it.each([
        ['an enum named like a built-in enum', 'SortOrder', 'enum SortOrder { Up Down }'],
        ['a model named like a built-in enum', 'SortOrder', 'model SortOrder { id Int @id }'],
        ['a type named like a built-in enum', 'ReferentialAction', 'type ReferentialAction { name String }'],
        ['a field attribute', '@id', 'attribute @id(x: String)'],
        ['a model attribute', '@@index', 'attribute @@index(x: String)'],
        ['a plugin attribute', '@@allow', 'attribute @@allow(x: String)'],
        ['a model named like a built-in function', 'contains', 'model contains { id Int @id }'],
    ])('rejects redeclaring %s', async (_, name, declaration) => {
        await loadSchemaWithError(
            `${prelude}\n${declaration}`,
            `"${name}" is already declared by ZenStack or a plugin`,
        );
    });

    it('keeps field and model attributes with the same name distinct', async () => {
        await loadSchema(`${prelude}\nattribute @@default(x: String)`);
    });
});

describe('Names declared by plugins', () => {
    // writes each plugin to its own folder and loads a schema that declares all of them
    async function loadWithPlugins(plugins: Record<string, string>, declared = Object.keys(plugins)) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenstack-plugins-'));
        for (const [name, content] of Object.entries(plugins)) {
            fs.mkdirSync(path.join(dir, name));
            fs.writeFileSync(path.join(dir, name, 'index.js'), '');
            fs.writeFileSync(path.join(dir, name, 'plugin.zmodel'), content);
        }
        const blocks = declared.map((name, i) => `plugin p${i} { provider = './${name}' }`);
        const schema = path.join(dir, 'schema.zmodel');
        fs.writeFileSync(schema, [prelude, ...blocks].join('\n'));
        return loadDocument(schema);
    }

    const errorsOf = (r: Awaited<ReturnType<typeof loadDocument>>) => (r.success ? '' : r.errors.join('\n'));

    it('rejects two plugins declaring the same name', async () => {
        const result = await loadWithPlugins({ a: 'enum Shared { X }', b: 'type Shared { name String }' });
        expect(errorsOf(result)).toContain('"Shared" declared by plugin "p1" is already declared');
    });

    it('rejects a plugin redeclaring a standard library name', async () => {
        const result = await loadWithPlugins({ a: 'enum SortOrder { Up }' });
        expect(errorsOf(result)).toContain('"SortOrder" declared by plugin "p0" is already declared');
    });

    it('accepts plugins with distinct names, and the same plugin declared twice', async () => {
        const result = await loadWithPlugins({ a: 'enum A { X }', b: 'enum B { X }' }, ['a', 'b', 'a']);
        expect(errorsOf(result)).toBe('');
    });

    it('reports a plugin declared in an imported file on the import that leads to it', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenstack-plugins-'));
        fs.mkdirSync(path.join(dir, 'a'));
        fs.writeFileSync(path.join(dir, 'a', 'index.js'), '');
        fs.writeFileSync(path.join(dir, 'a', 'plugin.zmodel'), 'enum SortOrder { Up }');
        fs.writeFileSync(path.join(dir, 'empty.zmodel'), 'enum Unrelated { X }');
        fs.writeFileSync(path.join(dir, 'plugins.zmodel'), "plugin p { provider = './a' }");
        const schema = path.join(dir, 'schema.zmodel');
        fs.writeFileSync(schema, ["import './empty'", "import './plugins'", prelude].join('\n'));

        // the second line holds the import that reaches the plugin
        expect(errorsOf(await loadDocument(schema))).toMatch(/schema\.zmodel:2:.*"SortOrder" declared by plugin "p"/);
    });
});
