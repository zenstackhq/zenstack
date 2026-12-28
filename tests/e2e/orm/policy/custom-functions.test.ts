import { createPolicyTestClient, getTestDbProvider } from '@zenstackhq/testtools';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

describe('custom function tests', () => {
    describe('scalar arguments', () => {
        it('passes columns and literals as expressions', async () => {
            const db = await createPolicyTestClient(
                `
                function isShort(s: String, max: Int): Boolean

                model Post {
                    id    Int    @id @default(autoincrement())
                    title String
                    @@allow('read', isShort(title, 5))
                }
                `,
                {
                    functions: {
                        isShort: (eb: any, [s, max]: any[]) => eb(eb.fn('length', [s]), '<=', max),
                    },
                } as any,
            );

            await db.$unuseAll().post.createMany({ data: [{ title: 'short' }, { title: 'much longer' }] });
            await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ title: 'short' })]);
        });

        it('passes auth() members as values and exposes auth through the context', async () => {
            const db = await createPolicyTestClient(
                `
                type Auth {
                    id   Int
                    role String
                    @@auth
                }

                function hasRole(role: String, expected: String): Boolean
                function isAdmin(): Boolean

                model Post {
                    id     Int    @id @default(autoincrement())
                    title  String
                    secret String @allow('read', isAdmin())
                    @@allow('read', hasRole(auth().role, 'editor') || isAdmin())
                }
                `,
                {
                    functions: {
                        hasRole: (eb: any, [role, expected]: any[]) => eb(role, '=', expected),
                        isAdmin: (eb: any, _args: any[], ctx: any) => eb.lit(ctx.client.$auth?.role === 'admin'),
                    },
                } as any,
            );

            await db.$unuseAll().post.create({ data: { title: 't', secret: 's' } });

            await expect(db.post.findMany()).resolves.toHaveLength(0);
            await expect(db.$setAuth({ id: 1, role: 'reader' }).post.findMany()).resolves.toHaveLength(0);

            // field-level policy
            const asEditor = await db.$setAuth({ id: 1, role: 'editor' }).post.findMany();
            expect(asEditor).toHaveLength(1);
            expect(asEditor[0].secret).toBeNull();

            const asAdmin = await db.$setAuth({ id: 1, role: 'admin' }).post.findMany();
            expect(asAdmin).toEqual([expect.objectContaining({ title: 't', secret: 's' })]);
        });

        it('supports non-boolean return values', async () => {
            const db = await createPolicyTestClient(
                `
                function lower(s: String): String

                model Post {
                    id    Int    @id @default(autoincrement())
                    title String
                    @@allow('read', lower(title) == 'hello')
                }
                `,
                { functions: { lower: (eb: any, [s]: any[]) => eb.fn('lower', [s]) } } as any,
            );

            await db.$unuseAll().post.createMany({ data: [{ title: 'HeLLo' }, { title: 'world' }] });
            await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ title: 'HeLLo' })]);
        });

        it('supports before() members in post-update rules', async () => {
            const db = await createPolicyTestClient(
                `
                function notShorter(curr: String, prev: String): Boolean

                model Post {
                    id    Int    @id @default(autoincrement())
                    title String
                    @@allow('create,read,update', true)
                    @@allow('post-update', notShorter(title, before().title))
                }
                `,
                {
                    functions: {
                        notShorter: (eb: any, [curr, prev]: any[]) =>
                            eb(eb.fn('length', [curr]), '>=', eb.fn('length', [prev])),
                    },
                } as any,
            );

            const post = await db.post.create({ data: { title: 'abc' } });
            await expect(db.post.update({ where: { id: post.id }, data: { title: 'ab' } })).toBeRejectedByPolicy();
            await expect(db.post.update({ where: { id: post.id }, data: { title: 'abcd' } })).toResolveTruthy();
        });

        it('passes enum fields and values comparably', async () => {
            const db = await createPolicyTestClient(
                `
                enum Role {
                    ADMIN  @map('admin')
                    MEMBER @map('member')
                }

                type Auth {
                    id   Int
                    role Role
                    @@auth
                }

                function sameRole(a: Role, b: Role): Boolean

                model User {
                    id   Int  @id @default(autoincrement())
                    role Role
                    @@allow('read', sameRole(role, ADMIN) || sameRole(role, auth().role))
                }
                `,
                { functions: { sameRole: (eb: any, [a, b]: any[]) => eb(a, '=', b) } } as any,
            );

            await db.$unuseAll().user.createMany({ data: [{ role: 'ADMIN' }, { role: 'MEMBER' }] });
            await expect(db.user.findMany()).resolves.toEqual([expect.objectContaining({ role: 'ADMIN' })]);
            await expect(db.$setAuth({ id: 1, role: 'MEMBER' }).user.findMany()).resolves.toHaveLength(2);
        });
    });

    describe('model arguments', () => {
        const schema = `
        function canManage(user: User, doc: Document): Boolean
        function isAdmin(user: User): Boolean
        function ownerIsAdmin(doc: Document): Boolean
        function inOrg(org: Org, doc: Document): Boolean

        model Org {
            id    Int    @id @default(autoincrement())
            name  String
            users User[]
            @@allow('all', true)
        }

        model User {
            id    Int        @id @default(autoincrement())
            role  String
            org   Org?       @relation(fields: [orgId], references: [id])
            orgId Int?
            docs  Document[]
            @@allow('all', true)
        }

        model Document {
            id      Int    @id @default(autoincrement())
            title   String
            orgName String?
            owner   User?  @relation(fields: [ownerId], references: [id])
            ownerId Int?
            RULES
        }
        `;

        const functions = {
            canManage: (eb: any, [user, doc]: any[]) =>
                eb.or([eb(user.field('role'), '=', 'admin'), eb(user.field('id'), '=', doc.field('ownerId'))]),
            isAdmin: (eb: any, [user]: any[]) => eb(user.field('role'), '=', 'admin'),
            ownerIsAdmin: (eb: any, [doc]: any[]) => eb(doc.relation('owner').field('role'), '=', 'admin'),
            inOrg: (eb: any, [org, doc]: any[]) => eb(org.field('name'), '=', doc.field('orgName')),
        };

        async function createClient(rules: string) {
            const db = await createPolicyTestClient(schema.replace('RULES', rules), { functions } as any);
            const rawDb = db.$unuseAll();
            await rawDb.org.create({ data: { id: 1, name: 'acme' } });
            await rawDb.user.createMany({
                data: [
                    { id: 1, role: 'admin', orgId: 1 },
                    { id: 2, role: 'member' },
                ],
            });
            await rawDb.document.createMany({
                data: [
                    { id: 1, title: 'd1', ownerId: 1, orgName: 'acme' },
                    { id: 2, title: 'd2', ownerId: 2 },
                    { id: 3, title: 'd3' },
                ],
            });
            return db;
        }

        const ids = (docs: any[]) => docs.map((d) => d.id).sort();

        it('passes auth() and this as handles', async () => {
            const db = await createClient(`@@allow('read', canManage(auth(), this))`);

            // anonymous: every field of the handle is null
            await expect(db.document.findMany()).resolves.toHaveLength(0);
            expect(ids(await db.$setAuth({ id: 1, role: 'admin' }).document.findMany())).toEqual([1, 2, 3]);
            expect(ids(await db.$setAuth({ id: 2, role: 'member' }).document.findMany())).toEqual([2]);
        });

        it('passes to-one relations as handles', async () => {
            const db = await createClient(`@@allow('read', isAdmin(owner))`);
            // a missing owner yields null fields
            expect(ids(await db.document.findMany())).toEqual([1]);
        });

        it('lets the same function take auth() or a relation', async () => {
            const db = await createClient(`@@allow('read', canManage(owner, this) && isAdmin(auth()))`);
            await expect(db.$setAuth({ id: 2, role: 'member' }).document.findMany()).resolves.toHaveLength(0);
            // every document with an owner is manageable by that owner
            expect(ids(await db.$setAuth({ id: 1, role: 'admin' }).document.findMany())).toEqual([1, 2]);
        });

        it('supports traversing relations from a handle', async () => {
            const db = await createClient(`@@allow('read', ownerIsAdmin(this))`);
            expect(ids(await db.document.findMany())).toEqual([1]);
        });

        it('passes model members of auth() as handles', async () => {
            const db = await createClient(`@@allow('read', inOrg(auth().org, this))`);
            await expect(db.$setAuth({ id: 1, role: 'admin' }).document.findMany()).resolves.toHaveLength(0);
            expect(
                ids(await db.$setAuth({ id: 1, role: 'admin', org: { id: 1, name: 'acme' } }).document.findMany()),
            ).toEqual([1]);
        });

        it('passes model members of relations as handles', async () => {
            const db = await createClient(`@@allow('read', inOrg(owner.org, this))`);
            expect(ids(await db.document.findMany())).toEqual([1]);
        });

        it('reads the input for this in create rules', async () => {
            const db = await createClient(`
                @@allow('read', true)
                @@allow('create', canManage(auth(), this))
            `);
            const asMember = db.$setAuth({ id: 2, role: 'member' });
            await expect(asMember.document.create({ data: { id: 10, title: 'x', ownerId: 1 } })).toBeRejectedByPolicy();
            await expect(asMember.document.create({ data: { id: 10, title: 'x', ownerId: 2 } })).toResolveTruthy();
        });

        it('rejects accessing a relation as a field', async () => {
            const db = await createPolicyTestClient(schema.replace('RULES', `@@allow('read', isAdmin(owner))`), {
                functions: { isAdmin: (_eb: any, [user]: any[]) => user.field('org') },
            } as any);
            await expect(db.document.findMany()).rejects.toThrow(/Field "org" of model "User" is a relation/);
        });

        it('rejects accessing a field as a relation', async () => {
            const db = await createPolicyTestClient(schema.replace('RULES', `@@allow('read', ownerIsAdmin(this))`), {
                functions: { ownerIsAdmin: (_eb: any, [doc]: any[]) => doc.relation('title') },
            } as any);
            await expect(db.document.findMany()).rejects.toThrow(/Field "title" of model "Document" is not a relation/);
        });
    });

    describe('model list arguments', () => {
        const schema = `
        function hasMember(members: Membership[], user: User): Boolean
        function memberCountAtLeast(members: Membership[], min: Int): Boolean
        function hasTag(tags: Tag[], name: String): Boolean
        function hasChildren(children: Document[]): Boolean
        function isMemberOf(memberships: Membership[], doc: Document): Boolean
        function docHasMember(doc: Document, user: User): Boolean
        function parentHasMember(doc: Document, user: User): Boolean
        function hasDocMembership(memberships: Membership[], docId: Int): Boolean

        model User {
            id          Int          @id @default(autoincrement())
            memberships Membership[]
            @@allow('all', true)
        }

        model Membership {
            id     Int      @id @default(autoincrement())
            user   User     @relation(fields: [userId], references: [id])
            userId Int
            doc    Document @relation(fields: [docId], references: [id])
            docId  Int
            @@allow('all', true)
        }

        model Tag {
            id   Int        @id @default(autoincrement())
            name String     @unique
            docs Document[]
            @@allow('all', true)
        }

        model Document {
            id       Int          @id @default(autoincrement())
            title    String
            members  Membership[]
            tags     Tag[]
            parent   Document?    @relation('tree', fields: [parentId], references: [id])
            parentId Int?
            children Document[]   @relation('tree')
            RULES
        }
        `;

        const functions = {
            hasMember: (eb: any, [members, user]: any[]) =>
                eb.exists(members.query().where('userId', '=', user.field('id')).select('userId')),
            memberCountAtLeast: (eb: any, [members, min]: any[]) =>
                eb(members.query().select(eb.fn.countAll().as('c')), '>=', min),
            hasTag: (eb: any, [tags, name]: any[]) => eb.exists(tags.query().where('name', '=', name).select('name')),
            hasChildren: (eb: any, [children]: any[]) => eb.exists(children.query().select('title')),
            isMemberOf: (eb: any, [memberships, doc]: any[]) =>
                eb.exists(memberships.query().where('docId', '=', doc.field('id')).select('docId')),
            docHasMember: (eb: any, [doc, user]: any[]) =>
                eb.exists(doc.relation('members').query().where('userId', '=', user.field('id')).select('userId')),
            hasDocMembership: (eb: any, [memberships, docId]: any[]) =>
                eb.exists(memberships.query().where('docId', '=', docId).select('docId')),
            parentHasMember: (eb: any, [doc, user]: any[]) =>
                eb.exists(
                    doc
                        .relation('parent')
                        .relation('members')
                        .query()
                        .where('userId', '=', user.field('id'))
                        .select('userId'),
                ),
        };

        async function createClient(rules: string) {
            const db = await createPolicyTestClient(schema.replace('RULES', rules), {
                functions,
                // the implicit many-to-many join table is only created by prisma
                usePrismaPush: true,
            } as any);
            const rawDb = db.$unuseAll();
            await rawDb.user.createMany({ data: [{ id: 1 }, { id: 2 }] });
            await rawDb.document.create({ data: { id: 1, title: 'd1', tags: { create: { name: 'red' } } } });
            await rawDb.document.create({ data: { id: 2, title: 'd2', parentId: 1 } });
            await rawDb.document.create({ data: { id: 3, title: 'd3', tags: { create: { name: 'blue' } } } });
            await rawDb.membership.createMany({
                data: [
                    { userId: 1, docId: 1 },
                    { userId: 2, docId: 1 },
                    { userId: 2, docId: 3 },
                ],
            });
            return db;
        }

        const ids = (docs: any[]) => docs.map((d) => d.id).sort();

        it('queries a to-many relation', async () => {
            const db = await createClient(`@@allow('read', hasMember(members, auth()))`);
            await expect(db.document.findMany()).resolves.toHaveLength(0);
            expect(ids(await db.$setAuth({ id: 1 }).document.findMany())).toEqual([1]);
            expect(ids(await db.$setAuth({ id: 2 }).document.findMany())).toEqual([1, 3]);
        });

        it('supports aggregating a to-many relation', async () => {
            const db = await createClient(`@@allow('read', memberCountAtLeast(members, 2))`);
            expect(ids(await db.document.findMany())).toEqual([1]);
        });

        it('queries a many-to-many relation', async () => {
            const db = await createClient(`@@allow('read', hasTag(tags, 'blue'))`);
            expect(ids(await db.document.findMany())).toEqual([3]);
        });

        it('queries a self relation', async () => {
            const db = await createClient(`@@allow('read', hasChildren(children))`);
            expect(ids(await db.document.findMany())).toEqual([1]);
        });

        it('queries a list from auth()', async () => {
            const db = await createClient(`@@allow('read', isMemberOf(auth().memberships, this))`);
            await expect(db.document.findMany()).resolves.toHaveLength(0);
            await expect(db.$setAuth({ id: 1, memberships: [] }).document.findMany()).resolves.toHaveLength(0);
            expect(
                ids(
                    await db
                        .$setAuth({
                            id: 1,
                            memberships: [
                                { id: 1, userId: 1, docId: 2 },
                                { id: 2, userId: 1, docId: 3 },
                            ],
                        })
                        .document.findMany(),
                ),
            ).toEqual([2, 3]);
        });

        it('queries a to-many relation of a handle', async () => {
            const db = await createClient(`@@allow('read', docHasMember(this, auth()))`);
            expect(ids(await db.$setAuth({ id: 1 }).document.findMany())).toEqual([1]);
        });

        it('queries a to-many relation reached through a to-one relation', async () => {
            const db = await createClient(`@@allow('read', hasMember(parent.members, auth()))`);
            // document #2 is a child of #1, which users #1 and #2 are members of
            await expect(db.document.findMany()).resolves.toHaveLength(0);
            expect(ids(await db.$setAuth({ id: 1 }).document.findMany())).toEqual([2]);
            await db.$unuseAll().document.create({ data: { id: 4, title: 'd4', parentId: 3 } });
            expect(ids(await db.$setAuth({ id: 1 }).document.findMany())).toEqual([2]);
            expect(ids(await db.$setAuth({ id: 2 }).document.findMany())).toEqual([2, 4]);
        });

        it('queries a many-to-many relation reached through a to-one relation', async () => {
            const db = await createClient(`@@allow('read', hasTag(this.parent.tags, 'red'))`);
            await db.$unuseAll().document.create({ data: { id: 4, title: 'd4', parentId: 3 } });
            expect(ids(await db.document.findMany())).toEqual([2]);
        });

        it('queries a self relation reached through itself', async () => {
            const db = await createClient(`@@allow('read', hasChildren(parent.children))`);
            expect(ids(await db.document.findMany())).toEqual([2]);
        });

        it('queries a to-many relation reached through several relations', async () => {
            const db = await createClient(`@@allow('read', hasTag(parent.parent.tags, 'red'))`);
            const rawDb = db.$unuseAll();
            await rawDb.document.create({ data: { id: 4, title: 'd4', parentId: 2 } });
            await rawDb.document.create({ data: { id: 5, title: 'd5', parentId: 3 } });
            await rawDb.document.create({ data: { id: 6, title: 'd6', parentId: 5 } });
            expect(ids(await db.document.findMany())).toEqual([4]);
        });

        it('supports aggregating a to-many relation reached through a to-one relation', async () => {
            const db = await createClient(`@@allow('read', memberCountAtLeast(parent.members, 2))`);
            await db.$unuseAll().document.create({ data: { id: 4, title: 'd4', parentId: 3 } });
            expect(ids(await db.document.findMany())).toEqual([2]);
        });

        it('queries a to-many relation reached through relations of a handle', async () => {
            const db = await createClient(`@@allow('read', parentHasMember(this, auth()))`);
            await db.$unuseAll().document.create({ data: { id: 4, title: 'd4', parentId: 3 } });
            expect(ids(await db.$setAuth({ id: 1 }).document.findMany())).toEqual([2]);
            expect(ids(await db.$setAuth({ id: 2 }).document.findMany())).toEqual([2, 4]);
        });

        it('queries a to-many relation reached through a relation inside a collection predicate', async () => {
            // documents having a member whose user is also a member of document #3
            const db = await createClient(`
                @@allow('read', members?[m, hasDocMembership(m.user.memberships, 3)])
                @@allow('update', members?[hasDocMembership(user.memberships, 3)])
            `);
            expect(ids(await db.document.findMany())).toEqual([1, 3]);
            await db.$unuseAll().membership.deleteMany({ where: { userId: 2, docId: 1 } });
            expect(ids(await db.document.findMany())).toEqual([3]);
            await expect(db.document.update({ where: { id: 3 }, data: { title: 'x' } })).toResolveTruthy();
        });
    });

    describe('collection predicates', () => {
        const schema = `
        type Auth {
            id          Int
            memberships Membership[]
            @@auth
        }

        function isActive(status: String): Boolean
        function sameId(a: Int, b: Int): Boolean

        model Membership {
            id     Int      @id @default(autoincrement())
            status String
            doc    Document @relation(fields: [docId], references: [id])
            docId  Int
            @@allow('all', true)
        }

        model Document {
            id      Int          @id @default(autoincrement())
            members Membership[]
            RULES
        }
        `;

        const functions = {
            isActive: (eb: any, [status]: any[]) => eb(status, '=', 'active'),
            sameId: (eb: any, [a, b]: any[]) => eb(a, '=', b),
        };

        async function createClient(rules: string) {
            const db = await createPolicyTestClient(schema.replace('RULES', rules), { functions } as any);
            const rawDb = db.$unuseAll();
            await rawDb.document.createMany({ data: [{ id: 1 }, { id: 2 }] });
            await rawDb.membership.createMany({
                data: [
                    { status: 'active', docId: 1 },
                    { status: 'inactive', docId: 2 },
                ],
            });
            return db;
        }

        it('works inside a relation predicate', async () => {
            const db = await createClient(`@@allow('read', members?[isActive(status)])`);
            await expect(db.document.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        });

        it('works inside an auth() predicate that does not refer to this', async () => {
            const db = await createClient(`@@allow('read', auth().memberships?[isActive(status)])`);
            await expect(db.document.findMany()).resolves.toHaveLength(0);
            await expect(
                db.$setAuth({ id: 1, memberships: [{ id: 1, status: 'inactive', docId: 1 }] }).document.findMany(),
            ).resolves.toHaveLength(0);
            await expect(
                db
                    .$setAuth({
                        id: 1,
                        memberships: [
                            { id: 1, status: 'inactive', docId: 1 },
                            { id: 2, status: 'active', docId: 1 },
                        ],
                    })
                    .document.findMany(),
            ).resolves.toHaveLength(2);
        });

        it('works inside an auth() predicate that refers to this', async () => {
            const db = await createClient(
                `@@allow('read', auth().memberships?[isActive(status) && sameId(docId, this.id)])`,
            );
            await expect(
                db
                    .$setAuth({
                        id: 1,
                        memberships: [
                            { id: 1, status: 'inactive', docId: 1 },
                            { id: 2, status: 'active', docId: 2 },
                        ],
                    })
                    .document.findMany(),
            ).resolves.toEqual([expect.objectContaining({ id: 2 })]);
        });

        it('evaluates a built-in function inside an auth() predicate that does not refer to this', async () => {
            const db = await createClient(`@@allow('read', auth().memberships?[startsWith(status, 'act')])`);
            await expect(db.document.findMany()).resolves.toHaveLength(0);
            await expect(
                db.$setAuth({ id: 1, memberships: [{ id: 1, status: 'inactive', docId: 1 }] }).document.findMany(),
            ).resolves.toHaveLength(0);
            await expect(
                db.$setAuth({ id: 1, memberships: [{ id: 1, status: 'active', docId: 1 }] }).document.findMany(),
            ).resolves.toHaveLength(2);
        });
    });

    describe('collection predicate items as arguments', () => {
        const schema = `
        function isHigh(m: Membership): Boolean
        function isActiveUser(m: Membership): Boolean

        model User {
            id          Int          @id
            active      Boolean
            memberships Membership[]
            @@allow('all', true)
        }

        model Membership {
            id     Int      @id
            level  Int
            user   User     @relation(fields: [userId], references: [id])
            userId Int
            doc    Document @relation(fields: [docId], references: [id])
            docId  Int
            @@allow('all', true)
        }

        model Document {
            id      Int          @id
            kind    String
            members Membership[]
            @@allow('create', true)
            @@allow('read', kind == 'rows' && members?[m, isHigh(m) && isActiveUser(m)])
            @@allow('read', kind == 'auth' && auth().memberships?[m, isHigh(m) && m.docId == this.id])
        }
        `;

        const functions = {
            isHigh: (eb: any, [m]: any[]) => eb(m.field('level'), '>', 5),
            isActiveUser: (eb: any, [m]: any[]) => eb(m.relation('user').field('active'), '=', eb.lit(true)),
        };

        it('takes an item read from a relation', async () => {
            const db = await createPolicyTestClient(schema, { functions } as any);
            const raw = db.$unuseAll();
            await raw.user.createMany({
                data: [
                    { id: 1, active: true },
                    { id: 2, active: false },
                ],
            });
            await raw.document.createMany({
                data: [
                    { id: 1, kind: 'rows' },
                    { id: 2, kind: 'rows' },
                    { id: 3, kind: 'rows' },
                ],
            });
            await raw.membership.createMany({
                data: [
                    { id: 1, level: 9, userId: 1, docId: 1 },
                    { id: 2, level: 9, userId: 2, docId: 2 },
                    { id: 3, level: 1, userId: 1, docId: 3 },
                ],
            });

            await expect(db.document.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        });

        it('takes an item of a value of `auth()`', async () => {
            const db = await createPolicyTestClient(schema, { functions } as any);
            await db.$unuseAll().document.createMany({
                data: [
                    { id: 1, kind: 'auth' },
                    { id: 2, kind: 'auth' },
                ],
            });

            await expect(
                db
                    .$setAuth({
                        id: 1,
                        memberships: [
                            { id: 1, level: 9, docId: 1 },
                            { id: 2, level: 1, docId: 2 },
                        ],
                    })
                    .document.findMany(),
            ).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        });
    });

    describe('custom type arguments', () => {
        it('passes typed-JSON fields and auth() members as JSON', async () => {
            const db = await createPolicyTestClient(
                `
                type Meta {
                    level Int
                }

                type Auth {
                    id   Int
                    meta Meta
                    @@auth
                }

                function levelAtLeast(meta: Meta, min: Int): Boolean

                model Document {
                    id   Int  @id @default(autoincrement())
                    meta Meta @json
                    @@allow('read', levelAtLeast(meta, 2) && levelAtLeast(auth().meta, 5))
                }
                `,
                {
                    functions: {
                        levelAtLeast: (_eb: any, [meta, min]: any[], ctx: any) =>
                            ctx.client.$schema.provider.type === 'postgresql'
                                ? sql`(${meta}->>'level')::int >= ${min}`
                                : sql`json_extract(${meta}, '$.level') >= ${min}`,
                    },
                } as any,
            );

            await db.$unuseAll().document.createMany({ data: [{ meta: { level: 1 } }, { meta: { level: 3 } }] });

            await expect(db.document.findMany()).resolves.toHaveLength(0);
            await expect(db.$setAuth({ id: 1, meta: { level: 4 } }).document.findMany()).resolves.toHaveLength(0);
            await expect(db.$setAuth({ id: 1, meta: { level: 5 } }).document.findMany()).resolves.toEqual([
                expect.objectContaining({ meta: { level: 3 } }),
            ]);
        });
    });

    describe('primitive custom types', () => {
        it('passes and returns primitive custom types as scalars', async () => {
            const db = await createPolicyTestClient(
                `
                type Age with Int {
                    this Int @gte(0)
                }

                type Auth {
                    id  Int
                    age Age
                    @@auth
                }

                function ageAfter(age: Age, years: Int): Int
                function isOlder(age: Age, than: Age): Boolean

                model Person {
                    id   Int @id @default(autoincrement())
                    age  Age
                    @@allow('read', ageAfter(age, 10) >= 30 && isOlder(auth().age, age))
                }
                `,
                {
                    functions: {
                        ageAfter: (eb: any, [age, years]: any[]) => eb(age, '+', years),
                        isOlder: (eb: any, [age, than]: any[]) => eb(age, '>', than),
                    },
                } as any,
            );

            await db.$unuseAll().person.createMany({ data: [{ age: 10 }, { age: 25 }, { age: 50 }] });

            const ages = async (client: any) => (await client.person.findMany()).map((p: any) => p.age).sort();
            expect(await ages(db.$setAuth({ id: 1, age: 40 }))).toEqual([25]);
            expect(await ages(db.$setAuth({ id: 1, age: 60 }))).toEqual([25, 50]);
            expect(await ages(db)).toEqual([]);
        });
    });

    describe('delegate models', () => {
        it('reads inherited fields and relations', async () => {
            const db = await createPolicyTestClient(
                `
                function isShort(s: String, max: Int): Boolean
                function nameIs(asset: Video, name: String): Boolean
                function ownerIsAdmin(asset: Video): Boolean
                function isAdmin(user: User): Boolean

                model User {
                    id     Int     @id @default(autoincrement())
                    role   String
                    assets Asset[]
                    @@allow('all', true)
                }

                model Asset {
                    id      Int    @id @default(autoincrement())
                    name    String
                    owner   User?  @relation(fields: [ownerId], references: [id])
                    ownerId Int?
                    type    String
                    @@delegate(type)
                }

                model Video extends Asset {
                    url String
                    @@allow('read', isShort(name, 2))
                    @@allow('read', nameIs(this, 'named'))
                    @@allow('read', ownerIsAdmin(this) && isAdmin(owner))
                }
                `,
                {
                    functions: {
                        isShort: (eb: any, [s, max]: any[]) => eb(eb.fn('length', [s]), '<=', max),
                        nameIs: (eb: any, [asset, name]: any[]) => eb(asset.field('name'), '=', name),
                        ownerIsAdmin: (eb: any, [asset]: any[]) =>
                            eb(asset.relation('owner').field('role'), '=', 'admin'),
                        isAdmin: (eb: any, [user]: any[]) => eb(user.field('role'), '=', 'admin'),
                    },
                } as any,
            );

            const rawDb = db.$unuseAll();
            await rawDb.user.create({ data: { id: 1, role: 'admin' } });
            await rawDb.video.create({ data: { name: 'ab', url: 'u1' } });
            await rawDb.video.create({ data: { name: 'named', url: 'u2' } });
            await rawDb.video.create({ data: { name: 'owned by admin', url: 'u3', ownerId: 1 } });
            await rawDb.video.create({ data: { name: 'nobody can read', url: 'u4' } });

            const videos = await db.video.findMany();
            expect(videos.map((v: any) => v.url).sort()).toEqual(['u1', 'u2', 'u3']);
        });
    });

    it('skips the pre-create check for a constant result', async () => {
        const queries: string[] = [];
        const db = await createPolicyTestClient(
            `
            function allowAll(): Boolean
            function allowNone(): Boolean

            model Foo {
                id Int @id @default(autoincrement())
                @@allow('read', true)
                @@allow('create', allowAll())
            }

            model Bar {
                id Int @id @default(autoincrement())
                @@allow('read', true)
                @@allow('create', allowNone())
            }
            `,
            {
                functions: {
                    allowAll: (eb: any) => eb.lit(true),
                    allowNone: (eb: any) => eb.lit(false),
                },
                log: (event: any) => {
                    if (event.level === 'query') {
                        queries.push(event.query.sql);
                    }
                },
            } as any,
        );

        queries.length = 0;
        await expect(db.foo.create({ data: {} })).toResolveTruthy();
        expect(queries.filter((q) => /\$condition/.test(q))).toHaveLength(0);

        queries.length = 0;
        await expect(db.bar.create({ data: {} })).toBeRejectedByPolicy();
        expect(queries.filter((q) => /\$condition/.test(q))).toHaveLength(0);
        expect(queries.filter((q) => /insert/i.test(q))).toHaveLength(0);
    });

    it('passes an argument to a parameter of type Any as its own type says', async () => {
        const received: Record<string, unknown> = {};
        const shapeOf = (v: any) =>
            typeof v?.field === 'function'
                ? `row of ${v.model}`
                : typeof v?.query === 'function'
                  ? `rows of ${v.model}`
                  : 'expression';
        const db = await createPolicyTestClient(
            `
            type Meta {
                level Int
            }

            type Auth {
                id   Int
                meta Meta
                @@auth
            }

            function anything(label: String, value: Any): Boolean
            function idIs(value: Any, id: Int): Boolean

            model Owner {
                id   Int   @id @default(autoincrement())
                docs Doc[]
                @@allow('all', true)
                @@allow('read', anything('docs', docs) && anything('docs?[d]', docs?[d, anything('d', d)]))
            }

            model Doc {
                id      Int    @id @default(autoincrement())
                meta    Meta   @json
                owner   Owner? @relation(fields: [ownerId], references: [id])
                ownerId Int?
                @@allow('create', true)
                @@allow('read',
                    anything('this', this) && anything('owner', owner) && anything('meta', meta) &&
                    anything('auth()', auth()) && anything('auth().meta', auth().meta) &&
                    anything('ownerId', ownerId) && idIs(this, 1))
            }
            `,
            {
                functions: {
                    anything: (eb: any, [label, value]: any[]) => {
                        received[label.toOperationNode().value ?? label] = shapeOf(value);
                        return eb.lit(true);
                    },
                    // a row is read through its handle
                    idIs: (eb: any, [value, id]: any[]) => eb(value.field('id'), '=', id),
                },
            } as any,
        );

        const raw = db.$unuseAll();
        await raw.owner.create({ data: { id: 1 } });
        await raw.doc.create({ data: { id: 1, meta: { level: 1 }, ownerId: 1 } });
        await raw.doc.create({ data: { id: 2, meta: { level: 2 }, ownerId: 1 } });

        const authDb = db.$setAuth({ id: 1, meta: { level: 1 } });
        await expect(authDb.doc.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        await expect(authDb.owner.findMany()).resolves.toHaveLength(1);
        expect(received).toEqual({
            this: 'row of Doc',
            owner: 'row of Owner',
            meta: 'expression',
            'auth()': 'expression',
            'auth().meta': 'expression',
            ownerId: 'expression',
            docs: 'rows of Doc',
            'docs?[d]': 'expression',
            d: 'row of Doc',
        });
    });

    it('passes a context of the client, the model and the operation', async () => {
        let received: any;
        const db = await createPolicyTestClient(
            `
            function allowed(): Boolean

            model Doc {
                id Int @id
                @@allow('all', allowed())
            }
            `,
            {
                functions: {
                    allowed: (eb: any, _args: any[], ctx: any) => {
                        received = ctx;
                        return eb.lit(true);
                    },
                },
            } as any,
        );
        await db.doc.findMany();
        expect(Object.keys(received).sort()).toEqual(['client', 'model', 'operation']);
        expect(received).toMatchObject({ model: 'Doc', operation: 'read' });
        expect(received.client.$schema).toBeDefined();
    });

    it('passes the model in scope inside a collection predicate', async () => {
        const models: string[] = [];
        const db = await createPolicyTestClient(
            `
            function isActive(active: Int): Boolean

            model Doc {
                id      Int      @id
                members Member[]
                @@allow('read', members?[isActive(active)])
            }

            model Member {
                id     Int @id
                active Int
                doc    Doc @relation(fields: [docId], references: [id])
                docId  Int
                @@allow('all', true)
            }
            `,
            {
                functions: {
                    isActive: (eb: any, [active]: any[], ctx: any) => {
                        models.push(ctx.model);
                        return eb(active, '=', 1);
                    },
                },
            } as any,
        );
        const raw = db.$unuseAll();
        await raw.doc.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.member.createMany({
            data: [
                { id: 1, active: 1, docId: 1 },
                { id: 2, active: 0, docId: 2 },
            ],
        });
        expect((await db.doc.findMany()).map((d: any) => d.id)).toEqual([1]);
        expect(models.length).toBeGreaterThan(0);
        expect(new Set(models)).toEqual(new Set(['Member']));
    });

    it('reports a function without an implementation', async () => {
        const db = await createPolicyTestClient(
            `
            function isShort(s: String): Boolean

            model Post {
                id    Int    @id @default(autoincrement())
                title String
                @@allow('read', isShort(title))
            }
            `,
        );

        await expect(db.post.findMany()).rejects.toThrow(
            /Custom function "isShort" is declared in the schema but doesn't have an implementation/,
        );
    });
});

const delegateModels = `
model User {
    id       Int       @id @default(autoincrement())
    role     String
    assets   Asset[]
    @@allow('all', true)
}

model Comment {
    id      Int    @id @default(autoincrement())
    text    String
    asset   Asset  @relation(fields: [assetId], references: [id])
    assetId Int
    @@allow('all', true)
}

model Asset {
    id       Int       @id @default(autoincrement())
    name     String
    owner    User?     @relation(fields: [ownerId], references: [id])
    ownerId  Int?
    comments Comment[]
    type     String
    @@delegate(type)
    BASE_POLICY
}

model Video extends Asset {
    duration  Int
    subType   String
    playlist   Playlist? @relation(fields: [playlistId], references: [id])
    playlistId Int?
    @@delegate(subType)
}

model RatedVideo extends Video {
    rating Int
    SUB_POLICY
}

model Playlist {
    id     Int     @id @default(autoincrement())
    videos Video[]
    PLAYLIST_POLICY
}
`;

function createDelegateClient(
    decls: string,
    parts: { base?: string; sub?: string; playlist?: string },
    functions: any,
) {
    return createPolicyTestClient(
        decls +
            delegateModels
                .replace('BASE_POLICY', parts.base ?? '')
                .replace('SUB_POLICY', parts.sub ?? "@@allow('all', true)")
                .replace('PLAYLIST_POLICY', parts.playlist ?? "@@allow('all', true)"),
        { functions } as any,
    );
}

async function seedDelegateData(db: any) {
    const raw = db.$unuseAll();
    await raw.user.create({ data: { id: 1, role: 'admin' } });
    await raw.user.create({ data: { id: 2, role: 'member' } });
    await raw.playlist.create({ data: { id: 1 } });
    await raw.playlist.create({ data: { id: 2 } });
    await raw.ratedVideo.create({ data: { id: 1, name: 'a', duration: 10, rating: 5, ownerId: 1, playlistId: 1 } });
    await raw.ratedVideo.create({ data: { id: 2, name: 'bbb', duration: 200, rating: 1, ownerId: 2, playlistId: 2 } });
    await raw.comment.create({ data: { text: 'good', assetId: 1 } });
    await raw.comment.create({ data: { text: 'bad', assetId: 2 } });
    return raw;
}
const idsOf = (r: any[]) => r.map((x) => x.id).sort();

describe('Custom function results and argument forms', () => {
    it('takes a raw SQL result as a whole when combined with other conditions', async () => {
        const db = await createPolicyTestClient(
            `
            function either(a: Int, b: Int): Boolean

            model Doc {
                id        Int     @id
                a         Int
                b         Int
                published Boolean
                @@allow('read', either(a, b) && published)
                @@deny('read', !either(a, b))
            }
            `,
            { functions: { either: (_eb: any, [a, b]: any[]) => sql<boolean>`${a} = 1 OR ${b} = 2` } } as any,
        );
        await db.$unuseAll().doc.createMany({
            data: [
                { id: 1, a: 1, b: 0, published: false },
                { id: 2, a: 0, b: 2, published: true },
                { id: 3, a: 0, b: 0, published: true },
            ],
        });
        await expect(db.doc.findMany()).resolves.toEqual([expect.objectContaining({ id: 2 })]);
    });

    it('takes a comparison result as a whole when compared again', async () => {
        const db = await createPolicyTestClient(
            `
            function matchesId(id: Int): Boolean

            model Doc {
                id Int @id
                @@allow('read', matchesId(id) == false)
            }
            `,
            { functions: { matchesId: (eb: any, [id]: any[]) => eb(id, '=', 1) } } as any,
        );
        await db.$unuseAll().doc.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await expect(db.doc.findMany()).resolves.toEqual([{ id: 2 }]);
    });

    it('reports a missing implementation for a function named like an object member', async () => {
        const db = await createPolicyTestClient(
            `
            function toString(id: Int): Boolean

            model Doc {
                id Int @id
                @@allow('read', toString(id))
            }
            `,
        );
        await expect(db.doc.findMany()).rejects.toThrow(
            /"toString" is declared in the schema but doesn't have an implementation/,
        );
    });

    it('reads members of relations of auth() collection items', async () => {
        const db = await createPolicyTestClient(
            `
            function isNamed(name: String, expected: String): Boolean

            model User {
                id          Int          @id
                name        String
                memberships Membership[]
                @@allow('all', true)
            }

            model Membership {
                id     Int  @id
                user   User @relation(fields: [userId], references: [id])
                userId Int
                @@allow('all', true)
            }

            model Doc {
                id Int @id
                @@allow('read', auth().memberships?[isNamed(user.name, 'alice')])
            }
            `,
            { functions: { isNamed: (eb: any, [name, expected]: any[]) => eb(name, '=', expected) } } as any,
        );
        await db.$unuseAll().doc.create({ data: { id: 1 } });
        const withMember = (name: string) =>
            db.$setAuth({ id: 1, memberships: [{ id: 1, userId: 1, user: { id: 1, name } }] });
        await expect(withMember('alice').doc.findMany()).resolves.toHaveLength(1);
        await expect(withMember('bob').doc.findMany()).resolves.toHaveLength(0);
        await expect(db.$setAuth({ id: 1, memberships: [{ id: 1, userId: 1 }] }).doc.findMany()).resolves.toHaveLength(
            0,
        );
    });

    describe('before() as a model argument', () => {
        const schema = `
        enum Status {
            DRAFT     @map('draft')
            PUBLISHED @map('published')
        }

        function isDraft(d: Doc): Boolean
        function sameOwner(a: Doc, b: Doc): Boolean
        function hasNotes(d: Doc): Boolean

        model Note {
            id    Int @id @default(autoincrement())
            doc   Doc @relation(fields: [docId], references: [id])
            docId Int
            @@allow('all', true)
        }

        model Doc {
            id      Int    @id
            status  Status
            ownerId Int
            notes   Note[]
            @@allow('all', true)
            RULES
        }
        `;

        const functions = {
            isDraft: (eb: any, [d]: any[]) => eb(d.field('status'), '=', 'DRAFT'),
            sameOwner: (eb: any, [a, b]: any[]) => eb(a.field('ownerId'), '=', b.field('ownerId')),
            hasNotes: (eb: any, [d]: any[]) => eb.exists(d.relation('notes').query().select('id')),
        };

        async function createClient(rules: string) {
            const db = await createPolicyTestClient(schema.replace('RULES', rules), {
                functions,
                usePrismaPush: true,
            } as any);
            await db.$unuseAll().doc.createMany({
                data: [
                    { id: 1, status: 'DRAFT', ownerId: 1 },
                    { id: 2, status: 'PUBLISHED', ownerId: 1 },
                ],
            });
            return db;
        }

        it('reads fields of the entity as it was before the update', async () => {
            // only drafts can be updated, into anything
            const db = await createClient(`@@deny('post-update', !isDraft(before()))`);
            await expect(db.doc.update({ where: { id: 1 }, data: { status: 'PUBLISHED' } })).toResolveTruthy();
            await expect(db.doc.update({ where: { id: 2 }, data: { ownerId: 2 } })).toBeRejectedByPolicy();
            await expect(db.$unuseAll().doc.findUnique({ where: { id: 2 } })).resolves.toMatchObject({ ownerId: 1 });
        });

        it('compares the entity before and after the update', async () => {
            const db = await createClient(`@@deny('post-update', !sameOwner(this, before()))`);
            await expect(db.doc.update({ where: { id: 1 }, data: { status: 'PUBLISHED' } })).toResolveTruthy();
            await expect(db.doc.update({ where: { id: 1 }, data: { ownerId: 2 } })).toBeRejectedByPolicy();
            await expect(db.doc.updateMany({ data: { ownerId: 3 } })).toBeRejectedByPolicy();
            await expect(db.$unuseAll().doc.findMany({ where: { ownerId: 1 } })).resolves.toHaveLength(2);
        });

        it('rejects reading a relation', async () => {
            const db = await createClient(`@@deny('post-update', hasNotes(before()))`);
            await expect(db.doc.update({ where: { id: 1 }, data: { ownerId: 2 } })).rejects.toThrow(
                /Relation "notes" can't be read from "before\(\)"/,
            );
        });

        it('loads fields of every type', async () => {
            // all the fields are loaded, whichever the function reads
            const pg = getTestDbProvider() === 'postgresql';
            const db = await createPolicyTestClient(
                `
                type Meta {
                    level Int
                }

                enum Status {
                    DRAFT @map('draft')
                    DONE  @map('done')
                }

                function keptOwner(a: Doc, b: Doc): Boolean

                model Doc {
                    id       Int      @id
                    ownerId  Int
                    title    String?
                    flag     Boolean
                    big      BigInt
                    price    Decimal
                    ratio    Float
                    at       DateTime
                    bytes    Bytes
                    data     Json
                    nullable Json?
                    meta     Meta     @json
                    status   Status
                    ${pg ? 'tags String[]\n                    nums Int[]' : ''}
                    @@allow('all', true)
                    @@deny('post-update', !keptOwner(this, before()))
                }
                `,
                {
                    functions: {
                        keptOwner: (eb: any, [a, b]: any[]) => eb(a.field('ownerId'), '=', b.field('ownerId')),
                    },
                    usePrismaPush: true,
                } as any,
            );
            await db.$unuseAll().doc.create({
                data: {
                    id: 1,
                    ownerId: 1,
                    title: null,
                    flag: true,
                    big: 9007199254740993n,
                    price: '12.50',
                    ratio: 1.5,
                    at: new Date('2024-01-02T03:04:05.678Z'),
                    // not valid as text
                    bytes: new Uint8Array([1, 2, 255]),
                    data: { a: [1, { b: 'x' }] },
                    meta: { level: 3 },
                    status: 'DRAFT',
                    ...(pg ? { tags: ['a', 'b'], nums: [] } : {}),
                },
            });
            await expect(db.doc.update({ where: { id: 1 }, data: { title: 'x' } })).toResolveTruthy();
            await expect(db.doc.update({ where: { id: 1 }, data: { ownerId: 2 } })).toBeRejectedByPolicy();
        });

        it('reads computed fields', async () => {
            const db = await createPolicyTestClient(
                `
                function wasBig(d: Doc): Boolean

                model Doc {
                    id      Int @id
                    size    Int
                    doubled Int @computed
                    @@allow('all', true)
                    @@deny('post-update', wasBig(before()))
                }
                `,
                {
                    functions: { wasBig: (eb: any, [d]: any[]) => eb(d.field('doubled'), '>', 10) },
                    computedFields: { doc: { doubled: (eb: any) => eb('size', '*', 2) } },
                } as any,
            );
            await db.$unuseAll().doc.createMany({
                data: [
                    { id: 1, size: 1 },
                    { id: 2, size: 9 },
                ],
            });
            await expect(db.doc.update({ where: { id: 1 }, data: { size: 100 } })).toResolveTruthy();
            await expect(db.doc.update({ where: { id: 2 }, data: { size: 1 } })).toBeRejectedByPolicy();
        });

        it.skipIf(getTestDbProvider() !== 'postgresql')('reads typed-JSON fields as JSON', async () => {
            const db = await createPolicyTestClient(
                `
                type Meta {
                    level Int
                }

                function wasLevel(d: Doc, level: Int): Boolean

                model Doc {
                    id   Int  @id
                    n    Int
                    meta Meta @json
                    @@allow('all', true)
                    @@deny('post-update', !wasLevel(before(), 3))
                }
                `,
                {
                    functions: {
                        wasLevel: (_eb: any, [d, level]: any[]) =>
                            sql<boolean>`(${d.field('meta')}->>'level')::int = ${level}`,
                    },
                } as any,
            );
            await db.$unuseAll().doc.create({ data: { id: 1, n: 1, meta: { level: 3 } } });
            await db.$unuseAll().doc.create({ data: { id: 2, n: 1, meta: { level: 1 } } });
            await expect(db.doc.update({ where: { id: 1 }, data: { n: 2 } })).toResolveTruthy();
            await expect(db.doc.update({ where: { id: 2 }, data: { n: 2 } })).toBeRejectedByPolicy();
        });

        it('reads inherited fields of a delegate sub model', async () => {
            const db = await createPolicyTestClient(
                `
                function wasNamed(v: Video, name: String): Boolean
                function grew(a: Video, b: Video): Boolean

                model Asset {
                    id   Int    @id
                    name String
                    type String
                    @@delegate(type)
                    @@allow('all', true)
                }

                model Video extends Asset {
                    duration Int
                    @@deny('post-update', !wasNamed(before(), 'a') || !grew(this, before()))
                }
                `,
                {
                    functions: {
                        // `name` is inherited from the base model
                        wasNamed: (eb: any, [v, name]: any[]) => eb(v.field('name'), '=', name),
                        grew: (eb: any, [a, b]: any[]) => eb(a.field('duration'), '>', b.field('duration')),
                    },
                } as any,
            );
            await db.$unuseAll().video.create({ data: { id: 1, name: 'a', duration: 1 } });
            await db.$unuseAll().video.create({ data: { id: 2, name: 'b', duration: 1 } });
            await expect(db.video.update({ where: { id: 1 }, data: { duration: 5 } })).toResolveTruthy();
            await expect(db.video.update({ where: { id: 1 }, data: { duration: 2 } })).toBeRejectedByPolicy();
            await expect(db.video.update({ where: { id: 2 }, data: { duration: 5 } })).toBeRejectedByPolicy();
        });
    });

    // reading a JSON field of the entity being created isn't supported by the pre-create check on
    // SQLite and MySQL, with or without custom functions
    it.skipIf(getTestDbProvider() !== 'postgresql')(
        'passes a typed-JSON field of the entity being created as JSON',
        async () => {
            const db = await createPolicyTestClient(
                `
                type Meta {
                    level Int
                }

                function levelAtLeast(m: Meta, n: Int): Boolean

                model Doc {
                    id   Int  @id
                    meta Meta @json
                    @@allow('read', true)
                    @@allow('create', levelAtLeast(meta, 2))
                }
                `,
                {
                    functions: {
                        levelAtLeast: (_eb: any, [m, n]: any[]) => sql<boolean>`(${m}->>'level')::int >= ${n}`,
                    },
                } as any,
            );
            await expect(db.doc.create({ data: { id: 1, meta: { level: 3 } } })).toResolveTruthy();
            await expect(db.doc.create({ data: { id: 2, meta: { level: 1 } } })).toBeRejectedByPolicy();
        },
    );

    it('passes binary values of auth() as bound values', async () => {
        const db = await createPolicyTestClient(
            `
            type Auth {
                id  Int
                key Bytes
                @@auth
            }

            function sameKey(a: Bytes, b: Bytes): Boolean

            model Secret {
                id  Int   @id
                key Bytes
                @@allow('read', sameKey(key, auth().key))
            }
            `,
            { functions: { sameKey: (eb: any, [a, b]: any[]) => eb(a, '=', b) } } as any,
        );
        await db.$unuseAll().secret.createMany({
            data: [
                { id: 1, key: new Uint8Array([1, 2, 3]) },
                { id: 2, key: new Uint8Array([4, 5, 6]) },
            ],
        });
        const found = await db.$setAuth({ id: 1, key: new Uint8Array([4, 5, 6]) }).secret.findMany();
        expect(found.map((secret: any) => secret.id)).toEqual([2]);
    });

    it.skipIf(getTestDbProvider() !== 'postgresql')(
        'types an empty list argument by the declared element type',
        async () => {
            const db = await createPolicyTestClient(
                `
                function hasCode(codes: Int[], code: Int): Boolean

                model Item {
                    id   Int @id
                    code Int
                    @@allow('read', hasCode([1, 2], code))
                    @@deny('read', hasCode([], code))
                }
                `,
                {
                    functions: {
                        hasCode: (_eb: any, [codes, code]: any[]) =>
                            sql<boolean>`array_position(${codes}, ${code}) is not null`,
                    },
                } as any,
            );
            await db.$unuseAll().item.createMany({
                data: [
                    { id: 1, code: 1 },
                    { id: 2, code: 5 },
                ],
            });
            const found = await db.item.findMany();
            expect(found.map((item: any) => item.id)).toEqual([1]);
        },
    );

    it('compares enum arguments with enum fields of a list by member name', async () => {
        const db = await createPolicyTestClient(
            `
            enum Role {
                ADMIN  @map('admin')
                MEMBER @map('member')
            }

            function hasRoleMember(members: Member[], role: Role): Boolean

            model User {
                id   Int  @id
                role Role
                @@auth
            }

            model Member {
                id    Int  @id
                role  Role
                doc   Doc  @relation(fields: [docId], references: [id])
                docId Int
                @@allow('all', true)
            }

            model Doc {
                id      Int      @id
                need    Role
                members Member[]
                @@allow('read',
                    hasRoleMember(members, need) && hasRoleMember(members, auth().role) && hasRoleMember(members, ADMIN))
            }
            `,
            {
                functions: {
                    hasRoleMember: (eb: any, [members, role]: any[]) =>
                        eb.exists(members.query().where('role', '=', role).select('id')),
                },
                usePrismaPush: true,
            } as any,
        );
        const rawDb = db.$unuseAll();
        await rawDb.doc.create({ data: { id: 1, need: 'ADMIN', members: { create: { id: 1, role: 'ADMIN' } } } });
        await rawDb.doc.create({ data: { id: 2, need: 'ADMIN', members: { create: { id: 2, role: 'MEMBER' } } } });
        await rawDb.doc.create({ data: { id: 3, need: 'MEMBER', members: { create: { id: 3, role: 'ADMIN' } } } });
        await expect(db.$setAuth({ id: 1, role: 'ADMIN' }).doc.findMany()).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
        ]);
        await expect(db.$setAuth({ id: 1, role: 'MEMBER' }).doc.findMany()).resolves.toHaveLength(0);
    });
});

describe('Custom functions with delegate model hierarchies', () => {
    it('passes fields inherited from each level of a delegate hierarchy', async () => {
        const db = await createDelegateClient(
            `function all3(name: String, duration: Int, rating: Int): Boolean`,
            {
                sub: `@@allow('read', all3(name, duration, rating))\n@@allow('read', all3(this.name, this.duration, this.rating))`,
            },
            { all3: (eb: any, [n, d, r]: any[]) => eb.and([eb(n, '=', 'a'), eb(d, '<', 100), eb(r, '>', 2)]) },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.ratedVideo.findMany())).toEqual([1]);
    });

    it('reads inherited fields and relations of each level from a handle', async () => {
        const db = await createDelegateClient(
            `function checkAll(v: RatedVideo): Boolean`,
            { sub: `@@allow('read', checkAll(this))` },
            {
                checkAll: (eb: any, [v]: any[]) =>
                    eb.and([
                        eb(v.field('name'), '=', 'a'),
                        eb(v.field('duration'), '<', 100),
                        eb(v.field('rating'), '>', 2),
                        eb(v.relation('owner').field('role'), '=', 'admin'),
                    ]),
            },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.ratedVideo.findMany())).toEqual([1]);
    });

    it('queries an inherited to-many relation', async () => {
        const db = await createDelegateClient(
            `function hasComment(c: Comment[], t: String): Boolean\nfunction hasComment2(v: RatedVideo, t: String): Boolean`,
            { sub: `@@allow('read', hasComment(comments, 'good') && hasComment2(this, 'good'))` },
            {
                hasComment: (eb: any, [c, t]: any[]) => eb.exists(c.query().where('text', '=', t).select('id')),
                hasComment2: (eb: any, [v, t]: any[]) =>
                    eb.exists(v.relation('comments').query().where('text', '=', t).select('id')),
            },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.ratedVideo.findMany())).toEqual([1]);
    });

    it('queries a relation to a delegate model', async () => {
        const db = await createDelegateClient(
            `function anyVideo(v: Video[], max: Int): Boolean`,
            { playlist: `@@allow('read', anyVideo(videos, 100))` },
            {
                anyVideo: (eb: any, [v, max]: any[]) =>
                    eb.exists(v.query().where('duration', '<', max).select('duration')),
            },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.playlist.findMany())).toEqual([1]);
    });

    it('queries a relation to a delegate model by an inherited field', async () => {
        const db = await createDelegateClient(
            `function anyVideo(v: Video[], n: String): Boolean`,
            { playlist: `@@allow('read', anyVideo(videos, 'a'))` },
            { anyVideo: (eb: any, [v, n]: any[]) => eb.exists(v.query().where('name', '=', n).select('duration')) },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.playlist.findMany())).toEqual([1]);
    });

    it('queries relations reached through relations of delegate models', async () => {
        const db = await createDelegateClient(
            `function anyVideo(v: Video[], n: String): Boolean\nfunction hasShortSibling(v: RatedVideo): Boolean`,
            {
                // through a relation inherited from the middle level, to a delegate model, filtered by
                // a field inherited from its base; and through an inherited relation of a handle
                sub: `@@allow('read', anyVideo(playlist.videos, 'a') && hasShortSibling(this))`,
            },
            {
                anyVideo: (eb: any, [v, n]: any[]) => eb.exists(v.query().where('name', '=', n).select('duration')),
                hasShortSibling: (eb: any, [v]: any[]) =>
                    eb.exists(
                        v
                            .relation('playlist')
                            .relation('videos')
                            .query()
                            .where('duration', '<', 100)
                            .select('duration'),
                    ),
            },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.ratedVideo.findMany())).toEqual([1]);
    });

    it('reads a relation to a delegate base model', async () => {
        const db = await createPolicyTestClient(
            `function named(a: Asset, n: String): Boolean\n` +
                delegateModels
                    .replace('BASE_POLICY', "@@allow('all', true)")
                    .replace('SUB_POLICY', '')
                    .replace('PLAYLIST_POLICY', "@@allow('all', true)")
                    .replace('text    String\n', "text    String\n    @@allow('read', named(asset, 'a'))\n")
                    .replace("assetId Int\n    @@allow('all', true)", 'assetId Int'),
            { functions: { named: (eb: any, [a, n]: any[]) => eb(a.field('name'), '=', n) } } as any,
        );
        await seedDelegateData(db);
        expect((await db.comment.findMany()).map((c: any) => c.text)).toEqual(['good']);
    });

    it('applies rules declared in a delegate base model', async () => {
        const db = await createDelegateClient(
            `function named(a: Asset, n: String): Boolean\nfunction short(s: String): Boolean`,
            { base: `@@allow('read', named(this, 'a') && short(name))`, sub: '' },
            {
                named: (eb: any, [a, n]: any[]) => eb(a.field('name'), '=', n),
                short: (eb: any, [s]: any[]) => eb(eb.fn('length', [s]), '<', 2),
            },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.asset.findMany())).toEqual([1]);
        expect(idsOf(await db.video.findMany())).toEqual([1]);
        expect(idsOf(await db.ratedVideo.findMany())).toEqual([1]);
    });

    it('checks mutation rules declared in a delegate base model', async () => {
        const db = await createDelegateClient(
            `function named(a: Asset, n: String): Boolean\nfunction short(s: String): Boolean`,
            {
                base: `@@allow('read', true)\n@@allow('create,update,delete', named(this, 'a') && short(name))`,
                sub: '',
            },
            {
                named: (eb: any, [a, n]: any[]) => eb(a.field('name'), '=', n),
                short: (eb: any, [s]: any[]) => eb(eb.fn('length', [s]), '<', 2),
            },
        );
        await seedDelegateData(db);
        await expect(
            db.ratedVideo.create({ data: { id: 10, name: 'x', duration: 1, rating: 5 } }),
        ).toBeRejectedByPolicy();
        await expect(db.ratedVideo.create({ data: { id: 10, name: 'a', duration: 1, rating: 5 } })).toResolveTruthy();
        await expect(db.ratedVideo.update({ where: { id: 2 }, data: { rating: 2 } })).toBeRejectedNotFound();
        await expect(db.ratedVideo.update({ where: { id: 1 }, data: { rating: 4 } })).toResolveTruthy();
        await expect(db.ratedVideo.delete({ where: { id: 2 } })).toBeRejectedNotFound();
        await db.$unuseAll().comment.deleteMany();
        await expect(db.ratedVideo.delete({ where: { id: 1 } })).toResolveTruthy();
    });

    it('passes a sub model for a base model parameter', async () => {
        const db = await createDelegateClient(
            `function named(a: Asset, n: String): Boolean`,
            { sub: `@@allow('read', named(this, 'a'))` },
            { named: (eb: any, [a, n]: any[]) => eb(a.field('name'), '=', n) },
        );
        await seedDelegateData(db);
        expect(idsOf(await db.ratedVideo.findMany())).toEqual([1]);
    });
});

describe('Custom functions with computed fields', () => {
    const computedSchema = (rules: { owner?: string; doc?: string; note?: string }, declaration: string) => `
        ${declaration}

        model Owner {
            id   Int   @id
            docs Doc[]
            @@allow('all', true)
            ${rules.owner ?? ''}
        }

        model Doc {
            id      Int    @id
            size    Int
            doubled Int    @computed
            owner   Owner? @relation(fields: [ownerId], references: [id])
            ownerId Int?
            notes   Note[]
            ${rules.doc ?? "@@allow('all', true)"}
        }

        model Note {
            id    Int @id
            doc   Doc @relation(fields: [docId], references: [id])
            docId Int
            ${rules.note ?? "@@allow('all', true)"}
        }
        `;

    const computedFields = { Doc: { doubled: (eb: any) => eb('size', '*', 2) } };
    const isBigDoc = (eb: any, [doc]: any[]) => eb(doc.field('doubled'), '>', 10);
    const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort();

    async function seed(db: any) {
        const raw = db.$unuseAll();
        await raw.owner.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.doc.createMany({
            data: [
                { id: 1, size: 1, ownerId: 1 },
                { id: 2, size: 9, ownerId: 2 },
            ],
        });
        await raw.note.createMany({
            data: [
                { id: 1, docId: 1 },
                { id: 2, docId: 2 },
            ],
        });
    }

    it('passes a computed field as a scalar argument', async () => {
        const db = await createPolicyTestClient(
            computedSchema({ doc: `@@allow('all', isBig(doubled))` }, 'function isBig(n: Int): Boolean'),
            { functions: { isBig: (eb: any, [n]: any[]) => eb(n, '>', 10) }, computedFields } as any,
        );
        await seed(db);
        expect(ids(await db.doc.findMany())).toEqual([2]);
    });

    it('reads a computed field from a handle of this', async () => {
        const db = await createPolicyTestClient(
            computedSchema({ doc: `@@allow('all', isBig(this))` }, 'function isBig(d: Doc): Boolean'),
            { functions: { isBig: isBigDoc }, computedFields } as any,
        );
        await seed(db);
        expect(ids(await db.doc.findMany())).toEqual([2]);
        await expect(db.doc.update({ where: { id: 1 }, data: { size: 20 } })).toBeRejectedNotFound();
        await expect(db.doc.update({ where: { id: 2 }, data: { size: 20 } })).toResolveTruthy();
    });

    it('reads a computed field of the input in a create rule', async () => {
        const db = await createPolicyTestClient(
            computedSchema({ doc: `@@allow('all', isBig(this))` }, 'function isBig(d: Doc): Boolean'),
            { functions: { isBig: isBigDoc }, computedFields } as any,
        );
        await expect(db.doc.create({ data: { id: 1, size: 50 } })).toResolveTruthy();
        await expect(db.doc.create({ data: { id: 2, size: 1 } })).toBeRejectedByPolicy();
    });

    it('reads a computed field from a handle of a relation', async () => {
        const db = await createPolicyTestClient(
            computedSchema({ note: `@@allow('all', isBig(doc))` }, 'function isBig(d: Doc): Boolean'),
            { functions: { isBig: isBigDoc }, computedFields } as any,
        );
        await seed(db);
        expect(ids(await db.note.findMany())).toEqual([2]);
    });

    it('reads a computed field of a relation of a handle', async () => {
        const db = await createPolicyTestClient(
            computedSchema({ note: `@@allow('all', hasBigDoc(this))` }, 'function hasBigDoc(n: Note): Boolean'),
            {
                functions: {
                    hasBigDoc: (eb: any, [note]: any[]) => eb(note.relation('doc').field('doubled'), '>', 10),
                },
                computedFields,
            } as any,
        );
        await seed(db);
        expect(ids(await db.note.findMany())).toEqual([2]);
    });

    it('passes a computed field inside a relation predicate', async () => {
        const db = await createPolicyTestClient(
            computedSchema({ owner: `@@deny('read', !(docs?[isBig(doubled)]))` }, 'function isBig(n: Int): Boolean'),
            { functions: { isBig: (eb: any, [n]: any[]) => eb(n, '>', 10) }, computedFields } as any,
        );
        await seed(db);
        expect(ids(await db.owner.findMany())).toEqual([2]);
    });

    it('does not expose computed fields as columns of a list query', async () => {
        const db = await createPolicyTestClient(
            computedSchema({ owner: `@@deny('read', !anyBig(docs))` }, 'function anyBig(d: Doc[]): Boolean'),
            {
                functions: {
                    anyBig: (eb: any, [docs]: any[]) => eb.exists(docs.query().where('doubled', '>', 10).select('id')),
                },
                computedFields,
            } as any,
        );
        await seed(db);
        await expect(db.owner.findMany()).rejects.toThrow();
    });

    it('reads a computed field inherited from a delegate base model', async () => {
        const db = await createPolicyTestClient(
            `
            function isBig(a: Asset): Boolean
            function isBigVideo(v: Video): Boolean
            function isBigValue(n: Int): Boolean

            model Asset {
                id       Int       @id
                size     Int
                doubled  Int       @computed
                type     String
                comments Comment[]
                @@delegate(type)
                @@allow('all', true)
            }

            model Video extends Asset {
                url String
                @@deny('read', !isBigVideo(this) || !isBigValue(doubled))
            }

            model Comment {
                id      Int   @id
                asset   Asset @relation(fields: [assetId], references: [id])
                assetId Int
                @@allow('all', isBig(asset))
            }
            `,
            {
                functions: {
                    isBig: (eb: any, [asset]: any[]) => eb(asset.field('doubled'), '>', 10),
                    isBigVideo: (eb: any, [video]: any[]) => eb(video.field('doubled'), '>', 10),
                    isBigValue: (eb: any, [n]: any[]) => eb(n, '>', 10),
                },
                computedFields: { Asset: { doubled: (eb: any) => eb('size', '*', 2) } },
            } as any,
        );
        const raw = db.$unuseAll();
        await raw.video.create({ data: { id: 1, size: 1, url: 'a' } });
        await raw.video.create({ data: { id: 2, size: 9, url: 'b' } });
        await raw.comment.createMany({
            data: [
                { id: 1, assetId: 1 },
                { id: 2, assetId: 2 },
            ],
        });
        expect(ids(await db.video.findMany())).toEqual([2]);
        expect(ids(await db.comment.findMany())).toEqual([2]);
    });
});

// A custom function's implementation writes queries of its own around what it's given, so names
// meet from three sides: the rows the policy is evaluated for, the rows of a list, and the tables
// that the implementation joins. These tests pin how each one is told from the others.
describe('Custom function list queries and name scoping', () => {
    const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort();

    describe('columns of the list and of joined tables', () => {
        const schema = `
            function hasMemberMatching(members: Membership[]): Boolean

            model User {
                id          Int          @id
                name        String
                memberships Membership[]
                @@allow('all', true)
            }

            model Membership {
                id      Int   @id
                space   Space @relation(fields: [spaceId], references: [id])
                spaceId Int
                user    User  @relation(fields: [userId], references: [id])
                userId  Int
                @@allow('all', true)
            }

            model Space {
                id      Int          @id
                members Membership[]
                @@allow('read', hasMemberMatching(members))
            }
            `;

        // space 1 has membership 10 of alice, space 2 has membership 20 of bob
        async function readableSpaces(hasMemberMatching: (eb: any, args: any[]) => any) {
            const db = await createPolicyTestClient(schema, { functions: { hasMemberMatching } } as any);
            const raw = db.$unuseAll();
            await raw.user.createMany({
                data: [
                    { id: 1, name: 'alice' },
                    { id: 2, name: 'bob' },
                ],
            });
            await raw.space.createMany({ data: [{ id: 1 }, { id: 2 }] });
            await raw.membership.createMany({
                data: [
                    { id: 10, spaceId: 1, userId: 1 },
                    { id: 20, spaceId: 2, userId: 2 },
                ],
            });
            try {
                return ids(await db.space.findMany());
            } finally {
                // lets the next client of the same test recreate the database
                await db.$disconnect();
            }
        }

        it('refers to columns by name alone when no other table has them', async () => {
            await expect(
                readableSpaces((eb, [members]) =>
                    eb.exists(
                        members
                            .query()
                            .innerJoin('User', 'User.id', 'userId')
                            .where('name', '=', 'alice')
                            .select('userId'),
                    ),
                ),
            ).resolves.toEqual([1]);
        });

        it('refers to columns of the list by its default name', async () => {
            await expect(
                readableSpaces((eb, [members]) =>
                    eb.exists(members.query().where('$query.id', '=', 10).select('$query.userId')),
                ),
            ).resolves.toEqual([1]);
        });

        it('tells a column of the list from one of the same name of a joined table', async () => {
            await expect(
                readableSpaces((eb, [members]) =>
                    eb.exists(
                        members
                            .query()
                            .innerJoin('User', 'User.id', '$query.userId')
                            .where('$query.id', '=', 10)
                            .where('User.id', '=', 1)
                            .select('$query.id'),
                    ),
                ),
            ).resolves.toEqual([1]);
        });

        it('selects the list under a given alias', async () => {
            await expect(
                readableSpaces((eb, [members]) =>
                    eb.exists(
                        members
                            .query('m')
                            .innerJoin('User as u', 'u.id', 'm.userId')
                            .where('m.id', '=', 20)
                            .where('u.name', '=', 'bob')
                            .select('m.id'),
                    ),
                ),
            ).resolves.toEqual([2]);
        });

        it('joins the table of the list model itself', async () => {
            // the list's rows and the model's table are different things under different names:
            // a space is readable if one of its members is also a member of space 1
            await expect(
                readableSpaces((eb, [members]) =>
                    eb.exists(
                        members
                            .query()
                            .innerJoin('Membership', 'Membership.userId', '$query.userId')
                            .where('Membership.spaceId', '=', 1)
                            .select('$query.id'),
                    ),
                ),
            ).resolves.toEqual([1]);
        });

        it('uses two queries of the same list under different aliases', async () => {
            // no pair of different memberships in a space
            await expect(
                readableSpaces((eb, [members]) =>
                    eb.not(
                        eb.exists(
                            members
                                .query('a')
                                .innerJoin(members.query('b').selectAll('b').as('b'), (join: any) =>
                                    join.onRef('a.id', '!=', 'b.id'),
                                )
                                .select('a.id'),
                        ),
                    ),
                ),
            ).resolves.toEqual([1, 2]);
        });

        it('leaves a column shared with a joined table ambiguous when not qualified', async () => {
            await expect(
                readableSpaces((eb, [members]) =>
                    eb.exists(
                        members.query().innerJoin('User', 'User.id', 'userId').where('id', '=', 10).select('userId'),
                    ),
                ),
            ).rejects.toThrow(/ambiguous/i);
        });

        it('rejects a model name or a reserved name as the alias', async () => {
            await expect(
                readableSpaces((eb, [members]) => eb.exists(members.query('Membership').select('id'))),
            ).rejects.toThrow(`"Membership" can't be used as the alias of a model list's query`);
            await expect(
                readableSpaces((eb, [members]) => eb.exists(members.query('$$_x').select('id'))),
            ).rejects.toThrow(`"$$_x" can't be used as the alias of a model list's query`);
            await expect(readableSpaces((eb, [members]) => eb.exists(members.query('').select('id')))).rejects.toThrow(
                `can't be used as the alias of a model list's query`,
            );
        });
    });

    describe('the row the policy is evaluated for', () => {
        const treeSchema = `
            function hasMarked(children: Node[]): Boolean
            function hasOtherChild(children: Node[], node: Node): Boolean
            function levelTaken(level: Int): Boolean

            model Node {
                id       Int     @id
                level    Int
                parent   Node?   @relation('tree', fields: [parentId], references: [id])
                parentId Int?
                children Node[]  @relation('tree')
                RULE
            }
            `;

        // node 1 (level 0) has child 2 (level 1); node 3 (level 1) has child 4 (level 0)
        async function readableNodes(rule: string, functions: Record<string, (eb: any, args: any[]) => any>) {
            const db = await createPolicyTestClient(treeSchema.replace('RULE', rule), { functions } as any);
            const raw = db.$unuseAll();
            await raw.node.create({ data: { id: 1, level: 0 } });
            await raw.node.create({ data: { id: 2, level: 1, parentId: 1 } });
            await raw.node.create({ data: { id: 3, level: 1 } });
            await raw.node.create({ data: { id: 4, level: 0, parentId: 3 } });
            try {
                return ids(await db.node.findMany());
            } finally {
                // lets the next client of the same test recreate the database
                await db.$disconnect();
            }
        }

        it('reads the columns of a list of the same model as the row, not the row', async () => {
            const rule = `@@allow('read', hasMarked(children))`;
            await expect(
                readableNodes(rule, {
                    hasMarked: (eb, [children]) =>
                        eb.exists(children.query().where('$query.level', '=', 1).select('$query.id')),
                }),
            ).resolves.toEqual([1]);
            await expect(
                readableNodes(rule, {
                    hasMarked: (eb, [children]) => eb.exists(children.query().where('level', '=', 1).select('id')),
                }),
            ).resolves.toEqual([1]);
        });

        it('reads the row through a handle inside a query of a list of the same model', async () => {
            // a child at another level than the node itself
            await expect(
                readableNodes(`@@allow('read', hasOtherChild(children, this))`, {
                    hasOtherChild: (eb, [children, node]) =>
                        eb.exists(
                            children.query().where('$query.level', '!=', node.field('level')).select('$query.id'),
                        ),
                }),
            ).resolves.toEqual([1, 3]);
            // a child at the same level as the node itself
            await expect(
                readableNodes(`@@allow('read', hasOtherChild(children, this))`, {
                    hasOtherChild: (eb, [children, node]) =>
                        eb.exists(children.query().where('$query.level', '=', node.field('level')).select('$query.id')),
                }),
            ).resolves.toEqual([]);
        });

        // The row being checked is referred to by its table's name, so a query that needs the same
        // table again has to give it an alias.

        it('joins the table of the row under an alias into a query of its list', async () => {
            const rule = `@@allow('read', hasMarked(children))`;
            // an alias sets them apart: a child at level 1 whose parent is at level 0
            await expect(
                readableNodes(rule, {
                    hasMarked: (eb, [children]) =>
                        eb.exists(
                            children
                                .query()
                                .innerJoin('Node as parent', 'parent.id', '$query.parentId')
                                .where('$query.level', '=', 1)
                                .where('parent.level', '=', 0)
                                .select('$query.id'),
                        ),
                }),
            ).resolves.toEqual([1]);
        });

        it('joins the table of the row under an alias into a query of its list selected as a subquery', async () => {
            // a list with a mapped enum is selected in a subquery
            async function readableSpaces(spaceTable: string, spaceId: string) {
                const db = await createPolicyTestClient(
                    `
                    enum Kind {
                        A @map('a')
                        B @map('b')
                    }

                    function hasKind(items: Item[]): Boolean

                    model Space {
                        id    Int    @id
                        items Item[]
                        @@allow('read', hasKind(items))
                    }

                    model Item {
                        id      Int   @id
                        kind    Kind
                        space   Space @relation(fields: [spaceId], references: [id])
                        spaceId Int
                        @@allow('all', true)
                    }
                    `,
                    {
                        functions: {
                            hasKind: (eb: any, [items]: any[]) =>
                                eb.exists(
                                    items
                                        .query()
                                        .innerJoin(spaceTable, spaceId, '$query.spaceId')
                                        .where('$query.kind', '=', 'A')
                                        .select('$query.id'),
                                ),
                        },
                    } as any,
                );
                const raw = db.$unuseAll();
                await raw.space.createMany({ data: [{ id: 1 }, { id: 2 }] });
                await raw.item.createMany({
                    data: [
                        { id: 1, kind: 'A', spaceId: 1 },
                        { id: 2, kind: 'B', spaceId: 2 },
                    ],
                });
                try {
                    return ids(await db.space.findMany());
                } finally {
                    await db.$disconnect();
                }
            }

            await expect(readableSpaces('Space as s', 's.id')).resolves.toEqual([1]);
        });

        it('reads the row through a handle next to its table joined under an alias', async () => {
            const rule = `@@allow('read', hasOtherChild(children, this))`;
            await expect(
                readableNodes(rule, {
                    hasOtherChild: (eb, [children, node]) =>
                        eb.exists(
                            children
                                .query()
                                .innerJoin('Node as parent', 'parent.id', '$query.parentId')
                                .where('$query.level', '!=', node.field('level'))
                                .where('parent.level', '=', node.field('level'))
                                .select('$query.id'),
                        ),
                }),
            ).resolves.toEqual([1, 3]);
        });

        it('reads a scalar argument of the row inside a query of its table under an alias', async () => {
            // nodes that some other node is at a higher level than
            await expect(
                readableNodes(`@@allow('read', levelTaken(level))`, {
                    levelTaken: (eb, [level]) =>
                        eb.exists(eb.selectFrom('Node as n').where('n.level', '>', level).select('n.id')),
                }),
            ).resolves.toEqual([1, 4]);
        });

        it('reads the row when the list is reached through relations back to its model', async () => {
            const db = await createPolicyTestClient(
                `
                function ownerHasAnother(spaces: Space[], space: Space): Boolean

                model User {
                    id     Int     @id
                    spaces Space[]
                    @@allow('all', true)
                }

                model Space {
                    id      Int  @id
                    owner   User @relation(fields: [ownerId], references: [id])
                    ownerId Int
                    @@allow('read', ownerHasAnother(owner.spaces, this))
                }
                `,
                {
                    functions: {
                        ownerHasAnother: (eb: any, [spaces, space]: any[]) =>
                            eb.exists(spaces.query().where('$query.id', '!=', space.field('id')).select('$query.id')),
                    },
                } as any,
            );
            const raw = db.$unuseAll();
            await raw.user.createMany({ data: [{ id: 1 }, { id: 2 }] });
            await raw.space.createMany({
                data: [
                    { id: 1, ownerId: 1 },
                    { id: 2, ownerId: 1 },
                    { id: 3, ownerId: 2 },
                ],
            });
            expect(ids(await db.space.findMany())).toEqual([1, 2]);
        });

        it('reads the row through a handle inside a query of a list from auth()', async () => {
            const db = await createPolicyTestClient(
                `
                type Auth {
                    id          Int
                    memberships Membership[]
                    @@auth
                }

                function sharesName(members: Membership[], user: User): Boolean

                model User {
                    id          Int          @id
                    name        String
                    memberships Membership[]
                    @@allow('read', sharesName(auth().memberships, this))
                }

                model Membership {
                    id     Int  @id
                    user   User @relation(fields: [userId], references: [id])
                    userId Int
                    @@allow('all', true)
                }
                `,
                {
                    functions: {
                        // the auth user has a membership whose user is named like the row
                        sharesName: (eb: any, [members, user]: any[]) =>
                            eb.exists(
                                members
                                    .query()
                                    .innerJoin('User as u', 'u.id', '$query.userId')
                                    .where('u.name', '=', user.field('name'))
                                    // `id` of the membership, not of the joined user
                                    .where('$query.id', '=', 7)
                                    .select('$query.id'),
                            ),
                    },
                } as any,
            );
            const raw = db.$unuseAll();
            await raw.user.createMany({
                data: [
                    { id: 1, name: 'a' },
                    { id: 2, name: 'b' },
                    { id: 3, name: 'a' },
                    { id: 7, name: 'c' },
                ],
            });
            // membership 7 is of user 1 ('a'); membership 8 is of user 2 ('b'), and is filtered out
            const authDb = db.$setAuth({
                id: 9,
                memberships: [
                    { id: 7, userId: 1 },
                    { id: 8, userId: 2 },
                ],
            });
            expect(ids(await authDb.user.findMany())).toEqual([1, 3]);
            expect(ids(await db.user.findMany())).toEqual([]);
        });
    });

    describe('mapped names', () => {
        it('keeps the columns of a list apart from mapped fields of the row with the same name', async () => {
            const db = await createPolicyTestClient(
                `
                enum Kind {
                    A @map('a')
                    B @map('b')
                }

                function hasItem(items: Item[], title: String): Boolean
                function hasKind(items: Item[]): Boolean

                model Space {
                    id    Int    @id @map('space_id')
                    title String @map('space_title')
                    kind  Kind   @map('space_kind')
                    items Item[]
                    @@allow('read', hasItem(items, 'x') && hasKind(items))
                    @@map('spaces')
                }

                model Item {
                    id      Int    @id @map('item_id')
                    title   String @map('item_title')
                    kind    Kind
                    space   Space  @relation(fields: [spaceId], references: [id])
                    spaceId Int    @map('space_ref')
                    @@allow('all', true)
                    @@map('items')
                }
                `,
                {
                    functions: {
                        hasItem: (eb: any, [items, title]: any[]) =>
                            eb.exists(items.query().where('title', '=', title).select(['id', 'spaceId'])),
                        hasKind: (eb: any, [items]: any[]) =>
                            eb.exists(
                                items
                                    .query()
                                    .innerJoin('Space as s', 's.id', '$query.spaceId')
                                    .where('$query.kind', '=', 'A')
                                    .where('s.kind', '=', 'B')
                                    .select('$query.id'),
                            ),
                    },
                } as any,
            );
            const raw = db.$unuseAll();
            // space 1 (kind B) has an item titled x of kind A
            await raw.space.create({ data: { id: 1, title: 's1', kind: 'B' } });
            await raw.item.create({ data: { id: 1, title: 'x', kind: 'A', spaceId: 1 } });
            // space 2 is itself titled x and of kind B, and its item of kind A isn't titled x
            await raw.space.create({ data: { id: 2, title: 'x', kind: 'B' } });
            await raw.item.create({ data: { id: 2, title: 'y', kind: 'A', spaceId: 2 } });
            // space 3 has an item titled x, but is of the same kind A as the item:
            // enum values are member names on both the list and the joined table
            await raw.space.create({ data: { id: 3, title: 's3', kind: 'A' } });
            await raw.item.create({ data: { id: 3, title: 'x', kind: 'A', spaceId: 3 } });
            expect(ids(await db.space.findMany())).toEqual([1]);
        });

        it('maps the columns of a list selected from its table', async () => {
            const db = await createPolicyTestClient(
                `
                function hasItem(items: Item[], title: String): Boolean

                model Space {
                    id    Int    @id @map('space_id')
                    title String @map('space_title')
                    items Item[]
                    @@allow('read', hasItem(items, 'x'))
                    @@map('spaces')
                }

                model Item {
                    id      Int    @id @map('item_id')
                    title   String @map('item_title')
                    space   Space  @relation(fields: [spaceId], references: [id])
                    spaceId Int    @map('space_ref')
                    @@allow('all', true)
                    @@map('items')
                }
                `,
                {
                    functions: {
                        hasItem: (eb: any, [items, title]: any[]) =>
                            eb.exists(
                                items
                                    .query()
                                    .innerJoin('Space as s', 's.id', '$query.spaceId')
                                    .where('$query.title', '=', title)
                                    .whereRef('s.title', '!=', '$query.title')
                                    .select(['$query.id', 'spaceId']),
                            ),
                    },
                } as any,
            );
            const raw = db.$unuseAll();
            // space 1 has an item titled x; space 2 is itself titled x and has an item that isn't
            await raw.space.create({ data: { id: 1, title: 's1' } });
            await raw.space.create({ data: { id: 2, title: 'x' } });
            await raw.item.create({ data: { id: 1, title: 'x', spaceId: 1 } });
            await raw.item.create({ data: { id: 2, title: 'y', spaceId: 2 } });
            expect(ids(await db.space.findMany())).toEqual([1]);
        });

        it('names the columns of a list of a delegate model by its fields', async () => {
            const db = await createPolicyTestClient(
                `
                function hasAsset(assets: Video[], title: String): Boolean

                model Owner {
                    id     Int     @id
                    title  String  @map('owner_title')
                    videos Video[]
                    @@allow('read', hasAsset(videos, 'x'))
                }

                model Asset {
                    id    Int    @id
                    title String @map('asset_title')
                    type  String
                    @@delegate(type)
                    @@allow('all', true)
                }

                model Video extends Asset {
                    url     String
                    owner   Owner  @relation(fields: [ownerId], references: [id])
                    ownerId Int
                }
                `,
                {
                    functions: {
                        hasAsset: (eb: any, [assets, title]: any[]) =>
                            eb.exists(
                                assets
                                    .query()
                                    .innerJoin('Asset as a', 'a.id', '$query.id')
                                    .where('$query.title', '=', title)
                                    .whereRef('a.title', '=', '$query.title')
                                    .select(['$query.id', '$query.url']),
                            ),
                    },
                } as any,
            );
            const raw = db.$unuseAll();
            await raw.owner.create({ data: { id: 1, title: 'o1' } });
            await raw.owner.create({ data: { id: 2, title: 'x' } });
            await raw.video.create({ data: { id: 1, title: 'x', url: 'u1', ownerId: 1 } });
            await raw.video.create({ data: { id: 2, title: 'y', url: 'u2', ownerId: 2 } });
            expect(ids(await db.owner.findMany())).toEqual([1]);
        });
    });
});
