import { invariant } from '@zenstackhq/common-helpers';
import type { SchemaDef } from '@zenstackhq/schema';
import type { QueryId } from 'kysely';
import {
    AndNode,
    ColumnNode,
    ColumnUpdateNode,
    CompiledQuery,
    createQueryId,
    DefaultQueryExecutor,
    DeleteQueryNode,
    expressionBuilder,
    InsertQueryNode,
    PrimitiveValueListNode,
    ReturningNode,
    SelectionNode,
    SelectQueryNode,
    SingleConnectionProvider,
    TableNode,
    UpdateQueryNode,
    ValueNode,
    ValuesNode,
    WhereNode,
    type AbortableOperationOptions,
    type ConnectionProvider,
    type DatabaseConnection,
    type DialectAdapter,
    type KyselyPlugin,
    type OperationNode,
    type QueryCompiler,
    type QueryResult,
    type RootOperationNode,
} from 'kysely';
import { match } from 'ts-pattern';
import type { ClientImpl } from '../client-impl';
import { TransactionIsolationLevel, type ClientContract } from '../contract';
import { getCrudDialect } from '../crud/dialects';
import type { BaseCrudDialect } from '../crud/dialects/base-dialect';
import { createDBQueryError, createInternalError, createNotSupportedError, ORMError } from '../errors';
import type { AfterEntityMutationCallback, OnKyselyQueryCallback } from '../plugin';
import { requireIdFields, schemaHasMappedNames, stripAlias } from '../query-utils';
import { QueryNameMapper } from './name-mapper';
import { TempAliasTransformer } from './temp-alias-transformer';
import type { ZenStackDriver } from './zenstack-driver';

type MutationQueryNode = InsertQueryNode | UpdateQueryNode | DeleteQueryNode;

type MutationInfo = {
    model: string;
    action: 'create' | 'update' | 'delete';
    where: WhereNode | undefined;
};

type CallBeforeMutationHooksArgs = {
    queryNode: OperationNode;
    mutationInfo: MutationInfo;
    loadBeforeMutationEntities: () => Promise<Record<string, unknown>[] | undefined>;
    client: ClientContract<SchemaDef>;
    queryId: QueryId;
};

type CallAfterMutationHooksArgs = {
    queryResult: QueryResult<unknown>;
    queryNode: OperationNode;
    mutationInfo: MutationInfo;
    client: ClientContract<SchemaDef>;
    filterFor: 'inTx' | 'outTx' | 'all';
    connection: DatabaseConnection;
    queryId: QueryId;
    beforeMutationEntities?: Record<string, unknown>[];
    afterMutationEntities?: Record<string, unknown>[];
};

const DEFAULT_MAX_SLOW_RECORDS = 100;

// marks an aborted wait in `ZenStackQueryExecutor.stream`
const ABORTED = Symbol('aborted');

/**
 * The connection provider of the client passed to `onKyselyQuery` hooks. It makes that client run
 * its queries on the connection the hooked query is already holding.
 *
 * Why: a hook runs while the hooked query holds a connection. If the hook awaited a query that asked
 * for a connection in the usual way, that query could end up waiting for the very connection the
 * hooked query holds: always inside a transaction, and outside one whenever the pool has no other
 * free connection (e.g. SQLite). The hooked query would then never finish.
 *
 * How it behaves:
 * - While the hooked query is running, queries and transactions started through the hook's client
 *   run on the held connection, one after another, in the order they were started.
 * - The hooked query releases the connection only after all of them have finished, including those
 *   the hook did not await. Otherwise such a query could still be running on the connection after
 *   it has gone back to the pool and been given to another request.
 * - If the hooked query runs in a transaction, the hook's client belongs to that transaction. It is
 *   marked as a transaction client, and once the transaction has ended its queries fail with
 *   "Transaction has already ended" instead of running outside the transaction.
 * - If the hooked query does not run in a transaction, the hook's client gets connections from
 *   the pool after the hooked query has released the connection, like any other client.
 *
 * Each hook of a query gets its own client and its own provider on the same connection. A hook may
 * call `proceed` while a transaction it started through its client is still open, i.e. from inside
 * the `$transaction` callback. That transaction waits for `proceed`, and `proceed` runs the remaining
 * hooks. If those hooks shared the first hook's client, their queries would wait for that transaction
 * to finish, and neither side could continue. For the same reason, `proceed` runs the hooked
 * statement directly on the connection, without waiting in line.
 *
 * Limitations:
 * - A hook must not use its client inside the callback of a `$transaction` (or `$qb.connection()`)
 *   that it started through that same client. The query would wait for the transaction to finish,
 *   while the transaction waits for the query. Use the transaction client passed to the callback.
 * - If a hook starts a query without awaiting it and then calls `proceed`, the hooked statement and
 *   the remaining hooks' queries can run on the connection at the same time as that query.
 */
class HeldConnectionProvider implements ConnectionProvider {
    private released = false;
    // resolves when all queries and transactions started through this provider so far have finished;
    // never rejects
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly connection: DatabaseConnection,
        private readonly fallback: ConnectionProvider,
        // set when the held connection is in a transaction: returns whether the given connection is
        // still in that same transaction
        private readonly isInHeldTransaction: ((connection: DatabaseConnection) => boolean) | undefined,
    ) {}

    /**
     * Waits until every query and transaction started through this provider has finished, then
     * stops providing the held connection.
     */
    async release() {
        // new queries can be started while we wait, so wait again until none were added
        let pending: Promise<unknown>;
        do {
            pending = this.queue;
            await pending;
        } while (pending !== this.queue);
        this.released = true;
    }

    async provideConnection<T>(
        consumer: (connection: DatabaseConnection) => Promise<T>,
        options?: AbortableOperationOptions,
    ): Promise<T> {
        const isInHeldTransaction = this.isInHeldTransaction;
        if (!this.released) {
            const result = this.queue.then(() => {
                // the transaction may have ended while this query was waiting in line, if the code
                // that started the hooked query did not await it
                if (isInHeldTransaction && !isInHeldTransaction(this.connection)) {
                    throw new Error('Transaction has already ended');
                }
                return consumer(this.connection);
            });
            const ignore = () => {};
            this.queue = result.then(ignore, ignore);
            return result;
        }
        if (!isInHeldTransaction) {
            return this.fallback.provideConnection(consumer, options);
        }
        // Check before asking the fallback: if the transaction has ended, the fallback may have to wait
        // for a connection, and whoever holds that connection may be waiting for this query.
        if (!isInHeldTransaction(this.connection)) {
            throw new Error('Transaction has already ended');
        }
        return this.fallback.provideConnection((connection) => {
            // the fallback may provide a connection that is not, or no longer, in the transaction
            if (!isInHeldTransaction(connection)) {
                throw new Error('Transaction has already ended');
            }
            return consumer(connection);
        }, options);
    }
}

export class ZenStackQueryExecutor extends DefaultQueryExecutor {
    // #region constructor, fields and props

    private readonly nameMapper: QueryNameMapper | undefined;
    private readonly dialect: BaseCrudDialect<SchemaDef>;

    constructor(
        private client: ClientImpl,
        private readonly driver: ZenStackDriver,
        private readonly compiler: QueryCompiler,
        adapter: DialectAdapter,
        private readonly connectionProvider: ConnectionProvider,
        plugins: KyselyPlugin[] = [],
        private suppressMutationHooks: boolean = false,
        nameMapper?: QueryNameMapper,
    ) {
        super(compiler, adapter, connectionProvider, plugins);

        // A `QueryNameMapper` is derived purely from the client's `$schema` and `$options`, and building
        // it is O(models x fields) (plus an O(models x relations) pass for postgres). Reuse the one from
        // the executor/client we're derived from when it was built from the same schema and options,
        // otherwise every derived executor rebuilds whole-schema state. See issue #2773.
        this.nameMapper =
            nameMapper ??
            // postgres queries need to be schema-qualified; mapped names need mapping. The enum conversions
            // made by `BaseCrudDialect.buildEnumName` rely on these conditions too.
            (client.$schema.provider.type === 'postgresql' || schemaHasMappedNames(client.$schema)
                ? new QueryNameMapper(client.$contract)
                : undefined);

        this.dialect = getCrudDialect(client.$contract);
    }

    /**
     * The name mapper built for this executor's schema, if the schema needs one. Exposed so that
     * derived clients built from the same schema and options can reuse it instead of rebuilding it.
     */
    getNameMapper() {
        return this.nameMapper;
    }

    /**
     * Whether this executor skips entity mutation hooks, as the executor of the client given to those
     * hooks does. Clients derived from such a client keep skipping them.
     */
    get mutationHooksSuppressed() {
        return this.suppressMutationHooks;
    }

    /**
     * Binds this executor to the client proxy its client's constructor returns. The constructor
     * creates the executor before the proxy exists, so it can only pass the raw client.
     */
    bindClient(client: ClientImpl) {
        this.client = client;
    }

    private get kysely() {
        return this.client.$qb;
    }

    private get options() {
        return this.client.$options;
    }

    private get hasEntityMutationPlugins() {
        return (this.client.$options.plugins ?? []).some((plugin) => plugin.onEntityMutation);
    }

    private get hasEntityMutationPluginsWithAfterMutationHooks() {
        return (this.client.$options.plugins ?? []).some((plugin) => {
            if (!plugin.onEntityMutation) return false;
            if (plugin.onEntityMutation['$all']?.afterEntityMutation) return true;
            const models = Object.keys(this.client.$schema.models);
            return models.some((model) => (plugin.onEntityMutation as any)?.[model]?.afterEntityMutation);
        });
    }

    private get hasOnKyselyHooks() {
        return (this.client.$options.plugins ?? []).some((plugin) => plugin.onKyselyQuery);
    }

    // #endregion

    // #region main entry point

    override async executeQuery(compiledQuery: CompiledQuery) {
        // proceed with the query with kysely interceptors
        // if the query is a raw query, we need to carry over the parameters
        const queryParams = (compiledQuery as any).$raw ? compiledQuery.parameters : undefined;

        // needs to ensure transaction if we:
        // - have plugins with Kysely hooks, as they may spawn more queries (check: should creating tx be plugin's responsibility?)
        // - have entity mutation plugins
        const needEnsureTx = this.hasOnKyselyHooks || this.hasEntityMutationPlugins;

        const result = await this.provideConnection(async (connection) => {
            let startedTx = false;
            try {
                // mutations are wrapped in tx if not already in one
                if (
                    this.isMutationNode(compiledQuery.query) &&
                    !this.driver.isTransactionConnection(connection) &&
                    needEnsureTx
                ) {
                    await this.driver.beginTransaction(connection, {
                        isolationLevel: TransactionIsolationLevel.ReadCommitted,
                    });
                    startedTx = true;
                }
                const result = await this.proceedQueryWithKyselyInterceptors(
                    connection,
                    compiledQuery.query,
                    queryParams,
                    compiledQuery.queryId,
                );
                if (startedTx) {
                    await this.driver.commitTransaction(connection);
                }
                return result;
            } catch (err) {
                if (startedTx) {
                    await this.driver.rollbackTransaction(connection);
                }
                if (err instanceof ORMError) {
                    throw err;
                } else {
                    // wrap error
                    throw createDBQueryError(
                        `Failed to execute query: ${err}`,
                        err,
                        compiledQuery.sql,
                        compiledQuery.parameters,
                    );
                }
            }
        });

        return this.ensureProperQueryResult(compiledQuery.query, result);
    }

    // #endregion

    // #region streaming

    /**
     * Streams the results of a query.
     *
     * Kysely's default implementation sends the compiled query straight to the connection, which would
     * skip name mapping, temp alias processing and `onKyselyQuery` hooks (e.g., access policies). This
     * override runs the hooks first to obtain the final query, then streams that query from the driver.
     *
     * Hooks are invoked with a `proceed` function that records the query it is given instead of running
     * it, and resolves to an empty result. The recorded query is then streamed. This works for hooks that
     * only transform read queries (like the policy and soft-delete plugins), but rows returned by `proceed`
     * during hook execution are always empty, so hooks can't post-process streamed rows.
     *
     * The connection is held until the stream is fully consumed, returned early, or fails.
     *
     * Aborting `options.signal` rejects the caller right away, also while it's waiting for a connection,
     * for hooks, or for the next chunk. Work still running on the connection at that point (an in-flight
     * chunk or hook) can't be interrupted, so the connection is released in the background once it
     * settles, as Kysely's default implementation does.
     */
    override async *stream<R>(
        compiledQuery: CompiledQuery,
        chunkSize: number,
        options?: AbortableOperationOptions,
    ): AsyncIterableIterator<QueryResult<R>> {
        if (this.isMutationNode(compiledQuery.query)) {
            throw createNotSupportedError('Streaming is only supported for select queries');
        }

        const signal = options?.signal;
        signal?.throwIfAborted();

        // if the query is a raw query, we need to carry over the parameters
        const queryParams = (compiledQuery as any).$raw ? compiledQuery.parameters : undefined;

        // settles when the signal aborts; never rejects
        let onAbort: (() => void) | undefined;
        const aborted = signal
            ? new Promise<typeof ABORTED>((resolve) => {
                  onAbort = () => resolve(ABORTED);
                  signal.addEventListener('abort', onAbort, { once: true });
              })
            : undefined;

        // work that was still running on (or acquiring) the connection when the signal aborted
        let abandoned: Promise<unknown> | undefined;

        // waits for the promise, or throws the abort reason as soon as the signal aborts
        const untilAborted = async <T>(promise: Promise<T>): Promise<T> => {
            if (!aborted) {
                return promise;
            }
            const result = await Promise.race([promise, aborted]);
            if (result === ABORTED) {
                abandoned = promise;
                throw signal!.reason;
            }
            return result as T;
        };

        const acquiring = this.acquireConnection(options);
        let held: { connection: DatabaseConnection; release: () => void } | undefined;
        let iterator: AsyncIterableIterator<QueryResult<R>> | undefined;
        let finalCompiledQuery: CompiledQuery | undefined;
        try {
            held = await untilAborted(acquiring);
            const { connection } = held;

            // run `onKyselyQuery` hooks to get the final query node to stream
            const capturedQueries: RootOperationNode[] = [];
            const hookResult = await untilAborted(
                this.proceedQueryWithKyselyInterceptors(
                    connection,
                    compiledQuery.query,
                    queryParams,
                    compiledQuery.queryId,
                    async (q) => {
                        capturedQueries.push(q);
                        return { rows: [] };
                    },
                ),
            );

            if (capturedQueries.length === 0) {
                // hooks produced a result without proceeding, yield it as a single chunk
                if (hookResult.rows.length > 0) {
                    yield hookResult as QueryResult<R>;
                }
                return;
            }

            if (capturedQueries.length > 1) {
                throw createNotSupportedError(
                    'Cannot stream a query whose "onKyselyQuery" hooks proceed with more than one query',
                );
            }

            // run query node processors: name mapping, temp alias renaming, etc.
            const finalQuery = this.processQueryNode(capturedQueries[0]!);
            finalCompiledQuery = this.compileQuery(finalQuery, compiledQuery.queryId);
            if (queryParams) {
                finalCompiledQuery = { ...finalCompiledQuery, parameters: queryParams };
            }

            signal?.throwIfAborted();
            iterator = connection.streamQuery<R>(finalCompiledQuery, chunkSize, options);
            while (true) {
                const next = await untilAborted(iterator.next());
                if (next.done) {
                    break;
                }
                yield next.value;
                // the signal may have aborted while the consumer was handling the chunk
                signal?.throwIfAborted();
            }
        } catch (err) {
            if (err instanceof ORMError || (signal?.aborted && err === signal.reason)) {
                throw err;
            }
            const failedQuery = finalCompiledQuery ?? compiledQuery;
            throw createDBQueryError(`Failed to stream query: ${err}`, err, failedQuery.sql, failedQuery.parameters);
        } finally {
            if (onAbort) {
                signal!.removeEventListener('abort', onAbort);
            }

            const cleanup = async () => {
                const ignore = () => {};
                // the connection can only be released once nothing is running on it anymore
                await abandoned?.catch(ignore);
                const connection = held ?? (await acquiring.catch(() => undefined));
                try {
                    await iterator?.return?.();
                } catch {
                    // the stream failed or is already closed
                } finally {
                    connection?.release();
                }
            };

            if (abandoned) {
                // don't keep the aborted caller waiting
                void cleanup().catch((err) => console.error(`Failed to clean up an aborted stream: ${err}`));
            } else {
                await cleanup();
            }
        }
    }

    /**
     * Acquires a connection that's held until the returned `release` function is called.
     */
    private acquireConnection(
        options?: AbortableOperationOptions,
    ): Promise<{ connection: DatabaseConnection; release: () => void }> {
        return new Promise((resolve, reject) => {
            let release!: () => void;
            const released = new Promise<void>((r) => (release = r));
            this.provideConnection(async (connection) => {
                resolve({ connection, release });
                await released;
            }, options).catch(reject);
        });
    }

    // #endregion

    // #region kysely interceptors

    private async proceedQueryWithKyselyInterceptors(
        connection: DatabaseConnection,
        queryNode: RootOperationNode,
        parameters: readonly unknown[] | undefined,
        queryId: QueryId,
        // what the innermost `proceed` does, running the query by default
        finalProceed?: (query: RootOperationNode) => Promise<QueryResult<any>>,
    ) {
        const proceed =
            finalProceed ?? ((q: RootOperationNode) => this.proceedQuery(connection, q, parameters, queryId));

        const hooks: OnKyselyQueryCallback<SchemaDef>[] = [];
        // tsc perf
        for (const plugin of this.client.$options.plugins ?? []) {
            if (plugin.onKyselyQuery) {
                hooks.push(plugin.onKyselyQuery.bind(plugin));
            }
        }

        if (hooks.length === 0) {
            return proceed(queryNode);
        }

        // the transaction this query was started in, if any
        const queryTransaction = this.driver.getTransactionToken(connection);

        // Calls the hook at `index`, giving it a client that runs on the connection this query holds.
        // Each hook gets its own client and provider, see `HeldConnectionProvider` for why.
        const callHook = async (
            index: number,
            query: RootOperationNode,
            fallback: ConnectionProvider,
        ): Promise<any> => {
            // the transaction the connection is in right now; it can be one that an outer hook started
            // around its `proceed` call
            const transaction = this.driver.getTransactionToken(connection);
            if (queryTransaction && transaction !== queryTransaction) {
                // The query was started in a transaction that has ended since, because the code that
                // started the query did not await it. The connection may be back in the pool, or in
                // another transaction by now: neither the remaining hooks nor the statement may use it.
                throw new Error('Transaction has already ended');
            }
            if (index < 0) {
                return proceed(query);
            }
            const heldConnection = new HeldConnectionProvider(
                connection,
                fallback,
                transaction && ((c) => c === connection && this.driver.getTransactionToken(c) === transaction),
            );
            try {
                return await hooks[index]!({
                    client: this.createHookClient(heldConnection, transaction !== undefined),
                    schema: this.client.$schema,
                    query,
                    // the next hook's provider falls back to this hook's provider
                    proceed: (q: RootOperationNode) => callHook(index - 1, q, heldConnection),
                });
            } finally {
                await heldConnection.release();
            }
        };

        // the last plugin's hook is the outermost
        return callHook(hooks.length - 1, queryNode, this.connectionProvider);
    }

    /**
     * Whether this executor runs on a connection it was handed rather than one from the pool, so
     * clients derived from its client must get their connection through it too.
     */
    get holdsConnection(): boolean {
        const provider = this.connectionProvider;
        return (
            provider instanceof HeldConnectionProvider ||
            // the executor of a client derived from such a client gets its connection through its base's
            (provider instanceof ZenStackQueryExecutor && provider.holdsConnection)
        );
    }

    /**
     * Makes the client given to `onKyselyQuery` hooks: this executor's client, with its plugins and
     * auth, but running on the given held connection.
     */
    private createHookClient(heldConnection: HeldConnectionProvider, inTx: boolean) {
        const hookExecutor = this.withConnectionProvider(heldConnection);
        if (inTx) {
            // in sync with the in-transaction status so a `$transaction` in a hook doesn't start a nested one
            hookExecutor.client.forceTransaction();
        }
        return hookExecutor.client.$contract;
    }

    private async proceedQuery(
        connection: DatabaseConnection,
        query: RootOperationNode,
        parameters: readonly unknown[] | undefined,
        queryId: QueryId,
    ) {
        if (this.suppressMutationHooks || !this.isMutationNode(query) || !this.hasEntityMutationPlugins) {
            // no need to handle mutation hooks, just proceed
            return this.internalExecuteQuery(query, connection, queryId, parameters);
        }

        let preUpdateIds: Record<string, unknown>[] | undefined;
        const mutationModel = this.getMutationModel(query);
        const needLoadAfterMutationEntities =
            (InsertQueryNode.is(query) || UpdateQueryNode.is(query)) &&
            this.hasEntityMutationPluginsWithAfterMutationHooks;

        if (needLoadAfterMutationEntities) {
            if (this.dialect.supportsReturning) {
                // need to make sure the query node has "returnAll" for insert and update queries
                // so that after-mutation hooks can get the mutated entities with all fields
                query = {
                    ...query,
                    returning: ReturningNode.create([SelectionNode.createSelectAll()]),
                };
            } else {
                if (UpdateQueryNode.is(query)) {
                    // if we're updating and the dialect doesn't support RETURNING, need to load
                    // entity IDs before the update in so we can use them to load the entities
                    // after the update
                    preUpdateIds = await this.getPreUpdateIds(mutationModel, query, connection);
                }
            }
        }

        // the client passed to hooks needs to be in sync with current in-transaction
        // status so that it doesn't try to create a nested one
        const currentlyInTx = this.driver.isTransactionConnection(connection);

        const connectionClient = this.createClientForConnection(connection, currentlyInTx);

        const mutationInfo = this.getMutationInfo(query);

        // cache already loaded before-mutation entities
        let beforeMutationEntities: Record<string, unknown>[] | undefined;
        const loadBeforeMutationEntities = async () => {
            if (beforeMutationEntities === undefined && (UpdateQueryNode.is(query) || DeleteQueryNode.is(query))) {
                beforeMutationEntities = await this.loadEntities(
                    mutationInfo.model,
                    mutationInfo.where,
                    connection,
                    undefined,
                );
            }
            return beforeMutationEntities;
        };

        // call before mutation hooks
        await this.callBeforeMutationHooks({
            queryNode: query,
            mutationInfo,
            loadBeforeMutationEntities,
            client: connectionClient,
            queryId,
        });

        // execute the final query
        const result = await this.internalExecuteQuery(query, connection, queryId, parameters);

        let afterMutationEntities: Record<string, unknown>[] | undefined;
        if (needLoadAfterMutationEntities) {
            afterMutationEntities = await this.loadAfterMutationEntities(
                mutationInfo,
                query,
                result,
                connection,
                preUpdateIds,
            );
        }

        const baseArgs: CallAfterMutationHooksArgs = {
            queryResult: result,
            queryNode: query,
            mutationInfo,
            filterFor: 'all',
            client: connectionClient,
            connection,
            queryId,
            beforeMutationEntities,
            afterMutationEntities,
        };

        if (!this.driver.isTransactionConnection(connection)) {
            // not in a transaction, just call all after-mutation hooks
            await this.callAfterMutationHooks({
                ...baseArgs,
                filterFor: 'all',
            });
        } else {
            // run after-mutation hooks that are requested to be run inside tx
            await this.callAfterMutationHooks({
                ...baseArgs,
                filterFor: 'inTx',
            });

            // register other after-mutation hooks to be run after the tx is committed
            this.driver.registerTransactionCommitCallback(connection, () =>
                this.callAfterMutationHooks({
                    ...baseArgs,
                    filterFor: 'outTx',
                }),
            );
        }

        return result;
    }

    // #endregion

    // #region before and after mutation hooks

    private async callBeforeMutationHooks(args: CallBeforeMutationHooksArgs) {
        const { queryNode, mutationInfo, loadBeforeMutationEntities, client, queryId } = args;

        if (this.options.plugins) {
            for (const plugin of this.options.plugins) {
                const onEntityMutation = plugin.onEntityMutation;
                if (!onEntityMutation) {
                    continue;
                }

                // all-model hook
                if (onEntityMutation['$all']?.beforeEntityMutation) {
                    await onEntityMutation['$all'].beforeEntityMutation({
                        model: mutationInfo.model,
                        action: mutationInfo.action,
                        queryNode,
                        loadBeforeMutationEntities,
                        client,
                        queryId,
                    });
                }

                // per-model hook
                const modelHooks = (onEntityMutation as Record<string, any>)[mutationInfo.model];
                if (modelHooks?.beforeEntityMutation) {
                    await modelHooks.beforeEntityMutation({
                        model: mutationInfo.model,
                        action: mutationInfo.action,
                        queryNode,
                        loadBeforeMutationEntities,
                        client,
                        queryId,
                    });
                }
            }
        }
    }

    private async callAfterMutationHooks(args: CallAfterMutationHooksArgs) {
        const { queryNode, mutationInfo, client, filterFor, queryId, beforeMutationEntities, afterMutationEntities } =
            args;

        const hooks: AfterEntityMutationCallback<SchemaDef>[] = [];

        for (const plugin of this.options.plugins ?? []) {
            const onEntityMutation = plugin.onEntityMutation;

            if (!onEntityMutation) {
                continue;
            }

            // all-model hook
            if (onEntityMutation['$all']?.afterEntityMutation) {
                const runInTx = onEntityMutation['$all'].runAfterMutationWithinTransaction ?? false;
                if (filterFor === 'all' || (filterFor === 'inTx' && runInTx) || (filterFor === 'outTx' && !runInTx)) {
                    hooks.push(onEntityMutation['$all'].afterEntityMutation.bind(plugin));
                }
            }

            // per-model hook
            const modelHooks = (onEntityMutation as Record<string, any>)[mutationInfo.model];
            if (modelHooks?.afterEntityMutation) {
                const runInTx = modelHooks.runAfterMutationWithinTransaction ?? false;
                if (filterFor === 'all' || (filterFor === 'inTx' && runInTx) || (filterFor === 'outTx' && !runInTx)) {
                    hooks.push(modelHooks.afterEntityMutation.bind(plugin));
                }
            }
        }

        if (hooks.length === 0) {
            return;
        }

        for (const hook of hooks) {
            await hook({
                model: mutationInfo.model,
                action: mutationInfo.action,
                queryNode,
                loadAfterMutationEntities: () => Promise.resolve(afterMutationEntities),
                beforeMutationEntities,
                client,
                queryId,
            });
        }
    }

    private async loadAfterMutationEntities(
        mutationInfo: MutationInfo,
        queryNode: OperationNode,
        queryResult: QueryResult<unknown>,
        connection: DatabaseConnection,
        preUpdateIds: Record<string, unknown>[] | undefined,
    ): Promise<Record<string, unknown>[] | undefined> {
        if (mutationInfo.action === 'delete') {
            return undefined;
        }

        if (this.dialect.supportsReturning) {
            // entities are returned in the query result; shallow-copy the rows so that
            // hooks (which may run after the ORM has post-processed the query result
            // in place, e.g., when deferred to after transaction commit) always see
            // raw database rows
            return (queryResult.rows as Record<string, unknown>[]).map((row) => ({ ...row }));
        } else {
            const mutatedIds = InsertQueryNode.is(queryNode)
                ? this.getInsertIds(mutationInfo.model, queryNode, queryResult)
                : preUpdateIds;

            if (mutatedIds && mutatedIds.length === 0) {
                // zero rows matched (e.g. a policy-denied or genuinely empty
                // updateMany/deleteMany) — nothing to reload, and NOT the "can't
                // determine ids at all" case below, so don't warn.
                return [];
            }

            if (mutatedIds) {
                const idFields = requireIdFields(this.client.$schema, mutationInfo.model);
                const eb = expressionBuilder<any, any>();
                const filter = eb(
                    // @ts-ignore
                    eb.refTuple(...idFields),
                    'in',
                    mutatedIds.map((idObj) =>
                        eb.tuple(
                            // @ts-ignore
                            ...idFields.map((idField) => eb.val(idObj[idField] as any)),
                        ),
                    ),
                );
                const entities = await this.loadEntities(
                    mutationInfo.model,
                    WhereNode.create(filter.toOperationNode()),
                    connection,
                    undefined,
                );
                return entities;
            } else {
                console.warn(
                    `Unable to load after-mutation entities for hooks: model "${mutationInfo.model}", operation "${mutationInfo.action}".
This happens when the following conditions are met:

1. The database does not support RETURNING clause for INSERT/UPDATE, e.g., MySQL.
2. The mutation creates or updates multiple entities at once.
3. For create: the model does not have all ID fields explicitly set in the mutation data.
4. For update: the mutation modifies ID fields.

In such cases, ZenStack cannot reliably determine the IDs of the mutated entities to reload them.
`,
                );
                return [];
            }
        }
    }

    private async getPreUpdateIds(mutationModel: string, query: UpdateQueryNode, connection: DatabaseConnection) {
        // Get the ID fields for this model
        const idFields = requireIdFields(this.client.$schema, mutationModel);

        // Check if the update modifies any ID fields
        if (query.updates) {
            for (const update of query.updates) {
                if (ColumnUpdateNode.is(update)) {
                    // Extract the column name from the update
                    const columnNode = update.column;
                    if (ColumnNode.is(columnNode)) {
                        const columnName = columnNode.column.name;
                        if (idFields.includes(columnName)) {
                            // ID field is being updated, return undefined
                            return undefined;
                        }
                    }
                }
            }
        }

        // No ID fields are being updated, load the entities
        return await this.loadEntities(this.getMutationModel(query), query.where, connection, idFields);
    }

    private getInsertIds(
        mutationModel: string,
        query: InsertQueryNode,
        queryResult: QueryResult<unknown>,
    ): Record<string, unknown>[] | undefined {
        const idFields = requireIdFields(this.client.$schema, mutationModel);

        if (
            InsertQueryNode.is(query) &&
            queryResult.numAffectedRows === 1n &&
            queryResult.insertId &&
            idFields.length === 1
        ) {
            // single row creation, return the insertId directly
            return [
                {
                    [idFields[0]!]: queryResult.insertId,
                },
            ];
        }

        const columns = query.columns;
        if (!columns) {
            return undefined;
        }

        const values = query.values;
        if (!values || !ValuesNode.is(values)) {
            return undefined;
        }

        // Extract ID values for each row
        const allIds: Record<string, unknown>[] = [];
        for (const valuesItem of values.values) {
            const rowIds: Record<string, unknown> = {};

            if (PrimitiveValueListNode.is(valuesItem)) {
                // PrimitiveValueListNode case
                invariant(valuesItem.values.length === columns.length, 'Values count must match columns count');
                for (const idField of idFields) {
                    const colIndex = columns.findIndex((col) => col.column.name === idField);
                    if (colIndex === -1) {
                        // ID field not included in insert columns
                        return undefined;
                    }
                    rowIds[idField] = valuesItem.values[colIndex];
                }
            } else {
                // ValueListNode case
                invariant(valuesItem.values.length === columns.length, 'Values count must match columns count');
                for (const idField of idFields) {
                    const colIndex = columns.findIndex((col) => col.column.name === idField);
                    if (colIndex === -1) {
                        // ID field not included in insert columns
                        return undefined;
                    }
                    const valueNode = valuesItem.values[colIndex];
                    if (!valueNode || !ValueNode.is(valueNode)) {
                        // not a literal value
                        return undefined;
                    }
                    rowIds[idField] = valueNode.value;
                }
            }

            allIds.push(rowIds);
        }

        return allIds;
    }

    private async loadEntities(
        model: string,
        where: WhereNode | undefined,
        connection: DatabaseConnection,
        fieldsToLoad: readonly string[] | undefined,
    ): Promise<Record<string, unknown>[]> {
        let selectQuery = this.kysely.selectFrom(model);
        if (fieldsToLoad) {
            selectQuery = selectQuery.select(fieldsToLoad);
        } else {
            selectQuery = selectQuery.selectAll();
        }
        let selectQueryNode = selectQuery.toOperationNode() as SelectQueryNode;
        selectQueryNode = {
            ...selectQueryNode,
            where: this.andNodes(selectQueryNode.where, where),
        };
        // execute the query directly with the given connection to avoid triggering
        // any other side effects
        const result = await this.internalExecuteQuery(selectQueryNode, connection);
        return result.rows as Record<string, unknown>[];
    }

    // #endregion

    // #region utilities

    private getMutationInfo(queryNode: MutationQueryNode): MutationInfo {
        const model = this.getMutationModel(queryNode);
        const { action, where } = match(queryNode)
            .when(InsertQueryNode.is, () => ({
                action: 'create' as const,
                where: undefined,
            }))
            .when(UpdateQueryNode.is, (node) => ({
                action: 'update' as const,
                where: node.where,
            }))
            .when(DeleteQueryNode.is, (node) => ({
                action: 'delete' as const,
                where: node.where,
            }))
            .exhaustive();

        return { model, action, where };
    }

    private isMutationNode(queryNode: RootOperationNode): queryNode is MutationQueryNode {
        return InsertQueryNode.is(queryNode) || UpdateQueryNode.is(queryNode) || DeleteQueryNode.is(queryNode);
    }

    private getMutationModel(queryNode: OperationNode): string {
        return match(queryNode)
            .when(InsertQueryNode.is, (node) => {
                invariant(node.into, 'InsertQueryNode must have an into clause');
                return node.into.table.identifier.name;
            })
            .when(UpdateQueryNode.is, (node) => {
                invariant(node.table, 'UpdateQueryNode must have a table');
                const { node: tableNode } = stripAlias(node.table);
                invariant(TableNode.is(tableNode), 'UpdateQueryNode must use a TableNode');
                return tableNode.table.identifier.name;
            })
            .when(DeleteQueryNode.is, (node) => {
                invariant(node.from.froms.length === 1, 'Delete query must have exactly one from table');
                const { node: tableNode } = stripAlias(node.from.froms[0]!);
                invariant(TableNode.is(tableNode), 'DeleteQueryNode must use a TableNode');
                return tableNode.table.identifier.name;
            })
            .otherwise((node) => {
                throw createInternalError(`Invalid query node: ${node}`);
            }) as string;
    }

    private processQueryNode<Node extends RootOperationNode>(query: Node): Node {
        let result = query;
        result = this.processNameMapping(result);
        result = this.processTempAlias(result);
        return result;
    }

    private processNameMapping<Node extends RootOperationNode>(query: Node): Node {
        return this.nameMapper?.transformNode(query) ?? query;
    }

    private processTempAlias<Node extends RootOperationNode>(query: Node): Node {
        return new TempAliasTransformer({
            mode: this.options.useCompactAliasNames === false ? 'compactLongNames' : 'alwaysCompact',
        }).run(query);
    }

    private createClientForConnection(connection: DatabaseConnection, inTx: boolean) {
        const innerExecutor = this.withConnectionProvider(new SingleConnectionProvider(connection));
        innerExecutor.suppressMutationHooks = true;
        const innerClient = this.client.withExecutor(innerExecutor);
        if (inTx) {
            innerClient.forceTransaction();
        }
        return innerClient.$contract;
    }

    private andNodes(condition1: WhereNode | undefined, condition2: WhereNode | undefined) {
        if (condition1 && condition2) {
            return WhereNode.create(AndNode.create(condition1, condition2));
        } else if (condition1) {
            return WhereNode.create(condition1);
        } else {
            return condition2;
        }
    }

    private async internalExecuteQuery(
        query: RootOperationNode,
        connection: DatabaseConnection,
        queryId?: QueryId,
        parameters?: readonly unknown[],
    ) {
        // run query node processors: name mapping, temp alias renaming, etc.
        const finalQuery = this.processQueryNode(query);

        // inherit the original queryId
        let compiledQuery = this.compileQuery(finalQuery, queryId ?? createQueryId());
        if (parameters) {
            compiledQuery = { ...compiledQuery, parameters: parameters };
        }

        const trackSlowQuery = this.options.diagnostics !== undefined;
        const startTimestamp = trackSlowQuery ? performance.now() : undefined;
        const startedAt = trackSlowQuery ? new Date() : undefined;

        try {
            const result = await connection.executeQuery<any>(compiledQuery);

            if (startTimestamp !== undefined) {
                this.trackSlowQuery(compiledQuery, startTimestamp, startedAt!);
            }

            return this.ensureProperQueryResult(compiledQuery.query, result);
        } catch (err) {
            throw createDBQueryError(
                `Failed to execute query: ${err}`,
                err,
                compiledQuery.sql,
                compiledQuery.parameters,
            );
        }
    }

    private trackSlowQuery(compiledQuery: CompiledQuery, startTimestamp: number, startedAt: Date) {
        const durationMs = performance.now() - startTimestamp;
        const thresholdMs = this.options.diagnostics?.slowQueryThresholdMs;
        if (thresholdMs === undefined || durationMs < thresholdMs) {
            return;
        }

        const slowQueries = this.client.slowQueries;
        const maxRecords = this.options.diagnostics?.slowQueryMaxRecords ?? DEFAULT_MAX_SLOW_RECORDS;
        if (maxRecords <= 0) {
            return;
        }

        const queryInfo = { startedAt, durationMs, sql: compiledQuery.sql };

        if (slowQueries.length >= maxRecords) {
            // find and remove the entry with the lowest duration
            let minIndex = 0;
            for (let i = 1; i < slowQueries.length; i++) {
                if (slowQueries[i]!.durationMs < slowQueries[minIndex]!.durationMs) {
                    minIndex = i;
                }
            }
            // only replace if the new query is slower than the minimum
            if (durationMs > slowQueries[minIndex]!.durationMs) {
                slowQueries[minIndex] = queryInfo;
            }
        } else {
            slowQueries.push(queryInfo);
        }
    }

    private ensureProperQueryResult(query: RootOperationNode, result: QueryResult<any>) {
        let finalResult = result;

        if (this.isMutationNode(query)) {
            // Kysely dialects don't consistently set numAffectedRows, so we fix it here
            // to simplify the consumer's code
            finalResult = {
                ...result,
                numAffectedRows: result.numAffectedRows ?? BigInt(result.rows.length),
            };
        }

        return finalResult;
    }

    // #endregion

    // #region other overrides

    override withPlugin(plugin: KyselyPlugin) {
        return new ZenStackQueryExecutor(
            this.client,
            this.driver,
            this.compiler,
            this.adapter,
            this.connectionProvider,
            [...this.plugins, plugin],
            this.suppressMutationHooks,
            this.nameMapper,
        );
    }

    override withPlugins(plugins: ReadonlyArray<KyselyPlugin>) {
        return new ZenStackQueryExecutor(
            this.client,
            this.driver,
            this.compiler,
            this.adapter,
            this.connectionProvider,
            [...this.plugins, ...plugins],
            this.suppressMutationHooks,
            this.nameMapper,
        );
    }

    override withPluginAtFront(plugin: KyselyPlugin) {
        return new ZenStackQueryExecutor(
            this.client,
            this.driver,
            this.compiler,
            this.adapter,
            this.connectionProvider,
            [plugin, ...this.plugins],
            this.suppressMutationHooks,
            this.nameMapper,
        );
    }

    override withoutPlugins() {
        return new ZenStackQueryExecutor(
            this.client,
            this.driver,
            this.compiler,
            this.adapter,
            this.connectionProvider,
            [],
            this.suppressMutationHooks,
            this.nameMapper,
        );
    }

    override withConnectionProvider(connectionProvider: ConnectionProvider) {
        const newExecutor = new ZenStackQueryExecutor(
            this.client,
            this.driver,
            this.compiler,
            this.adapter,
            connectionProvider,
            this.plugins as KyselyPlugin[],
            this.suppressMutationHooks,
            this.nameMapper,
        );
        // replace client with a new one associated with the new executor
        newExecutor.client = this.client.withExecutor(newExecutor);
        return newExecutor;
    }

    // #endregion
}
