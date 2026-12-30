import { createTestClient, getTestDbProvider } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/3005
describe('Regression for issue 3005', () => {
    const schema = `
type Settings {
    enabled Boolean
}

enum Role {
    USER
    ADMIN
}

model Pref {
    id     Int      @id @default(autoincrement())
    prefs  Settings @json @default("{\\"enabled\\":true}")
    meta   Json     @default("{\\"ok\\":true}")
    role   Role     @default(USER)
    label  String   @default("hello")
}
`;

    it('parses typed-JSON field defaults instead of storing double-encoded JSON text', async () => {
        const db = await createTestClient(schema);

        const created = await db.pref.create({ data: {} });
        expect(created.prefs).toEqual({ enabled: true });
        expect(typeof created.prefs).toBe('object');
        expect(created.meta).toEqual({ ok: true });
        expect(created.role).toBe('USER');
        expect(created.label).toBe('hello');

        await expect(db.pref.findUnique({ where: { id: created.id } })).resolves.toMatchObject({
            prefs: { enabled: true },
            meta: { ok: true },
        });

        if (getTestDbProvider() === 'sqlite') {
            const rows: { prefs: string }[] = await db.$queryRawUnsafe(
                'SELECT prefs FROM Pref WHERE id = ?',
                created.id,
            );
            expect(JSON.parse(rows[0]!.prefs)).toEqual({ enabled: true });
        }
    });

    it('parses typed-JSON defaults on createMany', async () => {
        const db = await createTestClient(schema);

        await db.pref.createMany({ data: [{}, {}] });
        await expect(db.pref.findMany({ orderBy: { id: 'asc' } })).resolves.toEqual([
            expect.objectContaining({
                prefs: { enabled: true },
                meta: { ok: true },
                role: 'USER',
                label: 'hello',
            }),
            expect.objectContaining({
                prefs: { enabled: true },
                meta: { ok: true },
                role: 'USER',
                label: 'hello',
            }),
        ]);
    });

    it.runIf(getTestDbProvider() === 'postgresql')('parses typed-JSON array defaults', async () => {
        const db = await createTestClient(`
type Settings {
    enabled Boolean
}

model Pref {
    id    Int        @id @default(autoincrement())
    extra Settings[] @json @default("[{\\"enabled\\":false}]")
}
`);

        await expect(db.pref.create({ data: {} })).resolves.toMatchObject({
            extra: [{ enabled: false }],
        });
    });
});
