import { createPolicyTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2981
describe('Regression for issue #2981', () => {
    async function createDb(rule: string) {
        const db = await createPolicyTestClient(
            `
model Org {
    a        Int
    b        Int
    owned    Post[] @relation("owner")
    authored Post[] @relation("author")
    @@id([a, b])
    @@allow('all', true)
}

model Post {
    id       Int  @id
    ownerA   Int
    ownerB   Int
    owner    Org  @relation("owner", fields: [ownerA, ownerB], references: [a, b])
    authorA  Int?
    authorB  Int?
    author   Org? @relation("author", fields: [authorA, authorB], references: [a, b])
    @@allow('create', true)
    ${rule}
}
            `,
        );
        const raw = db.$unuseAll();
        await raw.org.createMany({
            data: [
                { a: 1, b: 1 },
                { a: 1, b: 2 },
                { a: 2, b: 1 },
            ],
        });
        await raw.post.createMany({
            data: [
                { id: 1, ownerA: 1, ownerB: 1, authorA: 1, authorB: 1 },
                { id: 2, ownerA: 1, ownerB: 1, authorA: 1, authorB: 2 },
                { id: 3, ownerA: 1, ownerB: 1, authorA: 2, authorB: 1 },
                { id: 4, ownerA: 1, ownerB: 1 },
            ],
        });
        return db;
    }

    async function readableIds(rule: string) {
        const db = await createDb(rule);
        const posts = await db.post.findMany({ orderBy: { id: 'asc' } });
        return posts.map((p: { id: number }) => p.id);
    }

    it('compares every id field with ==', async () => {
        await expect(readableIds(`@@allow('read', this.owner == this.author)`)).resolves.toEqual([1]);
    });

    it('is not equal when any id field differs', async () => {
        // an absent relation is neither equal nor unequal, as with a single id field
        await expect(readableIds(`@@allow('read', this.owner != this.author)`)).resolves.toEqual([2, 3]);
    });

    it('denies when any id field differs', async () => {
        await expect(
            readableIds(`@@allow('read', true)\n    @@deny('read', this.author != null && this.owner != this.author)`),
        ).resolves.toEqual([1, 4]);
    });
});
