import { createTestClient } from '@zenstackhq/testtools';
import { expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2940
it('supports distinct on an inherited delegate field', async () => {
    const db = await createTestClient(
        `
model Asset {
    id       Int    @id
    kind     String
    category String

    @@delegate(kind)
}

model Photo extends Asset {
    title String
}
        `,
        { provider: 'postgresql' },
    );

    await db.photo.create({ data: { id: 1, category: 'landscape', title: 'Beach' } });
    await db.photo.create({ data: { id: 2, category: 'landscape', title: 'Forest' } });
    await db.photo.create({ data: { id: 3, category: 'portrait', title: 'Family' } });

    const result = await db.photo.findMany({
        distinct: ['category'],
        orderBy: { title: 'desc' },
        select: { category: true, title: true },
    });

    expect(result).toEqual([
        { category: 'landscape', title: 'Forest' },
        { category: 'portrait', title: 'Family' },
    ]);
});
