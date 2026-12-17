import type { ClientContract } from '@zenstackhq/orm';
import { createPolicyTestClient, createTestClient } from '@zenstackhq/testtools';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema } from '../schemas/basic';

describe('Client upsertMany tests', () => {
    let client: ClientContract<typeof schema>;

    beforeEach(async () => {
        client = await createTestClient(schema);
    });

    afterEach(async () => {
        await client?.$disconnect();
    });

    it('inserts new rows and updates conflicting ones', async () => {
        await client.user.create({ data: { email: 'b@test.com', name: 'Old Bob', age: 1 } });

        await client.user.upsertMany({
            by: 'email',
            data: [
                { email: 'a@test.com', name: 'Alice', age: 30 },
                { email: 'b@test.com', name: 'Bob', age: 25 },
                { email: 'c@test.com', name: 'Cara', age: 40 },
            ],
            update: { name: true, age: true },
        });

        const users = await client.user.findMany({ orderBy: { email: 'asc' } });
        expect(users).toMatchObject([
            { email: 'a@test.com', name: 'Alice', age: 30 },
            { email: 'b@test.com', name: 'Bob', age: 25 },
            { email: 'c@test.com', name: 'Cara', age: 40 },
        ]);
    });

    it('only overwrites the selected fields', async () => {
        const existing = await client.user.create({ data: { email: 'a@test.com', name: 'Old', age: 1 } });

        await client.user.upsertMany({
            by: 'email',
            data: [{ id: 'ignored-id', email: 'a@test.com', name: 'New', age: 2 }],
            update: { age: true, name: false },
        });

        await expect(client.user.findUnique({ where: { email: 'a@test.com' } })).resolves.toMatchObject({
            // id isn't overwritten as it's not selected
            id: existing.id,
            name: 'Old',
            age: 2,
        });
    });

    it('defaults to updating all given fields except the conflict target', async () => {
        const existing = await client.user.create({ data: { email: 'a@test.com', name: 'Old', age: 1 } });

        await client.user.upsertMany({
            by: 'email',
            data: [{ email: 'a@test.com', name: 'New' }],
        });

        await expect(client.user.findUnique({ where: { email: 'a@test.com' } })).resolves.toMatchObject({
            id: existing.id,
            name: 'New',
            // not given in data, so left as is
            age: 1,
        });
    });

    it('leaves conflicting rows untouched when no field is selected', async () => {
        await client.user.create({ data: { email: 'a@test.com', name: 'Old' } });

        await client.user.upsertMany({
            by: 'email',
            data: [
                { email: 'a@test.com', name: 'New' },
                { email: 'b@test.com', name: 'Bob' },
            ],
            update: {},
        });

        await expect(client.user.findUnique({ where: { email: 'a@test.com' } })).resolves.toMatchObject({
            name: 'Old',
        });
        await expect(client.user.findUnique({ where: { email: 'b@test.com' } })).resolves.toMatchObject({
            name: 'Bob',
        });
    });

    it('refreshes @updatedAt fields of updated rows', async () => {
        const existing = await client.user.create({ data: { email: 'a@test.com', name: 'Old' } });
        await new Promise((resolve) => setTimeout(resolve, 50));

        await client.user.upsertMany({ by: 'email', data: [{ email: 'a@test.com', name: 'New' }] });
        const updated = await client.user.findUniqueOrThrow({ where: { email: 'a@test.com' } });
        expect(updated.updatedAt.getTime()).toBeGreaterThan(existing.updatedAt.getTime());

        // explicitly excluded
        await new Promise((resolve) => setTimeout(resolve, 50));
        await client.user.upsertMany({
            by: 'email',
            data: [{ email: 'a@test.com', name: 'Newer' }],
            update: { name: true, updatedAt: false },
        });
        const updated2 = await client.user.findUniqueOrThrow({ where: { email: 'a@test.com' } });
        expect(updated2.name).toBe('Newer');
        expect(updated2.updatedAt.getTime()).toBe(updated.updatedAt.getTime());
    });

    it('works with the id field as the conflict target', async () => {
        await client.user.create({ data: { id: '1', email: 'a@test.com', name: 'Old' } });

        await client.user.upsertMany({
            by: 'id',
            data: [
                { id: '1', email: 'a@test.com', name: 'New' },
                { id: '2', email: 'b@test.com', name: 'Bob' },
            ],
            update: { name: true },
        });

        await expect(client.user.findMany({ orderBy: { id: 'asc' } })).resolves.toMatchObject([
            { id: '1', name: 'New' },
            { id: '2', name: 'Bob' },
        ]);
    });

    it('does nothing with empty data', async () => {
        await expect(client.user.upsertMany({ by: 'email', data: [] })).resolves.toEqual({ count: 0 });
    });

    it('rejects invalid input', async () => {
        // not a unique field
        await expect(
            client.user.upsertMany({ by: 'name' as any, data: [{ email: 'a@test.com' }] }),
        ).toBeRejectedByValidation();

        // field names aren't accepted as a list
        await expect(
            client.user.upsertMany({ by: ['email'] as any, data: [{ email: 'a@test.com' }] }),
        ).toBeRejectedByValidation();

        // unknown update field
        await expect(
            client.user.upsertMany({ by: 'email', data: [{ email: 'a@test.com' }], update: { foo: true } as any }),
        ).toBeRejectedByValidation();

        // relation fields aren't allowed
        await expect(
            client.user.upsertMany({
                by: 'email',
                data: [{ email: 'a@test.com', posts: { create: { title: 'Post' } } } as any],
            }),
        ).toBeRejectedByValidation();
    });
});

describe('Client upsertMany tests with custom schemas', () => {
    it('works with compound unique constraints', async () => {
        const db = await createTestClient(
            `
model Item {
    id    Int    @id @default(autoincrement())
    a     String
    b     String
    value Int
    @@unique([a, b])
}
            `,
        );

        try {
            await db.item.create({ data: { a: 'x', b: 'y', value: 1 } });

            // a compound constraint is named after its fields
            await db.item.upsertMany({
                by: 'a_b',
                data: [
                    { a: 'x', b: 'y', value: 2 },
                    { a: 'x', b: 'z', value: 3 },
                ],
                update: { value: true },
            });

            await expect(db.item.findMany({ orderBy: { b: 'asc' } })).resolves.toMatchObject([
                { a: 'x', b: 'y', value: 2 },
                { a: 'x', b: 'z', value: 3 },
            ]);

            // a field of a compound constraint isn't a valid conflict target
            await expect(
                db.item.upsertMany({ by: 'a' as any, data: [{ a: 'x', b: 'y', value: 4 }] }),
            ).toBeRejectedByValidation();
        } finally {
            await db.$disconnect();
        }
    });

    it('works with mapped table and column names', async () => {
        const db = await createTestClient(
            `
model User {
    id    Int     @id @default(autoincrement())
    email String  @unique @map('user_email')
    name  String? @map('user_name')
    @@map('users')
}
            `,
            { usePrismaPush: true },
        );

        try {
            await db.user.create({ data: { email: 'a@test.com', name: 'Old' } });

            await db.user.upsertMany({
                by: 'email',
                data: [
                    { email: 'a@test.com', name: 'New' },
                    { email: 'b@test.com', name: 'Bob' },
                ],
                update: { name: true },
            });

            await expect(db.user.findMany({ orderBy: { email: 'asc' } })).resolves.toMatchObject([
                { email: 'a@test.com', name: 'New' },
                { email: 'b@test.com', name: 'Bob' },
            ]);
        } finally {
            await db.$disconnect();
        }
    });

    it('respects access policies', async () => {
        const db = await createPolicyTestClient(
            `
model Item {
    id     Int     @id
    owner  String
    value  Int
    @@allow('create,read', true)
    @@allow('update', owner == auth().id)
}

model User {
    id String @id
}
            `,
        );

        try {
            await db.$unuseAll().item.createMany({
                data: [
                    { id: 1, owner: 'u1', value: 1 },
                    { id: 2, owner: 'u2', value: 1 },
                ],
            });

            await db.$setAuth({ id: 'u1' }).item.upsertMany({
                by: 'id',
                data: [
                    { id: 1, owner: 'u1', value: 10 },
                    { id: 2, owner: 'u2', value: 10 },
                    { id: 3, owner: 'u1', value: 10 },
                ],
                update: { value: true },
            });

            await expect(db.$unuseAll().item.findMany({ orderBy: { id: 'asc' } })).resolves.toMatchObject([
                // updated
                { id: 1, value: 10 },
                // not updatable by u1, left as is
                { id: 2, value: 1 },
                // created
                { id: 3, value: 10 },
            ]);
        } finally {
            await db.$disconnect();
        }
    });
});
