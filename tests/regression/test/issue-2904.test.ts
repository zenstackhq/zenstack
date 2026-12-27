import { createTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2904
describe('Regression for issue 2904', () => {
    const schema = `
model User {
    id   Int   @id @default(autoincrement())
    bots Bot[]
}

model Bot {
    id        Int     @id @default(autoincrement())
    name      String
    useCase   String?
    modelName String?
    owner     User?   @relation(fields: [ownerId], references: [id])
    ownerId   Int?

    @@validate(useCase != null || modelName != null, 'needs a use case or a model')
}
`;

    it('accepts an update that sends none of the fields a rule references', async () => {
        const db = await createTestClient(schema);
        const user = await db.user.create({ data: {} });
        const bot = await db.bot.create({ data: { name: 'a', useCase: 'chat', ownerId: user.id } });

        await expect(db.bot.update({ where: { id: bot.id }, data: { name: 'b' } })).resolves.toMatchObject({
            name: 'b',
            useCase: 'chat',
        });
        await expect(db.bot.updateMany({ where: { id: bot.id }, data: { name: 'c' } })).resolves.toEqual({
            count: 1,
        });
        await expect(
            db.bot.upsert({
                where: { id: bot.id },
                create: { name: 'x', useCase: 'chat' },
                update: { name: 'd' },
            }),
        ).resolves.toMatchObject({ name: 'd' });
        await expect(
            db.user.update({
                where: { id: user.id },
                data: { bots: { update: { where: { id: bot.id }, data: { name: 'e' } } } },
                include: { bots: true },
            }),
        ).resolves.toMatchObject({ bots: [{ name: 'e' }] });
    });

    it('still checks a rule when the update sends a field it references', async () => {
        const db = await createTestClient(schema);
        const bot = await db.bot.create({ data: { name: 'a', useCase: 'chat' } });

        await expect(
            db.bot.update({ where: { id: bot.id }, data: { useCase: null, modelName: null } }),
        ).toBeRejectedByValidation(['needs a use case or a model']);
        await expect(
            db.bot.update({ where: { id: bot.id }, data: { useCase: null, modelName: 'gpt' } }),
        ).resolves.toMatchObject({ useCase: null, modelName: 'gpt' });
    });

    it('still checks every rule on create', async () => {
        const db = await createTestClient(schema);
        await expect(db.bot.create({ data: { name: 'a' } })).toBeRejectedByValidation(['needs a use case or a model']);
    });

    it('checks a rule when a relation field sets a foreign key the rule references', async () => {
        const db = await createTestClient(`
model User {
    id    Int    @id @default(autoincrement())
    posts Post[]
}

model Post {
    id       Int    @id @default(autoincrement())
    title    String
    author   User?  @relation(fields: [authorId], references: [id])
    authorId Int?

    @@validate(authorId != null, 'needs an author')
}
`);
        const user = await db.user.create({ data: {} });
        const post = await db.post.create({ data: { title: 'a', authorId: user.id } });

        await expect(db.post.update({ where: { id: post.id }, data: { title: 'b' } })).resolves.toMatchObject({
            title: 'b',
        });
        await expect(
            db.post.update({ where: { id: post.id }, data: { author: { disconnect: true } } }),
        ).toBeRejectedByValidation(['needs an author']);
    });

    it('accepts a nested update of a relation whose foreign key a rule references', async () => {
        const db = await createTestClient(`
model User {
    id    Int     @id @default(autoincrement())
    name  String?
    posts Post[]
}

model Post {
    id       Int    @id @default(autoincrement())
    title    String
    author   User?  @relation(fields: [authorId], references: [id])
    authorId Int?

    @@validate(authorId != null, 'needs an author')
}
`);
        const user = await db.user.create({ data: {} });
        const post = await db.post.create({ data: { title: 'a', authorId: user.id } });

        await expect(
            db.post.update({
                where: { id: post.id },
                data: { author: { update: { name: 'x' } } },
                include: { author: true },
            }),
        ).resolves.toMatchObject({ authorId: user.id, author: { name: 'x' } });
        await expect(
            db.post.update({
                where: { id: post.id },
                data: { author: { update: { name: 'z' }, disconnect: false } },
                include: { author: true },
            }),
        ).resolves.toMatchObject({ authorId: user.id, author: { name: 'z' } });
        await expect(
            db.post.update({
                where: { id: post.id },
                data: { author: { update: { name: 'y' }, disconnect: true } },
            }),
        ).toBeRejectedByValidation(['needs an author']);
    });

    it('checks a rule that references a field through this', async () => {
        const db = await createTestClient(`
model Item {
    id     Int    @id @default(autoincrement())
    name   String
    amount Int

    @@validate(this.amount > 0, 'amount must be positive')
}
`);
        const item = await db.item.create({ data: { name: 'a', amount: 1 } });

        await expect(db.item.update({ where: { id: item.id }, data: { name: 'b' } })).resolves.toMatchObject({
            name: 'b',
        });
        await expect(db.item.update({ where: { id: item.id }, data: { amount: -1 } })).toBeRejectedByValidation([
            'amount must be positive',
        ]);
    });

    it('reads a field the update leaves out through this the same as a bare field', async () => {
        const db = await createTestClient(`
model Range {
    id  Int @id @default(autoincrement())
    min Int
    max Int

    @@validate(this.min <= this.max, 'min must not exceed max')
}
`);
        const range = await db.range.create({ data: { min: 0, max: 10 } });

        await expect(db.range.update({ where: { id: range.id }, data: { min: 1 } })).resolves.toMatchObject({
            min: 1,
            max: 10,
        });
        await expect(db.range.update({ where: { id: range.id }, data: { min: 5, max: 2 } })).toBeRejectedByValidation([
            'min must not exceed max',
        ]);
    });

    it('treats a field the update leaves out as null in a Boolean rule', async () => {
        const db = await createTestClient(`
model Doc {
    id       Int     @id @default(autoincrement())
    name     String?
    approved Boolean @default(false)

    @@validate(this.approved || this.name != null, 'needs a name unless approved')
}

model Note {
    id       Int     @id @default(autoincrement())
    name     String?
    archived Boolean @default(false)

    @@validate(!this.archived || this.name != null, 'an archived note needs a name')
}
`);
        const doc = await db.doc.create({ data: { name: 'a' } });
        await expect(db.doc.update({ where: { id: doc.id }, data: { name: null } })).toBeRejectedByValidation([
            'needs a name unless approved',
        ]);
        await expect(
            db.doc.update({ where: { id: doc.id }, data: { name: null, approved: true } }),
        ).resolves.toMatchObject({ name: null, approved: true });

        const note = await db.note.create({ data: { name: 'a' } });
        await expect(db.note.update({ where: { id: note.id }, data: { name: null } })).resolves.toMatchObject({
            name: null,
        });
        await expect(
            db.note.update({ where: { id: note.id }, data: { name: null, archived: true } }),
        ).toBeRejectedByValidation(['an archived note needs a name']);
    });

    it('checks a rule that references no field on every update', async () => {
        const db = await createTestClient(`
model Item {
    id   Int    @id @default(autoincrement())
    name String

    @@validate(false, 'items are read-only')
}
`);
        await db.$qb.insertInto('Item').values({ name: 'a' }).execute();
        const item = await db.item.findFirstOrThrow();

        await expect(db.item.update({ where: { id: item.id }, data: { name: 'b' } })).toBeRejectedByValidation([
            'items are read-only',
        ]);
        await expect(db.item.updateMany({ data: { name: 'b' } })).toBeRejectedByValidation(['items are read-only']);
    });

    it('reads a field a create leaves out as its default in a rule', async () => {
        const db = await createTestClient(`
model Doc {
    id       Int     @id @default(autoincrement())
    name     String?
    approved Boolean @default(true)

    @@validate(approved || name != null, 'needs a name unless approved')
}

model Note {
    id       Int     @id @default(autoincrement())
    name     String?
    archived Boolean @default(true)

    @@validate(!archived || name != null, 'an archived note needs a name')
}

model Draft {
    id       Int     @id @default(autoincrement())
    name     String?
    approved Boolean @default(false)

    @@validate(approved || name != null, 'a draft needs a name unless approved')
}
`);
        await expect(db.doc.create({ data: {} })).resolves.toMatchObject({ approved: true, name: null });
        await expect(db.note.create({ data: {} })).toBeRejectedByValidation(['an archived note needs a name']);
        await expect(db.note.create({ data: { archived: false } })).resolves.toMatchObject({ archived: false });
        await expect(db.draft.create({ data: {} })).toBeRejectedByValidation(['a draft needs a name unless approved']);
        await expect(db.draft.createMany({ data: [{}] })).toBeRejectedByValidation([
            'a draft needs a name unless approved',
        ]);
    });
});
