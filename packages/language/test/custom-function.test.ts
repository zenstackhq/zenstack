import { describe, expect, it } from 'vitest';
import { ZModelCodeGenerator } from '../src';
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

model User {
    id          Int          @id
    role        Role
    tags        String[]
    address     Address      @json
    memberships Membership[]
    docs        Document[]
}

model Membership {
    id     Int      @id
    user   User     @relation(fields: [userId], references: [id])
    userId Int
    doc    Document @relation(fields: [docId], references: [id])
    docId  Int
}
`;

function withDocument(functions: string, body: string) {
    return `${prelude}
${functions}

model Document {
    id      Int          @id
    title   String
    address Address      @json
    owner   User         @relation(fields: [ownerId], references: [id])
    ownerId Int
    members Membership[]
    ${body}
}
`;
}

describe('Custom function tests', () => {
    it('allows custom functions in access policies', async () => {
        await loadSchema(
            withDocument(
                `
                function isShort(s: String, max: Int?): Boolean
                function lower(s: String): String
                `,
                `
                secret String @allow('read', isShort(title, 10))
                @@allow('read', isShort(title))
                @@deny('update', lower(title) == 'locked')
                `,
            ),
        );
    });

    it('rejects custom functions outside access policies', async () => {
        await loadSchemaWithError(
            withDocument(`function isShort(s: String): Boolean`, `@@validate(isShort(title))`),
            'function "isShort" is not allowed in the current context: ValidationRule',
        );

        await loadSchemaWithError(
            withDocument(`function makeTitle(): String`, `subtitle String @default(makeTitle())`),
            'function "makeTitle" is not allowed in the current context: DefaultValue',
        );
    });

    it('accepts a custom function as the argument of a custom attribute', async () => {
        // the language gives the call no meaning there: it's up to the plugin that owns the attribute
        await loadSchema(
            withDocument(
                `attribute @password(hasher: Any)
                function bcryptHasher(rounds: Int): Any`,
                `secret String @password(hasher: bcryptHasher(10))`,
            ),
        );
    });

    it('accepts scalar, enum, and scalar list arguments', async () => {
        await loadSchema(
            withDocument(
                `
                function hasRole(role: Role, expected: Role): Boolean
                function hasTag(tags: String[], tag: String): Boolean
                function anything(v: Any): Boolean
                `,
                `
                @@allow('read', hasRole(auth().role, ADMIN))
                @@allow('update', hasTag(auth().tags, title))
                @@allow('delete', anything(ownerId))
                `,
            ),
        );
    });

    it('accepts model arguments for model parameters', async () => {
        await loadSchema(
            withDocument(
                `
                function canManage(user: User, doc: Document): Boolean
                function hasMember(members: Membership[], user: User): Boolean
                `,
                `
                @@allow('update', canManage(auth(), this))
                @@allow('read', canManage(owner, this))
                @@allow('read', hasMember(members, auth()))
                @@allow('delete', hasMember(auth().memberships, owner))
                `,
            ),
        );
    });

    it('accepts custom type arguments for custom type parameters', async () => {
        await loadSchema(
            withDocument(
                `function sameCity(a: Address, b: Address): Boolean`,
                `@@allow('read', sameCity(address, auth().address))`,
            ),
        );
    });

    it('rejects mismatching model arguments', async () => {
        await loadSchemaWithError(
            withDocument(`function isAdmin(user: User): Boolean`, `@@allow('read', isAdmin(this))`),
            'argument is not assignable to parameter',
        );

        // list passed to a single model parameter
        await loadSchemaWithError(
            withDocument(`function isMember(m: Membership): Boolean`, `@@allow('read', isMember(members))`),
            'argument is not assignable to parameter',
        );

        // single model passed to a list parameter
        await loadSchemaWithError(
            withDocument(`function anyAdmin(users: User[]): Boolean`, `@@allow('read', anyAdmin(owner))`),
            'argument is not assignable to parameter',
        );

        // scalar passed to a model parameter
        await loadSchemaWithError(
            withDocument(`function isAdmin(user: User): Boolean`, `@@allow('read', isAdmin(ownerId))`),
            'argument is not assignable to parameter',
        );
    });

    it('accepts to-many relations however they are reached', async () => {
        await loadSchema(
            withDocument(
                `function anyDoc(docs: Document[]): Boolean`,
                `@@allow('read', anyDoc(owner.docs) && anyDoc(this.owner.docs) && members?[m, anyDoc(m.user.docs)])`,
            ),
        );

        await loadSchema(
            withDocument(
                `function anyMember(members: Membership[]): Boolean`,
                `
                @@allow('read', anyMember(this.members))
                @@allow('update', anyMember(auth().memberships))
                `,
            ),
        );
    });

    it('checks models and custom types passed to builtin type parameters', async () => {
        // "Any" takes anything, which a function implemented in TypeScript gets as the argument's type says
        for (const arg of ['title', 'auth()', 'owner', 'this', 'address']) {
            await loadSchema(withDocument(`function anything(v: Any): Boolean`, `@@allow('read', anything(${arg}))`));
        }
        await loadSchema(withDocument(`function anyList(v: Any[]): Boolean`, `@@allow('read', anyList(members))`));

        // plugin functions check their own arguments
        await loadSchema(withDocument('', `@@allow('read', check(owner))`));

        // a function implemented in ZModel uses it whole
        for (const arg of ['title', 'owner', 'this', 'address']) {
            await loadSchema(
                withDocument(`function isSet(v: Any): Boolean { v != null }`, `@@allow('read', isSet(${arg}))`),
            );
        }

        await loadSchemaWithError(
            withDocument(`function isPositive(v: Int): Boolean`, `@@allow('read', isPositive(owner))`),
            'argument is not assignable to parameter',
        );

        await loadSchemaWithError(
            withDocument(`function isPositive(v: Int): Boolean`, `@@allow('read', isPositive(address))`),
            'argument is not assignable to parameter',
        );
    });

    it('accepts a bare collection predicate binding as an argument', async () => {
        await loadSchema(
            withDocument(`function isMember(m: Membership): Boolean`, `@@allow('read', members?[m, isMember(m)])`),
        );

        // also for "Any", which a function implemented in TypeScript gets as the argument's type says,
        // and one implemented in ZModel uses whole
        await loadSchema(withDocument(`function isAny(x: Any): Boolean`, `@@allow('read', members?[m, isAny(m)])`));
        await loadSchema(
            withDocument(`function isSet(x: Any): Boolean { x != null }`, `@@allow('read', members?[m, isSet(m)])`),
        );

        // but not for a scalar parameter
        await loadSchemaWithError(
            withDocument(`function isPositive(x: Int): Boolean`, `@@allow('read', members?[m, isPositive(m)])`),
            'Collection predicate binding cannot be used without a member access',
        );

        // nor for ZenStack's functions, nor outside of an argument
        await loadSchemaWithError(
            withDocument('', `@@allow('read', members?[m, has(m.doc.members, m)])`),
            'Collection predicate binding cannot be used without a member access',
        );
        await loadSchemaWithError(
            withDocument('', `@@allow('read', members?[m, contains(m, 'a')])`),
            'Collection predicate binding cannot be used without a member access',
        );
        await loadSchemaWithError(
            withDocument('', `@@allow('read', members?[m, m == null])`),
            'Collection predicate binding cannot be used without a member access',
        );
    });

    it('rejects return types other than a single scalar or enum value', async () => {
        const error = 'a function can only return a scalar or enum type, not a list, a model or a custom type';
        await loadSchemaWithError(withDocument(`function owner(doc: Document): User`, ``), error);
        await loadSchemaWithError(withDocument(`function location(doc: Document): Address`, ``), error);
        await loadSchemaWithError(withDocument(`function tagsOf(doc: Document): String[]`, ``), error);
        await loadSchemaWithError(withDocument(`function rolesOf(doc: Document): Role[]`, ``), error);
        await loadSchemaWithError(
            withDocument(
                `
                type Age with Int {
                    this Int @gte(0)
                }
                function ageOf(score: Int): Age
                `,
                ``,
            ),
            error,
        );

        await loadSchema(
            withDocument(
                `
                function score(doc: Document): Int
                function roleOf(doc: Document): Role
                function anything(doc: Document): Any
                `,
                `@@allow('read', score(this) > 1 && roleOf(this) == ADMIN && anything(this) == 1)`,
            ),
        );
    });

    it('allows declaring a function without a body', async () => {
        await loadSchema(`
            datasource db {
                provider = 'sqlite'
                url = 'file:./dev.db'
            }

            function isShort(text: String): Boolean
            function isLong(text: String): Boolean {}
            function isOdd(value: Int): Boolean

            model Post {
                id    Int    @id
                title String
                rank  Int
                @@allow('read', isShort(title) || isLong(title) || isOdd(rank))
            }
        `);
    });

    it('rejects redeclaring a builtin function', async () => {
        await loadSchemaWithError(
            withDocument(`function contains(text: String, search: String): Boolean`, `@@allow('read', true)`),
            /A function named "contains" is already declared by ZenStack or a plugin/,
        );
    });

    it('accepts a sub model for a delegate base model parameter', async () => {
        const models = `
            model Asset {
                id     Int     @id
                name   String
                type   String
                videos Video[] @relation('related')
                @@delegate(type)
            }

            model Video extends Asset {
                url       String
                related   Asset? @relation('related', fields: [relatedId], references: [id])
                relatedId Int?
                POLICY
            }
        `;

        await loadSchema(
            withDocument(
                `function named(asset: Asset): Boolean\nfunction anyNamed(assets: Asset[]): Boolean`,
                `@@allow('read', true)`,
            ) + models.replace('POLICY', `@@allow('read', named(this) && named(related) && anyNamed(videos))`),
        );

        // not the other way around
        await loadSchemaWithError(
            withDocument(`function isVideo(video: Video): Boolean`, `@@allow('read', true)`) +
                models.replace('POLICY', `@@allow('read', isVideo(related))`),
            /argument is not assignable to parameter/,
        );
    });

    it('treats primitive custom types as their base type', async () => {
        const schema = (functions: string, rule: string) => `
            datasource db {
                provider = 'postgresql'
                url      = 'postgres://localhost/db'
            }

            type Age with Int {
                this Int @gte(0)
            }

            type Auth {
                id  Int
                age Age
                @@auth
            }

            ${functions}

            model Person {
                id    Int @id
                age   Age
                score Int
                ${rule}
            }
        `;

        // as a parameter type
        await loadSchema(
            schema(
                `function isAdult(age: Age): Boolean`,
                `@@allow('read', isAdult(age) && isAdult(score) && isAdult(18) && isAdult(auth().age))`,
            ),
        );
        await loadSchemaWithError(
            schema(`function isAdult(age: Age): Boolean`, `@@allow('read', isAdult('18'))`),
            /argument is not assignable to parameter/,
        );

        // passed to a parameter of the base type
        await loadSchema(
            schema(
                `function isPositive(value: Int): Boolean`,
                `@@allow('read', isPositive(age) && isPositive(auth().age))`,
            ),
        );
    });

    it('keeps env() out of attribute expressions', async () => {
        // it has no implementation, and declares that it's allowed in no expression context
        await loadSchemaWithError(
            withDocument('', `@@allow('read', env('TITLE') == title)`),
            /function "env" is not allowed in the current context/,
        );
        await loadSchemaWithError(
            withDocument('', `label String @default(env('LABEL'))`),
            /function "env" is not allowed in the current context/,
        );
    });

    it('rejects redeclaring a plugin function', async () => {
        await loadSchemaWithError(
            withDocument(`function check(s: String): Boolean`, `@@allow('read', check(title))`),
            'A function named "check" is already declared by ZenStack or a plugin',
        );
    });

    it('keeps optional parameters and omits the body when generating ZModel code', async () => {
        const model = await loadSchema(
            withDocument(
                `function inRange(value: Int, min: Int?, roles: Role[]?): Boolean`,
                `@@allow('read', inRange(id))`,
            ),
        );
        const decl = model.declarations.find(isFunctionDecl);
        expect(new ZModelCodeGenerator().generate(decl!)).toBe(
            'function inRange(value: Int, min: Int?, roles: Role[]?): Boolean',
        );
    });

    it('accepts an empty list for an enum list parameter', async () => {
        await loadSchema(
            withDocument(
                `function hasRoles(roles: Role[]): Boolean`,
                `@@allow('read', hasRoles([]) || hasRoles([ADMIN]))`,
            ),
        );
    });

    it('rejects a list for an enum list parameter with items of another enum', async () => {
        await loadSchemaWithError(
            withDocument(
                `enum Level {\n    HIGH\n    LOW\n}\nfunction hasRoles(roles: Role[]): Boolean`,
                `@@allow('read', hasRoles([ADMIN, HIGH]))`,
            ),
            'argument is not assignable to parameter',
        );
    });

    it('rejects a list for an enum list parameter with a nested list', async () => {
        await loadSchemaWithError(
            withDocument(`function hasRoles(roles: Role[]): Boolean`, `@@allow('read', hasRoles([[ADMIN]]))`),
            'argument is not assignable to parameter',
        );
    });

    it('rejects an array literal for a model list parameter', async () => {
        await loadSchemaWithError(
            withDocument(`function hasUser(users: User[]): Boolean`, `@@allow('read', hasUser([auth()]))`),
            'an array literal cannot be passed to a model list parameter',
        );
    });
});
