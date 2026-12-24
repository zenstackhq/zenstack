import { createPolicyTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2946
describe('Regression for issue #2946', () => {
    it('creates a row with a reserved column name under a non-constant create policy', async () => {
        const db = await createPolicyTestClient(
            `
model Ranked {
  id   Int @id @default(autoincrement())
  rank Int
  @@allow('create', rank > 0)
  @@allow('read', true)
}
`,
        );

        await expect(db.ranked.create({ data: { rank: 1 } })).resolves.toMatchObject({ rank: 1 });
        await expect(db.ranked.create({ data: { rank: 0 } })).toBeRejectedByPolicy();
    });
});
