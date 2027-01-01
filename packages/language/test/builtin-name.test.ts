import { describe, it } from 'vitest';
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
