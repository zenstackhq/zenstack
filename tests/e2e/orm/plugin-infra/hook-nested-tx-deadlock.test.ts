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
        expect(counts.length).toBeGreaterThan(0);
        expect(counts.every((c) => c === 0)).toBe(true);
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
});
