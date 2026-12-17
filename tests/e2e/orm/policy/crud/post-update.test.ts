import { describe, expect, it } from 'vitest';
import { createPolicyTestClient } from '@zenstackhq/testtools';

describe('Policy post-update tests', () => {
    it('allows post-update by default', async () => {
        const db = await createPolicyTestClient(
            `
            model Foo {
                id Int @id
                x  Int
                @@allow('read,create,update', true)
            }
            `,
        );

        await db.foo.create({ data: { id: 1, x: 0 } });
        await expect(db.foo.update({ where: { id: 1 }, data: { x: 1 } })).toResolveTruthy();
    });

    it('works with simple post-update rules', async () => {
        const db = await createPolicyTestClient(
            `
            model Foo {
                id Int @id
                x  Int
                @@allow('all', true)
                @@allow('post-update', x > 1)
                @@deny('post-update', x > 2)
            }
            `,
        );

        await db.foo.create({ data: { id: 1, x: 0 } });

        // allow: x > 1
        await expect(db.foo.update({ where: { id: 1 }, data: { x: 1 } })).toBeRejectedByPolicy();
        // check not updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 0 });

        // deny: x > 2
        await expect(db.foo.update({ where: { id: 1 }, data: { x: 3 } })).toBeRejectedByPolicy();
        // check not updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 0 });

        await expect(db.foo.update({ where: { id: 1 }, data: { x: 2 } })).resolves.toMatchObject({ x: 2 });
    });

    it('respect deny rules without allow', async () => {
        const db = await createPolicyTestClient(
            `
            model Foo {
                id Int @id
                x  Int
                @@allow('create,read,update', true)
                @@deny('post-update', x > 1)
            }
            `,
        );

        await db.foo.create({ data: { id: 1, x: 0 } });
        await expect(db.foo.update({ where: { id: 1 }, data: { x: 2 } })).toBeRejectedByPolicy();
        await expect(db.foo.update({ where: { id: 1 }, data: { x: 1 } })).toResolveTruthy();
    });

    it('works with relation conditions', async () => {
        const db = await createPolicyTestClient(
            `
            model User {
                id Int @id
                age Int
                profile Profile?
                @@allow('all', true)
                @@allow('post-update', profile == null || age == profile.age)
            }

            model Profile {
                id Int @id
                age Int
                userId Int @unique
                user User @relation(fields: [userId], references: [id])
                @@allow('all', true)
            }
            `,
        );

        await db.user.create({ data: { id: 1, age: 20, profile: { create: { id: 1, age: 18 } } } });
        await expect(db.user.update({ where: { id: 1 }, data: { age: 22 } })).toBeRejectedByPolicy();
        await expect(db.user.update({ where: { id: 1 }, data: { age: 18 } })).toResolveTruthy();

        await db.user.create({ data: { id: 2, age: 20, profile: { create: { id: 2, age: 18 } } } });
        await expect(
            db.user.update({ where: { id: 2 }, data: { age: 22, profile: { delete: true } } }),
        ).toResolveTruthy();
    });

    it('works with before function', async () => {
        const db = await createPolicyTestClient(
            `
            model Foo {
                id Int @id
                x  Int
                @@allow('all', true)
                @@allow('post-update', x > before().x)
            }
            `,
        );

        await db.foo.create({ data: { id: 1, x: 1 } });
        await db.foo.create({ data: { id: 2, x: 2 } });

        // update one
        await expect(db.foo.update({ where: { id: 1 }, data: { x: 0 } })).toBeRejectedByPolicy();
        // check not updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 1 });

        // update many
        await expect(db.foo.updateMany({ data: { x: 0 } })).toBeRejectedByPolicy();
        // check not updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 1 });
        await expect(db.foo.findUnique({ where: { id: 2 } })).resolves.toMatchObject({ x: 2 });

        await expect(db.foo.update({ where: { id: 1 }, data: { x: 2 } })).toResolveTruthy();
        await expect(db.foo.updateMany({ data: { x: 3 } })).resolves.toMatchObject({ count: 2 });
        // check updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 3 });
        await expect(db.foo.findUnique({ where: { id: 2 } })).resolves.toMatchObject({ x: 3 });
    });

    it('works with query builder API', async () => {
        const db = await createPolicyTestClient(
            `
            model Foo {
                id Int @id
                x  Int
                @@allow('all', true)
                @@allow('post-update', x > before().x)
            }
            `,
        );

        await db.foo.create({ data: { id: 1, x: 1 } });
        await db.foo.create({ data: { id: 2, x: 2 } });

        // update one
        await expect(db.$qb.updateTable('Foo').set({ x: 0 }).where('id', '=', 1).execute()).toBeRejectedByPolicy();
        // check not updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 1 });

        // update many
        await expect(db.$qb.updateTable('Foo').set({ x: 0 }).execute()).toBeRejectedByPolicy();
        // check not updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 1 });
        await expect(db.foo.findUnique({ where: { id: 2 } })).resolves.toMatchObject({ x: 2 });

        await expect(
            db.$qb.updateTable('Foo').set({ x: 2 }).where('id', '=', 1).executeTakeFirst(),
        ).resolves.toMatchObject({
            numUpdatedRows: 1n,
        });
        // check updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 2 });

        await expect(db.$qb.updateTable('Foo').set({ x: 3 }).executeTakeFirst()).resolves.toMatchObject({
            numUpdatedRows: 2n,
        });
        // check updated
        await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ x: 3 });
        await expect(db.foo.findUnique({ where: { id: 2 } })).resolves.toMatchObject({ x: 3 });
    });

    it('rejects accessing relation fields from before', async () => {
        await expect(
            createPolicyTestClient(
                `
            model User {
                id Int @id
                name String
                profile Profile?
            }

            model Profile {
                id Int @id
                userId Int @unique
                user User @relation(fields: [userId], references: [id])
                @@allow('post-update', before().user.name == 'a')
            }
            `,
            ),
        ).rejects.toThrow('relation fields cannot be accessed from `before()`');
    });

    describe('conflict updates', () => {
        it('rejects upsertMany rows updated on conflict that violate post-update rules', async () => {
            const db = await createPolicyTestClient(
                `
                model Foo {
                    id    Int    @id
                    key   String @unique
                    value Int
                    @@allow('all', true)
                    @@allow('post-update', value >= 0)
                }
                `,
            );

            await db.foo.create({ data: { id: 1, key: 'a', value: 1 } });

            await expect(
                db.foo.upsertMany({ by: 'key', data: [{ id: 1, key: 'a', value: -1 }], update: { value: true } }),
            ).toBeRejectedByPolicy();
            await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ value: 1 });

            // the whole statement is rolled back, including rows that would have been inserted
            await expect(
                db.foo.upsertMany({
                    by: 'key',
                    data: [
                        { id: 1, key: 'a', value: -1 },
                        { id: 2, key: 'b', value: 5 },
                    ],
                    update: { value: true },
                }),
            ).toBeRejectedByPolicy();
            await expect(db.foo.findMany()).resolves.toEqual([{ id: 1, key: 'a', value: 1 }]);

            // post-update rules don't apply to inserted rows
            await expect(
                db.foo.upsertMany({
                    by: 'key',
                    data: [
                        { id: 1, key: 'a', value: 2 },
                        { id: 3, key: 'c', value: -1 },
                    ],
                    update: { value: true },
                }),
            ).resolves.toBeTruthy();
            await expect(db.foo.findMany({ orderBy: { id: 'asc' } })).resolves.toEqual([
                { id: 1, key: 'a', value: 2 },
                { id: 3, key: 'c', value: -1 },
            ]);
        });

        it('works with before function', async () => {
            const db = await createPolicyTestClient(
                `
                model Foo {
                    id    Int    @id
                    key   String @unique
                    value Int
                    @@allow('all', true)
                    @@allow('post-update', value > before().value)
                }
                `,
            );

            await db.foo.create({ data: { id: 1, key: 'a', value: 1 } });
            await db.foo.create({ data: { id: 2, key: 'b', value: 1 } });

            await expect(
                db.foo.upsertMany({
                    by: 'key',
                    data: [
                        { id: 1, key: 'a', value: 2 },
                        { id: 2, key: 'b', value: 0 },
                    ],
                    update: { value: true },
                }),
            ).toBeRejectedByPolicy();
            await expect(db.foo.findMany({ orderBy: { id: 'asc' } })).resolves.toMatchObject([
                { value: 1 },
                { value: 1 },
            ]);

            await expect(
                db.foo.upsertMany({
                    by: 'key',
                    data: [
                        { id: 1, key: 'a', value: 2 },
                        { id: 2, key: 'b', value: 3 },
                    ],
                    update: { value: true },
                }),
            ).resolves.toBeTruthy();
            await expect(db.foo.findMany({ orderBy: { id: 'asc' } })).resolves.toMatchObject([
                { value: 2 },
                { value: 3 },
            ]);
        });

        it('works with compound unique constraints', async () => {
            const db = await createPolicyTestClient(
                `
                model Foo {
                    id    Int    @id
                    a     String
                    b     String
                    value Int
                    @@unique([a, b])
                    @@allow('all', true)
                    @@allow('post-update', value >= 0)
                }
                `,
            );

            await db.foo.create({ data: { id: 1, a: 'x', b: 'y', value: 1 } });
            await db.foo.create({ data: { id: 2, a: 'x', b: 'z', value: 1 } });

            await expect(
                db.foo.upsertMany({ by: 'a_b', data: [{ id: 1, a: 'x', b: 'z', value: -1 }], update: { value: true } }),
            ).toBeRejectedByPolicy();
            await expect(db.foo.findUnique({ where: { id: 2 } })).resolves.toMatchObject({ value: 1 });
        });

        it('only checks rows that pass the update policy', async () => {
            const db = await createPolicyTestClient(
                `
                model Foo {
                    id     Int    @id
                    key    String @unique
                    locked Boolean
                    value  Int
                    @@allow('create,read', true)
                    @@allow('update', !locked)
                    @@allow('post-update', value >= 0)
                }
                `,
            );

            await db.foo.create({ data: { id: 1, key: 'a', locked: true, value: 1 } });

            // the locked row isn't updated, so there's nothing violating the post-update rule
            await expect(
                db.foo.upsertMany({
                    by: 'key',
                    data: [{ id: 1, key: 'a', locked: true, value: -1 }],
                    update: { value: true },
                }),
            ).resolves.toBeTruthy();
            await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ value: 1 });
        });

        it('rejects updating id fields on conflict', async () => {
            const db = await createPolicyTestClient(
                `
                model Foo {
                    id    Int    @id
                    key   String @unique
                    value Int
                    @@allow('all', true)
                    @@allow('post-update', value >= 0)
                }
                `,
            );

            await db.foo.create({ data: { id: 1, key: 'a', value: 1 } });

            await expect(
                db.foo.upsertMany({ by: 'key', data: [{ id: 2, key: 'a', value: 1 }], update: { id: true } }),
            ).toBeRejectedByPolicy();
            await expect(db.foo.findUnique({ where: { id: 1 } })).toResolveTruthy();
        });

        it('works with query builder API', async () => {
            const db = await createPolicyTestClient(
                `
                model Foo {
                    id    Int    @id
                    key   String @unique
                    value Int
                    @@allow('all', true)
                    @@allow('post-update', value >= 0)
                }
                `,
            );

            await db.foo.create({ data: { id: 1, key: 'a', value: 1 } });

            const upsert = (value: number) =>
                db.$qb
                    .insertInto('Foo')
                    .values({ id: 1, key: 'a', value })
                    .$if(db.$schema.provider.type === 'mysql', (qb) =>
                        qb.onDuplicateKeyUpdate((eb) => ({ value: eb.fn('VALUES', [eb.ref('value')]) })),
                    )
                    .$if(db.$schema.provider.type !== 'mysql', (qb) =>
                        qb.onConflict((oc) =>
                            oc.column('key').doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })),
                        ),
                    )
                    .execute();

            await expect(upsert(-1)).toBeRejectedByPolicy();
            await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ value: 1 });

            await expect(upsert(2)).toResolveTruthy();
            await expect(db.foo.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ value: 2 });
        });
    });
});
