import type { SchemaDef } from '@zenstackhq/schema';
import { match } from 'ts-pattern';
import { enumerate } from '@zenstackhq/common-helpers';
import { createInvalidInputError, createRejectedByPolicyError, RejectedByPolicyReason } from '../../errors';
import { getIdValues, getUniqueFields } from '../../query-utils';
import { BaseOperationHandler } from './base';

export class CreateOperationHandler<Schema extends SchemaDef> extends BaseOperationHandler<Schema> {
    async handle(operation: 'create' | 'createMany' | 'createManyAndReturn' | 'upsertMany', args: unknown | undefined) {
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
            .with('upsertMany', () => {
                return this.runUpsertMany(this.inputValidator.validateUpsertManyArgs(this.model, normalizedArgs));
            })
            .exhaustive();
    }

    private async runCreate(args: any) {
        // analyze if we need to read back the created record, or just return the create result
        const { needReadBack, selectedFields } = this.mutationNeedsReadBack(this.model, args);

        // analyze if the create involves nested creates
        const needsNestedCreate = this.needsNestedCreate(args.data);

        const result = await this.safeTransactionIf(needReadBack || needsNestedCreate, async (tx) => {
            const createResult = await this.create(tx, this.model, args.data, undefined, false, selectedFields);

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

    private async runUpsertMany(args: any) {
        const rows: Record<string, unknown>[] = enumerate(args.data);
        if (rows.length === 0) {
            return { count: 0 };
        }

        // resolve the conflict target's fields from the unique constraint name
        const constraint = getUniqueFields(this.schema, this.model).find((uf) => uf.name === args.by);
        if (!constraint) {
            throw createInvalidInputError(`"${args.by}" is not a unique constraint`, this.model);
        }
        const by = 'def' in constraint ? [constraint.name] : Object.keys(constraint.defs);

        let update: string[];
        if (args.update) {
            // explicitly selected fields
            update = Object.entries(args.update)
                .filter(([, selected]) => selected === true)
                .map(([field]) => field);
        } else {
            // default to all fields given in data, except the conflict target
            update = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((field) => !by.includes(field));
        }

        if (update.length > 0) {
            // `@updatedAt` fields are refreshed with the inserted rows' timestamps, unless excluded explicitly
            // or only ignored fields are updated
            const modelDef = this.requireModel(this.model);
            for (const [fieldName, fieldDef] of Object.entries(modelDef.fields)) {
                if (!fieldDef.updatedAt || update.includes(fieldName) || by.includes(fieldName)) {
                    continue;
                }
                if (args.update?.[fieldName] === false) {
                    continue;
                }
                const ignored = typeof fieldDef.updatedAt === 'boolean' ? [] : (fieldDef.updatedAt.ignore ?? []);
                if (update.some((field) => !ignored.includes(field))) {
                    update.push(fieldName);
                }
            }
        }

        return this.createMany(this.kysely, this.model, { data: rows, upsert: { by, update } }, false);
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
