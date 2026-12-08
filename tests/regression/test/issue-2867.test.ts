import { createPolicyTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2867
describe('Regression for issue 2867', () => {
    const schema = (rule: string, arrays = false) => `
enum PostStatus {
    DRAFT     @map('st_draft')
    ACTIVE    @map('st_active')
    CANCELLED @map('st_cancelled')
}

model User {
    id       Int          @id @default(autoincrement())
    status   PostStatus
    role     String?
    ${arrays ? 'statuses PostStatus[]' : ''}
    ${arrays ? 'roles    String[]' : ''}
    posts    Post[]
    @@allow('all', true)
}

model Post {
    id       Int          @id
    status   PostStatus
    label    String
    ${arrays ? 'statuses PostStatus[]' : ''}
    authorId Int
    author   User         @relation(fields: [authorId], references: [id])
    @@allow('create', true)
    @@allow('read', ${rule})
}
`;

    async function setup(rule: string, arrays = false, auth: Record<string, unknown> = {}) {
        const db = await createPolicyTestClient(schema(rule, arrays), arrays ? { provider: 'postgresql' } : undefined);
        const raw = db.$unuseAll();
        await raw.user.create({
            data: { id: 1, status: 'ACTIVE', ...(arrays ? { statuses: ['DRAFT', 'ACTIVE'] } : {}) },
        });
        await raw.post.create({
            data: { id: 1, status: 'DRAFT', label: 'DRAFT', authorId: 1, ...(arrays ? { statuses: ['DRAFT'] } : {}) },
        });
        await raw.post.create({
            data: {
                id: 2,
                status: 'ACTIVE',
                label: 'ACTIVE',
                authorId: 1,
                ...(arrays ? { statuses: ['ACTIVE', 'CANCELLED'] } : {}),
            },
        });
        await raw.post.create({
            // a label holding a database value rather than a member name
            data: {
                id: 3,
                status: 'CANCELLED',
                label: 'st_active',
                authorId: 1,
                ...(arrays ? { statuses: ['CANCELLED'] } : {}),
            },
        });
        return db.$setAuth({
            id: 1,
            status: 'ACTIVE',
            ...(arrays ? { statuses: ['DRAFT', 'ACTIVE'] } : {}),
            ...auth,
        });
    }

    async function readIds(rule: string, arrays = false, auth: Record<string, unknown> = {}) {
        const db = await setup(rule, arrays, auth);
        const posts = await db.post.findMany({ orderBy: { id: 'asc' } });
        return posts.map((p: { id: number }) => p.id);
    }

    describe('column on the right side of a comparison', () => {
        it('enum literal == field', async () => {
            await expect(readIds('ACTIVE == status')).resolves.toEqual([2]);
        });

        it('enum literal != field', async () => {
            await expect(readIds('CANCELLED != status')).resolves.toEqual([1, 2]);
        });

        it('auth() member == field', async () => {
            await expect(readIds('auth().status == status')).resolves.toEqual([2]);
        });
    });

    describe('column vs. column through a relation', () => {
        it('relation field == field', async () => {
            await expect(readIds('author.status == status')).resolves.toEqual([2]);
        });

        it('field == relation field', async () => {
            await expect(readIds('status == author.status')).resolves.toEqual([2]);
        });

        it('relation field == enum literal', async () => {
            await expect(readIds('author.status == ACTIVE')).resolves.toEqual([1, 2, 3]);
        });

        it('enum literal == relation field', async () => {
            await expect(readIds('ACTIVE == author.status')).resolves.toEqual([1, 2, 3]);
        });

        it('relation field == auth() member', async () => {
            await expect(readIds('author.status == auth().status')).resolves.toEqual([1, 2, 3]);
        });

        it('relation field in enum list', async () => {
            await expect(readIds('author.status in [DRAFT, ACTIVE]')).resolves.toEqual([1, 2, 3]);
        });

        it('collection predicate comparing a related field with this field', async () => {
            await expect(readIds('author.posts?[status == this.status && id != this.id]')).resolves.toEqual([]);
        });
    });

    describe('existing passing shapes', () => {
        it('field == enum literal', async () => {
            await expect(readIds('status == ACTIVE')).resolves.toEqual([2]);
        });

        it('field == auth() member', async () => {
            await expect(readIds('status == auth().status')).resolves.toEqual([2]);
        });

        it('field in enum list', async () => {
            await expect(readIds('status in [DRAFT, ACTIVE]')).resolves.toEqual([1, 2]);
        });
    });

    describe.runIf(process.env['TEST_DB_PROVIDER'] === 'postgresql')('enum array fields', () => {
        it('enum literal in array field', async () => {
            await expect(readIds('ACTIVE in statuses', true)).resolves.toEqual([2]);
        });

        it('auth() member in array field', async () => {
            await expect(readIds('auth().status in statuses', true)).resolves.toEqual([2]);
        });

        it('field in auth() array member', async () => {
            await expect(readIds('status in auth().statuses', true)).resolves.toEqual([1, 2]);
        });

        it('enum literal in auth() array member', async () => {
            await expect(readIds('CANCELLED in auth().statuses', true)).resolves.toEqual([]);
        });

        it('enum literal in auth() array member (positive)', async () => {
            await expect(readIds('ACTIVE in auth().statuses', true)).resolves.toEqual([1, 2, 3]);
        });

        it('field in relation array field', async () => {
            await expect(readIds('status in author.statuses', true)).resolves.toEqual([1, 2]);
        });

        it('array field has enum literal', async () => {
            await expect(readIds('has(statuses, CANCELLED)', true)).resolves.toEqual([2, 3]);
        });

        it('array field hasSome enum literals', async () => {
            await expect(readIds('hasSome(statuses, [DRAFT, CANCELLED])', true)).resolves.toEqual([1, 2, 3]);
        });

        it('array field hasEvery enum literals', async () => {
            await expect(readIds('hasEvery(statuses, [ACTIVE, CANCELLED])', true)).resolves.toEqual([2]);
        });

        it('array field equals auth() array member', async () => {
            await expect(readIds('statuses == auth().statuses', true)).resolves.toEqual([]);
        });

        it('array function with two array fields', async () => {
            await expect(readIds('hasSome(statuses, statuses)', true)).resolves.toEqual([1, 2, 3]);
        });

        it('array function with an enum field as its argument', async () => {
            await expect(readIds('has(statuses, status)', true)).resolves.toEqual([1, 2, 3]);
        });

        it('array function on a related array field, with an enum field as its argument', async () => {
            await expect(readIds('has(author.statuses, status)', true)).resolves.toEqual([1, 2]);
        });

        it('array function with a related array field as its argument', async () => {
            await expect(readIds('hasSome(statuses, author.statuses)', true)).resolves.toEqual([1, 2]);
        });

        it('array function on a related array field, with an array field as its argument', async () => {
            await expect(readIds('hasEvery(author.statuses, statuses)', true)).resolves.toEqual([1]);
        });

        it('array field equals a related array field', async () => {
            await expect(readIds('statuses == author.statuses', true)).resolves.toEqual([]);
        });

        it('auth() array member has enum literal', async () => {
            await expect(readIds('has(auth().statuses, ACTIVE)', true)).resolves.toEqual([1, 2, 3]);
        });

        it('auth() array member has enum literal (negative)', async () => {
            await expect(readIds('has(auth().statuses, CANCELLED)', true)).resolves.toEqual([]);
        });

        it('auth() array member has field', async () => {
            await expect(readIds('has(auth().statuses, status)', true)).resolves.toEqual([1, 2]);
        });

        it('isEmpty of auth() array member', async () => {
            await expect(readIds('isEmpty(auth().statuses)', true)).resolves.toEqual([]);
        });

        it('field of an enum without @map in auth() String array member', async () => {
            const db = await createPolicyTestClient(
                `
enum S {
    DRAFT
    ACTIVE
}
type Auth {
    id    Int
    roles String[]
    @@auth
}
model Post {
    id     Int @id
    status S
    @@allow('create', true)
    @@allow('read', status in auth().roles)
}
`,
                { provider: 'postgresql' },
            );
            await db.$unuseAll().post.create({ data: { id: 1, status: 'ACTIVE' } });
            await db.$unuseAll().post.create({ data: { id: 2, status: 'DRAFT' } });
            await expect(db.$setAuth({ id: 1, roles: ['ACTIVE'] }).post.findMany()).resolves.toMatchObject([{ id: 1 }]);
        });
    });

    it('enum value mapped to a special property name', async () => {
        const db = await createPolicyTestClient(`
enum S {
    DRAFT
    ACTIVE @map('__proto__')
}
model Post {
    id     Int @id
    status S
    @@allow('all', status == ACTIVE)
}
`);
        await db.$unuseAll().post.create({ data: { id: 1, status: 'ACTIVE' } });
        await db.$unuseAll().post.create({ data: { id: 2, status: 'DRAFT' } });
        await expect(db.post.findMany()).resolves.toEqual([{ id: 1, status: 'ACTIVE' }]);
    });

    // Strings compared with enums hold member names, like in ORM filters and validation
    describe('String operands compared with enums', () => {
        it('field == String literal', async () => {
            await expect(readIds('status == "ACTIVE"')).resolves.toEqual([2]);
        });

        it('String literal == field', async () => {
            await expect(readIds('"ACTIVE" == status')).resolves.toEqual([2]);
        });

        it('field != String literal', async () => {
            await expect(readIds('status != "ACTIVE"')).resolves.toEqual([1, 3]);
        });

        it('field in String literal list', async () => {
            await expect(readIds('status in ["ACTIVE", "DRAFT"]')).resolves.toEqual([1, 2]);
        });

        it('field == String literal not naming a member', async () => {
            // `st_active` is a database value, not a member name
            await expect(readIds('status == "st_active"')).resolves.toEqual([]);
        });

        it('field != String literal not naming a member', async () => {
            await expect(readIds('status != "st_active"')).resolves.toEqual([1, 2, 3]);
        });

        it('field in String literal list with a non-member', async () => {
            await expect(readIds('status in ["ACTIVE", "st_active"]')).resolves.toEqual([2]);
        });

        it('field == auth() String member', async () => {
            await expect(readIds('status == auth().role', false, { role: 'ACTIVE' })).resolves.toEqual([2]);
        });

        it('field == auth() String member not naming a member', async () => {
            // `st_active` is a database value, not a member name
            await expect(readIds('status == auth().role', false, { role: 'st_active' })).resolves.toEqual([]);
        });

        it('field != auth() String member not naming a member', async () => {
            await expect(readIds('status != auth().role', false, { role: 'st_active' })).resolves.toEqual([1, 2, 3]);
        });

        it('field == null auth() String member', async () => {
            await expect(readIds('status == auth().role')).resolves.toEqual([]);
        });

        it('field == String field', async () => {
            await expect(readIds('status == label')).resolves.toEqual([1, 2]);
        });

        it('String field != field', async () => {
            await expect(readIds('label != status')).resolves.toEqual([3]);
        });

        it('String field == enum literal', async () => {
            await expect(readIds('label == ACTIVE')).resolves.toEqual([2]);
        });

        it('String field in enum list', async () => {
            await expect(readIds('label in [ACTIVE, CANCELLED]')).resolves.toEqual([2]);
        });

        it('String field == relation field', async () => {
            await expect(readIds('label == author.status')).resolves.toEqual([2]);
        });

        it('relation field == String field', async () => {
            await expect(readIds('author.status == label')).resolves.toEqual([2]);
        });

        it('create rule comparing create input with a String literal', async () => {
            const db = await createPolicyTestClient(`
enum PostStatus {
    DRAFT     @map('st_draft')
    ACTIVE    @map('st_active')
}
model Post {
    id     Int        @id
    status PostStatus
    label  String
    @@allow('read', true)
    @@allow('create', status == "ACTIVE" && status == label)
}
`);
            await expect(db.post.create({ data: { id: 1, status: 'ACTIVE', label: 'ACTIVE' } })).resolves.toMatchObject(
                {
                    status: 'ACTIVE',
                },
            );
            await expect(
                db.post.create({ data: { id: 2, status: 'ACTIVE', label: 'st_active' } }),
            ).toBeRejectedByPolicy();
            await expect(db.post.create({ data: { id: 3, status: 'DRAFT', label: 'DRAFT' } })).toBeRejectedByPolicy();
        });

        it('post-update rule comparing before() with a String literal', async () => {
            const db = await createPolicyTestClient(`
enum PostStatus {
    DRAFT     @map('st_draft')
    ACTIVE    @map('st_active')
}
model Post {
    id     Int        @id
    status PostStatus
    @@allow('create,read,update', true)
    @@deny('post-update', before().status == "ACTIVE")
}
`);
            await db.post.create({ data: { id: 1, status: 'DRAFT' } });
            await db.post.create({ data: { id: 2, status: 'ACTIVE' } });
            await expect(db.post.update({ where: { id: 1 }, data: { status: 'ACTIVE' } })).resolves.toMatchObject({
                status: 'ACTIVE',
            });
            await expect(db.post.update({ where: { id: 2 }, data: { status: 'DRAFT' } })).toBeRejectedByPolicy();
        });

        describe.runIf(process.env['TEST_DB_PROVIDER'] === 'postgresql')('enum array fields', () => {
            it('String literal in array field', async () => {
                await expect(readIds('"ACTIVE" in statuses', true)).resolves.toEqual([2]);
            });

            it('array field has String literal', async () => {
                await expect(readIds('has(statuses, "ACTIVE")', true)).resolves.toEqual([2]);
            });

            it('array field hasSome String literals', async () => {
                await expect(readIds('hasSome(statuses, ["ACTIVE", "DRAFT"])', true)).resolves.toEqual([1, 2]);
            });

            it('String field in array field', async () => {
                await expect(readIds('label in statuses', true)).resolves.toEqual([1, 2]);
            });

            it('array field has String field', async () => {
                await expect(readIds('has(statuses, label)', true)).resolves.toEqual([1, 2]);
            });

            it('field in auth() String array member', async () => {
                await expect(readIds('status in auth().roles', true, { roles: ['ACTIVE', 'DRAFT'] })).resolves.toEqual([
                    1, 2,
                ]);
            });

            it('field in auth() String array member not naming members', async () => {
                await expect(readIds('status in auth().roles', true, { roles: ['st_active'] })).resolves.toEqual([]);
            });
        });
    });

    // enums read from the create/`before()` input rows are text, enum arrays `text[]`
    describe.runIf(process.env['TEST_DB_PROVIDER'] === 'postgresql')('input enum arrays', () => {
        const inputSchema = (mapped: boolean, rules: string) => `
enum S {
    A ${mapped ? "@map('s_a')" : ''}
    B ${mapped ? "@map('s_b')" : ''}
}

model User {
    id     Int    @id
    status S
    posts  Post[]
    @@allow('all', true)
}

model Post {
    id       Int  @id
    status   S
    statuses S[]
    authorId Int
    author   User @relation(fields: [authorId], references: [id])
    ${rules}
}
`;

        it.each([false, true])('relation field in create input enum array (mapped: %s)', async (mapped) => {
            const db = await createPolicyTestClient(
                inputSchema(mapped, `@@allow('read', true)\n    @@allow('create', author.status in statuses)`),
                { provider: 'postgresql' },
            );
            await db.$unuseAll().user.create({ data: { id: 1, status: 'A' } });
            await expect(
                db.post.create({ data: { id: 1, status: 'A', statuses: ['A'], authorId: 1 } }),
            ).resolves.toBeTruthy();
            await expect(
                db.post.create({ data: { id: 2, status: 'A', statuses: ['B'], authorId: 1 } }),
            ).toBeRejectedByPolicy();
        });

        it.each([false, true])('field in before() enum array (mapped: %s)', async (mapped) => {
            const db = await createPolicyTestClient(
                inputSchema(mapped, `@@allow('all', true)\n    @@deny('post-update', !(status in before().statuses))`),
                { provider: 'postgresql' },
            );
            await db.$unuseAll().user.create({ data: { id: 1, status: 'A' } });
            await db.$unuseAll().post.create({ data: { id: 1, status: 'A', statuses: ['A'], authorId: 1 } });
            await expect(db.post.update({ where: { id: 1 }, data: { status: 'A' } })).resolves.toBeTruthy();
            await expect(db.post.update({ where: { id: 1 }, data: { status: 'B' } })).toBeRejectedByPolicy();
        });
    });

    // enum fields are converted to member names for comparisons, which the ORM turns back into
    // comparisons of database values in the common shapes so that they stay index-friendly
    // (on PostgreSQL also for enums without `@map`, which are converted from native enum types to text)
    describe.each([true, false])('index-friendly comparisons (mapped: %s)', (mapped) => {
        const isPg = process.env['TEST_DB_PROVIDER'] === 'postgresql';

        async function whereClause(rule: string) {
            const sqls: string[] = [];
            const db = await createPolicyTestClient(
                `
enum S {
    DRAFT  ${mapped ? "@map('st_draft')" : ''}
    ACTIVE ${mapped ? "@map('st_active')" : ''}
}
model User {
    id       Int @id
    status   S
    ${isPg ? 'statuses S[]' : ''}
    posts    Post[]
    @@allow('all', true)
}
model Post {
    id       Int @id
    status   S?
    prev     S
    ${isPg ? 'statuses S[]' : ''}
    label    String
    authorId Int
    author   User @relation(fields: [authorId], references: [id])
    @@allow('read', ${rule})
}
`,
                {
                    log: (e: { level: string; query: { sql: string } }) => {
                        if (e.level === 'query') {
                            sqls.push(e.query.sql);
                        }
                    },
                } as any,
            );
            await db.$setAuth({ id: 1, status: 'ACTIVE', ...(isPg ? { statuses: ['ACTIVE'] } : {}) }).post.findMany();
            // everything after the first `where`, so that subqueries of the policy filter are included
            return sqls.at(-1)!.replace(/^.*? where /is, '');
        }

        it.each([
            'status == ACTIVE',
            'status == "ACTIVE"',
            'ACTIVE != status',
            'status in [ACTIVE, DRAFT]',
            'status == auth().status',
            'status == prev',
            'status == null',
            // a field read through a relation is a subquery
            'status == author.status',
            'author.status == prev',
            'author.status == ACTIVE',
            'author.posts?[status == this.author.status]',
        ])('%s', async (rule) => {
            await expect(whereClause(rule)).resolves.not.toMatch(/case when|cast\(/i);
        });

        it
            .runIf(isPg)
            .each([
                'status in auth().statuses',
                'ACTIVE in statuses',
                'status in statuses',
                'has(statuses, ACTIVE)',
                'hasSome(statuses, [ACTIVE, DRAFT])',
                'hasEvery(statuses, [ACTIVE])',
                'statuses == auth().statuses',
                'has(statuses, prev)',
                'has(author.statuses, prev)',
                'prev in author.statuses',
                'hasSome(statuses, author.statuses)',
                'statuses == author.statuses',
            ])('%s', async (rule) => {
            await expect(whereClause(rule)).resolves.not.toMatch(/case when|unnest|cast\(/i);
        });

        it('compares by names otherwise', async () => {
            const where = await whereClause('status == label');
            if (mapped) {
                expect(where).toMatch(/case when/i);
            } else if (isPg) {
                // a native enum is compared as text
                expect(where).toMatch(/cast\("Post"\."status" as text\)/i);
            } else {
                // stored as text, compared as is
                expect(where).not.toMatch(/case when|cast\(/i);
            }
        });
    });

    describe('mutation policies', () => {
        const ENUM = `
enum PostStatus {
    DRAFT     @map('st_draft')
    ACTIVE    @map('st_active')
    CANCELLED @map('st_cancelled')
}
`;

        it('create rule comparing create input with a stored related field', async () => {
            const db = await createPolicyTestClient(`
${ENUM}
model User {
    id     Int        @id
    status PostStatus
    posts  Post[]
    @@allow('all', true)
}
model Post {
    id       Int        @id
    status   PostStatus
    authorId Int
    author   User       @relation(fields: [authorId], references: [id])
    @@allow('read', true)
    @@allow('create', status == author.status && status != CANCELLED)
}
`);
            await db.$unuseAll().user.create({ data: { id: 1, status: 'ACTIVE' } });
            await expect(db.post.create({ data: { id: 1, status: 'ACTIVE', authorId: 1 } })).resolves.toMatchObject({
                status: 'ACTIVE',
            });
            await expect(db.post.create({ data: { id: 2, status: 'DRAFT', authorId: 1 } })).toBeRejectedByPolicy();
        });

        it('post-update rule comparing before() with a stored field', async () => {
            const db = await createPolicyTestClient(`
${ENUM}
model Post {
    id     Int        @id
    status PostStatus
    prev   PostStatus
    @@allow('create,read', true)
    @@allow('update', status != CANCELLED)
    @@deny('post-update', before().status != prev)
}
`);
            await db.post.create({ data: { id: 1, status: 'ACTIVE', prev: 'ACTIVE' } });
            await db.post.create({ data: { id: 2, status: 'DRAFT', prev: 'ACTIVE' } });
            await expect(db.post.update({ where: { id: 1 }, data: { status: 'DRAFT' } })).resolves.toMatchObject({
                status: 'DRAFT',
            });
            await expect(db.post.update({ where: { id: 2 }, data: { status: 'ACTIVE' } })).toBeRejectedByPolicy();
        });

        it('update and delete rules with an enum literal on the left', async () => {
            const db = await createPolicyTestClient(`
${ENUM}
model Post {
    id     Int        @id
    status PostStatus
    @@allow('create,read', true)
    @@allow('update,delete', ACTIVE == status)
}
`);
            await db.post.create({ data: { id: 1, status: 'ACTIVE' } });
            await db.post.create({ data: { id: 2, status: 'DRAFT' } });
            await expect(db.post.update({ where: { id: 1 }, data: { status: 'CANCELLED' } })).resolves.toMatchObject({
                status: 'CANCELLED',
            });
            await expect(db.post.update({ where: { id: 2 }, data: { status: 'CANCELLED' } })).toBeRejectedNotFound();
            await expect(db.post.delete({ where: { id: 2 } })).toBeRejectedNotFound();
        });
    });

    describe('delegate models', () => {
        it('compares inherited enum fields', async () => {
            const db = await createPolicyTestClient(`
enum PostStatus {
    DRAFT     @map('st_draft')
    ACTIVE    @map('st_active')
    CANCELLED @map('st_cancelled')
}
model User {
    id     Int        @id
    status PostStatus
    assets Asset[]
    @@allow('all', true)
}
model Asset {
    id      Int        @id
    status  PostStatus
    ownerId Int
    owner   User       @relation(fields: [ownerId], references: [id])
    type    String
    @@delegate(type)
    @@allow('create,read', true)
}
model Post extends Asset {
    title String
    // inherits the base read rule, narrowed down by deny rules
    @@deny('read', DRAFT == status || owner.status != status)
}
`);
            const raw = db.$unuseAll();
            await raw.user.create({ data: { id: 1, status: 'ACTIVE' } });
            await raw.post.create({ data: { id: 1, status: 'ACTIVE', ownerId: 1, title: 'a' } });
            await raw.post.create({ data: { id: 2, status: 'DRAFT', ownerId: 1, title: 'b' } });
            await raw.post.create({ data: { id: 3, status: 'CANCELLED', ownerId: 1, title: 'c' } });
            await expect(db.post.findMany()).resolves.toMatchObject([{ id: 1, status: 'ACTIVE' }]);
            await expect(db.asset.findMany()).resolves.toHaveLength(3);
        });

        it('compares inherited enum fields with Strings', async () => {
            const db = await createPolicyTestClient(`
enum PostStatus {
    DRAFT     @map('st_draft')
    ACTIVE    @map('st_active')
    CANCELLED @map('st_cancelled')
}
model Asset {
    id     Int        @id
    status PostStatus
    label  String
    type   String
    @@delegate(type)
    @@allow('create,read', true)
}
model Post extends Asset {
    title String
    @@deny('read', status == "DRAFT" || label != status)
}
`);
            const raw = db.$unuseAll();
            await raw.post.create({ data: { id: 1, status: 'ACTIVE', label: 'ACTIVE', title: 'a' } });
            await raw.post.create({ data: { id: 2, status: 'DRAFT', label: 'DRAFT', title: 'b' } });
            await raw.post.create({ data: { id: 3, status: 'CANCELLED', label: 'st_active', title: 'c' } });
            await expect(db.post.findMany()).resolves.toMatchObject([{ id: 1, status: 'ACTIVE' }]);
        });
    });

    it.each([true, false])('check() of a create rule on stored rows (mapped: %s)', async (mapped) => {
        // the related list's create rule is evaluated against its stored row, not create input
        const db = await createPolicyTestClient(`
enum S {
    A ${mapped ? "@map('a')" : ''}
    B ${mapped ? "@map('b')" : ''}
}
model Space {
    id            Int    @id
    defaultStatus S
    lists         List[]
    @@allow('all', true)
}
model List {
    id      Int    @id
    status  S
    spaceId Int
    space   Space  @relation(fields: [spaceId], references: [id])
    todos   Todo[]
    @@allow('read', true)
    @@allow('create', status == space.defaultStatus)
}
model Todo {
    id     Int  @id
    listId Int
    list   List @relation(fields: [listId], references: [id])
    @@allow('read', true)
    @@allow('create', check(list))
}
`);
        const raw = db.$unuseAll();
        await raw.space.create({ data: { id: 1, defaultStatus: 'A' } });
        await raw.list.create({ data: { id: 1, status: 'A', spaceId: 1 } });
        await raw.list.create({ data: { id: 2, status: 'B', spaceId: 1 } });
        await expect(db.todo.create({ data: { id: 1, listId: 1 } })).resolves.toMatchObject({ id: 1 });
        await expect(db.todo.create({ data: { id: 2, listId: 2 } })).toBeRejectedByPolicy();
    });

    it('computed enum fields are compared as they are computed', async () => {
        // the ORM takes what a computed field's expression yields as member names
        const db = await createPolicyTestClient(
            `
enum S {
    A @map('a')
    B @map('b')
}
model Post {
    id      Int @id
    derived S   @computed
    @@allow('create', true)
    @@allow('read', derived == A)
}
`,
            { computedFields: { Post: { derived: (eb: any) => eb.val('A') } } } as any,
        );
        await db.$unuseAll().post.create({ data: { id: 1 } });
        await expect(db.$unuseAll().post.findMany({ where: { derived: 'A' } })).resolves.toHaveLength(1);
        await expect(db.post.findMany()).resolves.toMatchObject([{ id: 1, derived: 'A' }]);
    });

    it.runIf(process.env['TEST_DB_PROVIDER'] === 'postgresql')('NULL enum arrays stay NULL', async () => {
        const db = await createPolicyTestClient(
            `
enum S {
    A @map('a')
    B @map('b')
}
model Org {
    id      Int    @id
    allowed S[]
    posts   Post[]
    @@allow('all', true)
}
model Post {
    id    Int @id
    roles S[]
    orgId Int
    org   Org @relation(fields: [orgId], references: [id])
    @@allow('all', true)
    // compared with a subquery, so the array is converted to names
    @@deny('read', !hasSome(roles, org.allowed))
}
`,
            { provider: 'postgresql' },
        );
        const raw = db.$unuseAll();
        await raw.org.create({ data: { id: 1, allowed: ['A'] } });
        await raw.$qb.insertInto('Post').values({ id: 1, orgId: 1, roles: null }).execute();
        // `hasSome(NULL, ...)` is NULL, so the deny doesn't apply
        await expect(db.post.findMany()).resolves.toHaveLength(1);
    });

    it.each([true, false])('relation through an inherited enum foreign key (mapped: %s)', async (mapped) => {
        const db = await createPolicyTestClient(`
enum Code {
    X ${mapped ? "@map('x')" : ''}
    Y ${mapped ? "@map('y')" : ''}
}
model User {
    id     Int     @id
    code   Code    @unique
    assets Asset[]
    @@allow('all', true)
}
model Asset {
    id        Int    @id
    ownerCode Code
    owner     User   @relation(fields: [ownerCode], references: [code])
    type      String
    @@delegate(type)
    @@allow('create', true)
}
model Post extends Asset {
    title String
    @@allow('read', owner.id == 1)
}
`);
        const raw = db.$unuseAll();
        await raw.user.create({ data: { id: 1, code: 'X' } });
        await raw.user.create({ data: { id: 2, code: 'Y' } });
        await raw.post.create({ data: { id: 1, ownerCode: 'X', title: 'a' } });
        await raw.post.create({ data: { id: 2, ownerCode: 'Y', title: 'b' } });
        await expect(db.post.findMany()).resolves.toMatchObject([{ id: 1 }]);
    });

    it.runIf(process.env['TEST_DB_PROVIDER'] === 'postgresql')('enum types with @@map', async () => {
        // the enum's type is created under its mapped name
        const db = await createPolicyTestClient(
            `
enum S {
    A @map('a')
    B @map('b')
    @@map('db_s')
}
model Post {
    id       Int @id
    status   S
    statuses S[]
    @@allow('create', true)
    @@allow('read', status == A && B in statuses)
}
`,
            { provider: 'postgresql' },
        );
        const raw = db.$unuseAll();
        await raw.post.create({ data: { id: 1, status: 'A', statuses: ['B'] } });
        await raw.post.create({ data: { id: 2, status: 'A', statuses: ['A'] } });
        await expect(db.post.findMany()).resolves.toMatchObject([{ id: 1, status: 'A', statuses: ['B'] }]);
    });
});
