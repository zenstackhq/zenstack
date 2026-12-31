import { definePlugin } from '@zenstackhq/orm';
import { createPolicyTestClient, getTestDbProvider } from '@zenstackhq/testtools';
import { OperationNodeTransformer } from 'kysely';
import { describe, expect, it } from 'vitest';

const supportsReturning = getTestDbProvider() !== 'mysql';

// creates a client that records the SQL it executes
async function createClient(schema: string, options: any = {}) {
    const queries: string[] = [];
    const db: any = await createPolicyTestClient(schema, {
        ...options,
        log: (event: any) => {
            if (event.level === 'query') {
                queries.push(event.query.sql);
            }
        },
    });
    return { db, queries };
}

const selects = (queries: string[]) => queries.filter((q) => /^\s*select/i.test(q));

describe('Policy create round trips', () => {
    describe('read back', () => {
        const ownColumnSchema = `
type Auth {
    id Int @id
    @@auth
}
model Foo {
    id Int @id @default(autoincrement())
    x Int?
    name String @default('foo')
    @@allow('create', true)
    @@allow('read', x == auth().id)
    @@deny('read', name == 'hidden')
}
`;

        it('checks own-column read policies without an extra query', async () => {
            const { db, queries } = await createClient(ownColumnSchema);
            const user = db.$setAuth({ id: 1 });
            queries.length = 0;
            const created = await user.foo.create({ data: { x: 1 } });
            expect(created).toEqual({ id: expect.any(Number), x: 1, name: 'foo' });
            if (supportsReturning) {
                expect(selects(queries)).toHaveLength(0);
            }
            await expect(user.foo.create({ data: { x: 1 }, select: { x: true } })).resolves.toEqual({ x: 1 });
            const omitted = await user.foo.create({ data: { x: 1 }, omit: { x: true } });
            expect(omitted).toEqual({ id: expect.any(Number), name: 'foo' });
        });

        it('keeps the created row but reports it when it is not readable', async () => {
            const { db } = await createClient(ownColumnSchema);
            const user = db.$setAuth({ id: 1 });
            const cannotReadBack = ['result is not allowed to be read back'];
            await expect(user.foo.create({ data: { x: 2 } })).toBeRejectedByPolicy(cannotReadBack);
            // policy evaluates to NULL
            await expect(user.foo.create({ data: {} })).toBeRejectedByPolicy(cannotReadBack);
            // deny rule
            await expect(user.foo.create({ data: { x: 1, name: 'hidden' } })).toBeRejectedByPolicy(cannotReadBack);
            // only id selected
            await expect(user.foo.create({ data: { x: 2 }, select: { id: true } })).toBeRejectedByPolicy(
                cannotReadBack,
            );
            await expect(db.$unuseAll().foo.count()).resolves.toBe(4);
        });

        it('keeps the unreadable created row when another plugin rebuilds the query', async () => {
            const { db } = await createClient(ownColumnSchema);
            // like the soft-delete plugin, passes on a transformed copy of the query
            const user = db.$setAuth({ id: 1 }).$use(
                definePlugin({
                    id: 'transformer',
                    onKyselyQuery: ({ query, proceed }: any) =>
                        proceed(new OperationNodeTransformer().transformNode(query)),
                } as any),
            );
            await expect(user.foo.create({ data: { x: 1 } })).resolves.toMatchObject({ x: 1 });
            await expect(user.foo.create({ data: { x: 2 } })).toBeRejectedByPolicy([
                'result is not allowed to be read back',
            ]);
            await expect(db.$unuseAll().foo.count()).resolves.toBe(2);
        });

        it('leaves rolling back to the caller inside an interactive transaction', async () => {
            const { db } = await createClient(ownColumnSchema);
            const user = db.$setAuth({ id: 1 });
            const cannotReadBack = ['result is not allowed to be read back'];
            // error handled by the caller: the transaction is still usable and commits
            await user.$transaction(async (tx: any) => {
                await expect(tx.foo.create({ data: { x: 2 } })).toBeRejectedByPolicy(cannotReadBack);
                await tx.foo.create({ data: { x: 1 } });
            });
            await expect(db.$unuseAll().foo.count()).resolves.toBe(2);
            // error not handled: everything is rolled back
            await expect(user.$transaction((tx: any) => tx.foo.create({ data: { x: 2 } }))).toBeRejectedByPolicy(
                cannotReadBack,
            );
            await expect(db.$unuseAll().foo.count()).resolves.toBe(2);
        });

        it.runIf(supportsReturning)('rolls back unreadable query builder inserts', async () => {
            const { db } = await createClient(ownColumnSchema);
            const user = db.$setAuth({ id: 1 });
            await expect(
                user.$qb.insertInto('Foo').values({ x: 2, name: 'a' }).returningAll().execute(),
            ).toBeRejectedByPolicy(['result is not allowed to be read back']);
            await expect(db.$unuseAll().foo.count()).resolves.toBe(0);

            const rows = await user.$qb
                .insertInto('Foo')
                .values({ x: 1, name: 'a' })
                .returning(['x', 'name as n'])
                .execute();
            expect(rows).toEqual([{ x: 1, n: 'a' }]);
        });

        it('works with mapped names', async () => {
            const { db } = await createClient(`
type Auth {
    id Int @id
    @@auth
}
model Foo {
    id Int @id @default(autoincrement()) @map('foo_id')
    ownerId Int @map('owner_id')
    @@allow('create', true)
    @@allow('read', ownerId == auth().id)
    @@map('foos')
}
`);
            const user = db.$setAuth({ id: 1 });
            await expect(user.foo.create({ data: { ownerId: 1 } })).resolves.toEqual({
                id: expect.any(Number),
                ownerId: 1,
            });
            await expect(user.foo.create({ data: { ownerId: 2 } })).toBeRejectedByPolicy([
                'result is not allowed to be read back',
            ]);
        });

        it('checks read policies involving relations against the created row', async () => {
            const { db } = await createClient(`
model User {
    id Int @id
    active Boolean
    posts Post[]
    @@allow('all', true)
}
model Post {
    id Int @id @default(autoincrement())
    authorId Int
    author User @relation(fields: [authorId], references: [id])
    comments Comment[]
    @@allow('create', true)
    @@allow('read', author.active || comments?[visible])
}
model Comment {
    id Int @id @default(autoincrement())
    visible Boolean
    postId Int
    post Post @relation(fields: [postId], references: [id])
    @@allow('all', true)
}
`);
            await db.user.create({ data: { id: 1, active: true } });
            await db.user.create({ data: { id: 2, active: false } });
            await expect(db.post.create({ data: { authorId: 1 } })).resolves.toMatchObject({ authorId: 1 });
            await expect(db.post.create({ data: { authorId: 2 } })).toBeRejectedByPolicy([
                'result is not allowed to be read back',
            ]);
            // readable only because of the nested create
            await expect(
                db.post.create({ data: { author: { connect: { id: 2 } }, comments: { create: { visible: true } } } }),
            ).resolves.toMatchObject({ authorId: 2 });
        });

        it('applies field-level read policies', async () => {
            const { db } = await createClient(`
model Foo {
    id Int @id @default(autoincrement())
    x Int
    secret String @allow('read', x > 0)
    @@allow('all', true)
}
`);
            await expect(db.foo.create({ data: { x: 0, secret: 's' } })).resolves.toMatchObject({ secret: null });
            await expect(db.foo.create({ data: { x: 1, secret: 's' } })).resolves.toMatchObject({ secret: 's' });
            if (supportsReturning) {
                const values = { x: 0, secret: 's' };
                await expect(db.$qb.insertInto('Foo').values(values).returningAll().execute()).resolves.toEqual([
                    { id: expect.any(Number), x: 0, secret: null },
                ]);
                await expect(
                    db.$qb.updateTable('Foo').set({ secret: 't' }).where('x', '=', 0).returning('secret').execute(),
                ).resolves.toEqual([{ secret: null }, { secret: null }]);
            }
        });

        it('works with after-mutation hooks', async () => {
            const { db } = await createClient(ownColumnSchema);
            const seen: any[] = [];
            const user = db.$setAuth({ id: 1 }).$use(
                definePlugin({
                    id: 'after-mutation',
                    onEntityMutation: {
                        $all: {
                            async afterEntityMutation({ loadAfterMutationEntities }: any) {
                                seen.push(...((await loadAfterMutationEntities()) ?? []));
                            },
                        },
                    },
                } as any),
            );
            const created = await user.foo.create({ data: { x: 1 } });
            expect(created).toEqual({ id: expect.any(Number), x: 1, name: 'foo' });
            expect(seen).toEqual([created]);
            await expect(user.foo.create({ data: { x: 2 } })).toBeRejectedByPolicy([
                'result is not allowed to be read back',
            ]);
            // the unreadable record is kept
            await expect(db.$unuseAll().foo.count()).resolves.toBe(2);
        });

        it.each([{ inTx: false }, { inTx: true }])(
            'keeps unreadable records created by after-mutation hooks (inTx: $inTx)',
            async ({ inTx }) => {
                const { db } = await createClient(`
model Foo {
    id Int @id @default(autoincrement())
    x Int
    @@allow('all', true)
}
model AuditLog {
    id Int @id @default(autoincrement())
    action String
    @@allow('create', true)
}
`);
                const errors: any[] = [];
                const audited = db.$use(
                    definePlugin({
                        id: 'audit',
                        onEntityMutation: {
                            Foo: {
                                runAfterMutationWithinTransaction: inTx,
                                async afterEntityMutation({ action, client }: any) {
                                    // also with the hook's plugin removed from the client
                                    for (const c of [client, client.$unuse('audit')]) {
                                        await c.auditLog.create({ data: { action } }).catch((e: any) => errors.push(e));
                                    }
                                },
                            },
                        },
                    } as any),
                );
                await audited.foo.create({ data: { x: 1 } });
                expect(errors).toHaveLength(2);
                for (const error of errors) {
                    await expect(Promise.reject(error)).toBeRejectedByPolicy(['result is not allowed to be read back']);
                }
                await expect(db.$unuseAll().auditLog.count()).resolves.toBe(2);
            },
        );

        it.each(['beforeEntityMutation', 'afterEntityMutation'])(
            'rolls back when a transactional %s hook fails to read back its own record',
            async (hook) => {
                const { db } = await createClient(ownColumnSchema);
                const user = db.$setAuth({ id: 1 }).$use(
                    definePlugin({
                        id: 'nested-create',
                        onEntityMutation: {
                            Foo: {
                                runAfterMutationWithinTransaction: true,
                                [hook]: ({ client }: any) => client.foo.create({ data: { id: 100, x: 2 } }),
                            },
                        },
                    } as any),
                );
                await expect(user.foo.create({ data: { id: 1, x: 1 } })).toBeRejectedByPolicy([
                    'result is not allowed to be read back',
                ]);
                await expect(db.$unuseAll().foo.count()).resolves.toBe(0);
            },
        );

        it('accepts readable records when the driver returns bigints', async () => {
            const { db } = await createClient(ownColumnSchema);
            const user = db.$setAuth({ id: 1 }).$use(
                definePlugin({
                    id: 'bigint-results',
                    // like better-sqlite3 with `defaultSafeIntegers` on
                    onKyselyQuery: async ({ query, proceed }: any) => {
                        const result = await proceed(query);
                        for (const row of result.rows) {
                            if (typeof row.$readable === 'number') {
                                row.$readable = BigInt(row.$readable);
                            }
                        }
                        return result;
                    },
                } as any),
            );
            // the policy plugin has to be the outermost one to see the converted rows
            const policy = user.$options.plugins.find((p: any) => p.id === 'policy');
            const reordered = user.$unuse('policy').$use(policy);
            await expect(reordered.foo.create({ data: { x: 1 } })).resolves.toMatchObject({ x: 1 });
            await expect(reordered.foo.create({ data: { x: 2 } })).toBeRejectedByPolicy([
                'result is not allowed to be read back',
            ]);
        });

        it.runIf(supportsReturning)('returns query builder rows whose id is hidden by a field policy', async () => {
            const { db } = await createClient(`
model Foo {
    id Int @id @default(autoincrement()) @allow('read', x > 5)
    x Int
    @@allow('create,update', true)
    @@allow('read', x > 0)
}
`);
            await expect(db.$qb.insertInto('Foo').values({ x: 1 }).returning('x').execute()).resolves.toEqual([
                { x: 1 },
            ]);
            await expect(db.$qb.updateTable('Foo').set({ x: 2 }).returningAll().execute()).resolves.toEqual([
                { id: null, x: 2 },
            ]);
            // model-level policies still apply
            await expect(db.$qb.insertInto('Foo').values({ x: 0 }).returning('x').execute()).toBeRejectedByPolicy([
                'result is not allowed to be read back',
            ]);
        });
    });

    describe('many-to-many links', () => {
        const schema = `
model Post {
    id Int @id
    tags Tag[]
    @@allow('all', true)
}
model Tag {
    id Int @id
    locked Boolean @default(false)
    posts Post[]
    @@allow('create,read', true)
    @@allow('update', !locked)
}
`;

        it('checks all links with one query', async () => {
            const { db, queries } = await createClient(schema, { usePrismaPush: true });
            for (const id of [1, 2, 3, 4]) {
                await db.tag.create({ data: { id } });
            }
            const connect = async (id: number, tagIds: number[]) => {
                queries.length = 0;
                await db.post.create({ data: { id, tags: { connect: tagIds.map((id) => ({ id })) } } });
                return queries.length;
            };
            const one = await connect(1, [1]);
            const four = await connect(2, [1, 2, 3, 4]);
            expect(four).toBe(one);
            const post = await db.post.findUnique({ where: { id: 2 }, include: { tags: true } });
            expect(post.tags).toHaveLength(4);
        });

        it('rejects all links if any participant is not updatable', async () => {
            const { db } = await createClient(schema, { usePrismaPush: true });
            await db.tag.create({ data: { id: 1 } });
            await db.tag.create({ data: { id: 2, locked: true } });
            await db.tag.create({ data: { id: 3 } });
            for (const ids of [[2], [1, 2, 3], [2, 1], [1, 3, 2]]) {
                await expect(
                    db.post.create({ data: { id: 1, tags: { connect: ids.map((id) => ({ id })) } } }),
                ).toBeRejectedByPolicy(['many-to-many relation participant model "Tag" not updatable']);
                await expect(db.post.count()).resolves.toBe(0);
            }
            await expect(
                db.post.create({ data: { id: 1, tags: { connect: [{ id: 1 }, { id: 3 }] } } }),
            ).toResolveTruthy();
        });

        it('accepts equal ids given in different forms', async () => {
            const { db } = await createClient(schema, { usePrismaPush: true });
            await db.post.create({ data: { id: 1 } });
            await db.tag.create({ data: { id: 1 } });
            await db.tag.create({ data: { id: 2 } });
            await db.tag.create({ data: { id: 3, locked: true } });
            const link = (values: any[]) => db.$qb.insertInto('_PostToTag').values(values).execute();
            await expect(
                link([
                    { A: 1, B: 1 },
                    { A: '1', B: 3 },
                ]),
            ).toBeRejectedByPolicy(['many-to-many relation participant model "Tag" not updatable']);
            await link([
                { A: 1, B: 1 },
                { A: '1', B: 2 },
            ]);
            const post = await db.post.findUnique({ where: { id: 1 }, include: { tags: true } });
            expect(post.tags).toHaveLength(2);
        });
    });
});
