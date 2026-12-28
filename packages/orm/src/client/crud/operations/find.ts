import type { SchemaDef } from '@zenstackhq/schema';
import { createQueryId } from 'kysely';
import { createNotSupportedError } from '../../errors';
import { BaseOperationHandler, type CoreCrudOperations } from './base';

/**
 * Default number of rows the driver fetches per round trip when streaming (where the driver supports it).
 */
export const DEFAULT_STREAM_CHUNK_SIZE = 100;

export class FindOperationHandler<Schema extends SchemaDef> extends BaseOperationHandler<Schema> {
    async handle(operation: CoreCrudOperations, args: unknown, validateArgs = true): Promise<unknown> {
        // normalize args to strip `undefined` fields
        const normalizedArgs = this.normalizeArgs(args);

        const findOne = operation === 'findFirst' || operation === 'findUnique';

        // parse args
        let parsedArgs = validateArgs
            ? this.inputValidator.validateFindArgs(
                  this.model,
                  normalizedArgs,
                  operation as 'findFirst' | 'findUnique' | 'findMany',
              )
            : (normalizedArgs as any);

        if (findOne) {
            // ensure "limit 1"
            parsedArgs = parsedArgs ?? {};
            parsedArgs.take = 1;
        }

        // run query
        const result = await this.read(this.client.$qb, this.model, parsedArgs);

        const finalResult = findOne ? (result[0] ?? null) : result;
        return finalResult;
    }

    /**
     * Streams the raw rows of a `findMany`-style query from the database driver, one row at a time.
     * Takes the same args as `findMany`. Rows are yielded before result processing.
     */
    async *stream(args: unknown, chunkSize = DEFAULT_STREAM_CHUNK_SIZE, signal?: AbortSignal): AsyncGenerator<unknown> {
        const normalizedArgs = this.normalizeArgs(args);
        const parsedArgs = this.inputValidator.validateFindArgs(this.model, normalizedArgs, 'findMany') as any;

        if (typeof parsedArgs?.take === 'number' && parsedArgs.take < 0) {
            // a negative take reads rows in reverse and needs the full result to restore their order
            throw createNotSupportedError('Negative "take" is not supported when streaming');
        }

        const query = this.buildReadQuery(this.model, parsedArgs);
        const executor = this.client.$qb.getExecutor();
        const compiled = executor.compileQuery(query.toOperationNode(), createQueryId());

        for await (const chunk of executor.stream(compiled, chunkSize, signal ? { signal } : undefined)) {
            for (const row of chunk.rows) {
                // a chunk can hold many rows; stop handing them out once aborted
                signal?.throwIfAborted();
                yield row;
            }
        }
    }
}
