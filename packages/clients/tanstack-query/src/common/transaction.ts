import type { Logger } from '@zenstackhq/client-helpers';
import { createInvalidator, TRANSACTION_ROUTE_PREFIX, type InvalidateFunc } from '@zenstackhq/client-helpers';
import { fetcher, marshal, type FetchFn } from '@zenstackhq/client-helpers/fetch';
import type { TransactionOperation } from '@zenstackhq/client-helpers';
import { CoreReadOperations } from '@zenstackhq/orm/constants';
import type { SchemaDef } from '@zenstackhq/schema';

/**
 * Builds the mutation function for a sequential transaction request.
 */
export function makeTransactionMutationFn<Schema extends SchemaDef>(endpoint: string, fetch: FetchFn | undefined) {
    return (operations: TransactionOperation<Schema>[]) => {
        const reqUrl = `${endpoint}/${TRANSACTION_ROUTE_PREFIX}/sequential`;
        const fetchInit = {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: marshal({ ops: operations }),
        };
        return fetcher<unknown[]>(reqUrl, fetchInit, fetch);
    };
}

/**
 * Builds the `onSuccess` handler for a sequential transaction mutation that invalidates
 * all queries affected by the operations in the transaction.
 *
 * @param schema The schema definition.
 * @param invalidateFunc Function that invalidates queries matching a predicate.
 * @param logging Logging option.
 * @param origOnSuccess The user-provided `onSuccess` callback to call after invalidation.
 */
export function makeTransactionOnSuccess(
    schema: SchemaDef,
    invalidateFunc: InvalidateFunc,
    logging: Logger | undefined,
    origOnSuccess: ((...args: any[]) => any) | undefined,
) {
    return async (...args: any[]) => {
        const variables = Array.isArray(args[1]) ? args[1] : [];
        for (const op of variables) {
            if (typeof op?.model !== 'string' || typeof op?.op !== 'string') {
                continue;
            }
            // read-only ops don't mutate state, so they don't trigger invalidation
            if (CoreReadOperations.includes(op.op)) {
                continue;
            }
            const invalidator = createInvalidator(op.model, op.op, schema, invalidateFunc, logging);
            // pass op.args as mutation variables so the invalidator can analyze nested writes
            await invalidator(args[0], op.args, args[2]);
        }
        await origOnSuccess?.(...args);
    };
}
