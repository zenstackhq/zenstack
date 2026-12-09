import { buildSnapshot, diffForPush, introspectCurrentState } from '@zenstackhq/migration';
import { describe, expect, it } from 'vitest';
import {
    compile,
    createTestDb,
    currentProvider,
    readRows,
    runFlow,
    runHistory,
    seedRows,
    withDb,
    type Provider,
} from './support/harness';
import { introspectPhysicalSchema } from './support/physical-schema';

/**
 * Explicit constraint/index names (`map:` on `@id`/`@@id`, `@unique`/`@@unique`, `@@index`,
 * `@relation`) are what `db pull` emits for a database whose names are off convention — the
 * snapshot must honor them, so a pulled schema baselines to a no-op and later migrations
 * address the real names.
 */

const provider: Provider = currentProvider();

const schema = (fkName: string, onDelete = '') => `
model User {
    id Int @id @default(autoincrement())
    email String @unique(map: "user_email_uq")
    first String
    last String
    posts Post[]
    @@unique([first, last], map: "user_name_uq")
    @@index([last], map: "user_last_ix")
}
model Post {
    id Int @id(map: "post_pk")
    author User @relation(fields: [authorId], references: [id], map: "${fkName}"${onDelete})
    authorId Int
}`;

describe(`mapped constraint and index names (${provider})`, () => {
    for (const flow of ['push', 'dev'] as const) {
        it(`creates the mapped names (${flow})`, async () => {
            const db = await createTestDb(provider);
            try {
                const compiled = await compile(schema('post_author_fk'), provider);
                await runFlow(db, flow, undefined, compiled);

                const physical = await introspectPhysicalSchema(db);
                expect(physical.tables['User']!.indexes.map((i) => i.name).sort()).toEqual(
                    ['user_email_uq', 'user_last_ix', 'user_name_uq'].sort(),
                );
                if (provider !== 'sqlite') {
                    expect(physical.tables['Post']!.foreignKeys.map((fk) => fk.name)).toEqual(['post_author_fk']);
                }
                if (provider === 'postgresql') {
                    expect(physical.tables['Post']!.primaryKey).toEqual({ name: 'post_pk', columns: ['id'] });
                }

                // in sync: a re-push changes nothing
                const current = await introspectCurrentState(db.url, provider);
                expect(diffForPush(current, buildSnapshot(compiled), false).changes).toEqual([]);
            } finally {
                await db.cleanup();
            }
        });
    }

    it('addresses mapped names in later migrations', async () => {
        const db = await createTestDb(provider);
        try {
            await runHistory(db, 'dev', [
                { schema: await compile(schema('post_author_fk'), provider) },
                // the FK action changes: drop + re-add by its mapped name
                { schema: await compile(schema('post_author_fk', ', onDelete: Cascade'), provider) },
                // the FK is renamed
                { schema: await compile(schema('post_writer_fk', ', onDelete: Cascade'), provider) },
                // the primary key is renamed
                {
                    schema: await compile(
                        schema('post_writer_fk', ', onDelete: Cascade').replace('post_pk', 'post_pkey2'),
                        provider,
                    ),
                },
            ]);

            await seedRows(db, 'User', [{ id: 1, email: 'a', first: 'a', last: 'b' }]);
            await seedRows(db, 'Post', [{ id: 1, authorId: 1 }]);
            await withDb(db, (k) => k.deleteFrom('User').execute());
            expect(await readRows(db, 'Post')).toEqual([]); // the cascade took effect

            const physical = await introspectPhysicalSchema(db);
            if (provider !== 'sqlite') {
                expect(physical.tables['Post']!.foreignKeys.map((fk) => fk.name)).toEqual(['post_writer_fk']);
            }
            if (provider === 'postgresql') {
                expect(physical.tables['Post']!.primaryKey).toEqual({ name: 'post_pkey2', columns: ['id'] });
            }
        } finally {
            await db.cleanup();
        }
    });
});
