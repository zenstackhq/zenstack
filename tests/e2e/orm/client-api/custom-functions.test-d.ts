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
    });

    it('accepts no implementation when the schema declares no function', () => {
        expectTypeOf<ClientOptions<typeof basicSchema>['functions']>().toEqualTypeOf<undefined>();
        // a schema that isn't a concrete one takes any function
        expectTypeOf<NonNullable<ClientOptions<SchemaDef>['functions']>>().toMatchTypeOf<Record<string, unknown>>();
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
                expectTypeOf(members.query()).toMatchTypeOf<SelectQueryBuilder<any, 'Membership', {}>>();
                expectTypeOf(meta).toEqualTypeOf<Expression<unknown>>();

                // @ts-expect-error not a column of the model
                members.query().where('nonexistent', '=', 1);

                // other models can be joined
                members.query().innerJoin('User', 'User.id', 'userId').select('User.id');

                return eb.exists(members.query().where('userId', '=', 1).select('id'));
            },
        });
    });
});
