import type { ClientContract } from '@zenstackhq/orm';
import { createPolicyTestClient, createTestClient } from '@zenstackhq/testtools';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { schema } from '../schemas/basic';

async function collect<T>(iterable: AsyncIterable<T>) {
    const result: T[] = [];
    for await (const item of iterable) {
        result.push(item);
    }
    return result;
}

const streamSchema = `
model User {
    id      Int     @id
    email   String  @unique @map('user_email')
    active  Boolean @default(true)
    meta    Json?
    joined  DateTime @default(now())
    posts   Post[]
    @@map('users')
}

model Post {
    id       Int    @id
    title    String
    author   User   @relation(fields: [authorId], references: [id])
    authorId Int    @map('author_id')
    @@map('posts')
}
`;

describe('Client stream tests', () => {
    let db: any;

    beforeEach(async () => {
        db = await createTestClient(streamSchema);
        for (let i = 1; i <= 10; i++) {
            await db.user.create({
                data: {
                    id: i,
                    email: `u${i}@test.com`,
                    active: i % 2 === 0,
                    meta: { index: i },
                    posts: { create: [{ id: i * 10, title: `Post${i}` }] },
                },
            });
        }
    });

    afterEach(async () => {
        await db?.$disconnect();
    });

    it('streams the same rows as findMany', async () => {
        const args = { where: { active: true }, orderBy: { id: 'asc' } };
        const streamed = await collect(db.user.stream(args));
        expect(streamed).toHaveLength(5);
        expect(streamed).toEqual(await db.user.findMany(args));
    });

    it('streams all rows with no args', async () => {
        const streamed = await collect(db.user.stream());
        expect(streamed).toHaveLength(10);
    });

    it('processes results like findMany', async () => {
        const [user]: any[] = await collect(db.user.stream({ where: { id: 2 } }));
        expect(user).toEqual(
            expect.objectContaining({ id: 2, email: 'u2@test.com', active: true, meta: { index: 2 } }),
        );
        expect(user.joined).toBeInstanceOf(Date);
    });

    it('supports select, omit, include and _count', async () => {
        await expect(collect(db.user.stream({ where: { id: 1 }, select: { email: true } }))).resolves.toEqual([
            { email: 'u1@test.com' },
        ]);

        const [omitted] = await collect(db.user.stream({ where: { id: 1 }, omit: { meta: true } }));
        expect(omitted).not.toHaveProperty('meta');
        expect(omitted).toHaveProperty('email');

        await expect(
            collect(
                db.user.stream({
                    where: { id: { in: [1, 2] } },
                    orderBy: { id: 'asc' },
                    include: { posts: { select: { title: true } }, _count: { select: { posts: true } } },
                }),
            ),
        ).resolves.toEqual([
            expect.objectContaining({ id: 1, posts: [{ title: 'Post1' }], _count: { posts: 1 } }),
            expect.objectContaining({ id: 2, posts: [{ title: 'Post2' }], _count: { posts: 1 } }),
        ]);
    });

    it('supports pagination and distinct', async () => {
        const streamed = await collect(db.user.stream({ orderBy: { id: 'desc' }, skip: 2, take: 3 }));
        expect(streamed.map((u: any) => u.id)).toEqual([8, 7, 6]);

        const cursorPaged = await collect(db.user.stream({ cursor: { id: 5 }, orderBy: { id: 'asc' }, take: 2 }));
        expect(cursorPaged.map((u: any) => u.id)).toEqual([5, 6]);

        if (db.$schema.provider.type === 'postgresql') {
            const distinct = await collect(db.user.stream({ distinct: ['active'], select: { active: true } }));
            expect(distinct).toHaveLength(2);
        }
    });

    it('streams rows lazily and releases the connection when stopped early', async () => {
        const seen: number[] = [];
        for await (const user of db.user.stream({ orderBy: { id: 'asc' } }, { chunkSize: 2 })) {
            seen.push(user.id);
            if (seen.length === 3) {
                break;
            }
        }
        expect(seen).toEqual([1, 2, 3]);

        // the connection must have been released for further queries to run
        await expect(db.user.count()).resolves.toBe(10);
    });

    it('releases the connection when the consumer throws', async () => {
        await expect(
            (async () => {
                for await (const _ of db.user.stream()) {
                    throw new Error('consumer failure');
                }
            })(),
        ).rejects.toThrow('consumer failure');

        await expect(db.user.count()).resolves.toBe(10);
    });

    it('does not send a query until iterated', async () => {
        const stream = db.user.stream({ where: { id: 1 } });
        await db.user.update({ where: { id: 1 }, data: { email: 'changed@test.com' } });
        await expect(collect(stream)).resolves.toEqual([expect.objectContaining({ email: 'changed@test.com' })]);
    });

    it('rejects invalid args', async () => {
        await expect(collect(db.user.stream({ where: { notAField: 1 } }))).rejects.toThrow();
        await expect(collect(db.user.stream({ take: -1 }))).rejects.toThrow(/negative "take"/i);
        expect(() => db.user.stream({}, { chunkSize: 0 })).toThrow(/chunkSize/);
        expect(() => db.user.stream({}, { chunkSize: 1.5 })).toThrow(/chunkSize/);
    });

    it('works inside an interactive transaction', async () => {
        await db.$transaction(async (tx: any) => {
            await tx.user.create({ data: { id: 100, email: 'u100@test.com' } });
            const streamed = await collect(tx.user.stream({ where: { id: { gte: 10 } }, orderBy: { id: 'asc' } }));
            expect(streamed.map((u: any) => u.id)).toEqual([10, 100]);
        });
    });

    it('applies ext result fields', async () => {
        const extDb = db.$use({
            id: 'ext',
            result: {
                user: {
                    domain: {
                        needs: { email: true },
                        compute: (user: any) => user.email.split('@')[1],
                    },
                },
            },
        });

        const streamed = await collect(extDb.user.stream({ where: { id: 1 }, select: { id: true, domain: true } }));
        expect(streamed).toEqual([{ id: 1, domain: 'test.com' }]);
    });

    it('runs onKyselyQuery hooks for the streamed query', async () => {
        const seen: string[] = [];
        const extDb = db.$use({
            id: 'hook',
            onKyselyQuery: ({ query, proceed }: any) => {
                seen.push(query.kind);
                return proceed(query);
            },
        });
        await expect(collect(extDb.user.stream())).resolves.toHaveLength(10);
        expect(seen).toEqual(['SelectQueryNode']);
    });

    it('yields the rows of an onKyselyQuery hook that does not proceed', async () => {
        const extDb = db.$use({
            id: 'hook',
            onKyselyQuery: async () => ({ rows: [{ id: 999, email: 'fake@test.com' }] }),
        });
        await expect(collect(extDb.$qb.selectFrom('User').select(['id', 'email']).stream())).resolves.toEqual([
            { id: 999, email: 'fake@test.com' },
        ]);
    });

    it('rejects onKyselyQuery hooks that proceed more than once', async () => {
        const extDb = db.$use({
            id: 'hook',
            onKyselyQuery: async ({ query, proceed }: any) => {
                await proceed(query);
                return proceed(query);
            },
        });
        await expect(collect(extDb.user.stream())).rejects.toThrow(/more than one query/);
        await expect(db.user.count()).resolves.toBe(10);
    });

    it('streams kysely query builder results through the ZenStack executor', async () => {
        // uses the mapped table and column names
        const rows = await collect(
            db.$qb.selectFrom('User').select(['id', 'email']).where('id', '<=', 3).orderBy('id').stream(),
        );
        expect(rows).toEqual([
            { id: 1, email: 'u1@test.com' },
            { id: 2, email: 'u2@test.com' },
            { id: 3, email: 'u3@test.com' },
        ]);
    });
});

describe('Client stream abort tests', () => {
    let db: any;

    beforeEach(async () => {
        db = await createTestClient(streamSchema);
        for (let i = 1; i <= 5; i++) {
            await db.user.create({ data: { id: i, email: `u${i}@test.com` } });
        }
    });

    afterEach(async () => {
        await db?.$disconnect();
    });

    // asserts that the promise rejects with the given reason well before `blockedMs`
    async function expectPromptAbort(promise: Promise<unknown>, reason: unknown, blockedMs: number) {
        const start = Date.now();
        await expect(promise).rejects.toBe(reason);
        expect(Date.now() - start).toBeLessThan(blockedMs / 2);
    }

    it('rejects right away with an already aborted signal', async () => {
        const controller = new AbortController();
        const reason = new Error('aborted');
        controller.abort(reason);
        await expect(collect(db.user.stream({}, { signal: controller.signal }))).rejects.toBe(reason);
        await expect(db.user.count()).resolves.toBe(5);
    });

    it('rejects when aborted between chunks', async () => {
        const controller = new AbortController();
        const reason = new Error('aborted');
        const seen: number[] = [];
        await expect(
            (async () => {
                for await (const user of db.user.stream({ orderBy: { id: 'asc' } }, { signal: controller.signal })) {
                    seen.push(user.id);
                    controller.abort(reason);
                }
            })(),
        ).rejects.toBe(reason);
        expect(seen).toEqual([1]);
        await expect(db.user.count()).resolves.toBe(5);
    });

    it('rejects right away when aborted during onKyselyQuery hooks', async () => {
        const extDb = db.$use({
            id: 'slow',
            onKyselyQuery: async ({ query, proceed }: any) => {
                await new Promise((resolve) => setTimeout(resolve, 1000));
                return proceed(query);
            },
        });
        const controller = new AbortController();
        const reason = new Error('aborted');
        setTimeout(() => controller.abort(reason), 50);
        await expectPromptAbort(collect(extDb.user.stream({}, { signal: controller.signal })), reason, 1000);

        // the connection is released once the hook has finished
        await expect(db.user.count()).resolves.toBe(5);
    });

    it('rejects right away when aborted while waiting for a connection', async () => {
        if (db.$schema.provider.type !== 'sqlite') {
            // only sqlite has a single connection that blocks the second stream
            return;
        }

        const first = db.user.stream({ orderBy: { id: 'asc' } });
        await first.next();

        const controller = new AbortController();
        const reason = new Error('aborted');
        setTimeout(() => controller.abort(reason), 50);
        const second = collect(db.user.stream({}, { signal: controller.signal }));
        await expectPromptAbort(second, reason, 1000);

        await first.return();
        // the connection acquired in the background for the aborted stream is released too
        await expect(db.user.count()).resolves.toBe(5);
    });

    it('rejects right away when aborted while the database is producing a chunk', async () => {
        if (db.$schema.provider.type !== 'postgresql') {
            // sqlite streams synchronously; mysql isn't covered here
            return;
        }

        const controller = new AbortController();
        const reason = new Error('aborted');
        setTimeout(() => controller.abort(reason), 50);
        const stream = db.$qb.selectNoFrom(sql`pg_sleep(2)`.as('slept')).stream({ signal: controller.signal });
        await expectPromptAbort(collect(stream), reason, 2000);

        await expect(db.user.count()).resolves.toBe(5);
    });
});

describe('Client stream policy tests', () => {
    it('enforces read policies', async () => {
        const db = await createPolicyTestClient(
            `
model User {
    id Int @id
    posts Post[]
    @@allow('all', true)
}

model Post {
    id Int @id
    published Boolean
    author User @relation(fields: [authorId], references: [id])
    authorId Int
    @@allow('create', true)
    @@allow('read', published || auth().id == authorId)
}
`,
        );

        const rawDb = db.$unuseAll();
        await rawDb.user.create({ data: { id: 1 } });
        await rawDb.user.create({ data: { id: 2 } });
        await rawDb.post.createMany({
            data: [
                { id: 1, published: true, authorId: 1 },
                { id: 2, published: false, authorId: 1 },
                { id: 3, published: false, authorId: 2 },
            ],
        });

        await expect(collect(db.post.stream({ orderBy: { id: 'asc' } }))).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
        ]);
        await expect(collect(db.$setAuth({ id: 1 }).post.stream({ orderBy: { id: 'asc' } }))).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
            expect.objectContaining({ id: 2 }),
        ]);

        // nested relations are filtered too
        await expect(
            collect(db.user.stream({ where: { id: 1 }, include: { posts: { orderBy: { id: 'asc' } } } })),
        ).resolves.toEqual([expect.objectContaining({ posts: [expect.objectContaining({ id: 1 })] })]);

        // so are kysely query builder streams
        await expect(collect(db.$qb.selectFrom('Post').selectAll().stream())).resolves.toEqual([
            expect.objectContaining({ id: 1 }),
        ]);
    });
});

describe('Client stream typing tests', () => {
    let client: ClientContract<typeof schema>;

    beforeEach(async () => {
        client = await createTestClient(schema);
    });

    afterEach(async () => {
        await client?.$disconnect();
    });

    it('infers result types from args', async () => {
        await client.user.create({ data: { email: 'u1@test.com', posts: { create: { title: 'Post1' } } } });

        for await (const user of client.user.stream({ select: { email: true, posts: { select: { title: true } } } })) {
            expectTypeOf(user).toEqualTypeOf<{ email: string; posts: { title: string }[] }>();
            expect(user).toEqual({ email: 'u1@test.com', posts: [{ title: 'Post1' }] });
        }

        for await (const user of client.user.stream()) {
            expectTypeOf(user.email).toEqualTypeOf<string>();
            // @ts-expect-error relations are not included by default
            user.posts;
        }
    });
});

describe('Client stream slicing tests', () => {
    // clients are created one after another, as they share the same test database
    it('follows findMany in slicing', async () => {
        const includedOptions = {
            slicing: { models: { user: { includedOperations: ['findMany'] as const } } },
            dialect: {} as any,
        } as const;
        const included = await createTestClient<typeof schema, typeof includedOptions>(schema, includedOptions);
        expect(included.user.stream).toBeDefined();
        expectTypeOf<'stream' extends keyof typeof included.user ? true : false>().toEqualTypeOf<true>();
        expectTypeOf<'findFirst' extends keyof typeof included.user ? true : false>().toEqualTypeOf<false>();
        expect((included.user as any).findFirst).toBeUndefined();
        await included.$disconnect();

        const excludedOptions = {
            slicing: { models: { user: { excludedOperations: ['findMany'] as const } } },
            dialect: {} as any,
        } as const;
        const excluded = await createTestClient<typeof schema, typeof excludedOptions>(schema, excludedOptions);
        expect((excluded.user as any).stream).toBeUndefined();
        expectTypeOf<'stream' extends keyof typeof excluded.user ? true : false>().toEqualTypeOf<false>();
        expectTypeOf<'findFirst' extends keyof typeof excluded.user ? true : false>().toEqualTypeOf<true>();
        await excluded.$disconnect();

        const noneOptions = {
            slicing: { models: { user: { includedOperations: [] as const } } },
            dialect: {} as any,
        } as const;
        const none = await createTestClient<typeof schema, typeof noneOptions>(schema, noneOptions);
        expect((none.user as any).stream).toBeUndefined();
        expectTypeOf<'stream' extends keyof typeof none.user ? true : false>().toEqualTypeOf<false>();
        await none.$disconnect();
    });
});
