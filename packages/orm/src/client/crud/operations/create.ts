import type { SchemaDef } from '@zenstackhq/schema';
import { match } from 'ts-pattern';
import { createRejectedByPolicyError, ORMError, RejectedByPolicyReason } from '../../errors';
import { ZenStackQueryExecutor } from '../../executor/zenstack-query-executor';
import { getIdValues } from '../../query-utils';
import { BaseOperationHandler } from './base';

export class CreateOperationHandler<Schema extends SchemaDef> extends BaseOperationHandler<Schema> {
    async handle(operation: 'create' | 'createMany' | 'createManyAndReturn', args: unknown | undefined) {
        // normalize args to strip `undefined` fields
        const normalizedArgs = this.normalizeArgs(args);

        return match(operation)
            .with('create', () => this.runCreate(this.inputValidator.validateCreateArgs(this.model, normalizedArgs)))
            .with('createMany', () => {
                return this.runCreateMany(this.inputValidator.validateCreateManyArgs(this.model, normalizedArgs));
            })
            .with('createManyAndReturn', () => {
                return this.runCreateManyAndReturn(
                    this.inputValidator.validateCreateManyAndReturnArgs(this.model, normalizedArgs),
                );
            })
            .exhaustive();
    }

    private async runCreate(args: any) {
        // analyze if the create involves nested creates
        const needsNestedCreate = this.needsNestedCreate(args.data);

        // Analyze if we need to read back the created record, or just return the create result. With
        // nested creates, policies have to be checked by reading back after those are done, because
        // read policies can depend on the related records. The same goes for entity mutation hooks: see
        // `mayInvolveEntityMutationHooks`.
        const { needReadBack, selectedFields } = this.mutationNeedsReadBack(
            this.model,
            args,
            !needsNestedCreate && !this.mayInvolveEntityMutationHooks,
        );

        // whether policy enforcement checks that the record is readable as part of the insert
        const policyChecksInsert = this.hasPolicyEnabled && !needReadBack && !needsNestedCreate;

        // With `policyChecksInsert`, the transaction has to be started here: otherwise the query executor
        // starts one for the insert, and rolls it back when the record is not readable.
        const needsTransaction = needReadBack || needsNestedCreate || policyChecksInsert;

        const result = await this.safeTransactionIf(needsTransaction, async (tx) => {
            let createResult: unknown;
            try {
                createResult = await this.create(tx, this.model, args.data, undefined, false, selectedFields);
            } catch (err) {
                if (policyChecksInsert && this.isCannotReadBackError(err)) {
                    // the record is created but not readable: keep it, the error is thrown below
                    return undefined;
                }
                throw err;
            }

            if (needReadBack) {
                return this.readUnique(tx, this.model, {
                    select: args.select,
                    include: args.include,
                    omit: args.omit,
                    where: getIdValues(this.schema, this.model, createResult) as any,
                });
            } else {
                return createResult;
            }
        });

        if (!result && this.hasPolicyEnabled) {
            throw createRejectedByPolicyError(
                this.model,
                RejectedByPolicyReason.CANNOT_READ_BACK,
                `result is not allowed to be read back`,
            );
        }

        return result;
    }

    /**
     * Whether the create may trigger entity mutation hooks, or be made by one. Letting policy enforcement
     * check the insert is not safe then:
     * - The client given to a hook that runs after commit is still marked as being in a transaction. We
     *   wouldn't start one, so the query executor would, and it'd roll back an unreadable record.
     * - A hook's own create can fail with the same error as the insert. That has to roll everything back,
     *   but we couldn't tell it from the insert's error.
     */
    private get mayInvolveEntityMutationHooks() {
        const executor = this.kysely.getExecutor();
        return (
            (this.options.plugins ?? []).some((plugin) => plugin.onEntityMutation) ||
            // a hook's client, which may have had the hook's plugin removed
            (executor instanceof ZenStackQueryExecutor && executor.mutationHooksSuppressed)
        );
    }

    private isCannotReadBackError(err: unknown) {
        return (
            err instanceof ORMError &&
            err.rejectedByPolicyReason === RejectedByPolicyReason.CANNOT_READ_BACK &&
            err.model === this.model
        );
    }

    private runCreateMany(args?: any) {
        if (args === undefined) {
            return { count: 0 };
        }

        // analyze if the create involves nested creates
        const needsNestedCreate = this.needsNestedCreate(args.data);

        return this.safeTransactionIf(needsNestedCreate, (tx) => this.createMany(tx, this.model, args, false));
    }

    private async runCreateManyAndReturn(args?: any) {
        if (args === undefined) {
            return [];
        }

        // analyze if we need to read back the created record, or just return the create result
        const { needReadBack, selectedFields } = this.mutationNeedsReadBack(this.model, args);

        // analyze if the create involves nested creates
        const needsNestedCreate = this.needsNestedCreate(args.data);

        return this.safeTransactionIf(needReadBack || needsNestedCreate, async (tx) => {
            const createResult = await this.createMany(tx, this.model, args, true, undefined, selectedFields);

            if (needReadBack) {
                return this.read(
                    tx,
                    this.model,
                    {
                        select: args.select,
                        omit: args.omit,
                        where: {
                            OR: createResult.map((item) => getIdValues(this.schema, this.model, item) as any),
                        },
                    } as any, // TODO: fix type
                );
            } else {
                return createResult;
            }
        });
    }

    private needsNestedCreate(data: any) {
        const modelDef = this.requireModel(this.model);
        if (modelDef.baseModel) {
            // involve delegate base models
            return true;
        }

        // has relation manipulation in the payload
        const hasRelation = Object.entries(data).some(([field, value]) => {
            const fieldDef = this.getField(this.model, field);
            return fieldDef?.relation && value !== undefined;
        });
        if (hasRelation) {
            return true;
        }

        return false;
    }
}
