import { createTestClient } from '@zenstackhq/testtools';
import { sql } from 'kysely';
import { expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2926
it('returns enum member names for selected relations', async () => {
    const client = await createTestClient(`
        enum Status {
            DRAFT @map('ACTIVE')
            ACTIVE @map('published')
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

        await client.post.create({ data: { id: 2, status: 'ACTIVE', authorId: 1 } });
        await expect(
            client.user.findUnique({
                where: { id: 1 },
                select: { posts: { orderBy: { id: 'desc' }, take: 1, select: { status: true } } },
            }),
        ).resolves.toEqual({ posts: [{ status: 'ACTIVE' }] });
        await expect(
            client.user.findUnique({ where: { id: 1 }, include: { posts: { orderBy: { id: 'desc' }, take: 1 } } }),
        ).resolves.toMatchObject({ posts: [{ status: 'ACTIVE' }] });
    } finally {
        await client.$disconnect();
    }
});

it('keeps computed enum names when packing a delegate descendant', async () => {
    const client = await createTestClient(
        `
        enum Status {
            DRAFT @map('ACTIVE')
            ACTIVE @map('published')
        }

        model Entry {
            id Int @id
            kind String
            @@delegate(kind)
        }

        model Document extends Entry {
            status Status @computed
        }
        `,
        {
            computedFields: {
                Document: { status: () => sql`'ACTIVE'` },
            },
        },
    );

    try {
        await client.document.create({ data: { id: 1 } });
        await expect(client.document.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ status: 'ACTIVE' });
        await expect(client.entry.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ status: 'ACTIVE' });
    } finally {
        await client.$disconnect();
    }
});
