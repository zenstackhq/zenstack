import { describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { buildSnapshot, diffSnapshots, resolveRenames, type RenameResolver } from '@zenstackhq/migration';
import {
    columnNames,
    compile,
    createTestDb,
    currentProvider,
    readRows,
    runFlow,
    runHistory,
    seedRows,
    tableNames,
    withDb,
    type Provider,
} from './support/harness';
import { introspectPhysicalSchema } from './support/physical-schema';

/**
 * A resolver that treats every appearing table/column/enum as a rename of a disappearing one,
 * pairing them positionally. Deterministic and sufficient for the single-rename scenarios
 * here; it stands in for the CLI's interactive prompt.
 */
const renameAll: RenameResolver = {
    resolveTableRenames: ({ created, deleted }) => pair(created, deleted),
    resolveColumnRenames: ({ created, deleted }) => pair(created, deleted),
    resolveEnumRenames: ({ created, deleted }) => pair(created, deleted),
};
function pair(created: string[], deleted: string[]) {
    return created
        .map((to, i) => ({ from: deleted[i]!, to }))
        .filter((m): m is { from: string; to: string } => m.from !== undefined);
}

const ID = 'id Int @id @default(autoincrement())';
const provider: Provider = currentProvider();
const FLOWS = ['dev', 'deploy'] as const;

describe(`rename resolution (${provider})`, () => {
    // #region diff-level behavior (no database)

    describe('diff', () => {
        it('turns a column drop+create into a rename-column when the resolver maps it', async () => {
            const from = buildSnapshot(await compile(`model User { ${ID}  name String }`, provider));
            const to = buildSnapshot(await compile(`model User { ${ID}  fullName String }`, provider));

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);

            expect(
                changes.some((c) => c.kind === 'rename-column' && c.from === 'name' && c.column.name === 'fullName'),
            ).toBe(true);
            expect(changes.some((c) => c.kind === 'add-column' || c.kind === 'drop-column')).toBe(false);
        });

        it('turns a table drop+create into a rename-table when the resolver maps it', async () => {
            const from = buildSnapshot(await compile(`model User { ${ID}  name String }`, provider));
            const to = buildSnapshot(await compile(`model Account { ${ID}  name String }`, provider));

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);

            expect(changes.some((c) => c.kind === 'rename-table' && c.from === 'User' && c.to.name === 'Account')).toBe(
                true,
            );
            expect(changes.some((c) => c.kind === 'create-table' || c.kind === 'drop-table')).toBe(false);
        });

        it('turns an enum drop+create into a rename-enum when the resolver maps it', async () => {
            const from = buildSnapshot(
                await compile(`enum Status { ACTIVE INACTIVE }  model User { ${ID}  status Status }`, provider),
            );
            const to = buildSnapshot(
                await compile(`enum State { ACTIVE INACTIVE }  model User { ${ID}  status State }`, provider),
            );

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);

            if (provider === 'postgresql') {
                // a single ALTER TYPE ... RENAME — using columns follow the type automatically
                expect(changes).toEqual([
                    expect.objectContaining({
                        kind: 'rename-enum',
                        from: 'Status',
                        to: expect.objectContaining({ name: 'State' }),
                    }),
                ]);
            } else {
                // MySQL/SQLite don't materialize the enum name (inline enum(...) / plain text),
                // so a pure rename needs no DDL — and no spurious alter/rebuild of using columns
                expect(changes).toEqual([]);
            }
        });

        it.runIf(provider === 'postgresql')('reconciles value changes against the renamed enum', async () => {
            const from = buildSnapshot(
                await compile(`enum Status { ACTIVE INACTIVE }  model User { ${ID}  status Status }`, provider),
            );
            const to = buildSnapshot(
                await compile(`enum State { ACTIVE INACTIVE ARCHIVED }  model User { ${ID}  status State }`, provider),
            );

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);

            expect(changes).toEqual([
                expect.objectContaining({ kind: 'rename-enum', from: 'Status' }),
                expect.objectContaining({ kind: 'alter-enum-add-values', added: ['ARCHIVED'] }),
            ]);
        });

        it.runIf(provider === 'postgresql')('renames the pk constraint along with the table', async () => {
            const from = buildSnapshot(await compile(`model User { id Int @id  key Int }`, provider));
            const to = buildSnapshot(await compile(`model Account { id Int  key Int @id }`, provider));

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);

            // the constraint rename must come after the table rename and before the PK
            // drop (which addresses the constraint by its `<table>_pkey` convention name)
            expect(changes.map((c) => c.kind)).toEqual([
                'rename-table',
                'rename-primary-key',
                'drop-primary-key',
                'add-primary-key',
            ]);
        });

        it('renames indexes in place along with the table where the provider can', async () => {
            const from = buildSnapshot(
                await compile(`model User { ${ID}  email String @unique  name String @@index([name]) }`, provider),
            );
            const to = buildSnapshot(
                await compile(`model Account { ${ID}  email String @unique  name String @@index([name]) }`, provider),
            );

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);
            const indexChanges = changes
                .filter((c) => c.kind.endsWith('-index'))
                .map((c) => (c.kind === 'rename-index' ? `${c.kind}:${c.from}->${c.index.name}` : c.kind));

            if (provider === 'sqlite') {
                // no RENAME INDEX on SQLite — drop + create
                expect(indexChanges.sort()).toEqual(['create-index', 'create-index', 'drop-index', 'drop-index']);
            } else {
                expect(indexChanges.sort()).toEqual([
                    'rename-index:User_email_key->Account_email_key',
                    'rename-index:User_name_idx->Account_name_idx',
                ]);
            }
        });

        it.runIf(provider !== 'sqlite')('follows a column rename when pairing a renamed index', async () => {
            const from = buildSnapshot(await compile(`model User { ${ID}  email String @unique }`, provider));
            const to = buildSnapshot(await compile(`model User { ${ID}  mail String @unique }`, provider));

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);

            expect(changes.map((c) => c.kind)).toEqual(['rename-index', 'rename-column']);
            expect(changes[0]).toMatchObject({ from: 'User_email_key', index: { name: 'User_mail_key' } });
        });

        it('renames foreign keys along with their table', async () => {
            const from = buildSnapshot(
                await compile(
                    `model User { ${ID}  posts Post[] }  model Post { ${ID}  author User @relation(fields: [authorId], references: [id])  authorId Int }`,
                    provider,
                ),
            );
            const to = buildSnapshot(
                await compile(
                    `model User { ${ID}  posts Article[] }  model Article { ${ID}  author User @relation(fields: [authorId], references: [id])  authorId Int }`,
                    provider,
                ),
            );

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan).filter(
                (c) => c.kind !== 'rename-table' && c.kind !== 'rename-primary-key',
            );

            if (provider === 'postgresql') {
                expect(changes).toEqual([
                    expect.objectContaining({
                        kind: 'rename-foreign-key',
                        from: 'Post_authorId_fkey',
                        fk: expect.objectContaining({ name: 'Article_authorId_fkey' }),
                    }),
                ]);
            } else if (provider === 'mysql') {
                // no constraint rename on MySQL: drop + re-add, and the implicit backing index
                // (named after the constraint) follows the new name
                expect(changes.map((c) => c.kind)).toEqual(['drop-foreign-key', 'rename-index', 'add-foreign-key']);
                expect(changes[1]).toMatchObject({
                    from: 'Post_authorId_fkey',
                    index: { name: 'Article_authorId_fkey' },
                });
            } else {
                // SQLite never addresses foreign keys by name
                expect(changes).toEqual([]);
            }
        });

        it('leaves foreign keys pointing at a renamed table alone', async () => {
            const from = buildSnapshot(
                await compile(
                    `model User { ${ID}  posts Post[] }  model Post { ${ID}  author User @relation(fields: [authorId], references: [id])  authorId Int }`,
                    provider,
                ),
            );
            const to = buildSnapshot(
                await compile(
                    `model Account { ${ID}  posts Post[] }  model Post { ${ID}  author Account @relation(fields: [authorId], references: [id])  authorId Int }`,
                    provider,
                ),
            );

            const plan = await resolveRenames(from, to, renameAll);
            const changes = diffSnapshots(from, to, plan);

            // every provider rewrites the references of a renamed table itself
            expect(changes.map((c) => c.kind).filter((k) => k !== 'rename-primary-key')).toEqual(['rename-table']);
        });

        it('falls back to drop + create with no resolver', async () => {
            const from = buildSnapshot(await compile(`model User { ${ID}  name String }`, provider));
            const to = buildSnapshot(await compile(`model User { ${ID}  fullName String }`, provider));

            const plan = await resolveRenames(from, to); // no resolver
            const changes = diffSnapshots(from, to, plan);

            expect(changes.some((c) => c.kind === 'add-column')).toBe(true);
            expect(changes.some((c) => c.kind === 'drop-column')).toBe(true);
            expect(changes.some((c) => c.kind === 'rename-column')).toBe(false);
        });
    });

    // #endregion

    // #region end-to-end data preservation

    describe('rename a field preserves the data', () => {
        for (const flow of FLOWS) {
            it(flow, async () => {
                const db = await createTestDb(provider);
                try {
                    const from = await compile(`model User { ${ID}  name String }`, provider);
                    const to = await compile(`model User { ${ID}  fullName String }`, provider);
                    await runFlow(db, flow, from, to, {
                        resolver: renameAll,
                        seed: () => seedRows(db, 'User', [{ name: 'Alice' }]),
                    });

                    const rows = await readRows(db, 'User');
                    expect(rows).toHaveLength(1);
                    expect(rows[0]!['fullName']).toBe('Alice'); // value carried over from `name`
                    expect(columnNames(await db.introspect(), 'User')).toEqual(['fullName', 'id']);
                } finally {
                    await db.cleanup();
                }
            });
        }
    });

    describe('rename a model preserves the data', () => {
        for (const flow of FLOWS) {
            it(flow, async () => {
                const db = await createTestDb(provider);
                try {
                    const from = await compile(`model User { ${ID}  name String }`, provider);
                    const to = await compile(`model Account { ${ID}  name String }`, provider);
                    await runFlow(db, flow, from, to, {
                        resolver: renameAll,
                        seed: () => seedRows(db, 'User', [{ name: 'Alice' }]),
                    });

                    const intro = await db.introspect();
                    expect(tableNames(intro)).toContain('Account');
                    expect(tableNames(intro)).not.toContain('User');

                    const rows = await readRows(db, 'Account');
                    expect(rows).toHaveLength(1);
                    expect(rows[0]!['name']).toBe('Alice'); // row moved to the renamed table
                } finally {
                    await db.cleanup();
                }
            });
        }
    });

    describe('rename a model and move its primary key together', () => {
        for (const flow of FLOWS) {
            it(flow, async () => {
                const db = await createTestDb(provider);
                try {
                    const from = await compile(`model User { id Int @id  key Int }`, provider);
                    const to = await compile(`model Account { id Int  key Int @id }`, provider);
                    await runFlow(db, flow, from, to, {
                        resolver: renameAll,
                        seed: () => seedRows(db, 'User', [{ id: 1, key: 10 }]),
                    });

                    const rows = await readRows(db, 'Account');
                    expect(rows).toEqual([{ id: 1, key: 10 }]);

                    // the primary key moved: `id` accepts duplicates now, `key` no longer does
                    await seedRows(db, 'Account', [{ id: 1, key: 11 }]);
                    await expect(seedRows(db, 'Account', [{ id: 2, key: 10 }])).rejects.toThrow();

                    if (provider === 'postgresql') {
                        // the constraint kept the `<table>_pkey` convention through the rename
                        const conname = await withDb(db, async (k) => {
                            const result = await sql<{ conname: string }>`
                                SELECT con.conname FROM pg_constraint con
                                JOIN pg_class rel ON rel.oid = con.conrelid
                                WHERE con.contype = 'p' AND rel.relname = 'Account'
                            `.execute(k);
                            return result.rows[0]?.conname;
                        });
                        expect(conname).toBe('Account_pkey');
                    }
                } finally {
                    await db.cleanup();
                }
            });
        }
    });

    // a renamed table's foreign keys must carry the new conventional names, or a later
    // migration that drops one (here: an onDelete change) targets a name that doesn't exist
    describe('rename a model, then change one of its relations', () => {
        for (const flow of FLOWS) {
            it(flow, async () => {
                const db = await createTestDb(provider);
                try {
                    const post = (name: string, extra = '') =>
                        `model User { ${ID}  posts ${name}[] }  model ${name} { ${ID}  author User @relation(fields: [authorId], references: [id]${extra})  authorId Int }`;
                    await runHistory(db, flow, [
                        { schema: await compile(post('Post'), provider) },
                        { schema: await compile(post('Article'), provider), resolver: renameAll },
                        { schema: await compile(post('Article', ', onDelete: Cascade'), provider) },
                    ]);

                    // the cascade is in effect under the new constraint name
                    await seedRows(db, 'User', [{ id: 1 }]);
                    await seedRows(db, 'Article', [{ id: 1, authorId: 1 }]);
                    await withDb(db, (k) => k.deleteFrom('User').execute());
                    expect(await readRows(db, 'Article')).toEqual([]);

                    if (provider !== 'sqlite') {
                        const physical = await introspectPhysicalSchema(db);
                        expect(physical.tables['Article']!.foreignKeys.map((fk) => fk.name)).toEqual([
                            'Article_authorId_fkey',
                        ]);
                        if (provider === 'mysql') {
                            // the implicit backing index followed the constraint
                            expect(physical.tables['Article']!.indexes.map((i) => i.name)).toEqual([
                                'Article_authorId_fkey',
                            ]);
                        }
                    }
                } finally {
                    await db.cleanup();
                }
            });
        }
    });

    describe('rename an enum preserves the data', () => {
        for (const flow of FLOWS) {
            it(flow, async () => {
                const db = await createTestDb(provider);
                try {
                    const from = await compile(
                        `enum Status { ACTIVE INACTIVE }  model User { ${ID}  status Status @default(ACTIVE) }`,
                        provider,
                    );
                    const to = await compile(
                        `enum State { ACTIVE INACTIVE }  model User { ${ID}  status State @default(ACTIVE) }`,
                        provider,
                    );
                    await runFlow(db, flow, from, to, {
                        resolver: renameAll,
                        seed: () => seedRows(db, 'User', [{ status: 'INACTIVE' }]),
                    });

                    const rows = await readRows(db, 'User');
                    expect(rows).toHaveLength(1);
                    expect(rows[0]!['status']).toBe('INACTIVE'); // value carried over through the rename

                    if (provider === 'postgresql') {
                        // the type itself was renamed (not dropped and recreated)
                        const values = await withDb(db, async (k) => {
                            const result = await sql<{
                                values: string[];
                            }>`SELECT enum_range(NULL::"State")::text[] AS values`.execute(k);
                            return result.rows[0]!.values;
                        });
                        expect(values).toEqual(['ACTIVE', 'INACTIVE']);
                        // the column default survived and still works
                        await withDb(db, (k) => k.insertInto('User').defaultValues().execute());
                        expect((await readRows(db, 'User')).map((r) => r['status']).sort()).toEqual([
                            'ACTIVE',
                            'INACTIVE',
                        ]);
                    }
                } finally {
                    await db.cleanup();
                }
            });
        }
    });

    // #endregion
});
