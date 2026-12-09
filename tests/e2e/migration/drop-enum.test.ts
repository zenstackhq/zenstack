import { buildSnapshot, diffSnapshots } from '@zenstackhq/migration';
import { describe, expect, it } from 'vitest';
import {
    columnNames,
    compile,
    createTestDb,
    currentProvider,
    runFlow,
    tableNames,
    type Provider,
} from './support/harness';

const ID = 'id Int @id @default(autoincrement())';
const provider: Provider = currentProvider();
const FLOWS = ['dev', 'deploy'] as const;

/**
 * Removing an enum in the same migration as the columns/tables that use it. On PostgreSQL the
 * type can only be dropped once nothing depends on it, so `drop-enum` must come after the
 * column and table drops.
 */
describe(`drop enum together with its users (${provider})`, () => {
    it('orders drop-enum after the drops of the columns that use it', async () => {
        const from = buildSnapshot(
            await compile(`enum Role { USER ADMIN }  model User { ${ID}  role Role }`, provider),
        );
        const to = buildSnapshot(await compile(`model User { ${ID} }`, provider));
        const kinds = diffSnapshots(from, to).map((c) => c.kind);
        expect(kinds).toContain('drop-column');
        expect(kinds.indexOf('drop-enum')).toBeGreaterThan(kinds.indexOf('drop-column'));
    });

    it('orders drop-enum after the drops of the tables that use it', async () => {
        const from = buildSnapshot(
            await compile(
                `enum Role { USER ADMIN }  model User { ${ID} }  model Member { ${ID}  role Role }`,
                provider,
            ),
        );
        const to = buildSnapshot(await compile(`model User { ${ID} }`, provider));
        const kinds = diffSnapshots(from, to).map((c) => c.kind);
        expect(kinds).toContain('drop-table');
        expect(kinds.indexOf('drop-enum')).toBeGreaterThan(kinds.indexOf('drop-table'));
    });

    describe.each(FLOWS)('%s', (flow) => {
        it('removes an enum and the column using it', async () => {
            const db = await createTestDb(provider);
            try {
                const from = await compile(`enum Role { USER ADMIN }  model User { ${ID}  role Role }`, provider);
                const to = await compile(`model User { ${ID} }`, provider);
                await runFlow(db, flow, from, to);
                expect(columnNames(await db.introspect(), 'User')).toEqual(['id']);
            } finally {
                await db.cleanup();
            }
        });

        it('removes an enum and the table using it', async () => {
            const db = await createTestDb(provider);
            try {
                const from = await compile(
                    `enum Role { USER ADMIN }  model User { ${ID} }  model Member { ${ID}  role Role }`,
                    provider,
                );
                const to = await compile(`model User { ${ID} }`, provider);
                await runFlow(db, flow, from, to);
                expect(tableNames(await db.introspect())).not.toContain('Member');
            } finally {
                await db.cleanup();
            }
        });
    });
});
