import { createPolicyTestClient, getTestDbProvider } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

describe('functions implemented in ZModel', () => {
    it('evaluates scalar parameters, including omitted optional ones', async () => {
        const db = await createPolicyTestClient(
            `
            function between(value: Int, min: Int, max: Int?): Boolean {
                value >= min && (max == null || value <= max)
            }

            model Post {
                id     Int @id @default(autoincrement())
                rating Int
                @@allow('create', true)
                @@allow('read', between(rating, 2, 4))
                @@allow('update', between(rating, 3))
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.post.createMany({ data: [1, 2, 3, 4, 5].map((rating) => ({ id: rating, rating })) });

        await expect(db.post.findMany({ orderBy: { id: 'asc' } })).resolves.toEqual([
            expect.objectContaining({ rating: 2 }),
            expect.objectContaining({ rating: 3 }),
            expect.objectContaining({ rating: 4 }),
        ]);

        await expect(db.post.updateMany({ data: { rating: 10 } })).resolves.toEqual({ count: 3 });
        await expect(raw.post.findMany({ where: { rating: 10 }, orderBy: { id: 'asc' } })).resolves.toEqual([
            expect.objectContaining({ id: 3 }),
            expect.objectContaining({ id: 4 }),
            expect.objectContaining({ id: 5 }),
        ]);
    });

    it('treats collections and lists of omitted optional arguments as empty', async () => {
        const db = await createPolicyTestClient(
            `
            function anyPublished(user: User?): Boolean {
                user.posts?[published]
            }

            function allPublished(user: User?): Boolean {
                user.posts![published]
            }

            function inList(id: Int, ids: Int[]?): Boolean {
                id in ids
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('all', true)
            }

            model Post {
                id        Int     @id
                published Boolean
                author    User    @relation(fields: [authorId], references: [id])
                authorId  Int
                @@allow('create', true)
                @@allow('read', anyPublished() || inList(id))
                @@allow('update', allPublished())
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.create({ data: { id: 1 } });
        await raw.post.create({ data: { id: 1, published: true, authorId: 1 } });

        await expect(db.post.findMany()).resolves.toHaveLength(0);
        await expect(db.post.updateMany({ data: { published: false } })).resolves.toEqual({ count: 1 });
    });

    it('rejects reading a relation of `before()` through a parameter', async () => {
        const db = await createPolicyTestClient(
            `
            function byFirstUser(post: Post): Boolean {
                post.author.id == 1
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('all', true)
            }

            model Post {
                id        Int     @id
                published Boolean
                author    User    @relation(fields: [authorId], references: [id])
                authorId  Int
                @@allow('create,read,update', true)
                @@allow('post-update', byFirstUser(before()))
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.create({ data: { id: 1 } });
        await raw.post.create({ data: { id: 1, published: true, authorId: 1 } });
        await expect(db.post.update({ where: { id: 1 }, data: { published: false } })).rejects.toThrow(
            /`before\(\)\.author\.id` is read, but only fields of the row itself/,
        );
        // the rule only affects updates
        await expect(db.post.findMany()).resolves.toHaveLength(1);
    });

    it('rejects reading a relation itself of `before()` through a parameter', async () => {
        const db = await createPolicyTestClient(
            `
            function hadAuthor(post: Post): Boolean {
                post.author != null
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('all', true)
            }

            model Post {
                id        Int     @id
                published Boolean
                author    User    @relation(fields: [authorId], references: [id])
                authorId  Int
                @@allow('create,read,update', true)
                @@allow('post-update', hadAuthor(before()))
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.create({ data: { id: 1 } });
        await raw.post.create({ data: { id: 1, published: true, authorId: 1 } });
        await expect(db.post.update({ where: { id: 1 }, data: { published: false } })).rejects.toThrow(
            /`before\(\)\.author` is read, but only fields of the row itself/,
        );
    });

    it("evaluates `check()` given as an argument against the caller's model", async () => {
        const schema = (body: string) => `
            function allowIf(ok: Boolean, user: User): Boolean {
                ${body}
            }

            model User {
                id    Int    @id
                admin Boolean
                posts Post[]
                @@allow('create', true)
                @@allow('read', admin)
            }

            model Post {
                id       Int  @id
                author   User @relation(fields: [authorId], references: [id])
                authorId Int
                @@allow('create', true)
                @@allow('read', allowIf(check(author), author))
            }
            `;

        const db = await createPolicyTestClient(schema('ok || user.id == 0'));
        const raw = db.$unuseAll();
        await raw.user.createMany({
            data: [
                { id: 1, admin: true },
                { id: 2, admin: false },
            ],
        });
        await raw.post.createMany({
            data: [
                { id: 1, authorId: 1 },
                { id: 2, authorId: 2 },
            ],
        });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);

        // also inside a collection predicate of the body, where the model in scope is that of the items
        const db2 = await createPolicyTestClient(schema('user.posts?[ok]'));
        const raw2 = db2.$unuseAll();
        await raw2.user.createMany({
            data: [
                { id: 1, admin: true },
                { id: 2, admin: false },
            ],
        });
        await raw2.post.createMany({
            data: [
                { id: 1, authorId: 1 },
                { id: 2, authorId: 2 },
            ],
        });
        await expect(db2.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('reads a field passed to a function of ZenStack where it is passed, also in a collection predicate', async () => {
        // `Comment` has a `title` too, which the argument must not be read from
        const db = await createPolicyTestClient(
            `
            function titled(t: String, cs: Comment[]): Boolean { cs?[c, contains(t, 'x')] }

            model Post {
                id       Int       @id
                title    String
                comments Comment[]
                @@allow('create', true)
                @@allow('read', titled(title, comments))
            }

            model Comment {
                id     Int    @id
                title  String
                post   Post   @relation(fields: [postId], references: [id])
                postId Int
                @@allow('all', true)
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.post.create({ data: { id: 1, title: 'x', comments: { create: { id: 1, title: 'a' } } } });
        await raw.post.create({ data: { id: 2, title: 'a', comments: { create: { id: 2, title: 'x' } } } });
        await raw.post.create({ data: { id: 3, title: 'x' } });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('rejects using `before()` given to a parameter as a whole', async () => {
        for (const [functions, rule] of [
            [`function isSet(post: Post): Boolean { post != null }`, `isSet(before())`],
            [`function same(a: Post, b: Post): Boolean { a == b }`, `same(before(), this)`],
        ]) {
            const db = await createPolicyTestClient(
                `
                ${functions}

                model Post {
                    id        Int     @id
                    published Boolean
                    @@allow('create,read,update', true)
                    @@allow('post-update', ${rule})
                }
                `,
            );
            await db.$unuseAll().post.create({ data: { id: 1, published: true } });
            await expect(db.post.update({ where: { id: 1 }, data: { published: false } })).rejects.toThrow(
                /Only fields of the row itself can be read from `before\(\)`, it can't be used as a whole/,
            );
        }
    });

    it('reads scalar fields of `before()` passed on through parameters', async () => {
        const db = await createPolicyTestClient(
            `
            function wasPublished(post: Post): Boolean {
                post.published
            }

            function wasPublishedVia(post: Post): Boolean {
                wasPublished(post)
            }

            model Post {
                id        Int     @id
                published Boolean
                @@allow('create,read,update', true)
                @@allow('post-update', !wasPublishedVia(before()))
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.post.createMany({
            data: [
                { id: 1, published: true },
                { id: 2, published: false },
            ],
        });
        await expect(db.post.update({ where: { id: 1 }, data: { published: false } })).toBeRejectedByPolicy();
        await expect(db.post.update({ where: { id: 2 }, data: { published: true } })).toResolveTruthy();
    });

    it('rejects create rules reading relations of the row being created through a body', async () => {
        const db = await createPolicyTestClient(
            `
            function hasPosts(u: User): Boolean {
                u.posts?[id > 0]
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('read', true)
                @@allow('create', hasPosts(this))
            }

            model Post {
                id       Int  @id
                author   User @relation(fields: [authorId], references: [id])
                authorId Int
                @@allow('all', true)
            }
            `,
        );
        // the row being created has no posts yet, like with `this.posts?[id > 0]` in the rule itself
        await expect(db.user.create({ data: { id: 1 } })).toBeRejectedByPolicy();
        await expect(db.$unuseAll().user.findMany()).resolves.toHaveLength(0);
    });

    it('treats a negated omitted argument like SQL null, or like a missing `auth()` value in predicates over one', async () => {
        const db = await createPolicyTestClient(
            `
            type Membership {
                level Int
            }

            type Auth {
                id          Int
                blocked     Boolean?
                memberships Membership[]
                @@auth
            }

            function notBlocked(blocked: Boolean?): Boolean {
                !blocked
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', notBlocked())
            }

            model Article {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[notBlocked()])
            }

            model Note {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[!auth().blocked])
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.post.create({ data: { id: 1 } });
        await raw.article.create({ data: { id: 1 } });
        await raw.note.create({ data: { id: 1 } });
        const authDb = db.$setAuth({ id: 1, memberships: [{ level: 1 }] });
        // denied, like a null condition in SQL
        await expect(authDb.post.findMany()).resolves.toEqual([]);
        // in a predicate over `auth()` values, evaluated in JavaScript like a missing value of `auth()`
        await expect(authDb.note.findMany()).resolves.toHaveLength(1);
        await expect(authDb.article.findMany()).resolves.toHaveLength(1);
    });

    it('treats an omitted row argument as a row with no related rows in predicates over `auth()`', async () => {
        const db = await createPolicyTestClient(
            `
            type Membership {
                level Int
            }

            type Auth {
                id          Int
                memberships Membership[]
                @@auth
            }

            function noneUnpublished(ms: Membership[], u: User?): Boolean {
                ms?[m, u.posts^[p, !p.published]]
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('all', true)
            }

            model Post {
                id        Int     @id
                published Boolean
                author    User    @relation(fields: [authorId], references: [id])
                authorId  Int
                @@allow('create', true)
                @@allow('read', noneUnpublished(auth().memberships))
            }
            `,
        );
        await db.$unuseAll().user.create({ data: { id: 1, posts: { create: { id: 1, published: false } } } });
        await expect(db.$setAuth({ id: 1, memberships: [{ level: 1 }] }).post.findMany()).resolves.toHaveLength(1);
        await expect(db.$setAuth({ id: 1, memberships: [] }).post.findMany()).resolves.toEqual([]);
    });

    it('reads collections of an omitted custom type argument like those of a missing `auth()` value', async () => {
        const db = await createPolicyTestClient(
            `
            type Tag {
                name String?
            }

            type Profile {
                tags Tag[]
            }

            type Membership {
                level Int?
            }

            type Auth {
                id          Int
                profile     Profile?
                memberships Membership[]
                @@auth
            }

            function noTags(p: Profile?): Boolean {
                p.tags^[t, true]
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', noTags())
            }

            model Article {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[noTags()])
            }

            model Note {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().profile.tags^[t, true])
            }

            model Memo {
                id Int @id
                @@allow('create', true)
                @@allow('read', noTags(auth().profile))
            }
            `,
        );
        const raw = db.$unuseAll() as any;
        const models = ['post', 'article', 'note', 'memo'];
        for (const model of models) {
            await raw[model].create({ data: { id: 1 } });
        }
        const count = async (auth: any) => {
            const client = db.$setAuth(auth) as any;
            return Promise.all(models.map(async (model) => (await client[model].findMany()).length));
        };
        // null wherever the function is called, like reading the collection of a missing value
        await expect(count({ id: 1, memberships: [{}] })).resolves.toEqual([0, 0, 0, 0]);
        // with a value, none of its (no) tags match
        await expect(count({ id: 1, profile: { tags: [] }, memberships: [{}] })).resolves.toEqual([0, 0, 1, 1]);
    });

    it('treats `this` and collection predicate items given to model parameters as not null', async () => {
        const db = await createPolicyTestClient(
            `
            function isSet(user: User): Boolean {
                user != null
            }

            function isUnset(user: User): Boolean {
                user == null
            }

            model User {
                id        Int    @id
                manager   User?  @relation("manager", fields: [managerId], references: [id])
                managerId Int?
                reports   User[] @relation("manager")
                @@allow('create', true)
                @@allow('read', isSet(this) && !isUnset(this) && (isSet(manager) || reports?[u, isSet(u)]))
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.create({ data: { id: 1 } });
        await raw.user.create({ data: { id: 2, managerId: 1 } });
        await raw.user.create({ data: { id: 3 } });
        // 1 has a report, 2 a manager, 3 neither
        await expect(db.user.findMany({ orderBy: { id: 'asc' } })).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
            expect.objectContaining({ id: 2 }),
        ]);
    });

    it('evaluates model parameters given `this` and `auth()`', async () => {
        const db = await createPolicyTestClient(
            `
            enum Role {
                ADMIN
                MEMBER
            }

            function isAdmin(user: User): Boolean {
                user.role == ADMIN
            }

            function canManage(user: User, post: Post): Boolean {
                isAdmin(user) || post.owner == user
            }

            model User {
                id    Int    @id
                role  Role
                posts Post[]
                @@allow('all', true)
            }

            model Post {
                id      Int  @id
                owner   User @relation(fields: [ownerId], references: [id])
                ownerId Int
                @@allow('create', true)
                @@allow('read', canManage(auth(), this))
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.createMany({
            data: [
                { id: 1, role: 'MEMBER' },
                { id: 2, role: 'MEMBER' },
                { id: 3, role: 'ADMIN' },
            ],
        });
        await raw.post.createMany({
            data: [
                { id: 1, ownerId: 1 },
                { id: 2, ownerId: 2 },
            ],
        });

        await expect(db.post.findMany()).resolves.toHaveLength(0);
        await expect(db.$setAuth({ id: 1, role: 'MEMBER' }).post.findMany()).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
        ]);
        await expect(db.$setAuth({ id: 3, role: 'ADMIN' }).post.findMany()).resolves.toHaveLength(2);
    });

    it('evaluates model list parameters given relations and `auth()` members', async () => {
        const db = await createPolicyTestClient(
            `
            function isMember(members: Membership[], user: User): Boolean {
                members?[m, m.user == user]
            }

            function hasMembership(memberships: Membership[], docId: Int): Boolean {
                memberships?[m, m.docId == docId]
            }

            model User {
                id          Int          @id
                memberships Membership[]
                @@allow('all', true)
            }

            model Membership {
                id     Int      @id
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
                @@allow('read', kind == 'a' && isMember(members, auth()))
                @@allow('read', kind == 'b' && hasMembership(auth().memberships, id))
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.document.createMany({
            data: [
                { id: 1, kind: 'a' },
                { id: 2, kind: 'a' },
                { id: 3, kind: 'b' },
                { id: 4, kind: 'b' },
            ],
        });
        await raw.membership.createMany({
            data: [
                { id: 1, userId: 1, docId: 1 },
                { id: 2, userId: 2, docId: 2 },
            ],
        });

        await expect(db.$setAuth({ id: 1 }).document.findMany({ orderBy: { id: 'asc' } })).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
        ]);
        await expect(
            db
                .$setAuth({ id: 1, memberships: [{ id: 10, userId: 1, docId: 3 }] })
                .document.findMany({ orderBy: { id: 'asc' } }),
        ).resolves.toEqual([expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 3 })]);
    });

    it('keeps the meaning of arguments inside collection predicates', async () => {
        const db = await createPolicyTestClient(
            `
            function atLeast(level: Int, min: Int): Boolean {
                level >= min
            }

            // the body's binding \`m\` and its field \`level\` don't clash with the caller's
            function hasLevel(members: Membership[], level: Int): Boolean {
                members?[m, atLeast(m.level, level)]
            }

            model User {
                id          Int          @id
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
                id       Int          @id
                kind     String
                minLevel Int
                members  Membership[]
                @@allow('create', true)
                // a bare field of the predicate's items, passed as an argument
                @@allow('read', kind == 'a' && members?[atLeast(level, 5)])
                // a bare field of \`this\`, passed into a body that iterates the members
                @@allow('read', kind == 'b' && hasLevel(members, minLevel))
                // a binding of the caller with the same name as the body's
                @@allow('read', kind == 'c' && members?[m, m.user.memberships?[atLeast(level, m.level)]])
                // items of a value collection
                @@allow('read', kind == 'd' && auth().memberships?[atLeast(level, 5)])
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.create({ data: { id: 1 } });
        await raw.document.createMany({
            data: [
                { id: 1, kind: 'a', minLevel: 0 },
                { id: 2, kind: 'a', minLevel: 0 },
                { id: 3, kind: 'b', minLevel: 3 },
                { id: 4, kind: 'b', minLevel: 9 },
                { id: 5, kind: 'c', minLevel: 0 },
                { id: 6, kind: 'd', minLevel: 0 },
            ],
        });
        await raw.membership.createMany({
            data: [
                { id: 1, level: 5, userId: 1, docId: 1 },
                { id: 2, level: 4, userId: 1, docId: 2 },
                { id: 3, level: 4, userId: 1, docId: 3 },
                { id: 4, level: 4, userId: 1, docId: 4 },
                { id: 5, level: 1, userId: 1, docId: 5 },
            ],
        });

        // doc 5: user 1 has a membership with level >= 1
        await expect(db.document.findMany({ orderBy: { id: 'asc' } })).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
            expect.objectContaining({ id: 3 }),
            expect.objectContaining({ id: 5 }),
        ]);

        await expect(
            db.$setAuth({ id: 1, memberships: [{ id: 1, level: 6 }] }).document.findMany({ where: { kind: 'd' } }),
        ).resolves.toHaveLength(1);
        await expect(
            db.$setAuth({ id: 1, memberships: [{ id: 1, level: 4 }] }).document.findMany({ where: { kind: 'd' } }),
        ).resolves.toHaveLength(0);
    });

    it('takes a collection predicate item as an argument', async () => {
        const db = await createPolicyTestClient(
            `
            function isHigh(m: Membership): Boolean {
                m.level > 5
            }

            function ownedBy(m: Membership, user: User): Boolean {
                m.user == user
            }

            model User {
                id          Int          @id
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
                members Membership[]
                @@allow('create', true)
                @@allow('read', members?[m, isHigh(m) && ownedBy(m, auth())])
                @@allow('read', auth().memberships?[m, isHigh(m) && m.docId == this.id])
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.document.createMany({ data: [{ id: 1 }, { id: 2 }, { id: 3 }] });
        await raw.membership.createMany({
            data: [
                { id: 1, level: 9, userId: 1, docId: 1 },
                { id: 2, level: 1, userId: 1, docId: 2 },
                { id: 3, level: 9, userId: 2, docId: 2 },
            ],
        });

        await expect(db.$setAuth({ id: 1 }).document.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        // from the value of \`auth()\`
        await expect(
            db.$setAuth({ id: 3, memberships: [{ id: 9, level: 9, docId: 3 }] }).document.findMany(),
        ).resolves.toEqual([expect.objectContaining({ id: 3 })]);
    });

    it('passes a model parameter on to a function implemented in TypeScript', async () => {
        const db = await createPolicyTestClient(
            `
            function levelOf(m: Membership): Int

            function isHigh(m: Membership): Boolean {
                levelOf(m) > 5
            }

            model Membership {
                id     Int      @id
                level  Int
                doc    Document @relation(fields: [docId], references: [id])
                docId  Int
                @@allow('all', true)
            }

            model Document {
                id      Int          @id
                members Membership[]
                @@allow('create', true)
                @@allow('read', members?[m, isHigh(m)])
            }
            `,
            {
                functions: {
                    levelOf: (_eb: any, [m]: any[]) => m.field('level'),
                },
            } as any,
        );

        const raw = db.$unuseAll();
        await raw.document.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.membership.createMany({
            data: [
                { id: 1, level: 9, docId: 1 },
                { id: 2, level: 1, docId: 2 },
            ],
        });
        await expect(db.document.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('evaluates enum and scalar list parameters', async () => {
        const db = await createPolicyTestClient(
            `
            enum Role {
                ADMIN
                EDITOR
                VIEWER
            }

            function hasAnyRole(role: Role, roles: Role[]): Boolean {
                role in roles
            }

            model User {
                id   Int  @id
                role Role
                @@allow('all', true)
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', hasAnyRole(auth().role, [ADMIN, EDITOR]))
            }
            `,
        );

        await db.$unuseAll().post.create({ data: { id: 1 } });
        await expect(db.$setAuth({ id: 1, role: 'VIEWER' }).post.findMany()).resolves.toHaveLength(0);
        await expect(db.$setAuth({ id: 1, role: 'EDITOR' }).post.findMany()).resolves.toHaveLength(1);
    });

    it('evaluates custom type parameters', async () => {
        const db = await createPolicyTestClient(
            `
            type Address {
                city String
            }

            type Auth {
                id      Int
                address Address
                @@auth
            }

            function inCity(address: Address, city: String): Boolean {
                address.city == city
            }

            model Post {
                id   Int    @id
                city String
                @@allow('create', true)
                @@allow('read', inCity(auth().address, city))
            }
            `,
        );

        await db.$unuseAll().post.createMany({
            data: [
                { id: 1, city: 'Paris' },
                { id: 2, city: 'Rome' },
            ],
        });
        await expect(db.$setAuth({ id: 1, address: { city: 'Rome' } }).post.findMany()).resolves.toEqual([
            expect.objectContaining({ id: 2 }),
        ]);
    });

    it('works in create, post-update, and field-level policies', async () => {
        const db = await createPolicyTestClient(
            `
            function isOwner(user: User, post: Post): Boolean {
                post.ownerId == user.id
            }

            function sameTitle(prev: Post, curr: Post): Boolean {
                prev.title == curr.title
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('all', true)
            }

            model Post {
                id      Int    @id
                title   String
                secret  String @allow('read', isOwner(auth(), this))
                owner   User   @relation(fields: [ownerId], references: [id])
                ownerId Int
                @@allow('create', isOwner(auth(), this))
                @@allow('read,update', true)
                @@allow('post-update', sameTitle(before(), this))
            }
            `,
        );

        await db.$unuseAll().user.createMany({ data: [{ id: 1 }, { id: 2 }] });
        const asUser1 = db.$setAuth({ id: 1 });

        await expect(
            asUser1.post.create({ data: { id: 1, title: 't', secret: 's', ownerId: 2 } }),
        ).toBeRejectedByPolicy();
        await expect(
            asUser1.post.create({ data: { id: 1, title: 't', secret: 's', ownerId: 1 } }),
        ).resolves.toBeTruthy();

        await expect(asUser1.post.findUnique({ where: { id: 1 } })).resolves.toEqual(
            expect.objectContaining({ secret: 's' }),
        );
        await expect(db.$setAuth({ id: 2 }).post.findUnique({ where: { id: 1 } })).resolves.toEqual(
            expect.objectContaining({ secret: null }),
        );

        await expect(asUser1.post.update({ where: { id: 1 }, data: { title: 'u' } })).toBeRejectedByPolicy();
        await expect(asUser1.post.update({ where: { id: 1 }, data: { secret: 'x' } })).resolves.toBeTruthy();
    });

    it('calls functions implemented in TypeScript from a body', async () => {
        const db = await createPolicyTestClient(
            `
            function isShort(s: String, max: Int): Boolean

            function isValidTitle(title: String): Boolean {
                isShort(title, 5) && title != 'bad'
            }

            model Post {
                id    Int    @id
                title String
                @@allow('create', true)
                @@allow('read', isValidTitle(title))
            }
            `,
            {
                functions: {
                    isShort: (eb: any, [s, max]: any[]) => eb(eb.fn('length', [s]), '<=', max),
                },
            } as any,
        );

        await db.$unuseAll().post.createMany({
            data: [
                { id: 1, title: 'short' },
                { id: 2, title: 'much longer' },
                { id: 3, title: 'bad' },
            ],
        });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('treats a constant body as a constant rule', async () => {
        const db = await createPolicyTestClient(
            `
            function always(): Boolean {
                true
            }

            model Post {
                id Int @id
                @@allow('all', always())
            }
            `,
        );

        await expect(db.post.create({ data: { id: 1 } })).resolves.toBeTruthy();
        await expect(db.post.findMany()).resolves.toHaveLength(1);
    });

    it('compares model parameters given relations by their ids', async () => {
        const db = await createPolicyTestClient(
            `
            function isSame(a: User, b: User): Boolean {
                a == b
            }

            model User {
                id       Int    @id
                owned    Post[] @relation("owner")
                authored Post[] @relation("author")
                @@allow('all', true)
            }

            model Post {
                id       Int  @id
                owner    User @relation("owner", fields: [ownerId], references: [id])
                ownerId  Int
                author   User @relation("author", fields: [authorId], references: [id])
                authorId Int
                @@allow('create', true)
                @@allow('read', isSame(owner, author))
            }
            `,
        );

        const raw = db.$unuseAll();
        await raw.user.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.post.createMany({
            data: [
                { id: 1, ownerId: 1, authorId: 1 },
                { id: 2, ownerId: 2, authorId: 1 },
            ],
        });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('rejects comparing `this` with a model other than `auth()`', async () => {
        const db = await createPolicyTestClient(
            `
            function isSame(a: User, b: User): Boolean {
                a == b
            }

            model User {
                id        Int    @id
                manager   User?  @relation("manager", fields: [managerId], references: [id])
                managerId Int?
                reports   User[] @relation("manager")
                @@allow('create', true)
                @@allow('read', isSame(this, manager))
            }
            `,
        );

        await expect(db.user.findMany()).rejects.toThrow(/`this` can only be compared with `auth\(\)` or null/);
    });

    it('rejects an implementation for a function implemented in ZModel', async () => {
        await expect(
            createPolicyTestClient(
                `
                function always(): Boolean {
                    true
                }

                model Post {
                    id Int @id
                    @@allow('all', always())
                }
                `,
                {
                    functions: {
                        always: (eb: any) => eb.lit(false),
                    },
                } as any,
            ),
        ).rejects.toThrow(/is implemented in ZModel/);
    });

    it('accepts a name of a built-in ORM function in clients derived from another one', async () => {
        // "search" is implemented by the ORM, though not declared in the standard library
        const db = await createPolicyTestClient(
            `
            function search(n: Int): Boolean {
                n > 0
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', search(id))
            }
            `,
        );
        await db.$unuseAll().post.createMany({ data: [{ id: 0 }, { id: 1 }] });
        await expect(db.$setAuth({ id: 1 } as any).post.findMany()).resolves.toEqual([{ id: 1 }]);
    });

    it('reads nested custom type members and items of a custom type parameter', async () => {
        const db = await createPolicyTestClient(
            `
            type Address {
                city String
            }

            type Profile {
                home    Address
                offices Address[]
            }

            type Auth {
                id      Int
                profile Profile
                @@auth
            }

            function isIn(a: Address, c: String): Boolean {
                a.city == c
            }

            function livesIn(p: Profile, c: String): Boolean {
                p.home.city == c
            }

            function worksIn(p: Profile, c: String): Boolean {
                p.offices?[o, isIn(o, c)]
            }

            model Post {
                id   Int    @id
                city String
                @@allow('create', true)
                @@allow('read', livesIn(auth().profile, city) || worksIn(auth().profile, city))
            }
            `,
        );
        await db.$unuseAll().post.createMany({
            data: [
                { id: 1, city: 'Paris' },
                { id: 2, city: 'Rome' },
                { id: 3, city: 'Oslo' },
            ],
        });
        const user = {
            id: 1,
            profile: { home: { city: 'Paris' }, offices: [{ city: 'Oslo' }, { city: 'Lima' }] },
        };
        await expect(
            db
                .$setAuth(user)
                .post.findMany({ orderBy: { id: 'asc' } })
                .then((r: any[]) => r.map((p) => p.id)),
        ).resolves.toEqual([1, 3]);
    });

    it('rejects an implementation from a plugin for a function implemented in ZModel', async () => {
        const db = await createPolicyTestClient(
            `
            function always(): Boolean {
                true
            }

            model Post {
                id Int @id
                @@allow('all', always())
            }
            `,
        );
        expect(() => db.$use({ id: 'shadow', functions: { always: (eb: any) => eb.lit(false) } } as any)).toThrow(
            /Function "always" is implemented in ZModel and can't be given an implementation in plugin "shadow"/,
        );
    });

    it('passes an omitted optional argument to a model parameter as a row of nulls', async () => {
        const received: any[] = [];
        const db = await createPolicyTestClient(
            `
            function hasNoId(u: User): Boolean
            function mayHaveNoId(u: User?): Boolean

            function managerHasNoId(u: User?): Boolean {
                hasNoId(u.manager) && mayHaveNoId(u)
            }

            function maybeManagerHasNoId(u: User?): Boolean {
                managerHasNoId(u)
            }

            model User {
                id        Int    @id
                manager   User?  @relation("manager", fields: [managerId], references: [id])
                managerId Int?
                reports   User[] @relation("manager")
                @@allow('create', true)
                @@allow('read', maybeManagerHasNoId())
            }
            `,
            {
                functions: {
                    // the row's fields are null, and so are those of its relations
                    hasNoId: (eb: any, [u]: any[]) => {
                        received.push(u);
                        return eb(u.relation('manager').field('id'), 'is', null).and(eb(u.field('id'), 'is', null));
                    },
                    mayHaveNoId: (eb: any, [u]: any[]) => {
                        received.push(u);
                        return eb(u.field('id'), 'is', null);
                    },
                },
            } as any,
        );
        await db.$unuseAll().user.create({ data: { id: 1 } });
        await expect(db.user.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        expect(received.map((u) => u.model)).toEqual(['User', 'User']);
    });

    it('uses a row or a custom type value passed to a parameter of type Any whole', async () => {
        let forwarded: unknown;
        const db = await createPolicyTestClient(
            `
            type Meta {
                level Int
            }

            function isSet(v: Any): Boolean { v != null }
            function same(a: Any, b: Any): Boolean { a == b }
            function anything(v: Any): Boolean
            function forward(v: Any): Boolean { anything(v) }

            model Owner {
                id   Int   @id
                docs Doc[]
                @@allow('all', true)
                @@auth
            }

            model Doc {
                id      Int    @id
                meta    Meta?  @json
                owner   Owner? @relation(fields: [ownerId], references: [id])
                ownerId Int?
                @@allow('create', true)
                @@allow('read', isSet(owner) && isSet(meta) && forward(this))
                @@allow('update', same(owner, auth()))
                @@allow('delete', owner.docs?[d, isSet(d)])
            }
            `,
            {
                functions: {
                    anything: (eb: any, [v]: any[]) => {
                        forwarded = v?.model;
                        return eb(v.field('id'), '>', 1);
                    },
                },
            } as any,
        );

        const raw = db.$unuseAll();
        await raw.owner.create({ data: { id: 1 } });
        await raw.doc.create({ data: { id: 1, meta: { level: 1 }, ownerId: 1 } });
        await raw.doc.create({ data: { id: 2, meta: { level: 1 }, ownerId: 1 } });
        await raw.doc.create({ data: { id: 3, ownerId: 1 } });
        await raw.doc.create({ data: { id: 4, meta: { level: 1 } } });

        const authDb = db.$setAuth({ id: 1 });
        // with an owner and meta, and passed to TypeScript as a row
        await expect(authDb.doc.findMany()).resolves.toEqual([expect.objectContaining({ id: 2 })]);
        expect(forwarded).toBe('Doc');
        // owned by the user
        await expect(authDb.doc.updateMany({ data: { meta: { level: 2 } } })).resolves.toEqual({ count: 3 });
        // with an owner, whose documents are rows (MySQL can't read the table being deleted from in a
        // subquery: https://github.com/zenstackhq/zenstack/issues/2989)
        if (getTestDbProvider() !== 'mysql') {
            await expect(authDb.doc.deleteMany()).resolves.toEqual({ count: 3 });
        }
    });
});

// a two-level polymorphic hierarchy: Asset -> Video -> RatedVideo
const polymorphicSchema = `
function visible(asset: Asset): Boolean {
    asset.published && asset.owner.active
}

function inOrg(asset: Asset, name: String): Boolean {
    asset.owner.org.name == name
}

function hasApproved(comments: Comment[]): Boolean {
    comments?[c, c.approved]
}

// own, mid-level and base fields, and a sub model passed for a base model parameter
function isGood(video: RatedVideo): Boolean {
    video.rating > 3 && video.duration > 10 && visible(video)
}

function anyLong(videos: Video[]): Boolean {
    videos?[v, v.published && v.duration > 10]
}

// items of a base model, passed whole
function ownsVisible(user: User): Boolean {
    user.assets?[a, visible(a)]
}

function wasPublished(prev: Asset): Boolean {
    prev.published
}

function samePublished(prev: Asset, curr: Asset): Boolean {
    prev.published == curr.published
}

model Org {
    id    Int    @id
    name  String
    users User[]
    @@allow('all', true)
}

model User {
    id     Int     @id
    active Boolean
    org    Org     @relation(fields: [orgId], references: [id])
    orgId  Int
    assets Asset[]
    USER_POLICY
}

model Asset {
    id        Int       @id
    published Boolean
    owner     User      @relation(fields: [ownerId], references: [id])
    ownerId   Int
    comments  Comment[]
    type      String
    @@delegate(type)
    BASE_POLICY
}

model Video extends Asset {
    duration   Int
    subType    String
    playlist   Playlist? @relation(fields: [playlistId], references: [id])
    playlistId Int?
    @@delegate(subType)
    VIDEO_POLICY
}

model RatedVideo extends Video {
    rating Int
    SUB_POLICY
}

model Comment {
    id       Int     @id
    approved Boolean
    asset    Asset   @relation(fields: [assetId], references: [id])
    assetId  Int
    @@allow('all', true)
}

model Playlist {
    id     Int     @id
    videos Video[]
    PLAYLIST_POLICY
}
`;

function createPolymorphicClient(parts: {
    user?: string;
    base?: string;
    video?: string;
    sub?: string;
    playlist?: string;
}) {
    return createPolicyTestClient(
        polymorphicSchema
            .replace('USER_POLICY', parts.user ?? "@@allow('all', true)")
            .replace('BASE_POLICY', parts.base ?? '')
            .replace('VIDEO_POLICY', parts.video ?? '')
            .replace('SUB_POLICY', parts.sub ?? '')
            .replace('PLAYLIST_POLICY', parts.playlist ?? "@@allow('all', true)"),
    );
}

async function seedPolymorphicData(db: any) {
    const raw = db.$unuseAll();
    await raw.org.createMany({
        data: [
            { id: 1, name: 'acme' },
            { id: 2, name: 'other' },
        ],
    });
    await raw.user.createMany({
        data: [
            { id: 1, active: true, orgId: 1 },
            { id: 2, active: false, orgId: 1 },
            { id: 3, active: true, orgId: 2 },
        ],
    });
    await raw.playlist.createMany({ data: [{ id: 1 }, { id: 2 }] });
    // 1: visible, in acme, good, approved comment
    await raw.ratedVideo.create({
        data: { id: 1, published: true, ownerId: 1, duration: 20, rating: 5, playlistId: 1 },
    });
    // 2: not visible (inactive owner)
    await raw.ratedVideo.create({
        data: { id: 2, published: true, ownerId: 2, duration: 5, rating: 5, playlistId: 2 },
    });
    // 3: not visible (unpublished), approved comment
    await raw.ratedVideo.create({ data: { id: 3, published: false, ownerId: 1, duration: 20, rating: 5 } });
    // 4: visible but not in acme, not good, unapproved comment
    await raw.ratedVideo.create({
        data: { id: 4, published: true, ownerId: 3, duration: 5, rating: 1, playlistId: 2 },
    });
    await raw.comment.createMany({
        data: [
            { id: 1, approved: true, assetId: 1 },
            { id: 2, approved: false, assetId: 4 },
            { id: 3, approved: true, assetId: 3 },
        ],
    });
    return raw;
}

const idsOf = (rows: any[]) => rows.map((r) => r.id).sort();

describe('functions implemented in ZModel with polymorphic models', () => {
    it('evaluates a base model policy for the base and sub models', async () => {
        const db = await createPolymorphicClient({
            base: `@@allow('read', visible(this) && inOrg(this, 'acme'))`,
        });
        await seedPolymorphicData(db);

        await expect(db.asset.findMany().then(idsOf)).resolves.toEqual([1]);
        await expect(db.video.findMany().then(idsOf)).resolves.toEqual([1]);
        await expect(db.ratedVideo.findMany().then(idsOf)).resolves.toEqual([1]);
    });

    it('reads own, mid-level, and inherited fields and relations of a sub model', async () => {
        const db = await createPolymorphicClient({
            sub: `@@allow('read', isGood(this) && hasApproved(comments))`,
        });
        await seedPolymorphicData(db);

        // 3 is good and has an approved comment, but isn't visible
        await expect(db.ratedVideo.findMany().then(idsOf)).resolves.toEqual([1]);
    });

    it('iterates a list of sub model items', async () => {
        const db = await createPolymorphicClient({
            playlist: `@@allow('read', anyLong(videos))`,
        });
        await seedPolymorphicData(db);

        await expect(db.playlist.findMany().then(idsOf)).resolves.toEqual([1]);
    });

    it('takes items of a base model list whole', async () => {
        const db = await createPolymorphicClient({
            user: `@@allow('read', ownsVisible(this))`,
        });
        await seedPolymorphicData(db);

        // user 2 owns only an asset that isn't visible
        await expect(db.user.findMany().then(idsOf)).resolves.toEqual([1, 3]);
    });

    it('checks inherited fields and relations of a sub model being created', async () => {
        // the row of every level is checked against its own model's rules, which a sub model inherits,
        // so the sub model's condition is a deny rule
        const db = await createPolymorphicClient({
            base: `@@allow('read,create', true)`,
            video: `@@allow('create', true)`,
            sub: `@@deny('create', !visible(this))`,
        });
        await seedPolymorphicData(db);

        await expect(
            db.ratedVideo.create({ data: { id: 10, published: true, ownerId: 1, duration: 1, rating: 1 } }),
        ).resolves.toBeTruthy();
        await expect(
            db.ratedVideo.create({ data: { id: 11, published: false, ownerId: 1, duration: 1, rating: 1 } }),
        ).toBeRejectedByPolicy();
        await expect(
            db.ratedVideo.create({ data: { id: 12, published: true, ownerId: 2, duration: 1, rating: 1 } }),
        ).toBeRejectedByPolicy();
    });

    it('reads inherited fields of `before()` of an updated sub model', async () => {
        const db = await createPolymorphicClient({
            base: `@@allow('read', true)`,
            sub: `@@allow('update', true) @@allow('post-update', wasPublished(before()) && samePublished(before(), this))`,
        });
        await seedPolymorphicData(db);

        await expect(db.ratedVideo.update({ where: { id: 1 }, data: { rating: 2 } })).resolves.toBeTruthy();
        // 3 isn't published
        await expect(db.ratedVideo.update({ where: { id: 3 }, data: { rating: 2 } })).toBeRejectedByPolicy();
    });
});

// Calls of functions of ZenStack inside bodies: their arguments are read where they're written, as
// qualified columns, while the call itself is evaluated in the model in scope where it's written.
describe('functions of ZenStack called in functions implemented in ZModel', () => {
    it('checks a relation of the items of a collection predicate in a body', async () => {
        const db = await createPolicyTestClient(
            `
            function anyReadableAuthor(cs: Comment[]): Boolean {
                cs?[c, check(author)]
            }

            model User {
                id       Int       @id
                admin    Boolean
                comments Comment[]
                @@allow('create', true)
                @@allow('read', admin)
            }

            model Post {
                id       Int       @id
                comments Comment[]
                @@allow('create', true)
                @@allow('read', anyReadableAuthor(comments))
            }

            model Comment {
                id       Int  @id
                post     Post @relation(fields: [postId], references: [id])
                postId   Int
                author   User @relation(fields: [authorId], references: [id])
                authorId Int
                @@allow('all', true)
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.user.createMany({
            data: [
                { id: 1, admin: true },
                { id: 2, admin: false },
            ],
        });
        await raw.post.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.comment.createMany({
            data: [
                { id: 1, postId: 1, authorId: 1 },
                { id: 2, postId: 2, authorId: 2 },
            ],
        });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('evaluates `currentModel()` where it is written, also when passed as an argument', async () => {
        const db = await createPolicyTestClient(
            `
            function inPost(): Boolean {
                currentModel() == 'Post'
            }

            function itemsAreComments(cs: Comment[]): Boolean {
                cs?[currentModel() == 'Comment']
            }

            function argIsPost(m: String, cs: Comment[]): Boolean {
                cs?[m == 'Post']
            }

            function itemsArePosts(cs: Comment[]): Boolean {
                cs?[currentModel() == 'Post']
            }

            model Post {
                id       Int       @id
                comments Comment[]
                @@allow('create', true)
                @@allow('read', inPost() && itemsAreComments(comments) && argIsPost(currentModel(), comments))
                @@deny('read', itemsArePosts(comments))
            }

            model Comment {
                id     Int  @id
                post   Post @relation(fields: [postId], references: [id])
                postId Int
                @@allow('all', true)
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.post.create({ data: { id: 1, comments: { create: { id: 1 } } } });
        await raw.post.create({ data: { id: 2 } });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    // On MySQL, the tables Prisma creates have a collation other than the connection's, which `startsWith()`
    // can't mix (also when written in place).
    it.skipIf(getTestDbProvider() === 'mysql')(
        "reads a field passed through a body in a self-relation's predicate from the caller's row",
        async () => {
            const db = await createPolicyTestClient(
                `
            function prefixedWithFriendY(t: String, fs: User[]): Boolean {
                fs?[f, startsWith(t, 'x') && endsWith(f.name, 'y')]
            }

            model User {
                id       Int    @id
                name     String
                friends  User[] @relation("Friends")
                friendOf User[] @relation("Friends")
                @@allow('create,update', true)
                @@allow('read', prefixedWithFriendY(name, friends))
            }
            `,
                { usePrismaPush: true },
            );
            const raw = db.$unuseAll();
            await raw.user.create({ data: { id: 1, name: 'x1', friends: { create: { id: 3, name: 'zy' } } } });
            // the friend's name starts with "x", which an unqualified column would read
            await raw.user.create({ data: { id: 2, name: 'a', friends: { create: { id: 4, name: 'xy' } } } });
            await expect(db.user.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        },
    );

    it('reads fields passed through nested bodies from the caller, mixed with fields of the items', async () => {
        const db = await createPolicyTestClient(
            `
            function inner(t: String, cs: Comment[]): Boolean {
                cs?[c, contains(t, 'x') && contains(c.name, t)]
            }

            function outer(t: String, ps: Post[]): Boolean {
                ps?[p, inner(t, p.comments)]
            }

            model User {
                id    Int    @id
                name  String
                posts Post[]
                @@allow('create', true)
                @@allow('read', outer(name, posts))
            }

            model Post {
                id       Int       @id
                name     String
                author   User      @relation(fields: [authorId], references: [id])
                authorId Int
                comments Comment[]
                @@allow('all', true)
            }

            model Comment {
                id     Int    @id
                name   String
                post   Post   @relation(fields: [postId], references: [id])
                postId Int
                @@allow('all', true)
            }
            `,
        );
        const raw = db.$unuseAll();
        // comment name contains the user's name, which contains "x"
        await raw.user.create({
            data: {
                id: 1,
                name: 'x',
                posts: { create: { id: 1, name: 'a', comments: { create: { id: 1, name: 'axa' } } } },
            },
        });
        // the post and comment names contain "x", the user's doesn't
        await raw.user.create({
            data: {
                id: 2,
                name: 'a',
                posts: { create: { id: 2, name: 'x', comments: { create: { id: 2, name: 'x' } } } },
            },
        });
        await expect(db.user.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('reads a field passed through a body in a predicate over `auth()` values from the caller', async () => {
        const db = await createPolicyTestClient(
            `
            type Tag {
                name String
            }

            type Auth {
                id   Int
                tags Tag[]
                @@auth
            }

            function anyTagIn(t: String, tags: Tag[]): Boolean {
                tags?[g, contains(t, g.name)]
            }

            model Post {
                id    Int    @id
                title String
                @@allow('create', true)
                @@allow('read', anyTagIn(title, auth().tags))
            }
            `,
        );
        await db.$unuseAll().post.createMany({
            data: [
                { id: 1, title: 'hello world' },
                { id: 2, title: 'bye' },
            ],
        });
        await expect(db.$setAuth({ id: 1, tags: [{ name: 'world' }] }).post.findMany()).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
        ]);
        await expect(db.$setAuth({ id: 1, tags: [] }).post.findMany()).resolves.toEqual([]);
    });

    it('reads fields of the row being created passed to functions, directly and through a body', async () => {
        const db = await createPolicyTestClient(
            `
            function titled(t: String): Boolean {
                contains(t, 'x')
            }

            model Post {
                id    Int    @id
                title String
                @@allow('read', true)
                @@allow('create', titled(title) && startsWith(title, 'a'))
            }
            `,
        );
        await expect(db.post.create({ data: { id: 1, title: 'ax' } })).resolves.toMatchObject({ id: 1 });
        await expect(db.post.create({ data: { id: 2, title: 'xa' } })).toBeRejectedByPolicy();
        await expect(db.post.create({ data: { id: 3, title: 'ab' } })).toBeRejectedByPolicy();
    });

    it('reads inherited fields passed to functions, directly and through a body', async () => {
        const db = await createPolicyTestClient(
            `
            function titled(t: String): Boolean {
                contains(t, 'x')
            }

            model Asset {
                id    Int    @id
                title String
                type  String
                @@delegate(type)
                @@allow('all', true)
            }

            model Video extends Asset {
                duration Int
                @@deny('read', !titled(title))
                @@deny('create', !startsWith(title, 'a'))
            }
            `,
        );
        await expect(db.video.create({ data: { id: 1, title: 'ax', duration: 1 } })).resolves.toMatchObject({
            id: 1,
        });
        await expect(db.video.create({ data: { id: 2, title: 'bx', duration: 1 } })).toBeRejectedByPolicy();
        await db.$unuseAll().video.create({ data: { id: 3, title: 'ab', duration: 1 } });
        await expect(db.video.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it.skipIf(getTestDbProvider() !== 'postgresql')(
        'compares enum list fields passed through a body by member names, reading them from the caller',
        async () => {
            const db = await createPolicyTestClient(
                `
                enum Role {
                    ADMIN  @map('admin')
                    EDITOR @map('editor')
                }

                function anyCommentRoleIn(rs: Role[], cs: Comment[]): Boolean {
                    cs?[c, has(rs, c.role)]
                }

                model Post {
                    id       Int       @id
                    roles    Role[]
                    comments Comment[]
                    @@allow('create', true)
                    @@allow('read', anyCommentRoleIn(roles, comments))
                }

                model Comment {
                    id     Int    @id
                    role   Role
                    roles  Role[]
                    post   Post   @relation(fields: [postId], references: [id])
                    postId Int
                    @@allow('all', true)
                }
                `,
            );
            const raw = db.$unuseAll();
            await raw.post.create({
                data: { id: 1, roles: ['ADMIN'], comments: { create: { id: 1, role: 'ADMIN', roles: [] } } },
            });
            // the comment's own roles include its role, which an unqualified column would read
            await raw.post.create({
                data: { id: 2, roles: [], comments: { create: { id: 2, role: 'EDITOR', roles: ['EDITOR'] } } },
            });
            await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        },
    );
});

describe('collection predicates over `auth()` values in functions implemented in ZModel', () => {
    const authTypes = `
        type Membership {
            orgId   Int
            level   Int?
            blocked Boolean?
            tags    String[]
        }

        type Auth {
            id          Int
            memberships Membership[]
            ids         Int[]
            @@auth
        }
    `;

    it('evaluates them like when they are written in place of the call', async () => {
        const db = await createPolicyTestClient(
            `
            ${authTypes}

            function anyUnblocked(ms: Membership[]): Boolean {
                ms?[!blocked]
            }

            function noneAbove(ms: Membership[], min: Int): Boolean {
                ms^[m, m.level > min]
            }

            model InlineUnblocked {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[!blocked])
            }

            model BodyUnblocked {
                id Int @id
                @@allow('create', true)
                @@allow('read', anyUnblocked(auth().memberships))
            }

            model InlineNoneAbove {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships^[m, m.level > 1])
            }

            model BodyNoneAbove {
                id Int @id
                @@allow('create', true)
                @@allow('read', noneAbove(auth().memberships, 1))
            }
            `,
        );
        const models = ['inlineUnblocked', 'bodyUnblocked', 'inlineNoneAbove', 'bodyNoneAbove'] as const;
        const raw = db.$unuseAll() as any;
        for (const model of models) {
            await raw[model].create({ data: { id: 1 } });
        }

        const read = async (memberships: any[]) => {
            const client = db.$setAuth({ id: 1, memberships }) as any;
            return Promise.all(models.map(async (model) => (await client[model].findMany()).length));
        };

        // fields missing from `auth()` are evaluated in JavaScript: `!blocked` and `!(level > 1)` hold
        await expect(read([{ orgId: 1 }])).resolves.toEqual([1, 1, 1, 1]);
        await expect(read([{ orgId: 1, blocked: true, level: 2 }])).resolves.toEqual([0, 0, 0, 0]);
        await expect(read([{ orgId: 1, blocked: false, level: 1 }])).resolves.toEqual([1, 1, 1, 1]);
        await expect(read([])).resolves.toEqual([0, 0, 1, 1]);
    });

    it('treats being in a list missing from `auth()` as unknown, like 3.10 on PostgreSQL', async () => {
        const db = await createPolicyTestClient(
            `
            ${authTypes}

            function inIds(id: Int, ids: Int[]): Boolean {
                id in ids
            }

            model Pos {
                id    Int @id
                orgId Int
                @@allow('create', true)
                @@allow('read', orgId in auth().ids)
            }

            model Neg {
                id    Int @id
                orgId Int
                @@allow('create', true)
                @@allow('read', !(orgId in auth().ids))
            }

            model BodyPos {
                id    Int @id
                orgId Int
                @@allow('create', true)
                @@allow('read', inIds(orgId, auth().ids))
            }

            model BodyNeg {
                id    Int @id
                orgId Int
                @@allow('create', true)
                @@allow('read', !inIds(orgId, auth().ids))
            }
            `,
        );
        const models = ['pos', 'neg', 'bodyPos', 'bodyNeg'] as const;
        const raw = db.$unuseAll() as any;
        for (const model of models) {
            await raw[model].create({ data: { id: 1, orgId: 1 } });
        }
        const read = async (client: any) =>
            Promise.all(models.map(async (model) => ((await client[model].findMany()).length ? 'allow' : 'deny')));

        // missing: unknown either way (3.10 errored on SQLite and MySQL)
        await expect(read(db)).resolves.toEqual(['deny', 'deny', 'deny', 'deny']);
        await expect(read(db.$setAuth({ id: 1, memberships: [] }))).resolves.toEqual(['deny', 'deny', 'deny', 'deny']);
        await expect(read(db.$setAuth({ id: 1, memberships: [], ids: [1] }))).resolves.toEqual([
            'allow',
            'deny',
            'allow',
            'deny',
        ]);
        await expect(read(db.$setAuth({ id: 1, memberships: [], ids: [2] }))).resolves.toEqual([
            'deny',
            'allow',
            'deny',
            'allow',
        ]);
    });

    it('treats being in a list missing from an `auth()` value item as unknown, also when compared with a field', async () => {
        const db = await createPolicyTestClient(
            `
            ${authTypes}

            function anyTagged(t: String, ms: Membership[]): Boolean {
                ms?[m, t in m.tags]
            }

            function anyUntagged(t: String, ms: Membership[]): Boolean {
                ms?[m, !(t in m.tags)]
            }

            model Post {
                id    Int    @id
                title String
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, this.title in m.tags])
            }

            model Article {
                id    Int    @id
                title String
                @@allow('create', true)
                @@allow('read', anyTagged(title, auth().memberships))
            }

            model Note {
                id    Int    @id
                title String
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, !(this.title in m.tags)])
            }

            model Memo {
                id    Int    @id
                title String
                @@allow('create', true)
                @@allow('read', anyUntagged(title, auth().memberships))
            }
            `,
        );
        const models = ['post', 'article', 'note', 'memo'] as const;
        const raw = db.$unuseAll() as any;
        for (const model of models) {
            await raw[model].createMany({
                data: [
                    { id: 1, title: 'a' },
                    { id: 2, title: 'b' },
                ],
            });
        }
        const read = async (memberships: any[]) => {
            const client = db.$setAuth({ id: 1, memberships }) as any;
            return Promise.all(
                models.map(async (model) =>
                    (await client[model].findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.id),
                ),
            );
        };

        // the item missing `tags` matches neither way
        await expect(read([{ orgId: 1 }, { orgId: 2, tags: ['a'] }])).resolves.toEqual([[1], [1], [2], [2]]);
        await expect(read([{ orgId: 1 }])).resolves.toEqual([[], [], [], []]);
    });

    it('compares items with a row of an enclosing collection predicate over a relation passed to a body', async () => {
        const db = await createPolicyTestClient(
            `
            ${authTypes}

            function inMyOrg(p: Post): Boolean {
                auth().memberships?[m, m.orgId == p.orgId]
            }

            model User {
                id    Int    @id
                posts Post[]
                @@allow('create', true)
                @@allow('read', posts?[p, inMyOrg(p)])
            }

            model Post {
                id     Int  @id
                orgId  Int
                user   User @relation(fields: [userId], references: [id])
                userId Int
                @@allow('all', true)
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.user.create({ data: { id: 1, posts: { create: { id: 1, orgId: 1 } } } });
        await raw.user.create({ data: { id: 2, posts: { create: { id: 2, orgId: 2 } } } });
        await expect(db.$setAuth({ id: 1, memberships: [{ orgId: 1 }] }).user.findMany()).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
        ]);
    });

    it('evaluates a body predicate over a list passed from an item of an enclosing predicate', async () => {
        const db = await createPolicyTestClient(
            `
            function anyRoleNamed(rs: Role[], n: String): Boolean {
                rs?[r, r.name == n]
            }

            model User {
                id          Int          @id
                memberships Membership[]
                @@allow('all', true)
            }

            model Membership {
                id     Int    @id
                user   User   @relation(fields: [userId], references: [id])
                userId Int
                roles  Role[]
                @@allow('all', true)
            }

            model Role {
                id           Int        @id
                name         String
                membership   Membership @relation(fields: [membershipId], references: [id])
                membershipId Int
                @@allow('all', true)
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, m.roles?[r, r.name == 'admin']])
            }

            model Article {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, anyRoleNamed(m.roles, 'admin')])
            }

            model Note {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[anyRoleNamed(roles, 'admin')])
            }
            `,
        );
        const models = ['post', 'article', 'note'] as const;
        const raw = db.$unuseAll() as any;
        for (const model of models) {
            await raw[model].create({ data: { id: 1 } });
        }
        const read = async (name: string) => {
            const client = db.$setAuth({ id: 1, memberships: [{ id: 1, roles: [{ id: 1, name }] }] }) as any;
            return Promise.all(models.map(async (model) => (await client[model].findMany()).length));
        };
        await expect(read('admin')).resolves.toEqual([1, 1, 1]);
        await expect(read('editor')).resolves.toEqual([0, 0, 0]);
    });

    it("reads items of an enclosing predicate's binding by the binding's type", async () => {
        const db = await createPolicyTestClient(
            `
            function anyRoleNamed(rs: Role[], n: String): Boolean {
                rs?[r, r.name == n]
            }

            model User {
                id          Int          @id
                memberships Membership[]
                teams       Team[]
                @@allow('all', true)
            }

            model Membership {
                id     Int    @id
                user   User   @relation(fields: [userId], references: [id])
                userId Int
                roles  Role[]
                @@allow('all', true)
            }

            model Team {
                id     Int  @id
                user   User @relation(fields: [userId], references: [id])
                userId Int
                @@allow('all', true)
            }

            model Role {
                id           Int        @id
                name         String
                membership   Membership @relation(fields: [membershipId], references: [id])
                membershipId Int
                @@allow('all', true)
            }

            model Post {
                id   Int    @id
                name String
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, auth().teams?[t, m.roles?[r, r.name == this.name]]])
            }

            model Article {
                id   Int    @id
                name String
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, auth().teams?[t, anyRoleNamed(m.roles, this.name)]])
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.post.createMany({
            data: [
                { id: 1, name: 'admin' },
                { id: 2, name: 'editor' },
            ],
        });
        await raw.article.createMany({
            data: [
                { id: 1, name: 'admin' },
                { id: 2, name: 'editor' },
            ],
        });
        const client = db.$setAuth({
            id: 1,
            memberships: [{ id: 1, roles: [{ id: 1, name: 'admin' }] }],
            teams: [{ id: 1 }],
        });
        await expect(client.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        await expect(client.article.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('evaluates `currentModel()` in them as the model of the policy, also when passed as an argument', async () => {
        const db = await createPolicyTestClient(
            `
            ${authTypes}

            function anyIn(ms: Membership[], k: String): Boolean {
                ms?[m, currentModel() == k]
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, currentModel() == 'Post' && this.id > 0])
            }

            model Article {
                id Int @id
                @@allow('create', true)
                @@allow('read', anyIn(auth().memberships, currentModel()))
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.post.create({ data: { id: 1 } });
        await raw.article.create({ data: { id: 1 } });
        const client = db.$setAuth({ id: 1, memberships: [{ orgId: 1 }] });
        await expect(client.post.findMany()).resolves.toHaveLength(1);
        await expect(client.article.findMany()).resolves.toHaveLength(1);
    });

    it('evaluates `currentModel()` in a body called on their items as the model of the policy', async () => {
        const db = await createPolicyTestClient(
            `
            ${authTypes}

            function isPost(): Boolean {
                currentModel() == 'Post'
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, isPost()] && auth().memberships?[m, isPost() && this.id > 0])
            }
            `,
        );
        await db.$unuseAll().post.create({ data: { id: 1 } });
        await expect(db.$setAuth({ id: 1, memberships: [{ orgId: 1 }] }).post.findMany()).resolves.toHaveLength(1);
    });
});

describe('arguments of functions implemented in ZModel read in other ways', () => {
    it('rejects iterating a relation of `before()` through a parameter', async () => {
        const db = await createPolicyTestClient(
            `
            function anyComment(post: Post): Boolean {
                post.comments?[c, c.id > 0]
            }

            model Post {
                id        Int       @id
                published Boolean
                comments  Comment[]
                @@allow('create,read,update', true)
                @@allow('post-update', anyComment(before()))
            }

            model Comment {
                id     Int  @id
                post   Post @relation(fields: [postId], references: [id])
                postId Int
                @@allow('all', true)
            }
            `,
        );
        await db.$unuseAll().post.create({ data: { id: 1, published: true } });
        await expect(db.post.update({ where: { id: 1 }, data: { published: false } })).rejects.toThrow(
            /`before\(\)\.comments` is read, but only fields of the row itself/,
        );
    });

    it('passes computed fields to functions of ZenStack, directly and through a body', async () => {
        const db = await createPolicyTestClient(
            `
            function shouts(t: String): Boolean {
                contains(t, 'X')
            }

            model Post {
                id    Int    @id
                title String
                upper String @computed
                @@allow('create', true)
                @@allow('read', contains(upper, 'X') && shouts(upper))
            }
            `,
            {
                computedFields: { post: { upper: (eb: any) => eb.fn('upper', [eb.ref('title')]) } },
            } as any,
        );
        await db.$unuseAll().post.createMany({
            data: [
                { id: 1, title: 'x' },
                { id: 2, title: 'y' },
            ],
        });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });
});

describe('functions implemented in ZModel compared and given unusual arguments', () => {
    it('compares logical results as a whole, directly and through a body', async () => {
        const db = await createPolicyTestClient(
            `
            function either(a: Boolean, b: Boolean): Boolean {
                a || b
            }

            function both(a: Boolean, b: Boolean): Boolean {
                a && b
            }

            function not(a: Boolean): Boolean {
                !a
            }

            model Post {
                id Int     @id
                f1 Boolean
                f2 Boolean
                @@allow('create', true)
                @@allow('read', (f1 || f2) == false)
            }

            model Article {
                id Int     @id
                f1 Boolean
                f2 Boolean
                @@allow('create', true)
                @@allow('read', either(f1, f2) == false)
            }

            model Note {
                id Int     @id
                f1 Boolean
                f2 Boolean
                @@allow('create', true)
                @@allow('read', both(f1, f2) == true && not(f1) == false && (f1 == f2) == true)
            }

            function isSet(v: Any): Boolean {
                v != null
            }

            model Memo {
                id Int     @id
                f1 Boolean
                f2 Boolean
                @@allow('create', true)
                @@allow('read', either(f1, f2) in [false] && isSet(either(f1, f2)))
            }
            `,
        );
        const raw = db.$unuseAll() as any;
        for (const model of ['post', 'article', 'note', 'memo']) {
            await raw[model].createMany({
                data: [
                    { id: 1, f1: true, f2: true },
                    { id: 2, f1: false, f2: false },
                ],
            });
        }
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 2 })]);
        await expect(db.article.findMany()).resolves.toEqual([expect.objectContaining({ id: 2 })]);
        await expect(db.note.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
        await expect(db.memo.findMany()).resolves.toEqual([expect.objectContaining({ id: 2 })]);
    });

    it('takes parameters named like properties of objects', async () => {
        const db = await createPolicyTestClient(
            `
            function same(__proto__: Int, constructor: Int): Boolean {
                __proto__ == constructor
            }

            model Post {
                id     Int @id
                rating Int
                @@allow('create', true)
                @@allow('read', same(rating, 3))
            }
            `,
        );
        await db.$unuseAll().post.createMany({
            data: [
                { id: 1, rating: 3 },
                { id: 2, rating: 4 },
            ],
        });
        await expect(db.post.findMany()).resolves.toEqual([expect.objectContaining({ id: 1 })]);
    });

    it('treats an omitted list as having no items in a predicate over `auth()` values', async () => {
        const db = await createPolicyTestClient(
            `
            type Membership {
                orgId Int
            }

            type Auth {
                id          Int
                memberships Membership[]
                @@auth
            }

            function noneExcluded(ms: Membership[], excluded: Membership[]?): Boolean {
                ms?[excluded^[e, e.orgId == 1]]
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', noneExcluded(auth().memberships))
            }
            `,
        );
        await db.$unuseAll().post.create({ data: { id: 1 } });
        await expect(db.$setAuth({ id: 1, memberships: [{ orgId: 1 }] }).post.findMany()).resolves.toHaveLength(1);
    });

    it('iterates custom type lists of items of predicates over `auth()` values, directly and through a body', async () => {
        const db = await createPolicyTestClient(
            `
            type Role {
                name String
            }

            type Membership {
                orgId Int
                roles Role[]
            }

            type Auth {
                id          Int
                memberships Membership[]
                @@auth
            }

            function anyRoleNamed(rs: Role[], n: String): Boolean {
                rs?[r, r.name == n]
            }

            model Post {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, m.roles?[r, r.name == 'admin']])
            }

            model Article {
                id Int @id
                @@allow('create', true)
                @@allow('read', auth().memberships?[m, anyRoleNamed(m.roles, 'admin')])
            }
            `,
        );
        const raw = db.$unuseAll();
        await raw.post.create({ data: { id: 1 } });
        await raw.article.create({ data: { id: 1 } });
        const read = async (name: string) => {
            const client = db.$setAuth({ id: 1, memberships: [{ orgId: 1, roles: [{ name }] }] });
            return [(await client.post.findMany()).length, (await client.article.findMany()).length];
        };
        await expect(read('admin')).resolves.toEqual([1, 1]);
        await expect(read('editor')).resolves.toEqual([0, 0]);
    });
});

describe('functions implemented in ZModel called in predicates over `auth()` values', () => {
    it('evaluates them like the expressions written in place of the calls', async () => {
        // pairs of rules written in place and through functions; `$model` is the name of the rule's model
        const item = (rule: string) => `auth().memberships?[m, ${rule}]`;
        const rules: [string, string][] = [
            [item('m.a || m.b'), item('either(m.a, m.b)')],
            [item('!m.a'), item('not(m.a)')],
            [item('!(m.level > 1)'), item('notAbove(m.level, 1)')],
            [item("m.tags^[t, t.name == 'x']"), item("noTagNamed(m.tags, 'x')")],
            [
                item("currentModel('lower') == '$model' && currentOperation('upper') == 'READ'"),
                item("isModel('$model')"),
            ],
            // reading `this` compiles the predicate to SQL for each item
            [item("currentModel('lower') == '$model' && this.id > 0"), item("isModel('$model') && this.id > 0")],
            // `currentOperation()` passed on, evaluated where it's passed
            [
                item("!m.a && currentOperation('upper') == 'READ'"),
                "noAWhen(auth().memberships, currentOperation('upper'))",
            ],
            // an omitted argument is like a missing value of `auth()`
            ['auth().memberships?[m, !(m.level > auth().min)]', 'notAboveMin(auth().memberships)'],
            [item('!auth().flag'), item('isNot()')],
            // a function's result passed on, evaluated where it's passed
            [item('!m.a && always()'), 'noAAnd(auth().memberships, always())'],
        ];
        const model = (kind: string, i: number, rule: string) => {
            const name = `${kind}${i}`;
            return `
            model ${name} {
                id Int @id
                @@allow('create', true)
                @@allow('read', ${rule.replaceAll('$model', name.toLowerCase())})
            }`;
        };
        const db = await createPolicyTestClient(
            `
            type Tag {
                name String?
            }

            type Membership {
                a     Boolean?
                b     Boolean?
                level Int?
                tags  Tag[]
            }

            type Auth {
                id          Int
                min         Int?
                flag        Boolean?
                memberships Membership[]
                @@auth
            }

            function either(x: Boolean, y: Boolean): Boolean {
                x || y
            }

            function not(x: Boolean): Boolean {
                !x
            }

            function above(l: Int, min: Int): Boolean {
                l > min
            }

            function notAbove(l: Int, min: Int): Boolean {
                not(above(l, min))
            }

            function noTagNamed(ts: Tag[], n: String): Boolean {
                ts^[t, t.name == n]
            }

            function isModel(n: String): Boolean {
                currentModel('lower') == n && currentOperation('upper') == 'READ'
            }

            function noAWhen(ms: Membership[], op: String): Boolean {
                ms?[m, !m.a && op == 'READ']
            }

            function notAboveMin(ms: Membership[], min: Int?): Boolean {
                ms?[m, !(m.level > min)]
            }

            function isNot(x: Boolean?): Boolean {
                !x
            }

            function always(): Boolean {
                true
            }

            function noAAnd(ms: Membership[], flag: Boolean): Boolean {
                ms?[m, !m.a && flag]
            }
            ${rules.map(([inline, body], i) => model('Inline', i, inline) + model('Body', i, body)).join('\n')}
            `,
        );
        const raw = db.$unuseAll() as any;
        for (let i = 0; i < rules.length; i++) {
            await raw[`inline${i}`].create({ data: { id: 1 } });
            await raw[`body${i}`].create({ data: { id: 1 } });
        }

        const inputs = [
            [{ a: true }],
            [{ a: true, b: true }],
            [{ a: false }],
            [{ level: 1 }],
            [{ level: 2 }],
            [{ tags: [{ name: 'x' }] }],
            [{ tags: [{ name: 'y' }] }],
            [{ tags: [{}] }],
            [{}],
            [],
        ];
        for (let i = 0; i < rules.length; i++) {
            const results = new Set<boolean>();
            for (const memberships of inputs) {
                const client = db.$setAuth({ id: 1, memberships }) as any;
                const inline = (await client[`inline${i}`].findMany()).length > 0;
                const body = (await client[`body${i}`].findMany()).length > 0;
                expect(body, `${rules[i]![1]} with ${JSON.stringify(memberships)}`).toBe(inline);
                results.add(inline);
            }
            // each rule both allows and denies, so that the comparison tells something
            expect([...results].sort(), rules[i]![0]).toEqual([false, true]);
        }
    });
});
