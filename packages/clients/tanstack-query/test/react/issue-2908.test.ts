import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useContext } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useClientQueries, useModelQueries } from '../../src/react';
import { schema } from '../schemas/basic/schema-lite';
import { schema as proceduresSchema } from '../schemas/procedures/schema-lite';

vi.mock('react', async (importOriginal) => ({
    ...(await importOriginal<typeof import('react')>()),
    useContext: vi.fn(),
}));

vi.mock('@tanstack/react-query', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@tanstack/react-query')>()),
    useQuery: vi.fn(() => ({})),
    useMutation: vi.fn(() => ({})),
    useQueryClient: vi.fn(),
}));

afterEach(() => vi.clearAllMocks());

describe('issue #2908: React client hook construction', () => {
    it('reuses the complete hook set without reading the schema again', () => {
        const getModels = vi.fn(() => schema.models);
        const input = {
            ...schema,
            get models() {
                return getModels();
            },
            procedures: proceduresSchema.procedures,
        };
        const first = useClientQueries(input);
        expect(getModels).toHaveBeenCalled();
        getModels.mockClear();

        expect(useClientQueries(input)).toBe(first);
        expect(useClientQueries(input, undefined)).toBe(first);
        expect(getModels).not.toHaveBeenCalled();
        expect(Object.keys(first)).toEqual(['user', 'post', 'category', 'foo', 'bar', '$procs', '$transaction']);
        expect(Object.keys(first.user)).toEqual(Object.keys(useModelQueries(input, 'User')));
        expect(Object.keys(first.post)).toEqual(Object.keys(useModelQueries(input, 'Post')));
        expect(Object.values(first.user).every((hook) => typeof hook === 'function')).toBe(true);
        expect(Object.keys(first.$procs)).toEqual(Object.keys(proceduresSchema.procedures));
        expect(first.$procs.greet.useQuery).toBeTypeOf('function');
        expect(first.$procs.greet.useSuspenseQuery).toBeTypeOf('function');
        expect(first.$procs.sum.useMutation).toBeTypeOf('function');
        expect(first.$transaction.useSequential).toBeTypeOf('function');
    });

    it('isolates schemas and leaves explicit options uncached', () => {
        const input = { ...schema };
        const first = useClientQueries(input);
        const other = useClientQueries({ ...proceduresSchema });
        expect(other).not.toBe(first);
        expect(other.user.useFindMany).not.toBe(first.user.useFindMany);
        expect(Object.keys(other)).toEqual(['user', '$procs', '$transaction']);
        expect(first).not.toHaveProperty('$procs');
        expect(useClientQueries({ ...input })).not.toBe(first);

        for (const options of [{}, { endpoint: '/custom' }, { fetch: vi.fn() }]) {
            const configured = useClientQueries(input, options);
            expect(configured).not.toBe(first);
            expect(useClientQueries(input, options)).not.toBe(configured);
            expect(configured.user.useFindMany).not.toBe(first.user.useFindMany);
            expect(useClientQueries(input)).toBe(first);
        }
    });

    it('reads current provider settings and QueryClient when cached hooks execute', async () => {
        const input = { ...proceduresSchema };
        const hooks = useClientQueries(input);
        expect(useContext).not.toHaveBeenCalled();
        expect(useQueryClient).not.toHaveBeenCalled();

        for (const endpoint of ['/first', '/second']) {
            const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [] })));
            vi.mocked(useContext).mockReturnValue({ endpoint, fetch });
            const queryClient = new QueryClient();
            const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue();
            vi.mocked(useQueryClient).mockReturnValue(queryClient);
            expect(useClientQueries(input)).toBe(hooks);

            hooks.user.useFindMany();
            await (vi.mocked(useQuery).mock.lastCall![0].queryFn as any)({});
            expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/user/findMany`, expect.anything());

            hooks.$procs.greet.useQuery();
            await (vi.mocked(useQuery).mock.lastCall![0].queryFn as any)({});
            expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/$procs/greet`, expect.anything());

            hooks.user.useCreate();
            const mutation = vi.mocked(useMutation).mock.lastCall![0];
            const args = { data: { email: 'test@example.com' } };
            await mutation.mutationFn!(args, {} as any);
            expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/user/create`, expect.anything());
            await (mutation.onSuccess as any)([], args);
            expect(invalidate).toHaveBeenCalledOnce();

            hooks.$procs.sum.useMutation();
            await vi.mocked(useMutation).mock.lastCall![0].mutationFn!({ args: { a: 1, b: 2 } }, {} as any);
            expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/$procs/sum`, expect.anything());

            hooks.$transaction.useSequential();
            const transaction = vi.mocked(useMutation).mock.lastCall![0];
            const operations = [{ model: 'User', op: 'create', args }];
            await transaction.mutationFn!(operations, {} as any);
            expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/$transaction/sequential`, expect.anything());
            await (transaction.onSuccess as any)([], operations);
            expect(invalidate).toHaveBeenCalledTimes(2);
        }
    });

    it('preserves root and per-hook overrides without changing cached hooks', async () => {
        const input = { ...schema };
        const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [] })));
        vi.mocked(useContext).mockReturnValue({ endpoint: '/provider', fetch });
        const cached = useClientQueries(input);
        const options = { endpoint: '/root', fetch };
        const configured = useClientQueries(input, options);

        for (const [hooks, override, endpoint] of [
            [configured, undefined, '/root'],
            [configured, { endpoint: '/hook' }, '/hook'],
            [cached, { endpoint: '/hook' }, '/hook'],
            [cached, undefined, '/provider'],
        ] as const) {
            hooks.user.useFindMany(undefined, override);
            await (vi.mocked(useQuery).mock.lastCall![0].queryFn as any)({});
            expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/user/findMany`, expect.anything());
        }
    });
});
