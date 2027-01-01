import { ExpressionUtils } from '@zenstackhq/orm/schema';
import { createTestProject, generateTsSchema, generateTsSchemaInPlace } from '@zenstackhq/testtools';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('TypeScript schema generation tests', () => {
    it('generates correct data models', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id String @id @default(uuid())
    name String
    email String @unique
    createdAt DateTime @default(now())
    updatedAt DateTime @updatedAt
    posts Post[]

    @@map('users')
}

model Post {
    id String @id @default(cuid())
    title String
    published Boolean @default(false)
    author User @relation(fields: [authorId], references: [id], onDelete: Cascade)
    authorId String
}
            `);

        expect(schema.provider).toMatchObject({
            type: 'sqlite',
        });

        expect(schema.models).toMatchObject({
            User: {
                fields: {
                    id: {
                        type: 'String',
                        id: true,
                        default: ExpressionUtils.call('uuid'),
                        attributes: [
                            { name: '@id' },
                            {
                                name: '@default',
                                args: [
                                    {
                                        value: {
                                            kind: 'call',
                                            function: 'uuid',
                                        },
                                    },
                                ],
                            },
                        ],
                    },
                    name: { type: 'String' },
                    email: { type: 'String', unique: true },
                    createdAt: {
                        type: 'DateTime',
                        default: ExpressionUtils.call('now'),
                        attributes: [
                            {
                                name: '@default',
                                args: [
                                    {
                                        value: {
                                            kind: 'call',
                                            function: 'now',
                                        },
                                    },
                                ],
                            },
                        ],
                    },
                    updatedAt: {
                        type: 'DateTime',
                        attributes: [
                            {
                                name: '@updatedAt',
                            },
                        ],
                        updatedAt: true,
                    },
                    posts: {
                        type: 'Post',
                        array: true,
                        relation: {
                            opposite: 'author',
                        },
                    },
                },
                attributes: [
                    {
                        name: '@@map',
                        args: [{ name: 'name', value: { kind: 'literal' } }],
                    },
                ],
                idFields: ['id'],
                uniqueFields: {
                    id: { type: 'String' },
                    email: { type: 'String' },
                },
            },
            Post: {
                fields: {
                    id: {
                        type: 'String',
                        id: true,
                        default: ExpressionUtils.call('cuid'),
                        attributes: [
                            { name: '@id' },
                            {
                                name: '@default',
                                args: [
                                    {
                                        value: {
                                            kind: 'call',
                                            function: 'cuid',
                                        },
                                    },
                                ],
                            },
                        ],
                    },
                    title: { type: 'String' },
                    published: {
                        type: 'Boolean',
                        default: false,
                    },
                    authorId: { type: 'String' },
                    author: {
                        type: 'User',
                        relation: {
                            fields: ['authorId'],
                            references: ['id'],
                            onDelete: 'Cascade',
                            opposite: 'posts',
                        },
                        attributes: [
                            {
                                name: '@relation',
                                args: [
                                    {
                                        name: 'fields',
                                        value: {
                                            kind: 'array',
                                            items: [
                                                {
                                                    kind: 'field',
                                                    field: 'authorId',
                                                },
                                            ],
                                        },
                                    },
                                    {
                                        name: 'references',
                                        value: {
                                            kind: 'array',
                                            items: [
                                                {
                                                    kind: 'field',
                                                    field: 'id',
                                                },
                                            ],
                                        },
                                    },
                                    {
                                        name: 'onDelete',
                                        value: {
                                            kind: 'enum',
                                            type: 'ReferentialAction',
                                            value: 'Cascade',
                                        },
                                    },
                                ],
                            },
                        ],
                    },
                },
                idFields: ['id'],
                uniqueFields: {
                    id: { type: 'String' },
                },
            },
        });
    });

    it('generates correct procedures with array params and returns', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id Int @id
}

procedure findByIds(ids: Int[]): User[]
procedure getIds(): Int[]
        `);

        expect(schema.procedures).toMatchObject({
            findByIds: {
                params: { ids: { name: 'ids', type: 'Int', array: true } },
                returnType: 'User',
                returnArray: true,
            },
            getIds: {
                params: {},
                returnType: 'Int',
                returnArray: true,
            },
        });
    });

    it('generates custom function declarations', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id   Int    @id
    name String
    docs Doc[]
    @@allow('read', isShort(name) || anyOwner(docs))
}

model Doc {
    id      Int  @id
    owner   User @relation(fields: [ownerId], references: [id])
    ownerId Int
    @@allow('read', owns(owner, this))
}

function isShort(s: String, max: Int?): Boolean
function owns(user: User, doc: Doc): Boolean
function anyOwner(docs: Doc[]): Boolean
        `);

        // only user-declared functions are generated, with ordered parameters
        expect(schema.functions).toEqual({
            isShort: {
                params: [
                    { name: 's', type: 'String' },
                    { name: 'max', optional: true, type: 'Int' },
                ],
                returnType: 'Boolean',
            },
            owns: {
                params: [
                    { name: 'user', type: 'User' },
                    { name: 'doc', type: 'Doc' },
                ],
                returnType: 'Boolean',
            },
            anyOwner: {
                params: [{ name: 'docs', array: true, type: 'Doc' }],
                returnType: 'Boolean',
            },
        });
    });

    it('generates the bodies of functions implemented in ZModel', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id          Int          @id
    memberships Membership[]
}

model Membership {
    id     Int  @id
    user   User @relation(fields: [userId], references: [id])
    userId Int
    level  Int
    @@allow('read', isMember(user.memberships, 1))
}

function isMember(memberships: Membership[], level: Int): Boolean {
    memberships?[m, m.level >= level && level > 0]
}
        `);

        // parameters are referenced as such, and they take precedence over the items' fields
        expect(schema.functions).toEqual({
            isMember: {
                params: [
                    { name: 'memberships', array: true, type: 'Membership' },
                    { name: 'level', type: 'Int' },
                ],
                returnType: 'Boolean',
                body: {
                    kind: 'binary',
                    op: '?',
                    left: { kind: 'param', name: 'memberships' },
                    binding: 'm',
                    right: {
                        kind: 'binary',
                        op: '&&',
                        left: {
                            kind: 'binary',
                            op: '>=',
                            left: { kind: 'member', receiver: { kind: 'binding', name: 'm' }, members: ['level'] },
                            right: { kind: 'param', name: 'level' },
                        },
                        right: {
                            kind: 'binary',
                            op: '>',
                            left: { kind: 'param', name: 'level' },
                            right: { kind: 'literal', value: 0 },
                        },
                    },
                },
            },
        });
    });

    it('generates no functions when none are declared', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id   Int    @id
    name String
    @@allow('read', contains(name, 'a') && auth() != null)
}
        `);
        expect(schema.functions).toBeUndefined();
    });

    it('merges fields and attributes from mixins', async () => {
        const { schema } = await generateTsSchema(`
type Timestamped {
    createdAt DateTime @default(now())
    updatedAt DateTime @updatedAt
}

type Named {
    name String
    @@unique([name])
}
    
model User with Timestamped Named {
    id String @id @default(uuid())
    email String @unique
}
        `);
        expect(schema).toMatchObject({
            models: {
                User: {
                    fields: {
                        id: { type: 'String' },
                        email: { type: 'String' },
                        createdAt: {
                            type: 'DateTime',
                            default: expect.objectContaining({ function: 'now', kind: 'call' }),
                        },
                        updatedAt: { type: 'DateTime', updatedAt: true },
                        name: { type: 'String' },
                    },
                    uniqueFields: expect.objectContaining({
                        name: { type: 'String' },
                    }),
                },
            },
        });
    });

    it('generates type definitions', async () => {
        const { schema } = await generateTsSchema(`
type Base {
    name String
    @@meta('foo', 'bar')
}

type Address with Base {
    street String
    city String
}
    `);
        expect(schema).toMatchObject({
            typeDefs: {
                Base: {
                    fields: {
                        name: { type: 'String' },
                    },
                    attributes: [
                        {
                            name: '@@meta',
                            args: [
                                { name: 'name', value: { kind: 'literal', value: 'foo' } },
                                { name: 'value', value: { kind: 'literal', value: 'bar' } },
                            ],
                        },
                    ],
                },
                Address: {
                    fields: {
                        street: { type: 'String' },
                        city: { type: 'String' },
                    },
                    attributes: [
                        {
                            name: '@@meta',
                            args: [
                                { name: 'name', value: { kind: 'literal', value: 'foo' } },
                                { name: 'value', value: { kind: 'literal', value: 'bar' } },
                            ],
                        },
                    ],
                },
            },
        });
    });

    it('merges fields and attributes from base models', async () => {
        const { schema } = await generateTsSchema(`
model Base {
    id String @id @default(uuid())
    createdAt DateTime @default(now())
    updatedAt DateTime @updatedAt
    type String
    @@delegate(type)
}

model User extends Base {
    email String @unique
}
        `);
        expect(schema).toMatchObject({
            models: {
                Base: {
                    fields: {
                        id: {
                            type: 'String',
                            id: true,
                            default: expect.objectContaining({ function: 'uuid', kind: 'call' }),
                        },
                        createdAt: {
                            type: 'DateTime',
                            default: expect.objectContaining({ function: 'now', kind: 'call' }),
                        },
                        updatedAt: { type: 'DateTime', updatedAt: true },
                        type: { type: 'String' },
                    },
                    attributes: [
                        {
                            name: '@@delegate',
                            args: [{ name: 'discriminator', value: { kind: 'field', field: 'type' } }],
                        },
                    ],
                    isDelegate: true,
                },
                User: {
                    baseModel: 'Base',
                    fields: {
                        id: { type: 'String' },
                        createdAt: {
                            type: 'DateTime',
                            default: expect.objectContaining({ function: 'now', kind: 'call' }),
                            originModel: 'Base',
                        },
                        updatedAt: { type: 'DateTime', updatedAt: true, originModel: 'Base' },
                        type: { type: 'String', originModel: 'Base' },
                        email: { type: 'String' },
                    },
                    uniqueFields: expect.objectContaining({
                        email: { type: 'String' },
                    }),
                },
            },
        });
    });

    it('merges all declarations from imported modules', async () => {
        const workDir = createTestProject();
        fs.writeFileSync(
            path.join(workDir, 'a.zmodel'),
            `
        enum Role {
          Admin
          User
        }
          `,
        );
        fs.writeFileSync(
            path.join(workDir, 'b.zmodel'),
            `
        import './a'

        datasource db {
            provider = 'sqlite'
            url = 'file:./test.db'
        }

        model User {
          id Int @id
          role Role
        }
        `,
        );

        const { schema } = await generateTsSchemaInPlace(path.join(workDir, 'b.zmodel'));
        expect(schema.enums).toMatchObject({ Role: expect.any(Object) });
        expect(schema.models).toMatchObject({ User: expect.any(Object) });
    });

    it('generates correct default literal function arguments', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id String @id @default(uuid(7))
}
        `);

        expect(schema.models).toMatchObject({
            User: {
                name: 'User',
                fields: {
                    id: {
                        name: 'id',
                        type: 'String',
                        id: true,
                        attributes: [
                            {
                                name: '@id',
                            },
                            {
                                name: '@default',
                                args: [
                                    {
                                        name: 'value',
                                        value: {
                                            kind: 'call',
                                            function: 'uuid',
                                            args: [
                                                {
                                                    kind: 'literal',
                                                    value: 7,
                                                },
                                            ],
                                        },
                                    },
                                ],
                            },
                        ],
                        default: {
                            kind: 'call',
                            function: 'uuid',
                            args: [
                                {
                                    kind: 'literal',
                                    value: 7,
                                },
                            ],
                        },
                    },
                },
                idFields: ['id'],
                uniqueFields: {
                    id: {
                        type: 'String',
                    },
                },
            },
        });
    });

    it('strips non-lite attributes from lite schemas', async () => {
        const { schemaLite } = await generateTsSchema(
            `
model User {
    id String @id @default(uuid())
    name String
    email String @unique

    @@map('users')
}

type Profile {
    id String @id
}
        `,
            undefined,
            undefined,
            undefined,
            true,
        );

        expect(schemaLite!.models['User']!.attributes).toBeUndefined();

        expect(schemaLite!.models['User']!.fields['id']!.attributes).toMatchObject([
            {
                name: '@default',
                args: [
                    {
                        name: 'value',
                        value: {
                            kind: 'call',
                            function: 'uuid',
                            args: undefined,
                        },
                    },
                ],
            },
        ]);

        expect(schemaLite!.models['User']!.fields['email']!.attributes).toBeUndefined();
        expect(schemaLite!.typeDefs!['Profile']!.fields['id']!.attributes).toBeUndefined();
    });

    it('does not strip lite attributes from lite schemas', async () => {
        const { schemaLite } = await generateTsSchema(
            `
model User {
    id String @id @default(uuid())
    name String
    email String @unique @email @meta('description', 'HTML email address.')

    @@map('users')
    @@meta('description', 'A registered user.')
}

type Profile {
    bio String

    @@meta('description', 'The profile of a user.')
}
        `,
            undefined,
            undefined,
            undefined,
            true,
        );

        expect(schemaLite!.models['User']!.fields['email']?.attributes).toMatchObject([
            {
                name: '@email',
            },
            {
                name: '@meta',
                args: [
                    {
                        name: 'name',
                        value: {
                            kind: 'literal',
                            value: 'description',
                        },
                    },
                    {
                        name: 'value',
                        value: {
                            kind: 'literal',
                            value: 'HTML email address.',
                        },
                    },
                ],
            },
        ]);

        expect(schemaLite!.models['User']!.attributes).toMatchObject([
            {
                name: '@@meta',
                args: [
                    {
                        name: 'name',
                        value: {
                            kind: 'literal',
                            value: 'description',
                        },
                    },
                    {
                        name: 'value',
                        value: {
                            kind: 'literal',
                            value: 'A registered user.',
                        },
                    },
                ],
            },
        ]);

        expect(schemaLite!.typeDefs!['Profile']!.attributes).toMatchObject([
            {
                name: '@@meta',
                args: [
                    {
                        name: 'name',
                        value: {
                            kind: 'literal',
                            value: 'description',
                        },
                    },
                    {
                        name: 'value',
                        value: {
                            kind: 'literal',
                            value: 'The profile of a user.',
                        },
                    },
                ],
            },
        ]);
    });

    it('supports ignorable fields for @updatedAt', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id String @id @default(uuid())
    name String
    email String @unique
    createdAt DateTime @default(now())
    updatedAt DateTime @updatedAt(ignore: [email])
    posts Post[]

    @@map('users')
}

model Post {
    id String @id @default(cuid())
    title String
    published Boolean @default(false)
    author User @relation(fields: [authorId], references: [id], onDelete: Cascade)
    authorId String
}
            `);

        expect(schema).toMatchObject({
            provider: {
                type: 'sqlite',
            },
            models: {
                User: {
                    name: 'User',
                    fields: {
                        id: {
                            name: 'id',
                            type: 'String',
                            id: true,
                            attributes: [
                                {
                                    name: '@id',
                                },
                                {
                                    name: '@default',
                                    args: [
                                        {
                                            name: 'value',
                                            value: {
                                                kind: 'call',
                                                function: 'uuid',
                                            },
                                        },
                                    ],
                                },
                            ],
                            default: {
                                kind: 'call',
                                function: 'uuid',
                            },
                        },
                        name: {
                            name: 'name',
                            type: 'String',
                        },
                        email: {
                            name: 'email',
                            type: 'String',
                            unique: true,
                            attributes: [
                                {
                                    name: '@unique',
                                },
                            ],
                        },
                        createdAt: {
                            name: 'createdAt',
                            type: 'DateTime',
                            attributes: [
                                {
                                    name: '@default',
                                    args: [
                                        {
                                            name: 'value',
                                            value: {
                                                kind: 'call',
                                                function: 'now',
                                            },
                                        },
                                    ],
                                },
                            ],
                            default: {
                                kind: 'call',
                                function: 'now',
                            },
                        },
                        updatedAt: {
                            name: 'updatedAt',
                            type: 'DateTime',
                            updatedAt: {
                                ignore: ['email'],
                            },
                            attributes: [
                                {
                                    name: '@updatedAt',
                                    args: [
                                        {
                                            name: 'ignore',
                                            value: {
                                                kind: 'array',
                                                items: [
                                                    {
                                                        kind: 'field',
                                                        field: 'email',
                                                    },
                                                ],
                                            },
                                        },
                                    ],
                                },
                            ],
                        },
                        posts: {
                            name: 'posts',
                            type: 'Post',
                            array: true,
                            relation: {
                                opposite: 'author',
                            },
                        },
                    },
                    attributes: [
                        {
                            name: '@@map',
                            args: [
                                {
                                    name: 'name',
                                    value: {
                                        kind: 'literal',
                                        value: 'users',
                                    },
                                },
                            ],
                        },
                    ],
                    idFields: ['id'],
                    uniqueFields: {
                        id: {
                            type: 'String',
                        },
                        email: {
                            type: 'String',
                        },
                    },
                },
                Post: {
                    name: 'Post',
                    fields: {
                        id: {
                            name: 'id',
                            type: 'String',
                            id: true,
                            attributes: [
                                {
                                    name: '@id',
                                },
                                {
                                    name: '@default',
                                    args: [
                                        {
                                            name: 'value',
                                            value: {
                                                kind: 'call',
                                                function: 'cuid',
                                            },
                                        },
                                    ],
                                },
                            ],
                            default: {
                                kind: 'call',
                                function: 'cuid',
                            },
                        },
                        title: {
                            name: 'title',
                            type: 'String',
                        },
                        published: {
                            name: 'published',
                            type: 'Boolean',
                            attributes: [
                                {
                                    name: '@default',
                                    args: [
                                        {
                                            name: 'value',
                                            value: {
                                                kind: 'literal',
                                                value: false,
                                            },
                                        },
                                    ],
                                },
                            ],
                            default: false,
                        },
                        author: {
                            name: 'author',
                            type: 'User',
                            attributes: [
                                {
                                    name: '@relation',
                                    args: [
                                        {
                                            name: 'fields',
                                            value: {
                                                kind: 'array',
                                                items: [
                                                    {
                                                        kind: 'field',
                                                        field: 'authorId',
                                                    },
                                                ],
                                            },
                                        },
                                        {
                                            name: 'references',
                                            value: {
                                                kind: 'array',
                                                items: [
                                                    {
                                                        kind: 'field',
                                                        field: 'id',
                                                    },
                                                ],
                                            },
                                        },
                                        {
                                            name: 'onDelete',
                                            value: {
                                                kind: 'enum',
                                                type: 'ReferentialAction',
                                                value: 'Cascade',
                                            },
                                        },
                                    ],
                                },
                            ],
                            relation: {
                                opposite: 'posts',
                                fields: ['authorId'],
                                references: ['id'],
                                onDelete: 'Cascade',
                            },
                        },
                        authorId: {
                            name: 'authorId',
                            type: 'String',
                            foreignKeyFor: ['author'],
                        },
                    },
                    idFields: ['id'],
                    uniqueFields: {
                        id: {
                            type: 'String',
                        },
                    },
                },
            },
            authType: 'User',
            plugins: {},
        });
    });

    it('supports implicit conversions from enums to arrays', async () => {
        const { schema } = await generateTsSchema(`
enum PostStatus {
    DRAFT
    ACTIVE
    CANCELLED
}

model User {
    id Int @id @default(autoincrement())
}

model Post {
    id     String @id
    status String

    @@validate(status in PostStatus)
}
            `);

        expect(schema.models['Post']?.attributes).toMatchObject([
            {
                name: '@@validate',
                args: [
                    {
                        name: 'value',
                        value: {
                            kind: 'binary',
                            op: 'in',
                            left: {
                                kind: 'field',
                                field: 'status',
                            },
                            right: {
                                kind: 'array',
                                type: 'PostStatus',
                                items: [
                                    {
                                        kind: 'enum',
                                        type: 'PostStatus',
                                        value: 'DRAFT',
                                    },
                                    {
                                        kind: 'enum',
                                        type: 'PostStatus',
                                        value: 'ACTIVE',
                                    },
                                    {
                                        kind: 'enum',
                                        type: 'PostStatus',
                                        value: 'CANCELLED',
                                    },
                                ],
                            },
                            binding: undefined,
                        },
                    },
                ],
            },
        ]);
    });

    it('emits enum names (not @map values) when converting enums to arrays', async () => {
        // enum values are represented by their names (TS values, auth(), Zod), typed with their enum;
        // the ORM's name mapper translates them to `@map`-ed values at SQL execution time
        const { schema } = await generateTsSchema(`
enum PostStatus {
    DRAFT @map('draft')
    ACTIVE @map('active')
    CANCELLED @map('cancelled')
}

model User {
    id Int @id @default(autoincrement())
}

model Post {
    id     String @id
    status String

    @@validate(status in PostStatus)
}
            `);

        expect(schema.models['Post']?.attributes).toMatchObject([
            {
                name: '@@validate',
                args: [
                    {
                        name: 'value',
                        value: {
                            kind: 'binary',
                            op: 'in',
                            left: {
                                kind: 'field',
                                field: 'status',
                            },
                            right: {
                                kind: 'array',
                                type: 'PostStatus',
                                items: [
                                    {
                                        kind: 'enum',
                                        type: 'PostStatus',
                                        value: 'DRAFT',
                                    },
                                    {
                                        kind: 'enum',
                                        type: 'PostStatus',
                                        value: 'ACTIVE',
                                    },
                                    {
                                        kind: 'enum',
                                        type: 'PostStatus',
                                        value: 'CANCELLED',
                                    },
                                ],
                            },
                            binding: undefined,
                        },
                    },
                ],
            },
        ]);
    });

    it('emits enum member references as typed enum values', async () => {
        const { schema } = await generateTsSchema(
            `
enum PostStatus {
    DRAFT @map('draft')
    ACTIVE @map('active')
}

model Post {
    id     String     @id
    status PostStatus @default(DRAFT)
    tags   PostStatus[] @default([DRAFT, ACTIVE])

    @@allow('read', status == ACTIVE)
}
            `,
            'postgresql',
        );

        const post = schema.models['Post']!;

        // inside an expression: a typed enum value
        expect(post.attributes).toMatchObject([
            {
                name: '@@allow',
                args: [
                    { name: 'operation', value: { kind: 'literal', value: 'read' } },
                    {
                        name: 'condition',
                        value: {
                            kind: 'binary',
                            op: '==',
                            left: { kind: 'field', field: 'status' },
                            right: { kind: 'enum', type: 'PostStatus', value: 'ACTIVE' },
                        },
                    },
                ],
            },
        ]);

        // attribute arguments too
        expect(post.fields['status']?.attributes).toMatchObject([
            { name: '@default', args: [{ value: { kind: 'enum', type: 'PostStatus', value: 'DRAFT' } }] },
        ]);
        expect(post.fields['tags']?.attributes).toMatchObject([
            {
                name: '@default',
                args: [
                    {
                        value: {
                            kind: 'array',
                            items: [
                                { kind: 'enum', type: 'PostStatus', value: 'DRAFT' },
                                { kind: 'enum', type: 'PostStatus', value: 'ACTIVE' },
                            ],
                        },
                    },
                ],
            },
        ]);
        // the field's default value holds the member name
        expect(post.fields['status']?.default).toBe('DRAFT');
    });

    it('supports @@strict for type defs', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id      String   @id @default(uuid())
    profile Profile? @json
}

type Profile {
    bio String

    @@strict
}
            `);

        expect(schema.typeDefs).toMatchObject({
            Profile: {
                strict: true,
            },
        });
    });

    it('supports @@strict inherited from mixins', async () => {
        const { schema } = await generateTsSchema(`
model User {
    id      String   @id @default(uuid())
    profile Profile? @json
}

type Strict {
    @@strict
}

type Profile with Strict {
    bio String
}
            `);

        expect(schema.typeDefs).toMatchObject({
            Profile: {
                strict: true,
            },
        });
    });

    it('supports primitive type defs', async () => {
        const { schema } = await generateTsSchema(`
            model User {
                id   Int      @id
                name UserName
            }

            type UserName with String {
                this String
            }
            `);

        expect(schema).toMatchObject({
            models: {
                User: {
                    name: 'User',
                    fields: {
                        id: {
                            name: 'id',
                            type: 'Int',
                            id: true,
                            attributes: [
                                {
                                    name: '@id',
                                },
                            ],
                        },
                        name: {
                            name: 'name',
                            type: 'UserName',
                        },
                    },
                    idFields: ['id'],
                    uniqueFields: {
                        id: {
                            type: 'Int',
                        },
                    },
                },
            },
            typeDefs: {
                UserName: {
                    name: 'UserName',
                    base: 'String',
                    fields: {
                        this: {
                            name: 'this',
                            type: 'String',
                        },
                    },
                },
            },
            authType: 'User',
            plugins: {},
        });
    });

    it('supports branded primitive type defs', async () => {
        const { schema } = await generateTsSchema(`
            model User {
                id UserId @id
            }

            type UserId with String {
                @@branded
            }
            `);

        expect(schema).toMatchObject({
            models: {
                User: {
                    name: 'User',
                    fields: {
                        id: {
                            name: 'id',
                            type: 'UserId',
                            id: true,
                            attributes: [
                                {
                                    name: '@id',
                                },
                            ],
                        },
                    },
                    idFields: ['id'],
                    uniqueFields: {
                        id: {
                            type: 'UserId',
                        },
                    },
                },
            },
            typeDefs: {
                UserId: {
                    name: 'UserId',
                    base: 'String',
                    branded: true,
                    attributes: [
                        {
                            name: '@@branded',
                        },
                    ],
                },
            },
            authType: 'User',
            plugins: {},
        });
    });
});
