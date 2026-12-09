import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createProject, runCli } from './utils';

const model = `
model User {
    id String @id @default(cuid())
}
`;

const MIGRATION_ARTIFACTS = ['snapshot.json', 'migration.ts'];

describe('CLI migrate/db push with --native (native engine)', () => {
    it('migrate dev --native creates a migration and the database', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --native --name init', workDir);

        expect(fs.existsSync(path.join(workDir, 'zenstack/test.db'))).toBe(true);
        const migrations = fs.readdirSync(path.join(workDir, 'zenstack/migrations')).filter((f) => f.endsWith('_init'));
        expect(migrations).toHaveLength(1);
        const dir = path.join(workDir, 'zenstack/migrations', migrations[0]!);
        for (const artifact of MIGRATION_ARTIFACTS) {
            expect(fs.existsSync(path.join(dir, artifact))).toBe(true);
        }
    });

    it('migrate dev --native --create-only does not apply', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --native --name init --create-only', workDir);
        expect(fs.existsSync(path.join(workDir, 'zenstack/migrations'))).toBe(true);
        expect(fs.existsSync(path.join(workDir, 'zenstack/test.db'))).toBe(false);
    });

    it('migrate deploy --native applies pending migrations', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --native --name init', workDir);
        fs.rmSync(path.join(workDir, 'zenstack/test.db'));
        runCli('migrate deploy --native', workDir);
        expect(fs.existsSync(path.join(workDir, 'zenstack/test.db'))).toBe(true);
    });

    it('migrate reset --native re-applies migrations', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --native --name init', workDir);
        runCli('migrate reset --native --force', workDir);
        expect(fs.existsSync(path.join(workDir, 'zenstack/test.db'))).toBe(true);
    });

    it('supports migrate status --native', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --native --name init', workDir);
        runCli('migrate status --native', workDir);
    });

    it('db push --native syncs the database without migration files', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('db push --native', workDir);
        expect(fs.existsSync(path.join(workDir, 'zenstack/test.db'))).toBe(true);
        // db push does not create a migration history
        expect(fs.existsSync(path.join(workDir, 'zenstack/migrations'))).toBe(false);
    });

    it('migrate baseline --native adopts an existing database', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        // simulate a database already built (e.g. by Prisma): tables exist, no migration history
        runCli('db push --native', workDir);
        expect(fs.existsSync(path.join(workDir, 'zenstack/test.db'))).toBe(true);
        expect(fs.existsSync(path.join(workDir, 'zenstack/migrations'))).toBe(false);

        // baseline records the current state as applied without recreating anything
        runCli('migrate baseline --native --name init', workDir);
        const migrations = fs.readdirSync(path.join(workDir, 'zenstack/migrations')).filter((f) => f.endsWith('_init'));
        expect(migrations).toHaveLength(1);

        // deploy is a no-op — it must not try to recreate the existing tables
        expect(() => runCli('migrate deploy --native', workDir)).not.toThrow();
    });

    it('migrate dev --native warns about drift and continues when non-interactive', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --native --name init', workDir);

        // a change made behind the migrations' back
        const db = new Database(path.join(workDir, 'zenstack/test.db'));
        try {
            db.exec('CREATE TABLE "Stray" ("id" INTEGER PRIMARY KEY)');
        } finally {
            db.close();
        }

        const output = runCli('migrate dev --native --name again 2>&1', workDir);
        expect(output).toContain('Drift detected');
        expect(output).toContain('drop table "Stray"');
        expect(output).toContain('No schema changes detected');
    });

    it('migrate diff --native summarizes or scripts the difference', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });

        // default: migration history (none yet) -> schema
        expect(runCli('migrate diff --native', workDir)).toContain('- create table "User"');
        const script = runCli('migrate diff --native --from empty --to schema --script', workDir);
        expect(script).toMatch(/create table "User"/i);

        runCli('migrate dev --native --name init', workDir);
        expect(runCli('migrate diff --native --exit-code', workDir)).toContain('No difference detected.');
        expect(runCli('migrate diff --native --from database --to migrations --exit-code', workDir)).toContain(
            'No difference detected.',
        );

        // a pending schema change makes --exit-code fail with 2
        fs.appendFileSync(path.join(workDir, 'zenstack/schema.zmodel'), '\nmodel Post {\n    id String @id\n}\n');
        let status: number | undefined;
        try {
            runCli('migrate diff --native --exit-code', workDir);
        } catch (err: any) {
            status = err.status;
        }
        expect(status).toBe(2);
    });

    it('migrate resolve --native requires one of --applied / --rolled-back', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        expect(() => runCli('migrate resolve --native', workDir)).toThrow();
        // nothing failed, so there's nothing to roll back
        expect(() => runCli('migrate resolve --native --rolled-back foo', workDir)).toThrow();
    });

    it('migrate resolve --native --rolled-back unblocks a failed migration', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --native --name init', workDir);

        // author a migration that fails after creating its table
        const schemaPath = path.join(workDir, 'zenstack/schema.zmodel');
        fs.appendFileSync(schemaPath, '\nmodel Post {\n    id String @id @default(cuid())\n}\n');
        runCli('migrate dev --native --name add_post --create-only', workDir);
        const folder = fs.readdirSync(path.join(workDir, 'zenstack/migrations')).find((f) => f.endsWith('_add_post'))!;
        const file = path.join(workDir, 'zenstack/migrations', folder, 'migration.ts');
        const original = fs.readFileSync(file, 'utf-8');
        fs.writeFileSync(file, original.replace(/\n}\n$/, "\n    throw new Error('boom');\n}\n"));

        expect(() => runCli('migrate deploy --native', workDir)).toThrow(/boom/);
        // SQLite deploys aren't transactional: the failure is recorded and blocks deploys
        expect(() => runCli('migrate deploy --native', workDir)).toThrow(/resolve --rolled-back/);

        // undo the partial work, mark it rolled back, fix the migration, and deploy again
        const db = new Database(path.join(workDir, 'zenstack/test.db'));
        try {
            db.exec('DROP TABLE "Post"');
        } finally {
            db.close();
        }
        runCli(`migrate resolve --native --rolled-back ${folder}`, workDir);
        fs.writeFileSync(file, original);
        expect(() => runCli('migrate deploy --native', workDir)).not.toThrow();
    });

    describe('data-loss warnings', () => {
        // v1 has a droppable column; removing `name` from the schema is a destructive change
        const modelWithName = `
model User {
    id String @id @default(cuid())
    name String
}
`;

        /** Rewrites the project schema, dropping the `name` field (a destructive change). */
        function dropNameField(workDir: string) {
            const schemaPath = path.join(workDir, 'zenstack/schema.zmodel');
            const schema = fs.readFileSync(schemaPath, 'utf-8');
            const updated = schema.replace(/^\s*name\s+String\s*$/m, '');
            expect(updated).not.toEqual(schema); // the field was actually removed
            fs.writeFileSync(schemaPath, updated);
        }

        function seedUser(workDir: string) {
            const db = new Database(path.join(workDir, 'zenstack/test.db'));
            try {
                db.prepare('INSERT INTO "User" ("id", "name") VALUES (?, ?)').run('u1', 'Alice');
            } finally {
                db.close();
            }
        }

        function userColumns(workDir: string): string[] {
            const db = new Database(path.join(workDir, 'zenstack/test.db'));
            try {
                return db
                    .prepare('PRAGMA table_info("User")')
                    .all()
                    .map((r: any) => r.name);
            } finally {
                db.close();
            }
        }

        function migrationFolders(workDir: string): string[] {
            return fs.readdirSync(path.join(workDir, 'zenstack/migrations')).sort();
        }

        it('migrate dev --native aborts on destructive changes in non-interactive mode', async () => {
            const { workDir } = await createProject(modelWithName, { provider: 'sqlite' });
            runCli('migrate dev --native --name init', workDir);
            seedUser(workDir); // the at-risk column holds data

            dropNameField(workDir);
            // the test runner's spawned CLI has no TTY, so confirmation is impossible → abort
            expect(() => runCli('migrate dev --native --name drop', workDir)).toThrow();

            // nothing was written or applied
            expect(migrationFolders(workDir)).toHaveLength(1);
            expect(userColumns(workDir)).toContain('name');
        });

        it('migrate dev --native --create-only generates despite destructive changes', async () => {
            const { workDir } = await createProject(modelWithName, { provider: 'sqlite' });
            runCli('migrate dev --native --name init', workDir);
            seedUser(workDir);

            dropNameField(workDir);
            // create-only applies nothing, so no confirmation is needed — warnings are just printed
            runCli('migrate dev --native --name drop --create-only', workDir);

            const folders = migrationFolders(workDir);
            expect(folders).toHaveLength(2);
            expect(folders.some((f) => f.endsWith('_drop'))).toBe(true);
            // the migration was authored but not applied — the column (and its data) survive
            expect(userColumns(workDir)).toContain('name');
        });

        it('migrate dev --native proceeds when dropped data is absent', async () => {
            const { workDir } = await createProject(modelWithName, { provider: 'sqlite' });
            runCli('migrate dev --native --name init', workDir);
            // no rows seeded — the data-aware check proves nothing is at risk

            dropNameField(workDir);
            expect(() => runCli('migrate dev --native --name drop', workDir)).not.toThrow();

            const folders = migrationFolders(workDir);
            expect(folders).toHaveLength(2);
            expect(folders.some((f) => f.endsWith('_drop'))).toBe(true);
            // the migration was applied
            expect(userColumns(workDir)).not.toContain('name');
        });
    });

    it('activates the native engine via ZENSTACK_NATIVE_MIGRATE env var (no --native flag)', async () => {
        const { workDir } = await createProject(model, { provider: 'sqlite' });
        runCli('migrate dev --name init', workDir, { ZENSTACK_NATIVE_MIGRATE: '1' });

        // native engine ran: a migration folder with the native `snapshot.json` artifact exists
        const migrations = fs.readdirSync(path.join(workDir, 'zenstack/migrations')).filter((f) => f.endsWith('_init'));
        expect(migrations).toHaveLength(1);
        expect(fs.existsSync(path.join(workDir, 'zenstack/migrations', migrations[0]!, 'snapshot.json'))).toBe(true);
        expect(fs.existsSync(path.join(workDir, 'zenstack/test.db'))).toBe(true);
    });
});
