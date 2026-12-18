import { createTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2974
describe('Regression for issue 2974', () => {
    it('uses the mapped table and ID column for a delegate foreign key', async () => {
        const db = await createTestClient(`
model Asset {
    id    Int    @id @map('asset_id')
    title String
    type  String
    @@delegate(type)
    @@map('assets')
}

model Video extends Asset {
    url String
}
`);

        const data = { id: 1, title: 'x', url: 'u1' };
        await expect(db.video.create({ data })).resolves.toMatchObject(data);
    });
});
