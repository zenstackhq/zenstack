import { describeChange, MigrationEngine, renderSql } from '@zenstackhq/migration';
import type { SchemaDef } from '@zenstackhq/schema';
import { sql } from 'kysely';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compile, createTestDb, currentProvider, runFlow, withDb, type Provider, type TestDb } from './support/harness';
import { introspectPhysicalSchema } from './support/physical-schema';

/**
 * `migrate diff`: compares two schema states (empty / schema / migrations / database) and
 * renders the difference as a summary or as the SQL a migration would run.
 */

const provider: Provider = currentProvider();
const ID = 'id Int @id @default(autoincrement())';

const RICH = `
enum Role { USER ADMIN }
model User {
    ${ID}
    email String @unique
    name String? @default("anon")
    role Role @default(USER)
    createdAt DateTime @default(now())
    posts Post[]
    tags Tag[]
}
model Post {
    ${ID}
    title String
    author User @relation(fields: [authorId], references: [id], onDelete: Cascade)
    authorId Int
    @@index([title])
}
model Tag {
    ${ID}
    users User[]
}`;

function makeEngine(db: TestDb, schema: SchemaDef) {
    return new MigrationEngine({
        schema,
        migrationsDir: path.join(db.workDir, 'migrations'),
        connectionUrl: db.url,
        now: () => new Date(Date.UTC(2026, 0, 1)),
    });
}

describe(`migrate diff (${provider})`, () => {
    it('renders SQL that builds the same database a migration does', async () => {
        const viaMigration = await createTestDb(provider);
        const viaSql = await createTestDb(provider);
        try {
            const schema = await compile(RICH, provider);
            await runFlow(viaMigration, 'dev', undefined, schema);

            const { changes, snapshot } = await makeEngine(viaSql, schema).diff('empty', 'schema');
            const statements = await renderSql(changes, snapshot, provider);
            expect(statements.every((s) => s.endsWith(';'))).toBe(true);
            await withDb(viaSql, async (k) => {
                for (const statement of statements) {
                    await sql.raw(statement).execute(k);
                }
            });

            expect(await introspectPhysicalSchema(viaSql)).toEqual(await introspectPhysicalSchema(viaMigration));
        } finally {
            await viaMigration.cleanup();
            await viaSql.cleanup();
        }
    });

    it('previews the next migration (history -> schema)', async () => {
        const db = await createTestDb(provider);
        try {
            const v1 = await compile(`model User { ${ID} }`, provider);
            const v2 = await compile(`model User { ${ID}  name String? }`, provider);
            await makeEngine(db, v1).generate('init');

            const engine = makeEngine(db, v2);
            expect((await engine.diff('migrations', 'schema')).changes.map(describeChange)).toEqual([
                'add column "User.name"',
            ]);
            expect((await engine.diff('migrations', 'migrations')).changes).toEqual([]);
            expect((await engine.diff('schema', 'empty')).changes.map(describeChange)).toEqual(['drop table "User"']);
        } finally {
            await db.cleanup();
        }
    });

    it('diffs the live database against the schema', async () => {
        const db = await createTestDb(provider);
        try {
            const v1 = await compile(`model User { ${ID}  name String }`, provider);
            const v2 = await compile(`model User { ${ID}  name String?  bio String? }`, provider);
            await makeEngine(db, v1).push();

            const { changes } = await makeEngine(db, v2).diff('database', 'schema');
            const described = changes.map(describeChange);
            if (provider === 'sqlite') {
                expect(described).toEqual(['rebuild table "User"']);
            } else {
                expect(described.sort()).toEqual(['add column "User.bio"', 'alter column "User.name" (make optional)']);
            }
            expect((await makeEngine(db, v1).diff('database', 'schema')).changes).toEqual([]);
            await expect(makeEngine(db, v1).diff('schema', 'database')).rejects.toThrow(/"from" side/);
        } finally {
            await db.cleanup();
        }
    });
});
