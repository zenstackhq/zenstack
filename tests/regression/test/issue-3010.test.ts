import { createQuerySchemaFactory } from '@zenstackhq/orm';
import { createTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

describe('Regression for issue 3010', () => {
    const schema = `
model User {
    id    Int    @id
    email String @unique
    posts Post[]
}

model Post {
    id       Int       @id
    title    String
    author   User      @relation(fields: [authorId], references: [id])
    authorId Int
    comments Comment[]
}

model Comment {
    id     Int    @id
    text   String
    post   Post   @relation(fields: [postId], references: [id])
    postId Int
}
`;

    async function createFactory() {
        const db: any = await createTestClient(schema);
        const factory: any = createQuerySchemaFactory(db.$schema);
        const builtFor = (model: string) => factory.cacheStats.keys.filter((key: string) => key.includes(`"${model}"`));
        return { factory, builtFor };
    }

    it('does not build the schemas of related models that a query does not use', async () => {
        const { factory, builtFor } = await createFactory();

        expect(
            factory.makeFindManySchema('Post').safeParse({ where: { title: 'a' }, select: { id: true } }).success,
        ).toBe(true);
        expect(factory.makeDeleteSchema('Post').safeParse({ where: { id: 1 } }).success).toBe(true);

        expect(builtFor('Post')).not.toHaveLength(0);
        expect(builtFor('User')).toHaveLength(0);
        expect(builtFor('Comment')).toHaveLength(0);
    });

    it('builds only the related models that a query uses', async () => {
        const { factory, builtFor } = await createFactory();

        expect(
            factory
                .makeFindManySchema('Post')
                .safeParse({ where: { title: 'a' }, include: { comments: { where: { text: 'a' } } } }).success,
        ).toBe(true);

        expect(builtFor('Comment')).not.toHaveLength(0);
        expect(builtFor('User')).toHaveLength(0);
    });

    it('still validates the parts that a query uses', async () => {
        const { factory } = await createFactory();
        const findMany = factory.makeFindManySchema('Post');

        for (const invalid of [
            { select: { nope: true } },
            { include: { nope: true } },
            { omit: { nope: true } },
            { orderBy: { nope: 'asc' } },
            { cursor: { nope: 1 } },
            { distinct: ['nope'] },
            { where: { author: { nope: 1 } } },
            { where: { comments: { some: { nope: 1 } } } },
            { where: { AND: [{ nope: 1 }] } },
            { where: { title: { not: { nope: 1 } } } },
            { orderBy: { author: { nope: 'asc' } } },
            { include: { comments: { where: { nope: 1 } } } },
            { include: { comments: { cursor: { nope: 1 } } } },
            { include: { comments: { distinct: ['nope'] } } },
            { include: { _count: { select: { comments: { where: { nope: 1 } } } } } },
        ]) {
            expect(findMany.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
        }

        // a required relation is still required
        const create = factory.makeCreateSchema('Post');
        expect(create.safeParse({ data: { id: 1, title: 'a' } }).success).toBe(false);
        expect(create.safeParse({ data: { id: 1, title: 'a', author: { connect: { id: 1 } } } }).success).toBe(true);
        expect(create.safeParse({ data: { id: 1, title: 'a', author: { connect: { nope: 1 } } } }).success).toBe(false);
    });
});
