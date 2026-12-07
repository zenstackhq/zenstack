import { createTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2868
describe('Regression for issue 2868', () => {
    it('uses the mapped value of an enum member as the column default', async () => {
        const db = await createTestClient(
            `
enum PostStatus {
    DRAFT  @map('draft')
    ACTIVE @map('active')
}

model User {
    id     Int        @id
    name   String
    status PostStatus @default(DRAFT)
}
`,
        );

        // insert through the query builder so the database, not the ORM, fills in the default
        await db.$qb.insertInto('User').values({ id: 1, name: 'a' }).execute();

        // read the stored value raw, since the query builder converts it back to the member name
        const q = db.$schema.provider.type === 'mysql' ? '`' : '"';
        const rows = await db.$queryRawUnsafe<{ status: string }[]>(`SELECT ${q}status${q} FROM ${q}User${q}`);
        expect(rows[0]!.status).toBe('draft');

        await expect(db.user.findUnique({ where: { id: 1 } })).resolves.toMatchObject({ status: 'DRAFT' });
    });
});
