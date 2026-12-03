import { createTestClient } from '@zenstackhq/testtools';
import { expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2926
it('returns enum member names for selected relations', async () => {
    const client = await createTestClient(`
        enum Status {
            DRAFT @map('draft')
            ACTIVE @map('active')
        }

        model User {
            id Int @id
            status Status
            posts Post[]
        }

        model Post {
            id Int @id
            status Status
            authorId Int
            author User @relation(fields: [authorId], references: [id])
        }
    `);

    try {
        await client.user.create({
            data: { id: 1, status: 'ACTIVE', posts: { create: { id: 1, status: 'DRAFT' } } },
        });

        await expect(client.user.findUnique({ where: { id: 1 }, include: { posts: true } })).resolves.toMatchObject({
            status: 'ACTIVE',
            posts: [{ status: 'DRAFT' }],
        });

        await expect(
            client.post.findUnique({ where: { id: 1 }, select: { author: { select: { status: true } } } }),
        ).resolves.toEqual({ author: { status: 'ACTIVE' } });
    } finally {
        await client.$disconnect();
    }
});
