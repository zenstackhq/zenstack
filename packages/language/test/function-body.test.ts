import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDocument, ZModelCodeGenerator } from '../src';
import { isFunctionDecl } from '../src/ast';
import { loadSchema, loadSchemaWithError } from './utils';

const prelude = `
datasource db {
    provider = 'postgresql'
    url      = 'postgres://localhost/db'
}

enum Role {
    ADMIN
    MEMBER
}

type Address {
    city String
}

type Age with Int {
    this Int @gte(0)
}

model User {
    id          Int          @id
    role        Role
    age         Age
    tags        String[]
    address     Address      @json
    memberships Membership[]
    docs        Document[]
    @@auth
}

model Membership {
    id     Int      @id
    user   User     @relation(fields: [userId], references: [id])
    userId Int
    doc    Document @relation(fields: [docId], references: [id])
    docId  Int
    level  Int
}
`;

function withDocument(functions: string, body: string) {
    return `${prelude}
${functions}

model Document {
    id      Int          @id
    title   String
    owner   User         @relation(fields: [ownerId], references: [id])
    ownerId Int
    members Membership[]
    ${body}
}
`;
}

describe('Function body tests', () => {
    it('accepts bodies reading parameters', async () => {
        await loadSchema(
            withDocument(
                `
                function isShort(s: String, max: Int?): Boolean {
                    max == null || s == 'short'
                }

                function isAdmin(user: User): Boolean {
                    user.role == ADMIN
                }

                function canManage(user: User, doc: Document): Boolean {
                    isAdmin(user) || doc.owner == user
                }

                function hasRole(role: Role, roles: Role[]): Boolean {
                    role in roles
                }

                function inCity(addr: Address, city: String): Boolean {
                    addr.city == city
                }

                function adult(age: Age): Boolean {
                    age >= 18
                }
                `,
                `
                @@allow('create', isShort(title))
                @@allow('read', canManage(auth(), this) || hasRole(auth().role, [ADMIN, MEMBER]))
                @@allow('update', inCity(auth().address, 'Paris') && adult(auth().age))
                `,
            ),
        );
    });

    it('resolves parameters inside collection predicates of a body', async () => {
        await loadSchema(
            withDocument(
                `
                function isMember(members: Membership[], user: User, level: Int): Boolean {
                    members?[m, m.user == user && level <= m.level]
                }

                function hasLevel(members: Membership[], min: Int): Boolean {
                    members?[level >= min]
                }

                function nested(user: User, doc: Document): Boolean {
                    doc.members?[m, user.memberships?[mm, mm.docId == m.docId]]
                }
                `,
                `
                @@allow('read', isMember(members, auth(), 1) || hasLevel(this.members, 2) || nested(auth(), this))
                `,
            ),
        );
    });

    it('parameters shadow collection fields inside collection predicates', async () => {
        // `level` inside the predicate is the parameter, the field is reached through a binding
        await loadSchema(
            withDocument(
                `
                function hasLevel(members: Membership[], level: Int): Boolean {
                    members?[m, m.level >= level]
                }
                `,
                `@@allow('read', hasLevel(members, 2))`,
            ),
        );

        // the parameter is an `Int`, not a `User`
        await loadSchemaWithError(
            withDocument(
                `
                function bad(members: Membership[], user: Int): Boolean {
                    members?[user.role == ADMIN]
                }
                `,
                `@@allow('read', bad(members, 2))`,
            ),
            'Could not resolve reference',
        );
    });

    it('accepts a collection predicate item as an argument', async () => {
        await loadSchema(
            withDocument(
                `
                function isHigh(m: Membership): Boolean {
                    m.level > 5
                }
                `,
                `@@allow('read', members?[m, isHigh(m)])`,
            ),
        );
    });

    it('rejects unknown references in a body', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function bad(user: User): Boolean {
                    user.nonexistent == 1
                }
                `,
                `@@allow('read', bad(auth()))`,
            ),
            'Could not resolve reference',
        );

        // model fields aren't in scope: they're read through parameters
        await loadSchemaWithError(
            withDocument(
                `
                function bad(user: User): Boolean {
                    title == 'x'
                }
                `,
                `@@allow('read', bad(auth()))`,
            ),
            'Could not resolve reference',
        );
    });

    it('rejects member access on a list parameter', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function bad(members: Membership[]): Boolean {
                    members.level > 1
                }
                `,
                `@@allow('read', bad(members))`,
            ),
            'Could not resolve reference',
        );
    });

    it('rejects `this` and `before()` in a body', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function bad(user: User): Boolean {
                    user == this
                }
                `,
                `@@allow('read', bad(auth()))`,
            ),
            '`this` cannot be used in a function body',
        );

        await loadSchemaWithError(
            withDocument(
                `
                function bad(title: String): Boolean {
                    before() == null
                }
                `,
                `@@allow('post-update', bad(title))`,
            ),
            '`before()` cannot be used in a function body',
        );
    });

    it('checks the body against the return type', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function bad(user: User): Boolean {
                    user.role
                }
                `,
                `@@allow('read', bad(auth()))`,
            ),
            'not assignable to the declared return type',
        );

        await loadSchemaWithError(
            withDocument(
                `
                function bad(user: User): Int {
                    user.tags
                }
                `,
                `@@allow('read', bad(auth()) > 1)`,
            ),
            'not assignable to the declared return type',
        );

        await loadSchema(
            withDocument(
                `
                function role(user: User): Role {
                    user.role
                }

                function maybe(user: User): Int {
                    null
                }
                `,
                `@@allow('read', role(auth()) == ADMIN && maybe(auth()) > 1)`,
            ),
        );
    });

    it('accepts Any as the return type', async () => {
        await loadSchema(
            withDocument(
                `
                function anything(user: User): Any {
                    user.role
                }
                `,
                `@@allow('read', anything(auth()) == ADMIN)`,
            ),
        );
    });

    it('rejects recursive functions', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function loop(user: User): Boolean {
                    loop(user)
                }
                `,
                `@@allow('read', loop(auth()))`,
            ),
            'a function cannot call itself, directly or indirectly: loop -> loop',
        );

        await loadSchemaWithError(
            withDocument(
                `
                function ping(user: User): Boolean {
                    pong(user)
                }

                function pong(user: User): Boolean {
                    ping(user)
                }
                `,
                `@@allow('read', ping(auth()))`,
            ),
            'a function cannot call itself, directly or indirectly: ping -> pong -> ping',
        );
    });

    it('checks the context of calls in a body', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function bad(user: User): Boolean {
                    env('X') == 'y'
                }
                `,
                `@@allow('read', bad(auth()))`,
            ),
            'function "env" is not allowed in the current context: AccessPolicy',
        );

        await loadSchemaWithError(
            withDocument(
                `
                function bad(user: User): Boolean {
                    isAdmin(user, 1)
                }

                function isAdmin(user: User): Boolean {
                    user.role == ADMIN
                }
                `,
                `@@allow('read', bad(auth()))`,
            ),
            'expected at most 1 argument(s)',
        );
    });

    it('allows functions with bodies only in access policies', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function isShort(s: String): Boolean {
                    s == 'x'
                }
                `,
                `@@validate(isShort(title))`,
            ),
            'a function implemented in ZModel can only be used in access policies',
        );
    });

    it('rejects other expression contexts for a function with a body', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function isShort(s: String): Boolean {
                    s == 'x'
                } @@@expressionContext([ValidationRule])
                `,
                `@@validate(isShort(title))`,
            ),
            'a function implemented in ZModel can only be used in access policies',
        );
    });

    it('accepts a collection over a custom type list parameter', async () => {
        await loadSchema(
            withDocument(
                `
                type Profile {
                    addresses Address[]
                }

                function inCity(profile: Profile, city: String): Boolean {
                    profile.addresses?[a, a.city == city] && profile.addresses?[city == 'x']
                }
                `,
                `@@allow('read', true)`,
            ),
        );
    });

    it('accepts custom type values read from auth() only', async () => {
        const functions = `
            function inCity(a: Address, c: String): Boolean {
                a.city == c
            }

            function viaParam(a: Address): Boolean {
                inCity(a, 'x')
            }
        `;
        await loadSchema(withDocument(functions, `@@allow('read', inCity(auth().address, 'x'))`));
        await loadSchema(withDocument(functions, `@@allow('read', viaParam(auth().address))`));
        // a JSON column isn't read in policies
        await loadSchemaWithError(
            withDocument(functions, `@@allow('read', inCity(owner.address, 'x'))`),
            'a value of "Address" passed to a function implemented in ZModel must be read from `auth()`',
        );
        // nor through a model parameter, which may be given a row
        await loadSchemaWithError(
            withDocument(
                `${functions}
                function ownerInCity(u: User): Boolean {
                    inCity(u.address, 'x')
                }
                `,
                `@@allow('read', ownerInCity(auth()))`,
            ),
            'a value of "Address" passed to a function implemented in ZModel must be read from `auth()`',
        );
    });

    it('reads nested custom type members of a custom type parameter', async () => {
        await loadSchema(
            withDocument(
                `
                type Profile {
                    home  Address
                    items Address[]
                }

                function livesIn(p: Profile, c: String): Boolean {
                    p.home.city == c
                }

                function isIn(a: Address, c: String): Boolean {
                    a.city == c
                }

                function anyIn(p: Profile, c: String): Boolean {
                    p.items?[a, isIn(a, c)]
                }
                `,
                `@@allow('read', livesIn(auth().profile, 'x') && anyIn(auth().profile, 'x'))`,
            ).replace('    @@auth', '    profile Profile @json\n    @@auth'),
        );
    });

    it('reads custom type members of items of collections read from custom type values', async () => {
        await loadSchema(
            withDocument(
                `
                type Item {
                    home     Address
                    children Address[]
                }

                type Profile {
                    items Item[]
                }

                function anyHomeIn(p: Profile, c: String): Boolean {
                    p.items?[a, a.home.city == c] && p.items?[a, a.children?[b, b.city == c]] && p.items?[children?[city == c]] && p.items?[home.city == c]
                }
                `,
                `@@allow('read', anyHomeIn(auth().profile, 'x'))
                @@allow('read', auth().profile.items?[a, a.home.city == 'x' && a.children?[b, b.city == 'x']])
                @@allow('read', auth().profile.items?[a, a.children?[city == 'x']])
                @@allow('read', auth().profile.items?[children?[city == 'x'] && home.city == 'x'])`,
            ).replace('    @@auth', '    profile Profile @json\n    @@auth'),
        );
    });

    it('returns only scalar or enum values from functions returning `Any`', async () => {
        await loadSchema(
            withDocument(
                `
                function roleOf(u: User): Any {
                    u.role
                }

                function titleOf(d: Document): Any {
                    d.title
                }
                `,
                `@@allow('read', roleOf(auth()) == ADMIN && titleOf(this) == 'x')`,
            ),
        );
        await loadSchemaWithError(
            withDocument(
                `
                function identity(u: User): Any {
                    u
                }
                `,
                `@@allow('read', identity(auth()) != null)`,
            ),
            'the function body is not assignable to the declared return type',
        );
        await loadSchemaWithError(
            withDocument(
                `
                function obj(): Any {
                    { key: 1 }
                }
                `,
                `@@allow('read', obj() != null)`,
            ),
            'the function body is not assignable to the declared return type',
        );
    });

    it('rejects functions with bodies in attributes without an expression context', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                attribute @@custom(_ condition: Boolean)

                function isShort(s: String): Boolean {
                    s == 'x'
                }
                `,
                `@@custom(isShort(title))`,
            ),
            'a function implemented in ZModel can only be used in access policies',
        );
    });

    it('detects `check()` cycles through function bodies', async () => {
        const schema = (userRule: string) => `
            datasource db {
                provider = 'sqlite'
                url      = 'file:./dev.db'
            }

            function viaBody(ps: Post[]): Boolean {
                ps?[check(author)]
            }

            function inner(ps: Post[]): Boolean {
                viaBody(ps)
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('read', ${userRule})
            }

            model Post {
                id       Int  @id
                author   User @relation(fields: [authorId], references: [id])
                authorId Int
                @@allow('read', check(author))
            }
        `;
        await loadSchemaWithError(schema('viaBody(posts)'), 'cyclic dependency detected');
        // also through a call made in a body
        await loadSchemaWithError(schema('inner(posts)'), 'cyclic dependency detected');
        await loadSchema(schema('posts?[id > 0]'));
    });

    it('passes an optional parameter on to any parameter', async () => {
        // an omitted argument is null wherever it goes
        await loadSchema(
            withDocument(
                `
                function isOwner(u: User, d: Document): Boolean
                function mayOwn(u: User?, d: Document): Boolean
                function isShort(s: String): Boolean
                function isAdmin(u: User): Boolean { u.role == ADMIN }
                function maybe(doc: Document, u: User?, d: Document?, s: String?): Boolean {
                    isOwner(u, doc) && mayOwn(d.owner, doc) && isShort(s) && isAdmin(u) && contains(s, 'x')
                }
                `,
                `@@allow('read', maybe(this))`,
            ),
        );
    });

    it('rejects reading custom type columns of a model parameter', async () => {
        await loadSchemaWithError(
            withDocument(
                `
                function inCity(d: Document, c: String): Boolean {
                    d.offices?[o, o.city == c]
                }
                `,
                `
                offices Address[] @json
                @@allow('read', inCity(this, 'x'))
                `,
            ),
            'Could not resolve reference',
        );
    });

    it('rejects functions with bodies in plugin documents', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenstack-plugin-'));
        const pluginDoc = path.join(dir, 'plugin.zmodel');
        fs.writeFileSync(
            pluginDoc,
            'function alwaysTrue(): Boolean {\n    true\n} @@@expressionContext([AccessPolicy])\n',
        );
        const schemaFile = path.join(dir, 'schema.zmodel');
        fs.writeFileSync(schemaFile, withDocument('', `@@allow('read', alwaysTrue())`));
        const result = await loadDocument(schemaFile, [pluginDoc]);
        expect(result.success).toBe(false);
        expect((result as any).errors.join('\n')).toContain(
            'a function declared by a plugin cannot be implemented in ZModel',
        );
    });

    it('validates bodies in user files whose names end with "stdlib.zmodel"', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenstack-schema-'));
        fs.writeFileSync(
            path.join(dir, 'auth-stdlib.zmodel'),
            'function a(): Boolean {\n    b()\n}\n\nfunction b(): Boolean {\n    a()\n}\n',
        );
        const schemaFile = path.join(dir, 'schema.zmodel');
        fs.writeFileSync(schemaFile, `import 'auth-stdlib'\n${withDocument('', `@@allow('read', a())`)}`);
        const result = await loadDocument(schemaFile, [path.resolve(__dirname, '../../plugins/policy/plugin.zmodel')]);
        expect(result.success).toBe(false);
        expect((result as any).errors.join('\n')).toContain('a function cannot call itself');
    });

    it('checks calls chained through many functions quickly', async () => {
        // each function calls the next one twice: following every path would take 2^30 steps
        const count = 30;
        const functions = Array.from({ length: count }, (_, i) =>
            i === count - 1
                ? `function f${i}(user: User): Boolean { user.role == ADMIN }`
                : `function f${i}(user: User): Boolean { f${i + 1}(user) && f${i + 1}(user) }`,
        ).join('\n');
        await loadSchema(withDocument(functions, `@@allow('read', f0(auth()))`));
    });

    it('generates ZModel code with the body', async () => {
        const model = await loadSchema(
            withDocument(
                `
                function isAdmin(user: User, max: Int?): Boolean {
                    user.role == ADMIN
                }
                `,
                `@@allow('read', isAdmin(auth()))`,
            ),
        );
        const func = model.declarations.find((d) => isFunctionDecl(d) && d.name === 'isAdmin')!;
        expect(new ZModelCodeGenerator().generate(func)).toBe(
            `function isAdmin(user: User, max: Int?): Boolean {\n    user.role == ADMIN\n}`,
        );
    });

    it('generates ZModel code with collection predicate bindings in the body', async () => {
        const model = await loadSchema(
            withDocument(
                `
                function anyAbove(ms: Membership[], min: Int): Boolean {
                    ms?[m, m.level > min]
                }
                `,
                `@@allow('read', anyAbove(members, 1))`,
            ),
        );
        const func = model.declarations.find((d) => isFunctionDecl(d) && d.name === 'anyAbove')!;
        expect(new ZModelCodeGenerator().generate(func)).toBe(
            `function anyAbove(ms: Membership[], min: Int): Boolean {\n    ms?[m, m.level > min]\n}`,
        );
    });
});
