import type { ClientOptions, FunctionModelArg, FunctionModelListArg } from '@zenstackhq/orm';
import type { Expression, SelectQueryBuilder } from 'kysely';
import { describe, expectTypeOf, it } from 'vitest';
import type { SchemaDef } from '@zenstackhq/schema';
import { schema as basicSchema } from '../schemas/basic';
import { schema } from '../schemas/custom-functions/schema';

type Schema = typeof schema;
type Functions = NonNullable<ClientOptions<Schema>['functions']>;

function defineFunctions(functions: Functions) {
    return functions;
}

describe('Custom function typing tests', () => {
    it('types the functions option by the declared functions', () => {
        expectTypeOf<keyof Functions>().toEqualTypeOf<'ageAfter' | 'isShort' | 'hasRole' | 'canManage' | 'hasMember'>();

        // every implementation is optional
        defineFunctions({});
        defineFunctions({ isShort: (eb) => eb.lit(true) });

        defineFunctions({
            // @ts-expect-error function is not declared
            unknownFunction: (eb) => eb.lit(true),
        });

        defineFunctions({
            // @ts-expect-error function is implemented in ZModel
            isAdult: (eb) => eb.lit(true),
        });
    });

    it('gives the implementation a context of the client, the model and the operation', () => {
        defineFunctions({
            isShort: (eb, _args, ctx) => {
                expectTypeOf(ctx.model).toBeString();
                expectTypeOf(ctx.client.$auth).not.toBeNever();
                expectTypeOf<keyof typeof ctx>().toEqualTypeOf<'client' | 'model' | 'operation'>();
                // @ts-expect-error the row is read through arguments
                void ctx.modelAlias;
                return eb.lit(true);
            },
        });
    });

    it('accepts no implementation when the schema declares no function', () => {
        expectTypeOf<ClientOptions<typeof basicSchema>['functions']>().toEqualTypeOf<undefined>();
        // a schema that isn't a concrete one takes any function
        expectTypeOf<NonNullable<ClientOptions<SchemaDef>['functions']>>().toMatchTypeOf<Record<string, unknown>>();
    });

    it('accepts no implementation when every function is implemented in ZModel', () => {
        type BodiesOnly = Omit<typeof basicSchema, 'functions'> & {
            functions: {
                isAdult: {
                    params: [{ name: 'age'; type: 'Int' }];
                    returnType: 'Boolean';
                    body: { kind: 'literal'; value: true };
                };
            };
        };
        expectTypeOf<ClientOptions<BodiesOnly>['functions']>().toEqualTypeOf<undefined>();
    });

    it('types "Any" arguments as any, as they take the argument as its own type says', () => {
        type AnyParams = Omit<typeof basicSchema, 'functions'> & {
            functions: {
                anything: {
                    params: [{ name: 'value'; type: 'Any' }, { name: 'values'; type: 'Any'; array: true }];
                    returnType: 'Boolean';
                };
            };
        };
        const functions: NonNullable<ClientOptions<AnyParams>['functions']> = {
            anything: (eb, [value, values]) => {
                expectTypeOf(value).toBeAny();
                expectTypeOf(values).toBeAny();
                return eb.lit(true);
            },
        };
        void functions;
    });

    it('types scalar arguments as expressions', () => {
        defineFunctions({
            isShort: (eb, [text, max]) => {
                expectTypeOf(text).toEqualTypeOf<Expression<string>>();
                // optional parameter
                expectTypeOf(max).toEqualTypeOf<Expression<number> | undefined>();
                return eb(eb.fn('length', [text]), '<=', max ?? eb.lit(10));
            },
            // a primitive custom type is typed as its base type
            ageAfter: (eb, [age, years]) => {
                expectTypeOf(age).toEqualTypeOf<Expression<number>>();
                return eb(age, '+', years);
            },
            hasRole: (eb, [role, tags]) => {
                expectTypeOf(role).toEqualTypeOf<Expression<'ADMIN' | 'MEMBER'>>();
                expectTypeOf(tags).toEqualTypeOf<Expression<string[]>>();
                return eb(role, '=', 'ADMIN');
            },
        });
    });

    it('types model arguments as handles', () => {
        defineFunctions({
            canManage: (eb, [user, doc]) => {
                expectTypeOf(user).toEqualTypeOf<FunctionModelArg<Schema, 'User'>>();
                expectTypeOf(doc).toEqualTypeOf<FunctionModelArg<Schema, 'Document'>>();

                expectTypeOf(user.field('role')).toEqualTypeOf<Expression<'ADMIN' | 'MEMBER'>>();
                expectTypeOf(doc.field('ownerId')).toEqualTypeOf<Expression<number | null>>();

                // to-one and to-many relations
                expectTypeOf(doc.relation('owner')).toEqualTypeOf<FunctionModelArg<Schema, 'User'>>();
                expectTypeOf(doc.relation('members')).toEqualTypeOf<FunctionModelListArg<Schema, 'Membership'>>();

                // @ts-expect-error not a field
                user.field('nonexistent');
                // @ts-expect-error relations are not read as fields
                doc.field('owner');
                // @ts-expect-error fields are not read as relations
                doc.relation('title');

                return eb(user.field('id'), '=', doc.field('ownerId'));
            },
        });
    });

    it('types model list arguments as queries and custom type arguments as untyped expressions', () => {
        defineFunctions({
            hasMember: (eb, [members, meta]) => {
                expectTypeOf(members).toEqualTypeOf<FunctionModelListArg<Schema, 'Membership'>>();
                expectTypeOf(members.query()).toMatchTypeOf<SelectQueryBuilder<any, '$query', {}>>();
                expectTypeOf(members.query('m')).toMatchTypeOf<SelectQueryBuilder<any, 'm', {}>>();
                expectTypeOf(meta).toEqualTypeOf<Expression<unknown>>();

                // @ts-expect-error not a column of the model
                members.query().where('nonexistent', '=', 1);

                // the rows are referred to by the name they're selected under
                members.query().where('$query.userId', '=', 1).select('$query.id');
                members.query('m').where('m.userId', '=', 1).select('m.id');

                // @ts-expect-error not by the model's name
                members.query().where('Membership.userId', '=', 1);

                // @ts-expect-error a model's name can't be the alias
                members.query('Membership');
                // @ts-expect-error in any casing
                members.query('membership');
                // @ts-expect-error the alias in the type has to be the one passed
                members.query<'m'>();

                // other models can be joined, the list's own included
                members.query().innerJoin('User', 'User.id', '$query.userId').select('User.id');
                members.query().innerJoin('Membership', 'Membership.userId', '$query.userId').select('Membership.id');

                return eb.exists(members.query().where('userId', '=', 1).select('id'));
            },
        });
    });
});
