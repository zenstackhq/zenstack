import { type ClientContract } from '@zenstackhq/orm';
import { createTestClient } from '@zenstackhq/testtools';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../schemas/basic';

// A query awaited by an `onKyselyQuery` hook runs while the hooked query holds its connection, so it
// must run on that connection rather than wait for it.

// fail fast instead of hanging the test run if the nested query deadlocks
async function noDeadlock<T>(promise: Promise<T>, ms = 5000): Promise<T> {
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
        // give the parent the time to finish and release its connection, if it doesn't wait for the child
        await Promise.race([parent, new Promise((resolve) => setTimeout(resolve, 300))]);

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
});
