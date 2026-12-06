import { type ClientContract } from '@zenstackhq/orm';
import { createTestClient } from '@zenstackhq/testtools';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../schemas/basic';

// A query awaited by an `onKyselyQuery` hook runs while the hooked query holds its connection, so it
// must run on that connection rather than wait for it.

// fail fast instead of hanging the test run if the nested query deadlocks
async function noDeadlock<T>(promise: Promise<T>, ms = 15000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('deadlocked')), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

describe('onKyselyQuery hook making nested queries', () => {
    let _client: ClientContract<typeof schema>;

    beforeEach(async () => {
        _client = await createTestClient(schema);
    });

    afterEach(async () => {
        await _client.$disconnect();
    });

    // counts users through the hook's client (without the plugin, so it doesn't recurse) before every
    // query of the hooked client
    function countingPlugin(counts: number[]) {
        return {
            id: 'nested-count',
            async onKyselyQuery({ client, query, proceed }: any) {
                counts.push(await client.$unuseAll().user.count());
                return proceed(query);
            },
        };
    }

    it('works outside a transaction', async () => {
        await _client.user.create({ data: { email: 'u1@test.com' } });
        const counts: number[] = [];
        await expect(noDeadlock(_client.$use(countingPlugin(counts)).user.count())).resolves.toBe(1);
        expect(counts).toEqual([1]);
    });

    it('works when the hooked query creates its own transaction', async () => {
        const counts: number[] = [];
        // a mutation is wrapped in a transaction when the client has kysely hooks
        await expect(
            noDeadlock(_client.$use(countingPlugin(counts)).user.create({ data: { email: 'u1@test.com' } })),
        ).resolves.toMatchObject({ email: 'u1@test.com' });
        // the hook runs for every query of the create, and dialects without RETURNING read the row back
        expect(counts[0]).toBe(0);
    });

    it('runs inside the transaction when the plugin is installed on a transaction client', async () => {
        const counts: number[] = [];
        const result = await noDeadlock(
            _client.$transaction(async (tx) => {
                await tx.user.create({ data: { email: 'u1@test.com' } });
                return (tx as any).$use(countingPlugin(counts)).user.count();
            }),
        );
        expect(result).toBe(1);
        // sees the uncommitted user, so it ran inside the transaction
        expect(counts).toEqual([1]);
    });

    it('runs inside the transaction when the plugin is installed before the transaction', async () => {
        const counts: number[] = [];
        const client = _client.$use(countingPlugin(counts));
        const result = await noDeadlock(
            client.$transaction(async (tx) => {
                await tx.$unuseAll().user.create({ data: { email: 'u1@test.com' } });
                return tx.user.count();
            }),
        );
        expect(result).toBe(1);
        expect(counts).toEqual([1]);
    });

    it('works with the hook client used directly', async () => {
        let nested = 0;
        let inHook = false;
        const plugin = {
            id: 'nested-direct',
            async onKyselyQuery({ client, query, proceed }: any) {
                if (!inHook) {
                    inHook = true;
                    try {
                        nested = await client.user.count();
                    } finally {
                        inHook = false;
                    }
                }
                return proceed(query);
            },
        };
        const result = await noDeadlock(
            _client.$transaction(async (tx) => {
                await tx.user.create({ data: { email: 'u1@test.com' } });
                return (tx as any).$use(plugin).user.count();
            }),
        );
        expect(result).toBe(1);
        expect(nested).toBe(1);
    });

    it('rolls back writes made in the hook with the transaction', async () => {
        let written = false;
        const plugin = {
            id: 'nested-write',
            async onKyselyQuery({ client, query, proceed }: any) {
                if (!written) {
                    written = true;
                    await client.$unuseAll().user.create({ data: { email: 'hook@test.com' } });
                }
                return proceed(query);
            },
        };
        await expect(
            noDeadlock(
                _client.$transaction(async (tx) => {
                    await (tx as any).$use(plugin).user.count();
                    await expect(tx.user.count()).resolves.toBe(1);
                    throw new Error('rollback');
                }),
            ),
        ).rejects.toThrow('rollback');
        expect(written).toBe(true);
        await expect(_client.user.count()).resolves.toBe(0);
    });

    it('rejects the hook client once the transaction has ended', async () => {
        let hookClient: any;
        const plugin = {
            id: 'stash',
            async onKyselyQuery({ client, query, proceed }: any) {
                hookClient ??= client;
                return proceed(query);
            },
        };
        await _client.$transaction((tx) => (tx as any).$use(plugin).user.count());
        await expect(hookClient.$unuseAll().user.count()).rejects.toThrow('Transaction is already committed');
        await expect(hookClient.user.count()).rejects.toThrow('Transaction is already committed');
    });

    it('works with a client derived repeatedly from the hook client', async () => {
        await _client.user.create({ data: { email: 'u1@test.com' } });
        const counts: number[] = [];
        const plugin = {
            id: 'nested-derived',
            async onKyselyQuery({ client, query, proceed }: any) {
                counts.push(await client.$unuseAll().$setAuth(undefined).user.count());
                return proceed(query);
            },
        };
        await expect(noDeadlock(_client.$use(plugin).user.count())).resolves.toBe(1);
        await expect(noDeadlock(_client.$transaction((tx) => (tx as any).$use(plugin).user.count()))).resolves.toBe(1);
        expect(counts).toEqual([1, 1]);
    });

    // keeps the client given to the first hook call
    function stashingPlugin(stash: { client?: any }) {
        return {
            id: 'stash',
            async onKyselyQuery({ client, query, proceed }: any) {
                stash.client ??= client;
                return proceed(query);
            },
        };
    }

    it('keeps the hook client usable for the rest of the transaction', async () => {
        const stash: { client?: any } = {};
        const client = _client.$use(stashingPlugin(stash));
        await noDeadlock(
            client.$transaction(async (tx) => {
                await tx.user.create({ data: { email: 'u1@test.com' } });
                await expect(stash.client.$unuseAll().user.count()).resolves.toBe(1);
            }),
        );
    });

    it('rejects the hook client once a transaction started before the plugin was derived has ended', async () => {
        const stash: { client?: any } = {};
        const client = _client.$use(stashingPlugin(stash));
        await client.$transaction((tx) => tx.user.count());
        await expect(stash.client.$unuseAll().user.count()).rejects.toThrow('Transaction has already ended');
        await expect(stash.client.user.count()).rejects.toThrow('Transaction has already ended');
    });

    it("rejects the hook client once the hooked query's own transaction has ended", async () => {
        const stash: { client?: any } = {};
        // the mutation is wrapped in a transaction, which the hook client belongs to
        await _client.$use(stashingPlugin(stash)).user.create({ data: { email: 'u1@test.com' } });
        await expect(stash.client.$unuseAll().user.count()).rejects.toThrow('Transaction has already ended');
        // must not run the callback outside of a transaction as if it were inside one
        await expect(
            stash.client.$unuseAll().$transaction(async (tx: any) => {
                await tx.user.create({ data: { email: 'u2@test.com' } });
                throw new Error('rollback');
            }),
        ).rejects.toThrow('Transaction has already ended');
        await expect(_client.user.count()).resolves.toBe(1);
    });

    it('rejects hook queries made after the transaction ended under a query that was not awaited', async () => {
        let hookEntered!: () => void;
        const entered = new Promise<void>((resolve) => (hookEntered = resolve));
        let openGate!: () => void;
        const gate = new Promise<void>((resolve) => (openGate = resolve));
        let hookResult: unknown;
        const plugin = {
            id: 'late',
            async onKyselyQuery({ client }: any) {
                hookEntered();
                await gate;
                hookResult = await client
                    .$unuseAll()
                    .user.create({ data: { email: 'late@test.com' } })
                    .catch((err: unknown) => err);
                return { rows: [] };
            },
        };
        let pending: Promise<unknown> | undefined;
        await _client.$transaction(async (tx) => {
            // not awaited: the transaction commits while the hook is still waiting
            pending = Promise.resolve((tx as any).$use(plugin).user.findMany()).catch(() => undefined);
            // the query holds the connection once its hook runs
            await entered;
        });
        openGate();
        await noDeadlock(pending!);
        expect(hookResult).toBeInstanceOf(Error);
        expect((hookResult as Error).message).toContain('Transaction has already ended');
        await expect(_client.user.count()).resolves.toBe(0);
    });

    it('keeps the connection away from other requests while a query the hook did not await still uses it', async () => {
        let childEntered!: () => void;
        const entered = new Promise<void>((resolve) => (childEntered = resolve));
        let openGate!: () => void;
        const gate = new Promise<void>((resolve) => (openGate = resolve));

        // the hook of the child query: pauses while the child holds its connection
        const pausing = {
            id: 'pausing',
            async onKyselyQuery({ query, proceed }: any) {
                childEntered();
                await gate;
                return proceed(query);
            },
        };

        let child: Promise<number> | undefined;
        const plugin = {
            id: 'fire-and-forget',
            async onKyselyQuery({ client, query, proceed }: any) {
                // started but not awaited
                child ??= Promise.resolve(client.$unuseAll().$use(pausing).user.count());
                await entered;
                return proceed(query);
            },
        };

        // settles only once the child is done, or right away if the child doesn't hold its connection
        const parent = Promise.resolve(_client.$use(plugin).user.findMany());
        await entered;
        // the parent must not finish, and release its connection, while the child still uses it
        const parentSettled = await Promise.race([
            parent.then(
                () => true,
                () => true,
            ),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
        ]);
        expect(parentSettled).toBe(false);

        const other = _client.$transaction(async (tx) => {
            await tx.user.create({ data: { email: 'uncommitted@test.com' } });
            openGate();
            // must not be seen by the child, which doesn't belong to this transaction
            const count = await child!;
            throw new Error(`rollback: child saw ${count}`);
        });
        // the transaction may be waiting for the connection the child keeps: let the child go on then
        const timer = setTimeout(openGate, 1000);

        await expect(noDeadlock(other)).rejects.toThrow('rollback');
        clearTimeout(timer);
        await noDeadlock(parent);
        await expect(child).resolves.toBe(0);
    });

    // runs `work` with the hook client of one hooked query, and returns what it returns
    async function inHook<T>(hooked: (client: any) => Promise<unknown>, work: (client: any) => Promise<T>) {
        let done = false;
        let result!: T;
        const plugin = {
            id: 'in-hook',
            async onKyselyQuery({ client, query, proceed }: any) {
                if (!done) {
                    done = true;
                    result = await work(client.$unuseAll());
                }
                return proceed(query);
            },
        };
        await noDeadlock(hooked(_client.$use(plugin)));
        return result;
    }

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it('runs concurrent queries of a hook', async () => {
        await _client.user.create({ data: { email: 'u1@test.com' } });
        const work = (client: any) =>
            Promise.all([client.user.count(), client.user.findMany(), client.post.count(), client.user.count()]);
        // outside of a transaction
        const [c1, users, posts, c2] = await inHook((c) => c.user.findMany(), work);
        expect([c1, users.length, posts, c2]).toEqual([1, 1, 0, 1]);
        // in a transaction
        const inTx = await inHook((c) => c.$transaction((tx: any) => tx.user.findMany()), work);
        expect([inTx[0], inTx[1].length, inTx[2], inTx[3]]).toEqual([1, 1, 0, 1]);
    });

    it('keeps concurrent transactions of a hook apart', async () => {
        const results = await inHook(
            (c) => c.user.findMany(),
            (client) =>
                Promise.allSettled([
                    client.$transaction(async (tx: any) => {
                        await tx.user.create({ data: { email: 'rolled-back@test.com' } });
                        await sleep(100);
                        throw new Error('rollback');
                    }),
                    client.$transaction(async (tx: any) => {
                        await tx.user.create({ data: { email: 'committed@test.com' } });
                    }),
                ]),
        );
        expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
        const users = await _client.user.findMany();
        expect(users.map((u) => u.email)).toEqual(['committed@test.com']);
    });

    it('keeps concurrent nested writes of a hook apart', async () => {
        const results = await inHook(
            (c) => c.user.findMany(),
            (client) =>
                Promise.allSettled([
                    // fails on its nested write, after the user is created
                    client.user.create({
                        data: {
                            email: 'failed@test.com',
                            posts: {
                                create: [
                                    { id: 'dup', title: 'p1' },
                                    { id: 'dup', title: 'p2' },
                                ],
                            },
                        },
                    }),
                    client.user.create({
                        data: { email: 'ok@test.com', posts: { create: [{ title: 'p1' }, { title: 'p2' }] } },
                    }),
                ]),
        );
        expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
        const users = await _client.user.findMany({ orderBy: { email: 'asc' }, include: { posts: true } });
        expect(users.map((u) => [u.email, u.posts.length])).toEqual([['ok@test.com', 2]]);
    });

    it('lets a hook run its query in a transaction it starts', async () => {
        const plugin = {
            id: 'wrap',
            onKyselyQuery({ client, query, proceed }: any) {
                return client.$unuseAll().$transaction(async (tx: any) => {
                    await tx.post.deleteMany();
                    return proceed(query);
                });
            },
        };
        const client = _client.$use(plugin);
        // a read, which holds a plain connection
        await expect(noDeadlock(client.user.findMany())).resolves.toEqual([]);
        // a write, which runs in its own transaction
        await expect(noDeadlock(client.user.create({ data: { email: 'u1@test.com' } }))).resolves.toMatchObject({
            email: 'u1@test.com',
        });
        // in a transaction
        await expect(noDeadlock(client.$transaction((tx) => tx.user.count()))).resolves.toBe(1);
    });

    it('finishes queries a hook started without awaiting them', async () => {
        const run = async (hooked: (client: any) => Promise<unknown>, emails: string[]) => {
            let background: Promise<void> | undefined;
            await inHook(hooked, async (client) => {
                // not awaited: goes on while, and after, the hooked query runs
                background = (async () => {
                    for (const email of emails) {
                        await client.user.create({ data: { email } });
                    }
                })();
            });
            await noDeadlock(background!);
        };
        await run((c) => c.user.findMany(), ['a1@test.com', 'a2@test.com', 'a3@test.com']);
        await expect(_client.user.count()).resolves.toBe(3);
        await run((c) => c.user.update({ where: { email: 'a1@test.com' }, data: { name: 'a1' } }), ['b1@test.com']);
        await expect(_client.user.count()).resolves.toBe(4);
    });
});
