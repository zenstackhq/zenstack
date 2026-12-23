import { createPolicyTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2989
describe('Regression for issue 2989', () => {
    async function createDb(rule: string) {
        const db = await createPolicyTestClient(`
model Owner {
    id   Int   @id
    docs Doc[]
    @@allow('all', true)
}

model Doc {
    id       Int    @id
    locked   Boolean @default(false)
    owner    Owner  @relation(fields: [ownerId], references: [id])
    ownerId  Int
    parent   Doc?   @relation("tree", fields: [parentId], references: [id], onDelete: NoAction, onUpdate: NoAction)
    parentId Int?
    children Doc[]  @relation("tree")
    @@allow('create,read', true)
    @@allow('update,delete', ${rule})
}
`);
        const raw = db.$unuseAll();
        await raw.owner.createMany({ data: [{ id: 1 }, { id: 2 }] });
        await raw.doc.createMany({
            data: [
                { id: 1, ownerId: 1 },
                { id: 2, ownerId: 1, locked: true },
                { id: 3, ownerId: 2 },
            ],
        });
        await raw.doc.create({ data: { id: 4, ownerId: 2, parentId: 2 } });
        return db;
    }

    async function remainingIds(db: any) {
        const docs = await db.doc.findMany({ orderBy: { id: 'asc' } });
        return docs.map((doc: any) => doc.id);
    }

    it('deletes when the rule reads the table through a relation', async () => {
        const db = await createDb(`owner.docs?[d, d.parentId != null]`);
        await expect(db.doc.deleteMany()).resolves.toEqual({ count: 2 });
        await expect(remainingIds(db)).resolves.toEqual([1, 2]);
    });

    it('updates when the rule reads the table through a relation', async () => {
        const db = await createDb(`owner.docs?[d, d.locked]`);
        await expect(db.doc.updateMany({ data: { parentId: 3 } })).resolves.toEqual({ count: 2 });
        await expect(db.doc.findMany({ where: { parentId: 3 }, orderBy: { id: 'asc' } })).resolves.toMatchObject([
            { id: 1 },
            { id: 2 },
        ]);
    });

    it('deletes when the rule reads a self-relation', async () => {
        const db = await createDb(`parent.locked`);
        await expect(db.doc.deleteMany()).resolves.toEqual({ count: 1 });
        await expect(remainingIds(db)).resolves.toEqual([1, 2, 3]);
    });
});
