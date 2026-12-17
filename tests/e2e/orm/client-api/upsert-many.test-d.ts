import type { ClientContract, UpsertManyConflictTarget } from '@zenstackhq/orm';
import { describe, expectTypeOf, it } from 'vitest';
import { schema as basicSchema } from '../schemas/basic';
import { schema as todoSchema } from '../schemas/todo/schema';

declare const basic: ClientContract<typeof basicSchema>;
declare const todo: ClientContract<typeof todoSchema>;

describe('upsertMany typing', () => {
    it('restricts "by" to unique constraint names', () => {
        expectTypeOf<UpsertManyConflictTarget<typeof basicSchema, 'User'>>().toEqualTypeOf<'id' | 'email'>();

        // compound constraints are named after their fields
        expectTypeOf<UpsertManyConflictTarget<typeof todoSchema, 'SpaceUser'>>().toEqualTypeOf<
            'id' | 'userId_spaceId'
        >();

        basic.user.upsertMany({ by: 'email', data: [{ email: 'a@test.com' }] });
        basic.user.upsertMany({ by: 'id', data: [{ email: 'a@test.com' }] });
        todo.spaceUser.upsertMany({
            by: 'userId_spaceId',
            data: [{ spaceId: 's', userId: 'u', role: 'USER' }],
            update: { role: true },
        });

        // @ts-expect-error not a unique field
        basic.user.upsertMany({ by: 'name', data: [{ email: 'a@test.com' }] });

        // @ts-expect-error a field of a compound constraint isn't a constraint
        todo.spaceUser.upsertMany({ by: 'spaceId', data: [{ spaceId: 's', userId: 'u', role: 'USER' }] });

        // @ts-expect-error "by" is required
        basic.user.upsertMany({ data: [{ email: 'a@test.com' }] });
    });

    it('types "data" and "update"', () => {
        basic.user.upsertMany({
            by: 'email',
            data: [
                { email: 'a@test.com', name: 'Alice', age: 30 },
                { email: 'b@test.com', name: 'Bob', age: 25 },
            ],
            update: { name: true, age: true },
        });

        basic.user.upsertMany({
            by: 'email',
            // @ts-expect-error wrong field type
            data: [{ email: 'a@test.com', age: 'thirty' }],
        });

        basic.user.upsertMany({
            by: 'email',
            // @ts-expect-error missing required field
            data: [{ name: 'Alice' }],
        });

        basic.user.upsertMany({
            by: 'email',
            data: [{ email: 'a@test.com' }],
            // @ts-expect-error relation fields can't be updated
            update: { posts: true },
        });

        basic.user.upsertMany({
            by: 'email',
            data: [{ email: 'a@test.com' }],
            // @ts-expect-error unknown field
            update: { foo: true },
        });
    });

    it('returns a batch result', () => {
        expectTypeOf(basic.user.upsertMany({ by: 'email', data: [] })).resolves.toEqualTypeOf<{ count: number }>();
    });
});
