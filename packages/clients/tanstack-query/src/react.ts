import {
    useInfiniteQuery,
    useMutation,
    useQuery,
    useQueryClient,
    useSuspenseInfiniteQuery,
    useSuspenseQuery,
    type DefaultError,
    type InfiniteData,
    type QueryKey,
    type UseInfiniteQueryOptions,
    type UseInfiniteQueryResult,
    type UseMutationOptions,
    type UseMutationResult,
    type UseQueryOptions,
    type UseQueryResult,
    type UseSuspenseInfiniteQueryOptions,
    type UseSuspenseInfiniteQueryResult,
    type UseSuspenseQueryOptions,
    type UseSuspenseQueryResult,
} from '@tanstack/react-query';
import {
    createInvalidator,
    createOptimisticUpdater,
    type InferExtQueryArgs,
    type InferExtResult,
    type InferOptions,
    type InferSchema,
} from '@zenstackhq/client-helpers';
import { fetcher, makeUrl, marshal } from '@zenstackhq/client-helpers/fetch';
import { lowerCaseFirst } from '@zenstackhq/common-helpers';
import type {
    AggregateArgs,
    AggregateResult,
    BatchResult,
    ClientContract,
    CountArgs,
    CountResult,
    CreateArgs,
    CreateManyAndReturnArgs,
    CreateManyArgs,
    DeleteArgs,
    DeleteManyArgs,
    ExistsArgs,
    ExtQueryArgsBase,
    ExtResultBase,
    FindFirstArgs,
    FindManyArgs,
    FindUniqueArgs,
    GetProcedure,
    GetProcedureNames,
    GetSlicedModels,
    GetSlicedProcedures,
    GroupByArgs,
    GroupByResult,
    ProcedureEnvelope,
    QueryOptions,
    SelectSubset,
    SimplifiedPlainResult,
    SimplifiedResult,
    Subset,
    UpdateArgs,
    UpdateManyAndReturnArgs,
    UpdateManyArgs,
    UpsertArgs,
} from '@zenstackhq/orm';
import type { GetModels, SchemaDef } from '@zenstackhq/schema';
import { createContext, useContext } from 'react';
import { getAllQueries, invalidateQueriesMatchingPredicate, normalizeEndpoint } from './common/client.js';
import { CUSTOM_PROC_ROUTE_NAME, DEFAULT_QUERY_ENDPOINT } from './common/constants.js';
import { getQueryKey } from './common/query-key.js';
import { makeTransactionMutationFn, makeTransactionOnSuccess } from './common/transaction.js';
import type {
    ExtraMutationOptions,
    ExtraQueryOptions,
    ProcedureReturn,
    QueryContext,
    TransactionOperation,
    TransactionResults,
    TrimSlicedOperations,
    WithOptimistic,
} from './common/types.js';
export { AnyNull, DbNull, JsonNull } from '@zenstackhq/client-helpers';
export type { InferExtResult, InferOptions, InferSchema } from '@zenstackhq/client-helpers';
export type { FetchFn } from '@zenstackhq/client-helpers/fetch';
export type { SchemaDef } from '@zenstackhq/schema';
export { getQueryKey } from './common/query-key.js';

type ProcedureHookFn<
    Schema extends SchemaDef,
    ProcName extends GetProcedureNames<Schema>,
    Options,
    Result,
    Input = ProcedureEnvelope<Schema, ProcName>,
> = { args: undefined } extends Input
    ? (input?: Input, options?: Options) => Result
    : (input: Input, options?: Options) => Result;

/**
 * React context for query settings.
 */
export const QuerySettingsContext = createContext<QueryContext>({
    endpoint: DEFAULT_QUERY_ENDPOINT,
    fetch: undefined,
});

/**
 * React context provider for configuring query settings.
 */
export const QuerySettingsProvider = QuerySettingsContext.Provider;

/**
 * React context provider for configuring query settings.
 *
 * @deprecated Use {@link QuerySettingsProvider} instead.
 */
export const Provider = QuerySettingsProvider;

function useHooksContext() {
    const { endpoint, ...rest } = useContext(QuerySettingsContext);
    return { endpoint: endpoint ?? DEFAULT_QUERY_ENDPOINT, ...rest };
}

export type ModelQueryOptions<T> = Omit<UseQueryOptions<T, DefaultError>, 'queryKey'> & ExtraQueryOptions;

export type ModelQueryResult<T> = UseQueryResult<WithOptimistic<T>, DefaultError> & { queryKey: QueryKey };

export type ModelSuspenseQueryOptions<T> = Omit<UseSuspenseQueryOptions<T, DefaultError>, 'queryKey'> &
    ExtraQueryOptions;

export type ModelSuspenseQueryResult<T> = UseSuspenseQueryResult<WithOptimistic<T>, DefaultError> & {
    queryKey: QueryKey;
};

export type ModelInfiniteQueryOptions<T, TPageParam = unknown> = Omit<
    UseInfiniteQueryOptions<T, DefaultError, InfiniteData<T, TPageParam>, QueryKey, TPageParam>,
    'queryKey' | 'initialPageParam'
>;

export type ModelInfiniteQueryResult<T> = UseInfiniteQueryResult<T, DefaultError> & { queryKey: QueryKey };

export type ModelSuspenseInfiniteQueryOptions<T, TPageParam = unknown> = Omit<
    UseSuspenseInfiniteQueryOptions<T, DefaultError, InfiniteData<T, TPageParam>, QueryKey, TPageParam>,
    'queryKey' | 'initialPageParam'
>;

export type ModelSuspenseInfiniteQueryResult<T> = UseSuspenseInfiniteQueryResult<T, DefaultError> & {
    queryKey: QueryKey;
};

export type ModelMutationOptions<T, TArgs> = Omit<UseMutationOptions<T, DefaultError, TArgs>, 'mutationFn'> &
    ExtraMutationOptions;

export type ModelMutationResult<T, TArgs> = UseMutationResult<T, DefaultError, TArgs>;

export type ModelMutationModelResult<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    TArgs,
    Array extends boolean = false,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtResult extends ExtResultBase<Schema> = {},
> = Omit<
    ModelMutationResult<SimplifiedResult<Schema, Model, TArgs, Options, false, Array, ExtResult>, TArgs>,
    'mutateAsync'
> & {
    mutateAsync<T extends TArgs>(
        args: T,
        options?: ModelMutationOptions<SimplifiedResult<Schema, Model, T, Options, false, Array, ExtResult>, T>,
    ): Promise<SimplifiedResult<Schema, Model, T, Options, false, Array, ExtResult>>;
};

/**
 * Options accepted by `$transaction.useSequential()`.
 */
export type TransactionMutationOptions<
    Schema extends SchemaDef,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = Omit<
    UseMutationOptions<unknown[], DefaultError, TransactionOperation<Schema, Options, ExtQueryArgs, ExtResult>[]>,
    'mutationFn'
> &
    Omit<ExtraMutationOptions, 'optimisticUpdate' | 'optimisticDataProvider'>;

/**
 * The return type of `$transaction.useSequential()`. Overrides `mutateAsync` so the
 * resolved value is a tuple of per-operation results, narrowed to each operation's
 * model + op + args (mirrors the typing of the corresponding ORM CRUD method).
 */
export type TransactionMutationResult<
    Schema extends SchemaDef,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = Omit<
    UseMutationResult<unknown[], DefaultError, TransactionOperation<Schema, Options, ExtQueryArgs, ExtResult>[]>,
    'mutateAsync'
> & {
    mutateAsync<const T extends readonly TransactionOperation<Schema, Options, ExtQueryArgs, ExtResult>[]>(
        operations: T,
        options?: Omit<
            UseMutationOptions<TransactionResults<Schema, T, Options, ExtResult>, DefaultError, T>,
            'mutationFn'
        >,
    ): Promise<TransactionResults<Schema, T, Options, ExtResult>>;
};

/**
 * The full set of TanStack Query hooks returned by {@link useClientQueries}. Includes:
 *
 * - One entry per (sliced) model under its uncapitalized name, providing the per-model
 *   {@link ModelQueryHooks} (e.g. `client.user.useFindMany`, `client.user.useCreate`).
 * - A `$procs` namespace with hooks for any custom procedures declared in the schema.
 * - A `$transaction.useSequential` hook for executing a sequential transaction.
 */
export type ClientHooks<
    Schema extends SchemaDef,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = {
    [Model in GetSlicedModels<Schema, Options> as `${Uncapitalize<Model>}`]: ModelQueryHooks<
        Schema,
        Model,
        Options,
        ExtQueryArgs,
        ExtResult
    >;
} & ProcedureHooks<Schema, Options> & {
        $transaction: {
            useSequential(
                options?: TransactionMutationOptions<Schema, Options, ExtQueryArgs, ExtResult>,
            ): TransactionMutationResult<Schema, Options, ExtQueryArgs, ExtResult>;
        };
    };

type ProcedureHookGroup<Schema extends SchemaDef, Options extends QueryOptions<Schema>> = {
    [Name in GetSlicedProcedures<Schema, Options>]: GetProcedure<Schema, Name> extends { mutation: true }
        ? {
              useMutation(
                  options?: Omit<
                      UseMutationOptions<ProcedureReturn<Schema, Name>, DefaultError, ProcedureEnvelope<Schema, Name>>,
                      'mutationFn'
                  > &
                      QueryContext,
              ): UseMutationResult<ProcedureReturn<Schema, Name>, DefaultError, ProcedureEnvelope<Schema, Name>>;
          }
        : {
              useQuery: ProcedureHookFn<
                  Schema,
                  Name,
                  Omit<ModelQueryOptions<ProcedureReturn<Schema, Name>>, 'optimisticUpdate'>,
                  UseQueryResult<ProcedureReturn<Schema, Name>, DefaultError> & { queryKey: QueryKey }
              >;

              useSuspenseQuery: ProcedureHookFn<
                  Schema,
                  Name,
                  Omit<ModelSuspenseQueryOptions<ProcedureReturn<Schema, Name>>, 'optimisticUpdate'>,
                  UseSuspenseQueryResult<ProcedureReturn<Schema, Name>, DefaultError> & { queryKey: QueryKey }
              >;

              //   Infinite queries for procedures are currently disabled, will add back later if needed
              //
              //   useInfiniteQuery: ProcedureHookFn<
              //       Schema,
              //       Name,
              //       ModelInfiniteQueryOptions<ProcedureReturn<Schema, Name>>,
              //       ModelInfiniteQueryResult<InfiniteData<ProcedureReturn<Schema, Name>>>
              //   >;

              //   useSuspenseInfiniteQuery: ProcedureHookFn<
              //       Schema,
              //       Name,
              //       ModelSuspenseInfiniteQueryOptions<ProcedureReturn<Schema, Name>>,
              //       ModelSuspenseInfiniteQueryResult<InfiniteData<ProcedureReturn<Schema, Name>>>
              //   >;
          };
};

export type ProcedureHooks<Schema extends SchemaDef, Options extends QueryOptions<Schema>> =
    Schema['procedures'] extends Record<string, any>
        ? {
              /**
               * Custom procedures.
               */
              $procs: ProcedureHookGroup<Schema, Options>;
          }
        : Record<never, never>;

// Note that we can potentially use TypeScript's mapped type to directly map from ORM contract, but that seems
// to significantly slow down tsc performance ...
export type ModelQueryHooks<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
> = TrimSlicedOperations<
    Schema,
    Model,
    Options,
    {
        useFindUnique<T extends FindUniqueArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            args: SelectSubset<T, FindUniqueArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelQueryOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>,
        ): ModelQueryResult<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>;

        useSuspenseFindUnique<T extends FindUniqueArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            args: SelectSubset<T, FindUniqueArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelSuspenseQueryOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>,
        ): ModelSuspenseQueryResult<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>;

        useFindFirst<T extends FindFirstArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            args?: SelectSubset<T, FindFirstArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelQueryOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>,
        ): ModelQueryResult<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>;

        useSuspenseFindFirst<T extends FindFirstArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            args?: SelectSubset<T, FindFirstArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelSuspenseQueryOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>,
        ): ModelSuspenseQueryResult<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult> | null>;

        useExists<T extends ExistsArgs<Schema, Model, Options, ExtQueryArgs>>(
            args?: Subset<T, ExistsArgs<Schema, Model, Options, ExtQueryArgs>>,
            options?: ModelQueryOptions<boolean>,
        ): ModelQueryResult<boolean>;

        useFindMany<T extends FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            args?: SelectSubset<T, FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelQueryOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[]>,
        ): ModelQueryResult<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[]>;

        useSuspenseFindMany<T extends FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            args?: SelectSubset<T, FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelSuspenseQueryOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[]>,
        ): ModelSuspenseQueryResult<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[]>;

        useInfiniteFindMany<
            T extends FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>,
            TPageParam = unknown,
        >(
            args?: SelectSubset<T, FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelInfiniteQueryOptions<
                SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[],
                TPageParam
            >,
        ): ModelInfiniteQueryResult<
            InfiniteData<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[], TPageParam>
        >;

        useSuspenseInfiniteFindMany<
            T extends FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>,
            TPageParam = unknown,
        >(
            args?: SelectSubset<T, FindManyArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>,
            options?: ModelSuspenseInfiniteQueryOptions<
                SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[],
                TPageParam
            >,
        ): ModelSuspenseInfiniteQueryResult<
            InfiniteData<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[], TPageParam>
        >;

        useCreate<T extends CreateArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            options?: ModelMutationOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>, T>,
        ): ModelMutationModelResult<Schema, Model, T, false, Options, ExtResult>;

        useCreateMany<T extends CreateManyArgs<Schema, Model, Options, ExtQueryArgs>>(
            options?: ModelMutationOptions<BatchResult, T>,
        ): ModelMutationResult<BatchResult, T>;

        useCreateManyAndReturn<T extends CreateManyAndReturnArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            options?: ModelMutationOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[], T>,
        ): ModelMutationModelResult<Schema, Model, T, true, Options, ExtResult>;

        useUpdate<T extends UpdateArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            options?: ModelMutationOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>, T>,
        ): ModelMutationModelResult<Schema, Model, T, false, Options, ExtResult>;

        useUpdateMany<T extends UpdateManyArgs<Schema, Model, Options, ExtQueryArgs>>(
            options?: ModelMutationOptions<BatchResult, T>,
        ): ModelMutationResult<BatchResult, T>;

        useUpdateManyAndReturn<T extends UpdateManyAndReturnArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            options?: ModelMutationOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>[], T>,
        ): ModelMutationModelResult<Schema, Model, T, true, Options, ExtResult>;

        useUpsert<T extends UpsertArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            options?: ModelMutationOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>, T>,
        ): ModelMutationModelResult<Schema, Model, T, false, Options, ExtResult>;

        useDelete<T extends DeleteArgs<Schema, Model, Options, ExtQueryArgs, ExtResult>>(
            options?: ModelMutationOptions<SimplifiedPlainResult<Schema, Model, T, Options, ExtResult>, T>,
        ): ModelMutationModelResult<Schema, Model, T, false, Options, ExtResult>;

        useDeleteMany<T extends DeleteManyArgs<Schema, Model, Options, ExtQueryArgs>>(
            options?: ModelMutationOptions<BatchResult, T>,
        ): ModelMutationResult<BatchResult, T>;

        useCount<T extends CountArgs<Schema, Model, Options, ExtQueryArgs>>(
            args?: Subset<T, CountArgs<Schema, Model, Options, ExtQueryArgs>>,
            options?: ModelQueryOptions<CountResult<Schema, Model, T>>,
        ): ModelQueryResult<CountResult<Schema, Model, T>>;

        useSuspenseCount<T extends CountArgs<Schema, Model, Options, ExtQueryArgs>>(
            args?: Subset<T, CountArgs<Schema, Model, Options, ExtQueryArgs>>,
            options?: ModelSuspenseQueryOptions<CountResult<Schema, Model, T>>,
        ): ModelSuspenseQueryResult<CountResult<Schema, Model, T>>;

        useAggregate<T extends AggregateArgs<Schema, Model, Options, ExtQueryArgs>>(
            args: Subset<T, AggregateArgs<Schema, Model, Options, ExtQueryArgs>>,
            options?: ModelQueryOptions<AggregateResult<Schema, Model, T>>,
        ): ModelQueryResult<AggregateResult<Schema, Model, T>>;

        useSuspenseAggregate<T extends AggregateArgs<Schema, Model, Options, ExtQueryArgs>>(
            args: Subset<T, AggregateArgs<Schema, Model, Options, ExtQueryArgs>>,
            options?: ModelSuspenseQueryOptions<AggregateResult<Schema, Model, T>>,
        ): ModelSuspenseQueryResult<AggregateResult<Schema, Model, T>>;

        useGroupBy<T extends GroupByArgs<Schema, Model, Options, ExtQueryArgs>>(
            args: Subset<T, GroupByArgs<Schema, Model, Options, ExtQueryArgs>>,
            options?: ModelQueryOptions<GroupByResult<Schema, Model, T>>,
        ): ModelQueryResult<GroupByResult<Schema, Model, T>>;

        useSuspenseGroupBy<T extends GroupByArgs<Schema, Model, Options, ExtQueryArgs>>(
            args: Subset<T, GroupByArgs<Schema, Model, Options, ExtQueryArgs>>,
            options?: ModelSuspenseQueryOptions<GroupByResult<Schema, Model, T>>,
        ): ModelSuspenseQueryResult<GroupByResult<Schema, Model, T>>;
    }
>;

// Only structural hooks are cached; provider settings are read when each hook is invoked.
const clientHooksCache = new WeakMap<SchemaDef, any>();

/**
 * Gets data query hooks for all models in the schema.
 * Without options, the hook set is reused for the same immutable schema object.
 *
 * Accepts either a raw `SchemaDef` or a `ClientContract` type (e.g. `typeof db`) as the generic parameter.
 * When a `ClientContract` type is provided, computed fields from plugins are reflected in the result types.
 *
 * @example
 * ```typescript
 * // Basic usage with schema
 * const client = useClientQueries(schema)
 *
 * // With server client type for computed field support
 * import type { DbType } from '~/server/db'
 * const client = useClientQueries<DbType>(schema)
 * ```
 *
 * @param schema The schema.
 * @param options Options for all queries originated from this hook.
 */
export function useClientQueries<SchemaOrClient extends SchemaDef | ClientContract<any, any, any, any, any>>(
    schema: InferSchema<SchemaOrClient>,
    options?: QueryContext,
): ClientHooks<
    InferSchema<SchemaOrClient>,
    InferOptions<SchemaOrClient, InferSchema<SchemaOrClient>>,
    InferExtQueryArgs<SchemaOrClient> extends ExtQueryArgsBase ? InferExtQueryArgs<SchemaOrClient> : {},
    InferExtResult<SchemaOrClient> extends ExtResultBase<InferSchema<SchemaOrClient>>
        ? InferExtResult<SchemaOrClient>
        : {}
> {
    if (options === undefined) {
        const cached = clientHooksCache.get(schema);
        if (cached) {
            return cached;
        }
    }

    const result = Object.keys(schema.models).reduce((acc, model) => {
        (acc as any)[lowerCaseFirst(model)] = useModelQueries(schema as any, model as any, options);
        return acc;
    }, {} as any);

    const procedures = (schema as any).procedures as Record<string, { mutation?: boolean }> | undefined;
    if (procedures) {
        const buildProcedureHooks = () => {
            return Object.keys(procedures).reduce((acc, name) => {
                const procDef = procedures[name];
                if (procDef?.mutation) {
                    acc[name] = {
                        useMutation: (hookOptions?: any) =>
                            useInternalMutation(schema, CUSTOM_PROC_ROUTE_NAME, 'POST', name, {
                                ...options,
                                ...hookOptions,
                            }),
                    };
                } else {
                    acc[name] = {
                        useQuery: (args?: any, hookOptions?: any) =>
                            useInternalQuery(schema, CUSTOM_PROC_ROUTE_NAME, name, args, {
                                ...options,
                                ...hookOptions,
                            }),
                        useSuspenseQuery: (args?: any, hookOptions?: any) =>
                            useInternalSuspenseQuery(schema, CUSTOM_PROC_ROUTE_NAME, name, args, {
                                ...options,
                                ...hookOptions,
                            }),
                        useInfiniteQuery: (args?: any, hookOptions?: any) =>
                            useInternalInfiniteQuery(schema, CUSTOM_PROC_ROUTE_NAME, name, args, {
                                ...options,
                                ...hookOptions,
                            }),
                        useSuspenseInfiniteQuery: (args?: any, hookOptions?: any) =>
                            useInternalSuspenseInfiniteQuery(schema, CUSTOM_PROC_ROUTE_NAME, name, args, {
                                ...options,
                                ...hookOptions,
                            }),
                    };
                }
                return acc;
            }, {} as any);
        };

        (result as any).$procs = buildProcedureHooks();
    }

    (result as any).$transaction = {
        useSequential: (hookOptions?: any) => useInternalTransactionMutation(schema, { ...options, ...hookOptions }),
    };

    if (options === undefined) {
        clientHooksCache.set(schema, result);
    }

    return result;
}

/**
 * Gets data query hooks for a specific model in the schema.
 */
export function useModelQueries<
    Schema extends SchemaDef,
    Model extends GetModels<Schema>,
    Options extends QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
>(
    schema: Schema,
    model: Model,
    rootOptions?: QueryContext,
): ModelQueryHooks<Schema, Model, Options, ExtQueryArgs, ExtResult> {
    const modelDef = Object.values(schema.models).find((m) => m.name.toLowerCase() === model.toLowerCase());
    if (!modelDef) {
        throw new Error(`Model "${model}" not found in schema`);
    }

    const modelName = modelDef.name;

    return {
        useFindUnique: (args: any, options?: any) => {
            return useInternalQuery(schema, modelName, 'findUnique', args, { ...rootOptions, ...options });
        },

        useSuspenseFindUnique: (args: any, options?: any) => {
            return useInternalSuspenseQuery(schema, modelName, 'findUnique', args, { ...rootOptions, ...options });
        },

        useFindFirst: (args: any, options?: any) => {
            return useInternalQuery(schema, modelName, 'findFirst', args, { ...rootOptions, ...options });
        },

        useSuspenseFindFirst: (args: any, options?: any) => {
            return useInternalSuspenseQuery(schema, modelName, 'findFirst', args, { ...rootOptions, ...options });
        },

        useExists: (args: any, options?: any) => {
            return useInternalQuery(schema, modelName, 'exists', args, { ...rootOptions, ...options });
        },

        useFindMany: (args: any, options?: any) => {
            return useInternalQuery(schema, modelName, 'findMany', args, { ...rootOptions, ...options });
        },

        useSuspenseFindMany: (args: any, options?: any) => {
            return useInternalSuspenseQuery(schema, modelName, 'findMany', args, { ...rootOptions, ...options });
        },

        useInfiniteFindMany: (args: any, options?: any) => {
            return useInternalInfiniteQuery(schema, modelName, 'findMany', args, { ...rootOptions, ...options });
        },

        useSuspenseInfiniteFindMany: (args: any, options?: any) => {
            return useInternalSuspenseInfiniteQuery(schema, modelName, 'findMany', args, {
                ...rootOptions,
                ...options,
            });
        },

        useCreate: (options?: any) => {
            return useInternalMutation(schema, modelName, 'POST', 'create', { ...rootOptions, ...options });
        },

        useCreateMany: (options?: any) => {
            return useInternalMutation(schema, modelName, 'POST', 'createMany', { ...rootOptions, ...options });
        },

        useCreateManyAndReturn: (options?: any) => {
            return useInternalMutation(schema, modelName, 'POST', 'createManyAndReturn', {
                ...rootOptions,
                ...options,
            });
        },

        useUpdate: (options?: any) => {
            return useInternalMutation(schema, modelName, 'PUT', 'update', { ...rootOptions, ...options });
        },

        useUpdateMany: (options?: any) => {
            return useInternalMutation(schema, modelName, 'PUT', 'updateMany', { ...rootOptions, ...options });
        },

        useUpdateManyAndReturn: (options?: any) => {
            return useInternalMutation(schema, modelName, 'PUT', 'updateManyAndReturn', { ...rootOptions, ...options });
        },

        useUpsert: (options?: any) => {
            return useInternalMutation(schema, modelName, 'POST', 'upsert', { ...rootOptions, ...options });
        },

        useDelete: (options?: any) => {
            return useInternalMutation(schema, modelName, 'DELETE', 'delete', { ...rootOptions, ...options });
        },

        useDeleteMany: (options?: any) => {
            return useInternalMutation(schema, modelName, 'DELETE', 'deleteMany', { ...rootOptions, ...options });
        },

        useCount: (args: any, options?: any) => {
            return useInternalQuery(schema, modelName, 'count', args, { ...rootOptions, ...options });
        },

        useSuspenseCount: (args: any, options?: any) => {
            return useInternalSuspenseQuery(schema, modelName, 'count', args, { ...rootOptions, ...options });
        },

        useAggregate: (args: any, options?: any) => {
            return useInternalQuery(schema, modelName, 'aggregate', args, { ...rootOptions, ...options });
        },

        useSuspenseAggregate: (args: any, options?: any) => {
            return useInternalSuspenseQuery(schema, modelName, 'aggregate', args, { ...rootOptions, ...options });
        },

        useGroupBy: (args: any, options?: any) => {
            return useInternalQuery(schema, modelName, 'groupBy', args, { ...rootOptions, ...options });
        },

        useSuspenseGroupBy: (args: any, options?: any) => {
            return useInternalSuspenseQuery(schema, modelName, 'groupBy', args, { ...rootOptions, ...options });
        },
    } as ModelQueryHooks<Schema, Model, Options, ExtQueryArgs, ExtResult>;
}

export function useInternalQuery<TQueryFnData, TData>(
    _schema: SchemaDef,
    model: string,
    operation: string,
    args?: unknown,
    options?: Omit<UseQueryOptions<TQueryFnData, DefaultError, TData>, 'queryKey'> & ExtraQueryOptions,
) {
    const { endpoint, fetch } = useFetchOptions(options);
    const reqUrl = makeUrl(endpoint, model, operation, args);
    const queryKey = getQueryKey(model, operation, args, {
        infinite: false,
        optimisticUpdate: options?.optimisticUpdate !== false,
    });
    return {
        queryKey,
        ...useQuery({
            queryKey,
            queryFn: ({ signal }) => fetcher<TQueryFnData>(reqUrl, { signal }, fetch),
            ...options,
        }),
    };
}

export function useInternalSuspenseQuery<TQueryFnData, TData>(
    _schema: SchemaDef,
    model: string,
    operation: string,
    args?: unknown,
    options?: Omit<UseSuspenseQueryOptions<TQueryFnData, DefaultError, TData>, 'queryKey'> & ExtraQueryOptions,
) {
    const { endpoint, fetch } = useFetchOptions(options);
    const reqUrl = makeUrl(endpoint, model, operation, args);
    const queryKey = getQueryKey(model, operation, args, {
        infinite: false,
        optimisticUpdate: options?.optimisticUpdate !== false,
    });
    return {
        queryKey,
        ...useSuspenseQuery({
            queryKey,
            queryFn: ({ signal }) => fetcher<TQueryFnData>(reqUrl, { signal }, fetch),
            ...options,
        }),
    };
}

export function useInternalInfiniteQuery<TQueryFnData, TData, TPageParam = unknown>(
    _schema: SchemaDef,
    model: string,
    operation: string,
    args: unknown,
    options:
        | (Omit<
              UseInfiniteQueryOptions<
                  TQueryFnData,
                  DefaultError,
                  InfiniteData<TData, TPageParam>,
                  QueryKey,
                  TPageParam
              >,
              'queryKey' | 'initialPageParam'
          > &
              QueryContext)
        | undefined,
) {
    options = options ?? { getNextPageParam: () => undefined };
    const { endpoint, fetch } = useFetchOptions(options);
    const queryKey = getQueryKey(model, operation, args, { infinite: true, optimisticUpdate: false });
    return {
        queryKey,
        ...useInfiniteQuery({
            queryKey,
            queryFn: ({ pageParam, signal }) => {
                return fetcher<TQueryFnData>(makeUrl(endpoint, model, operation, pageParam ?? args), { signal }, fetch);
            },
            initialPageParam: args as TPageParam,
            ...options,
        }),
    };
}

export function useInternalSuspenseInfiniteQuery<TQueryFnData, TData, TPageParam = unknown>(
    _schema: SchemaDef,
    model: string,
    operation: string,
    args: unknown,
    options: Omit<
        UseSuspenseInfiniteQueryOptions<
            TQueryFnData,
            DefaultError,
            InfiniteData<TData, TPageParam>,
            QueryKey,
            TPageParam
        > &
            QueryContext,
        'queryKey' | 'initialPageParam'
    >,
) {
    const { endpoint, fetch } = useFetchOptions(options);
    const queryKey = getQueryKey(model, operation, args, { infinite: true, optimisticUpdate: false });
    return {
        queryKey,
        ...useSuspenseInfiniteQuery({
            queryKey,
            queryFn: ({ pageParam, signal }) => {
                return fetcher<TQueryFnData>(makeUrl(endpoint, model, operation, pageParam ?? args), { signal }, fetch);
            },
            initialPageParam: args as TPageParam,
            ...options,
        }),
    };
}

/**
 * Creates a react-query mutation
 *
 * @private
 *
 * @param model The name of the model under mutation.
 * @param method The HTTP method.
 * @param operation The mutation operation (e.g. `create`).
 * @param options The react-query options.
 * @param checkReadBack Whether to check for read back errors and return undefined if found.
 */
export function useInternalMutation<TArgs, R = any>(
    schema: SchemaDef,
    model: string,
    method: 'POST' | 'PUT' | 'DELETE',
    operation: string,
    options?: Omit<UseMutationOptions<R, DefaultError, TArgs>, 'mutationFn'> & ExtraMutationOptions,
) {
    const { endpoint, fetch, logging } = useFetchOptions(options);
    const queryClient = useQueryClient();
    const mutationFn = (data: any) => {
        const reqUrl =
            method === 'DELETE' ? makeUrl(endpoint, model, operation, data) : makeUrl(endpoint, model, operation);
        const fetchInit: RequestInit = {
            method,
            ...(method !== 'DELETE' && {
                headers: {
                    'content-type': 'application/json',
                },
                body: marshal(data),
            }),
        };
        return fetcher<R>(reqUrl, fetchInit, fetch) as Promise<R>;
    };

    const finalOptions = { ...options, mutationFn };
    if (model !== CUSTOM_PROC_ROUTE_NAME) {
        // not a custom procedure, set up optimistic update and invalidation

        const invalidateQueries = options?.invalidateQueries !== false;
        const optimisticUpdate = !!options?.optimisticUpdate;

        if (!optimisticUpdate) {
            // if optimistic update is not enabled, invalidate related queries on success
            if (invalidateQueries) {
                const invalidator = createInvalidator(
                    model,
                    operation,
                    schema,
                    (predicate) => invalidateQueriesMatchingPredicate(queryClient, predicate),
                    logging,
                );
                const origOnSuccess = finalOptions.onSuccess;
                finalOptions.onSuccess = async (...args) => {
                    // execute invalidator prior to user-provided onSuccess
                    await invalidator(...args);

                    // call user-provided onSuccess
                    await origOnSuccess?.(...args);
                };
            }
        } else {
            // schedule optimistic update on mutate
            const optimisticUpdater = createOptimisticUpdater(
                model,
                operation,
                schema,
                { optimisticDataProvider: finalOptions.optimisticDataProvider },
                () => getAllQueries(queryClient),
                logging,
            );
            const origOnMutate = finalOptions.onMutate;
            finalOptions.onMutate = async (...args) => {
                // execute optimistic update
                await optimisticUpdater(...args);

                // call user-provided onMutate
                return origOnMutate?.(...args);
            };

            if (invalidateQueries) {
                // invalidate related queries on settled (success or error)
                const invalidator = createInvalidator(
                    model,
                    operation,
                    schema,
                    (predicate) => invalidateQueriesMatchingPredicate(queryClient, predicate),
                    logging,
                );
                const origOnSettled = finalOptions.onSettled;
                finalOptions.onSettled = async (...args) => {
                    // execute invalidator prior to user-provided onSettled
                    await invalidator(...args);

                    // call user-provided onSettled
                    return origOnSettled?.(...args);
                };
            }
        }
    }

    return useMutation(finalOptions);
}

export function useInternalTransactionMutation<
    Schema extends SchemaDef,
    Options extends QueryOptions<Schema> = QueryOptions<Schema>,
    ExtQueryArgs extends ExtQueryArgsBase = {},
    ExtResult extends ExtResultBase<Schema> = {},
>(
    schema: Schema,
    options?: TransactionMutationOptions<Schema, Options, ExtQueryArgs, ExtResult>,
): TransactionMutationResult<Schema, Options, ExtQueryArgs, ExtResult> {
    const { endpoint, fetch, logging } = useFetchOptions(options);
    const queryClient = useQueryClient();

    const mutationFn = makeTransactionMutationFn<Schema>(endpoint, fetch);

    const finalOptions = { ...options, mutationFn };

    if (options?.invalidateQueries !== false) {
        const origOnSuccess = finalOptions.onSuccess;
        finalOptions.onSuccess = makeTransactionOnSuccess(
            schema,
            (predicate) => invalidateQueriesMatchingPredicate(queryClient, predicate),
            logging,
            origOnSuccess as any,
        );
    }

    return useMutation(finalOptions as any) as unknown as TransactionMutationResult<
        Schema,
        Options,
        ExtQueryArgs,
        ExtResult
    >;
}

function useFetchOptions(options: QueryContext | undefined) {
    const { endpoint, fetch, logging } = useHooksContext();
    // options take precedence over context
    return {
        endpoint: normalizeEndpoint(options?.endpoint ?? endpoint),
        fetch: options?.fetch ?? fetch,
        logging: options?.logging ?? logging,
    };
}
