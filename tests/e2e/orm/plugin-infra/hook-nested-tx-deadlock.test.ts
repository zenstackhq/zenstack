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
        await expect(hookClient.$unuseAll().user.count()).rejects.toThrow('Transaction has already ended');
        await expect(hookClient.user.count()).rejects.toThrow('Transaction has already ended');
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

    it('rejects hook queries made while the transaction is being committed or rolled back', async () => {
        const run = async (onTxClient: boolean, rollback: boolean, email: string) => {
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
                        .user.create({ data: { email } })
                        .catch((err: unknown) => err);
                    return { rows: [] };
                },
            };
            let pending: Promise<unknown> | undefined;
            const base: any = onTxClient ? _client : _client.$use(plugin);
            const transaction = base.$transaction(async (tx: any) => {
                // not awaited: the transaction ends while the hook is still waiting
                pending = Promise.resolve((onTxClient ? tx.$use(plugin) : tx).user.findMany()).catch(() => undefined);
                await entered;
                // the hook goes on right after the commit or rollback is sent, before it has come back
                setImmediate(openGate);
                if (rollback) {
                    throw new Error('rollback');
                }
            });
            await (rollback ? expect(transaction).rejects.toThrow('rollback') : transaction);
            await noDeadlock(pending!);
            expect(hookResult).toBeInstanceOf(Error);
            expect((hookResult as Error).message).toContain('Transaction has already ended');
            await expect(_client.user.count()).resolves.toBe(0);
        };
        await run(true, true, 'late1@test.com');
        await run(true, false, 'late2@test.com');
        await run(false, true, 'late3@test.com');
        await run(false, false, 'late4@test.com');
    });

    it('rejects a hook client of an ended transaction used inside a later transaction', async () => {
        const stash: { client?: any } = {};
        // the mutation is wrapped in a transaction, which the hook client belongs to
        await _client.$use(stashingPlugin(stash)).user.create({ data: { email: 'u1@test.com' } });
        // the later transaction may hold the only connection: the query must not wait for one
        await expect(
            noDeadlock(
                _client.$transaction(async (tx) => {
                    await tx.user.count();
                    return stash.client.$unuseAll().user.count();
                }),
            ),
        ).rejects.toThrow('Transaction has already ended');
    });

    it('stops a query whose transaction ended before its hooks were done', async () => {
        let runs = 0;
        // `inner` is given to a second plugin, whose hook must not run after the transaction ended
        const run = async (hooked: (client: any) => Promise<unknown>, inner?: (client: any) => Promise<void>) => {
            let hookEntered!: () => void;
            const entered = new Promise<void>((resolve) => (hookEntered = resolve));
            let openGate!: () => void;
            const gate = new Promise<void>((resolve) => (openGate = resolve));
            const pausing = {
                id: 'pausing',
                async onKyselyQuery({ query, proceed }: any) {
                    hookEntered();
                    await gate;
                    return proceed(query);
                },
            };
            const innerPlugin = {
                id: 'inner',
                async onKyselyQuery({ client, query, proceed }: any) {
                    await inner!(client.$unuseAll());
                    return proceed(query);
                },
            };
            let pending: Promise<unknown> | undefined;
            await _client.$transaction(async (tx) => {
                let client: any = tx;
                if (inner) {
                    client = client.$use(innerPlugin);
                }
                // not awaited: the transaction commits while the outer hook is still waiting
                pending = Promise.resolve(hooked(client.$use(pausing))).then(
                    () => 'done',
                    (err: Error) => err,
                );
                await entered;
            });
            // another transaction, which gets the same connection if there's only one
            await _client.$transaction(async (tx) => {
                await tx.user.create({ data: { email: `other${++runs}@test.com` } });
                openGate();
                const result = await noDeadlock(pending!);
                expect(result).toBeInstanceOf(Error);
                expect((result as Error).message).toContain('Transaction has already ended');
            });
        };

        // the next hook isn't run, so it can't query in the other transaction
        const counts: number[] = [];
        await run(
            (client) => client.user.findMany(),
            async (client) => {
                counts.push(await client.user.count());
            },
        );
        expect(counts).toEqual([]);

        // the statement isn't run either
        await run((client) => client.user.create({ data: { email: 'late@test.com' } }));
        await expect(_client.user.findUnique({ where: { email: 'late@test.com' } })).resolves.toBeNull();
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

    // A hook that calls `proceed` from inside something it runs through its client, e.g. a transaction,
    // holds the connection while the hooks after it run. They must not wait for it.

    // wraps every hooked query in a transaction that first creates a user
    function wrappingPlugin(options: { fail?: boolean; id?: string } = {}) {
        const id = options.id ?? 'wrap';
        let seq = 0;
        return {
            id,
            onKyselyQuery({ client, query, proceed }: any) {
                return client.$unuseAll().$transaction(async (tx: any) => {
                    await tx.user.create({ data: { email: `${id}${++seq}@test.com` } });
                    const result = await proceed(query);
                    if (options.fail) {
                        throw new Error('rollback');
                    }
                    return result;
                });
            },
        };
    }

    // the plugin installed last has the outermost hook
    const wrapped = (inner: any, options?: { fail?: boolean }) =>
        (_client.$use(inner) as any).$use(wrappingPlugin(options));

    it('lets a hook query inside a transaction another hook wrapped the query in', async () => {
        const counts: number[] = [];
        const client = wrapped(countingPlugin(counts));

        // a read, which holds a plain connection
        await expect(noDeadlock(client.user.findMany())).resolves.toHaveLength(1);
        // sees the user the wrapping transaction hasn't committed yet
        expect(counts).toEqual([1]);

        // a write, which runs in its own transaction
        counts.length = 0;
        await expect(noDeadlock(client.user.create({ data: { email: 'u1@test.com' } }))).resolves.toMatchObject({
            email: 'u1@test.com',
        });
        expect(counts[0]).toBe(2);

        // in a transaction
        counts.length = 0;
        const before = await _client.user.count();
        await expect(noDeadlock(client.$transaction((tx: any) => tx.user.count()))).resolves.toBe(before + 1);
        expect(counts).toEqual([before + 1]);
    });

    it('rolls back what a hook wrote inside a transaction another hook wrapped the query in', async () => {
        const writer = {
            id: 'writer',
            async onKyselyQuery({ client, query, proceed }: any) {
                await client.$unuseAll().user.create({ data: { email: 'writer@test.com' } });
                // its own transaction joins the wrapping one
                await client.$unuseAll().$transaction((tx: any) => tx.user.create({ data: { email: 'tx@test.com' } }));
                return proceed(query);
            },
        };
        await expect(noDeadlock(wrapped(writer, { fail: true }).user.findMany())).rejects.toThrow('rollback');
        await expect(_client.user.count()).resolves.toBe(0);

        await expect(noDeadlock(wrapped(writer).user.findMany())).resolves.toHaveLength(3);
        await expect(_client.user.count()).resolves.toBe(3);
    });

    it('runs concurrent queries of a hook inside a transaction another hook wrapped the query in', async () => {
        let results: unknown[] = [];
        const concurrent = {
            id: 'concurrent',
            async onKyselyQuery({ client, query, proceed }: any) {
                const c = client.$unuseAll();
                results = await Promise.all([
                    c.user.count(),
                    c.user.create({ data: { email: 'c1@test.com', posts: { create: [{ title: 'p1' }] } } }),
                    c.user.create({ data: { email: 'c2@test.com', posts: { create: [{ title: 'p2' }] } } }),
                    c.post.count(),
                ]);
                return proceed(query);
            },
        };
        await expect(noDeadlock(wrapped(concurrent).user.findMany())).resolves.toHaveLength(3);
        // they all ran in the wrapping transaction
        expect(results[0]).toBe(1);
        await expect(_client.post.count()).resolves.toBe(2);
    });

    it('rejects the client of a hook once the transaction another hook wrapped the query in has ended', async () => {
        const stash: { client?: any } = {};
        await noDeadlock(wrapped(stashingPlugin(stash)).user.findMany());
        await expect(noDeadlock(stash.client.$unuseAll().user.count())).rejects.toThrow(
            'Transaction has already ended',
        );
        await expect(
            noDeadlock(stash.client.$unuseAll().user.create({ data: { email: 'late@test.com' } })),
        ).rejects.toThrow('Transaction has already ended');
        await expect(_client.user.count()).resolves.toBe(1);
    });

    it('lets hooks query when several hooks wrap the query in a transaction', async () => {
        const counts: number[] = [];
        const client = (_client.$use(countingPlugin(counts)) as any)
            .$use(wrappingPlugin({ id: 'wrap-inner' }))
            .$use({ ...countingPlugin(counts), id: 'count-middle' })
            .$use(wrappingPlugin());
        await expect(noDeadlock(client.user.findMany())).resolves.toHaveLength(2);
        // each sees the users of the transactions it runs in, which aren't committed yet
        expect(counts).toEqual([1, 2]);
    });

    it('lets a hook query while another hook holds the connection without a transaction', async () => {
        const holder = {
            id: 'holder',
            onKyselyQuery({ client, query, proceed }: any) {
                return client
                    .$unuseAll()
                    .$qb.connection()
                    .execute(() => proceed(query));
            },
        };
        await _client.user.create({ data: { email: 'u1@test.com' } });
        const counts: number[] = [];
        const client = (_client.$use(countingPlugin(counts)) as any).$use(holder);
        await expect(noDeadlock(client.user.findMany())).resolves.toHaveLength(1);
        // a read: Kysely can't take a connection in a transaction, which a write runs in
        expect(counts).toEqual([1]);
    });

    it('lets a hook query while something another hook did not await is running', async () => {
        const starter = {
            id: 'starter',
            async onKyselyQuery({ client, query, proceed }: any) {
                let hasEntered!: () => void;
                const entered = new Promise<void>((resolve) => (hasEntered = resolve));
                let openGate!: () => void;
                const gate = new Promise<void>((resolve) => (openGate = resolve));
                // not awaited, and still using the connection while `proceed` runs
                const background = client.$unuseAll().$transaction(async (tx: any) => {
                    await tx.user.create({ data: { email: 'background@test.com' } });
                    hasEntered();
                    await gate;
                });
                // a ZenStack promise only starts once it's consumed
                background.catch(() => undefined);
                await entered;
                try {
                    return await proceed(query);
                } finally {
                    openGate();
                }
            },
        };
        const counts: number[] = [];
        const client = (_client.$use(countingPlugin(counts)) as any).$use(starter);
        await expect(noDeadlock(client.user.findMany())).resolves.toHaveLength(1);
        expect(counts).toEqual([1]);
        await expect(_client.user.count()).resolves.toBe(1);
    });
});
