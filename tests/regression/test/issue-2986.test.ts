import { createPolicyTestClient, createTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2986
describe('Regression for issue #2986', () => {
    it('returns enum member names for fields inherited from a delegate base with a read policy', async () => {
        const db = await createPolicyTestClient(
            `
enum Status {
    DRAFT @map('draft')
    LIVE  @map('live')
}

model Content {
    id     Int     @id
    status Status
    type   String
    pub    Boolean @default(true)
    @@delegate(type)
    @@allow('create,update', true)
    @@allow('read', status == LIVE || pub)
}

model Video extends Content {
    len Int
}
`,
        );

        await expect(db.video.create({ data: { id: 1, status: 'DRAFT', len: 1 } })).resolves.toMatchObject({
            status: 'DRAFT',
        });
        await expect(db.video.update({ where: { id: 1 }, data: { status: 'LIVE' } })).resolves.toMatchObject({
            status: 'LIVE',
        });
        await expect(db.video.findFirst()).resolves.toMatchObject({ status: 'LIVE' });
        await expect(db.content.findFirst()).resolves.toMatchObject({ status: 'LIVE' });

        // filtering by the inherited field
        await expect(db.video.findMany({ where: { status: 'LIVE' } })).resolves.toHaveLength(1);
        await expect(db.video.findMany({ where: { status: 'DRAFT' } })).resolves.toHaveLength(0);
    });

    it('keeps the columns of all joined sources when expanding select all', async () => {
        const db = await createTestClient(
            `
enum Status {
    DRAFT @map('draft')
    LIVE  @map('live')
}

model User {
    id    Int    @id
    email String @unique
    posts Post[]
}

model Post {
    postId   Int    @id
    status   Status
    author   User   @relation(fields: [authorId], references: [id])
    authorId Int
}
`,
        );
        await db.user.create({
            data: { id: 1, email: 'u1@test.com', posts: { create: { postId: 2, status: 'LIVE' } } },
        });

        const expected = { id: 1, email: 'u1@test.com', postId: 2, status: 'LIVE', authorId: 1 };
        await expect(
            db.$qb.selectFrom('User').innerJoin('Post', 'Post.authorId', 'User.id').selectAll().execute(),
        ).resolves.toEqual([expected]);
        await expect(
            db.$qb.selectFrom('Post').innerJoin('User', 'User.id', 'Post.authorId').selectAll().execute(),
        ).resolves.toEqual([expected]);
        await expect(
            db.$qb
                .selectFrom('Post')
                .innerJoin((eb) => eb.selectFrom('User').select(['id', 'email']).as('u'), 'u.id', 'Post.authorId')
                .selectAll()
                .execute(),
        ).resolves.toEqual([expected]);
    });
});
