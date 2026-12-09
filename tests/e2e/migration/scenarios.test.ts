import { expect } from 'vitest';
import { describeCases, type MigrationCase } from './support/case-runner';
import { columnNames, hasForeignKey, hasIndex, tableNames } from './support/harness';

/**
 * Core schema evolutions, run through `db push`, `migrate dev` and `migrate deploy`. Besides
 * each case's own assertions, the runner checks that the evolved database equals a fresh build
 * of the final state and that nothing is left to migrate (see `support/case-runner.ts`).
 */

const ID = 'id Int @id @default(autoincrement())';

const USER_POST = `model User { ${ID}  posts Post[] }
model Post { ${ID}  author User @relation(fields: [authorId], references: [id])  authorId Int }`;

const CASES: MigrationCase[] = [
    {
        name: 'initial migration',
        steps: [`model User { ${ID}  name String }`],
        assert: ({ db }) => {
            expect(tableNames(db)).toContain('User');
            expect(columnNames(db, 'User')).toEqual(['id', 'name']);
        },
    },
    {
        name: 'add a new model',
        steps: [`model User { ${ID} }`, `model User { ${ID} }  model Post { ${ID}  title String }`],
        assert: ({ db }) => {
            expect(tableNames(db)).toContain('Post');
            expect(columnNames(db, 'Post')).toEqual(['id', 'title']);
        },
    },
    {
        name: 'remove a model',
        steps: [`model User { ${ID} }  model Post { ${ID} }`, `model User { ${ID} }`],
        assert: ({ db }) => {
            expect(tableNames(db)).toContain('User');
            expect(tableNames(db)).not.toContain('Post');
        },
    },
    {
        // no rename answer: a drop + create
        name: 'rename a model',
        steps: [`model User { ${ID}  name String }`, `model Account { ${ID}  name String }`],
        assert: ({ db }) => {
            expect(tableNames(db)).toContain('Account');
            expect(tableNames(db)).not.toContain('User');
        },
    },
    {
        name: 'add a field',
        steps: [`model User { ${ID} }`, `model User { ${ID}  email String }`],
        assert: ({ db }) => {
            expect(columnNames(db, 'User')).toContain('email');
        },
    },
    {
        name: 'remove a field',
        steps: [`model User { ${ID}  email String }`, `model User { ${ID} }`],
        assert: ({ db }) => {
            expect(columnNames(db, 'User')).not.toContain('email');
        },
    },
    {
        // no rename answer: a drop + create
        name: 'rename a field',
        steps: [`model User { ${ID}  name String }`, `model User { ${ID}  fullName String }`],
        assert: ({ db }) => {
            expect(columnNames(db, 'User')).toContain('fullName');
            expect(columnNames(db, 'User')).not.toContain('name');
        },
    },
    {
        name: 'add a relation',
        steps: [`model User { ${ID} }  model Post { ${ID} }`, USER_POST],
        assert: ({ db }) => {
            expect(columnNames(db, 'Post')).toContain('authorId');
            expect(hasForeignKey(db, 'Post', 'User')).toBe(true);
        },
    },
    {
        name: 'remove a relation',
        steps: [USER_POST, `model User { ${ID} }  model Post { ${ID} }`],
        assert: ({ db }) => {
            expect(columnNames(db, 'Post')).not.toContain('authorId');
            expect(hasForeignKey(db, 'Post', 'User')).toBe(false);
        },
    },
    {
        // the relation is logical; the FK column and target are unchanged
        name: 'rename a relation',
        steps: [
            USER_POST,
            `model User { ${ID}  articles Post[] }
            model Post { ${ID}  writer User @relation(fields: [authorId], references: [id])  authorId Int }`,
        ],
        assert: ({ db }) => {
            expect(columnNames(db, 'Post')).toContain('authorId');
            expect(hasForeignKey(db, 'Post', 'User')).toBe(true);
        },
    },
    {
        name: 'add a unique index',
        steps: [`model User { ${ID}  email String }`, `model User { ${ID}  email String @unique }`],
        assert: ({ db }) => {
            expect(hasIndex(db, 'User', ['email'], true)).toBe(true);
        },
    },
    {
        name: 'add a regular index',
        steps: [`model User { ${ID}  email String }`, `model User { ${ID}  email String  @@index([email]) }`],
        assert: ({ db }) => {
            expect(hasIndex(db, 'User', ['email'], false)).toBe(true);
        },
    },
    {
        name: 'remove an index',
        steps: [`model User { ${ID}  email String  @@index([email]) }`, `model User { ${ID}  email String }`],
        assert: ({ db }) => {
            expect(hasIndex(db, 'User', ['email'])).toBe(false);
        },
    },
    {
        name: 'rename an index (map)',
        steps: [
            `model User { ${ID}  email String  @@index([email]) }`,
            `model User { ${ID}  email String  @@index([email], map: "custom_email_idx") }`,
        ],
        assert: ({ db }) => {
            const idx = (db.tables['User']?.indexes ?? []).find((i) => i.columns.join(',') === 'email');
            expect(idx?.name).toBe('custom_email_idx');
        },
    },

    // #region multi-step chains, seeded data and rename answers

    {
        name: 'a model grows over several steps, keeping its rows',
        steps: [
            `model User { ${ID}  name String }`,
            `model User { ${ID}  name String  email String? }`,
            `model User { ${ID}  name String  email String?  @@index([email]) }`,
            `model User { ${ID}  name String  email String? @unique }`,
        ],
        seed: { rows: { User: [{ name: 'Alice' }, { name: 'Bob' }] } },
        rows: {
            User: [
                { name: 'Alice', email: null },
                { name: 'Bob', email: null },
            ],
        },
        assert: ({ db }) => {
            expect(hasIndex(db, 'User', ['email'], true)).toBe(true);
            expect(hasIndex(db, 'User', ['email'], false)).toBe(false);
        },
    },
    {
        name: 'rename a field with a rename answer keeps its values',
        steps: [`model User { ${ID}  name String }`, `model User { ${ID}  fullName String }`],
        renames: { 1: { columns: { User: [{ from: 'name', to: 'fullName' }] } } },
        seed: { rows: { User: [{ name: 'Alice' }] } },
        rows: { User: [{ fullName: 'Alice' }] },
        // push can't rename, so it adds `fullName` as a new required column with no default,
        // which a table with rows refuses on sqlite/pg; Prisma reports this as unexecutable instead.
        // MySQL accepts it and silently fills the implicit default (''), so push "passes" there
        // (its rows aren't checked, since push can't apply the rename answer)
        knownGap: {
            reason: 'push adds a required column with no default to a non-empty table (TODO.md §3)',
            providers: ['sqlite', 'postgresql'],
            flows: ['push'],
        },
    },
    {
        name: 'rename a referenced model with a rename answer keeps its rows and FK',
        steps: [USER_POST, USER_POST.replace(/\bUser\b/g, 'Account')],
        renames: { 1: { tables: [{ from: 'User', to: 'Account' }] } },
        seed: { rows: { User: [{ id: 1 }], Post: [{ id: 1, authorId: 1 }] } },
        rows: { Account: [{ id: 1 }], Post: [{ id: 1, authorId: 1 }] },
        // `db push` can't rename: it drops `User`, which `Post` still references
        flows: ['dev', 'deploy'],
        assert: ({ db }) => {
            expect(hasForeignKey(db, 'Post', 'Account')).toBe(true);
        },
    },
    {
        name: 'change a column type and nullability',
        steps: [`model User { ${ID}  age String }`, `model User { ${ID}  age Int? }`],
        // `diffForPush` compares tables/columns by name only, so push leaves the column as it was
        knownGap: [
            { reason: 'db push does not detect column alters (TODO.md §1)', flows: ['push'] },
            {
                // pg refuses text -> integer without an explicit `USING "age"::integer`
                reason: 'pg type change emits ALTER COLUMN TYPE without USING',
                providers: ['postgresql'],
                flows: ['dev', 'deploy'],
            },
        ],
        assert: ({ physical }) => {
            expect(physical.tables['User']?.columns['age']?.nullable).toBe(true);
        },
    },
    {
        name: 'a dropped column warns about data loss',
        steps: [`model User { ${ID}  name String  email String }`, `model User { ${ID}  name String }`],
        seed: { rows: { User: [{ name: 'Alice', email: 'a@x.io' }] } },
        expect: 'warns-data-loss',
        rows: { User: [{ name: 'Alice' }] },
    },

    // #endregion
];

describeCases('migration scenarios', CASES);
