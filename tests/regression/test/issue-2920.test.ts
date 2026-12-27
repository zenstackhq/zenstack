import { JsonNull } from '@zenstackhq/orm';
import { createPolicyTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

const authorPostSchema = `
model Author {
    id Int @id @default(autoincrement())
    open Boolean
    posts Post[]
    @@allow('create,read', true)
    @@allow('update', true)
}

model Post {
    id Int @id @default(autoincrement())
    meta Json?
    author Author @relation(fields: [authorId], references: [id])
    authorId Int
    @@allow('read', true)
    @@allow('create', author.open)
}
`;

// Collects the parameters of the pre-create policy check query
// (`select COUNT(1) = 1 as $condition from (VALUES ...)`).
function capturePreCreateParams() {
    const captured: unknown[][] = [];
    const log = (e: any) => {
        if (e.level === 'query' && /COUNT\(1\) = 1 as .\$condition/.test(e.query.sql)) {
            captured.push([...e.query.parameters]);
        }
    };
    return { captured, log };
}

describe('Regression for issue 2920', () => {
    it('creates a row with a Json field under a policy that needs the inserted row', async () => {
        const db = await createPolicyTestClient(authorPostSchema, { provider: 'mysql', usePrismaPush: true } as any);

        await db.author.create({ data: { id: 1, open: true } });
        await db.author.create({ data: { id: 2, open: false } });

        await expect(db.post.create({ data: { authorId: 1, meta: { a: 1 } } })).resolves.toMatchObject({
            meta: { a: 1 },
        });
        await expect(db.post.create({ data: { authorId: 2, meta: { a: 1 } } })).toBeRejectedByPolicy();
    });

    it('creates many rows with Json fields under a policy that needs the inserted rows', async () => {
        const db = await createPolicyTestClient(authorPostSchema, { provider: 'mysql', usePrismaPush: true } as any);

        await db.author.create({ data: { id: 1, open: true } });
        await db.author.create({ data: { id: 2, open: false } });

        await expect(
            db.post.createMany({
                data: [
                    { authorId: 1, meta: { a: 1 } },
                    { authorId: 1, meta: { b: 2 } },
                ],
            }),
        ).resolves.toMatchObject({ count: 2 });
        await expect(
            db.post.createMany({
                data: [
                    { authorId: 1, meta: { a: 1 } },
                    { authorId: 2, meta: { b: 2 } },
                ],
            }),
        ).toBeRejectedByPolicy();
    });

    // MySQL inserts `JsonNull` as `CAST('null' AS JSON)`: a cast around a raw literal, not a value
    it('creates a row with JsonNull under a policy that needs the inserted row', async () => {
        const db = await createPolicyTestClient(authorPostSchema, { provider: 'mysql', usePrismaPush: true } as any);

        await db.author.create({ data: { id: 1, open: true } });
        await expect(db.post.create({ data: { authorId: 1, meta: JsonNull } })).resolves.toMatchObject({
            meta: null,
        });
    });

    // the pre-create check must evaluate the Json value that gets inserted, not a re-transformed one
    it('enforces create policies that compare the Json value', async () => {
        const db = await createPolicyTestClient(
            `
model Post {
    id Int @id @default(autoincrement())
    meta Json?
    @@allow('read', true)
    @@allow('create', meta != 'blocked')
    @@deny('create', meta == 'bad')
}
            `,
            { provider: 'mysql', usePrismaPush: true } as any,
        );

        await expect(db.post.create({ data: { meta: 'good' } })).resolves.toMatchObject({ meta: 'good' });
        await expect(db.post.create({ data: { meta: 'bad' } })).toBeRejectedByPolicy();
        await expect(db.post.create({ data: { meta: 'blocked' } })).toBeRejectedByPolicy();
    });

    it('binds the inserted Json value in the pre-create check', async () => {
        const { captured, log } = capturePreCreateParams();
        const db = await createPolicyTestClient(
            `
model Post {
    id Int @id @default(autoincrement())
    meta Json?
    @@allow('read', true)
    @@allow('create', meta != null)
}
            `,
            { provider: 'mysql', usePrismaPush: true, log } as any,
        );

        await expect(db.post.create({ data: { meta: { a: 1 } } })).resolves.toMatchObject({ meta: { a: 1 } });
        expect(captured).toHaveLength(1);
        expect(captured[0]).toContain('{"a":1}');
    });

    it('binds the inserted typed-Json value in the pre-create check', async () => {
        const { captured, log } = capturePreCreateParams();
        const db = await createPolicyTestClient(
            `
type Meta {
    a Int
}

model Post {
    id Int @id @default(autoincrement())
    meta Meta? @json
    @@allow('read', true)
    @@allow('create', meta != null)
}
            `,
            { provider: 'mysql', usePrismaPush: true, log } as any,
        );

        await expect(db.post.create({ data: { meta: { a: 1 } } })).resolves.toMatchObject({ meta: { a: 1 } });
        expect(captured).toHaveLength(1);
        expect(captured[0]).toContain('{"a":1}');
    });

    // values in the insert are already transformed by the ORM; transforming them again for the
    // pre-create check used to double-encode Json strings
    for (const provider of ['postgresql', 'sqlite'] as const) {
        it(`does not double-encode a Json string in the pre-create check (${provider})`, async () => {
            const { captured, log } = capturePreCreateParams();
            const db = await createPolicyTestClient(
                `
model Post {
    id Int @id @default(autoincrement())
    meta Json?
    @@allow('read', true)
    @@allow('create', meta != null)
}
                `,
                { provider, usePrismaPush: true, log } as any,
            );

            await expect(db.post.create({ data: { meta: 'ok' } })).resolves.toMatchObject({ meta: 'ok' });
            expect(captured).toHaveLength(1);
            expect(captured[0]).toContain('"ok"');
        });
    }

    // the check and the insert evaluate cast items separately, so only constant casts are accepted
    it('rejects non-constant cast values in a policy-checked insert', async () => {
        const db: any = await createPolicyTestClient(
            `
model Foo {
    id Int @id @default(autoincrement())
    x Int
    @@allow('read', true)
    @@allow('create', x > 0)
}
            `,
            { provider: 'sqlite' } as any,
        );

        await expect(
            db.$qb
                .insertInto('Foo')
                .values((eb: any) => ({ x: eb.cast(eb.fn('random'), 'integer') }))
                .execute(),
        ).rejects.toThrow(/Non-constant value for field "x" is not supported/);
        await expect(db.$unuseAll().foo.count()).resolves.toBe(0);

        // a cast of a constant is still evaluated against the policy
        await expect(
            db.$qb
                .insertInto('Foo')
                .values((eb: any) => ({ x: eb.cast(eb.val(5), 'integer') }))
                .execute(),
        ).resolves.toBeTruthy();
        await expect(
            db.$qb
                .insertInto('Foo')
                .values((eb: any) => ({ x: eb.cast(eb.val(-5), 'integer') }))
                .execute(),
        ).toBeRejectedByPolicy();
        await expect(db.$unuseAll().foo.findMany()).resolves.toEqual([{ id: 1, x: 5 }]);
    });
});
