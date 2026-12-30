import { createTestClient, getTestDbProvider, loadSchemaWithError } from '@zenstackhq/testtools';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';

describe('Custom validation tests', () => {
    it('works with custom validation', async () => {
        const db = await createTestClient(
            `
        model Foo {
            id Int @id @default(autoincrement())
            str1 String?
            str2 String?
            str3 String?
            str4 String?
            str5 String?
            str6 String?
            str7 String?
            str8 String?
            str9 String?
            int1 Int?
            list1 Int[]
            list2 Int[]
            list3 Int[]

            @@validate(
                (str1 == null || (length(str1) >= 8 && length(str1) <= 10))
                && (int1 == null || (int1 > 1 && int1 < 4)),
                'invalid fields')

            @@validate(str1 == null || (startsWith(str1, 'a') && endsWith(str1, 'm') && contains(str1, 'b')), 'invalid fields')

            @@validate(str2 == null || regex(str2, '^x.*z$'), 'invalid str2')

            @@validate(str3 == null || isEmail(str3), 'invalid str3')

            @@validate(str4 == null || isUrl(str4), 'invalid str4')

            @@validate(str5 == null || isDateTime(str5), 'invalid str5')

            @@validate(str6 == null || isPhone(str6), 'invalid str6')

            @@validate(str7 == null || isDate(str7), 'invalid str7')

            @@validate(str8 == null || isTime(str8), 'invalid str8')

            @@validate(str9 == null || isUuid(str9), 'invalid str9')

            @@validate(list1 == null || (has(list1, 1) && hasSome(list1, [2, 3]) && hasEvery(list1, [4, 5])), 'invalid list1')

            @@validate(list2 == null || isEmpty(list2), 'invalid list2', ['x', 'y'])

            @@validate(list3 == null || length(list3) <2 , 'invalid list3')
        }
        `,
            { provider: 'postgresql' },
        );

        await db.foo.create({ data: { id: 100 } });

        for (const action of ['create', 'update']) {
            const _t =
                action === 'create'
                    ? (data: any) => db.foo.create({ data })
                    : (data: any) => db.foo.update({ where: { id: 100 }, data });
            // violates length
            await expect(_t({ str1: 'abd@efg.com' })).toBeRejectedByValidation(['invalid fields']);
            await expect(_t({ str1: 'a@b.c' })).toBeRejectedByValidation(['invalid fields']);

            // violates int1 > 1
            await expect(_t({ int1: 1 })).toBeRejectedByValidation(['invalid fields']);

            // violates startsWith
            await expect(_t({ str1: 'b@cd.com' })).toBeRejectedByValidation(['invalid fields']);

            // violates endsWith
            await expect(_t({ str1: 'a@b.gov' })).toBeRejectedByValidation(['invalid fields']);

            // violates contains
            await expect(_t({ str1: 'a@cd.com' })).toBeRejectedByValidation(['invalid fields']);

            // violates regex
            await expect(_t({ str2: 'xab' })).toBeRejectedByValidation(['invalid str2']);

            // violates email
            await expect(_t({ str3: 'not-an-email' })).toBeRejectedByValidation(['invalid str3']);

            // violates url
            await expect(_t({ str4: 'not-an-url' })).toBeRejectedByValidation(['invalid str4']);

            // violates datetime
            await expect(_t({ str5: 'not-an-datetime' })).toBeRejectedByValidation(['invalid str5']);

            // violates phone
            await expect(_t({ str6: 'not-a-phone' })).toBeRejectedByValidation(['invalid str6']);

            // violates date
            await expect(_t({ str7: 'not-a-date' })).toBeRejectedByValidation(['invalid str7']);

            // violates time
            await expect(_t({ str8: 'not-a-time' })).toBeRejectedByValidation(['invalid str8']);

            // violates uuid
            await expect(_t({ str9: 'not-a-uuid' })).toBeRejectedByValidation(['invalid str9']);

            // violates has
            await expect(_t({ list1: [2, 3, 4, 5] })).toBeRejectedByValidation(['invalid list1']);

            // violates hasSome
            await expect(_t({ list1: [1, 4, 5] })).toBeRejectedByValidation(['invalid list1']);

            // violates hasEvery
            await expect(_t({ list1: [1, 2, 3, 4] })).toBeRejectedByValidation(['invalid list1']);

            // violates isEmpty
            let thrown = false;
            try {
                await _t({ list2: [1] });
            } catch (err) {
                thrown = true;
                expect((err as any).cause.issues[0].path).toEqual(['data', 'x', 'y']);
            }
            expect(thrown).toBe(true);

            // validates list length
            await expect(_t({ list3: [1, 2] })).toBeRejectedByValidation(['invalid list3']);

            // satisfies all
            await expect(
                _t({
                    str1: 'ab12345m',
                    str2: 'x...z',
                    str3: 'ab@c.com',
                    str4: 'http://a.b.c',
                    str5: new Date().toISOString(),
                    str6: '+15555555555',
                    str7: '2000-01-01',
                    str8: '03:15:00',
                    str9: '20ef31c8-a2c6-4dca-b87b-838e364ab4b3',
                    int1: 2,
                    list1: [1, 2, 4, 5],
                    list2: [],
                    list3: [1],
                }),
            ).toResolveTruthy();
        }
    });

    it('disabling validation makes validation attributes ineffective', async () => {
        const db = await createTestClient(
            `
            model User {
                id Int @id @default(autoincrement())
                email String @unique @email
                @@validate(length(email) >= 8)
                @@allow('all', true)
            }
            `,
        );

        await expect(
            db.user.create({
                data: {
                    email: 'xyz',
                },
            }),
        ).toBeRejectedByValidation();
        await expect(
            db.user.create({
                data: {
                    email: 'a@b.com',
                },
            }),
        ).toBeRejectedByValidation();

        const dbNoValidation = db.$setOptions({ ...db.$options, validateInput: false });

        await expect(
            dbNoValidation.user.create({
                data: {
                    id: 1,
                    email: 'xyz',
                },
            }),
        ).toResolveTruthy();

        await expect(
            dbNoValidation.user.update({
                where: { id: 1 },
                data: {
                    email: 'a@b.com',
                },
            }),
        ).toResolveTruthy();

        // original client not affected
        await expect(
            db.user.create({
                data: {
                    email: 'xyz',
                },
            }),
        ).toBeRejectedByValidation();
        await expect(
            db.user.create({
                data: {
                    email: 'a@b.com',
                },
            }),
        ).toBeRejectedByValidation();
    });

    it('disabling validation skips structural validation for all CRUD operations', async () => {
        const db = await createTestClient(
            `
            model User {
                id Int @id @default(autoincrement())
                email String
                name String
            }
            `,
        );

        const dbNoValidation = db.$setOptions({ ...db.$options, validateInput: false });

        // Helper: assert that a promise rejects but NOT with a Zod-based validation error
        // (the cause of a Zod validation error is a ZodError)
        const expectNonValidationError = async (promise: Promise<unknown>) => {
            try {
                await promise;
            } catch (err: any) {
                if (err.reason === 'invalid-input') {
                    expect(err.cause?.constructor?.name).not.toBe('ZodError');
                }
                return;
            }
            // resolving is also acceptable — it means validation was skipped and the ORM handled it
        };

        // create - missing required "data" is normally rejected by Zod validation
        await expect(db.user.create({} as any)).toBeRejectedByValidation();
        // with validation disabled, it skips Zod validation
        await expectNonValidationError(dbNoValidation.user.create({} as any));

        // update - missing required "where" is normally rejected by Zod validation
        await expect(db.user.update({ data: { email: 'new@b.com' } } as any)).toBeRejectedByValidation();
        await expectNonValidationError(dbNoValidation.user.update({ data: { email: 'new@b.com' } } as any));

        // delete - missing required "where" is normally rejected by Zod validation
        await expect(db.user.delete({} as any)).toBeRejectedByValidation();
        await expectNonValidationError(dbNoValidation.user.delete({} as any));

        // upsert - missing required fields is normally rejected by Zod validation
        await expect(db.user.upsert({} as any)).toBeRejectedByValidation();
        await expectNonValidationError(dbNoValidation.user.upsert({} as any));
    });

    it('$setInputValidation toggles validation', async () => {
        const db = await createTestClient(
            `
            model Item {
                id Int @id @default(autoincrement())
                url String @url
            }
            `,
        );

        // validation enabled by default
        await expect(db.item.create({ data: { url: 'not-a-url' } })).toBeRejectedByValidation();

        // disable via $setInputValidation
        const dbDisabled = db.$setInputValidation(false);
        await expect(dbDisabled.item.create({ data: { url: 'not-a-url' } })).toResolveTruthy();

        // re-enable via $setInputValidation
        const dbReEnabled = dbDisabled.$setInputValidation(true);
        await expect(dbReEnabled.item.create({ data: { url: 'still-not-a-url' } })).toBeRejectedByValidation();

        // valid data should work with re-enabled validation
        await expect(dbReEnabled.item.create({ data: { url: 'https://example.com' } })).toResolveTruthy();
    });

    it('disabling validation at client creation time', async () => {
        const db = await createTestClient(
            `
            model Post {
                id Int @id @default(autoincrement())
                title String @length(min: 5)
            }
            `,
            { validateInput: false },
        );

        // should skip validation since validateInput is false from the start
        await expect(db.post.create({ data: { id: 1, title: 'ab' } })).toResolveTruthy();

        // re-enable validation
        const dbValidated = db.$setInputValidation(true);
        await expect(dbValidated.post.create({ data: { title: 'ab' } })).toBeRejectedByValidation();
    });

    it('checks arg type for validation functions', async () => {
        // length() on relation field
        await loadSchemaWithError(
            `
        model Foo {
            id Int @id @default(autoincrement())
            bars Bar[]
            @@validate(length(bars) > 0)
        }

        model Bar {
            id Int @id @default(autoincrement())
            foo Foo @relation(fields: [fooId], references: [id])
            fooId Int
        }
        `,
            'argument must be a string or list field',
        );

        // length() on non-string/list field
        await loadSchemaWithError(
            `
        model Foo {
            id Int @id @default(autoincrement())
            x Int
            @@validate(length(x) > 0)
        }
        `,
            'argument must be a string or list field',
        );

        // invalid regex pattern
        await loadSchemaWithError(
            `
        model Foo {
            id Int @id @default(autoincrement())
            x String
            @@validate(regex(x, '[abc'))
        }
        `,
            'invalid regular expression',
        );

        // using field as regex pattern
        await loadSchemaWithError(
            `
        model Foo {
            id Int @id @default(autoincrement())
            x String
            y String
            @@validate(regex(x, y))
        }
        `,
            'second argument must be a string literal',
        );
    });

    it('reads a field a create leaves out as its default', async () => {
        const db = await createTestClient(`
model Doc {
    id       Int     @id @default(autoincrement())
    name     String?
    approved Boolean @default(true)

    @@validate(this.approved || this.name != null, 'needs a name unless approved')
}

model Draft {
    id       Int     @id @default(autoincrement())
    name     String?
    approved Boolean @default(false)

    @@validate(approved || name != null, 'a draft needs a name unless approved')
}

model Note {
    id       Int     @id @default(autoincrement())
    name     String?
    archived Boolean @default(true)

    @@validate(!archived || name != null, 'an archived note needs a name')
}

model Counter {
    id    Int @id @default(autoincrement())
    count Int @default(0)

    @@validate(count > 0, 'count must be positive')
}
`);
        await expect(db.doc.create({ data: {} })).resolves.toMatchObject({ approved: true, name: null });

        await expect(db.draft.create({ data: {} })).toBeRejectedByValidation(['a draft needs a name unless approved']);
        await expect(db.draft.createMany({ data: [{}] })).toBeRejectedByValidation([
            'a draft needs a name unless approved',
        ]);
        await expect(db.draft.create({ data: { approved: true } })).resolves.toMatchObject({ approved: true });

        await expect(db.note.create({ data: {} })).toBeRejectedByValidation(['an archived note needs a name']);
        await expect(db.note.create({ data: { archived: false } })).resolves.toMatchObject({ archived: false });

        await expect(db.counter.create({ data: {} })).toBeRejectedByValidation(['count must be positive']);
        await expect(db.counter.create({ data: { count: 1 } })).resolves.toMatchObject({ count: 1 });
    });

    it('reads a generated default a create leaves out as missing', async () => {
        const db = await createTestClient(`
model Event {
    id        Int      @id @default(autoincrement())
    name      String?
    createdAt DateTime @default(now())

    @@validate(createdAt == null || name != null, 'needs a name')
}
`);
        await expect(db.event.create({ data: {} })).resolves.toMatchObject({ name: null });
    });

    it('does not read a foreign key default when a relation sets the key', async () => {
        const db = await createTestClient(`
model Parent {
    id       Int     @id
    children Child[]
}

model Child {
    id       Int     @id @default(autoincrement())
    parent   Parent? @relation(fields: [parentId], references: [id])
    parentId Int?    @default(0)

    @@validate(parentId > 0, 'needs a parent')
}
`);
        await expect(db.child.create({ data: {} })).toBeRejectedByValidation(['needs a parent']);

        await db.parent.create({ data: { id: 1 } });
        await expect(db.child.create({ data: { parent: { connect: { id: 1 } } } })).resolves.toMatchObject({
            parentId: 1,
        });
        await expect(db.child.create({ data: { parent: { create: { id: 2 } } } })).resolves.toMatchObject({
            parentId: 2,
        });
        await expect(
            db.parent.update({ where: { id: 1 }, data: { children: { create: {} } }, include: { children: true } }),
        ).resolves.toMatchObject({ children: [{ parentId: 1 }, { parentId: 1 }] });
    });

    it('reads a Json default as the value the create stores', async () => {
        const db = await createTestClient(`
model Flag {
    id Int  @id @default(autoincrement())
    a  Json @default("false")
    b  Json

    @@validate(a == null || a == b, 'a must equal b')
}
`);
        await expect(db.flag.create({ data: { b: false } })).resolves.toMatchObject({ a: false, b: false });
        await expect(db.flag.create({ data: { b: true } })).toBeRejectedByValidation(['a must equal b']);
    });

    it('reads a DateTime default as the value the create stores', async () => {
        const db = await createTestClient(`
model Period {
    id    Int      @id @default(autoincrement())
    start DateTime @default("2024-01-01T00:00:00.000Z")
    end   DateTime

    @@validate(start < end, 'start must be before end')
}
`);
        await expect(db.period.create({ data: { end: new Date('2025-01-01T00:00:00.000Z') } })).resolves.toMatchObject({
            start: new Date('2024-01-01T00:00:00.000Z'),
        });
        await expect(
            db.period.create({ data: { end: new Date('2023-01-01T00:00:00.000Z') } }),
        ).toBeRejectedByValidation(['start must be before end']);
    });

    it('compares a DateTime default with an equal date by timestamp', async () => {
        const db = await createTestClient(`
model Slot {
    id Int      @id @default(autoincrement())
    a  DateTime @default("2024-01-01T00:00:00.000Z")
    b  DateTime

    @@validate(a == b, 'a must equal b')
}
`);
        await expect(db.slot.create({ data: { b: new Date('2024-01-01T00:00:00.000Z') } })).resolves.toMatchObject({
            b: new Date('2024-01-01T00:00:00.000Z'),
        });
        await expect(db.slot.create({ data: { b: new Date('2025-01-01T00:00:00.000Z') } })).toBeRejectedByValidation([
            'a must equal b',
        ]);
    });

    // MySQL schema push does not map the default of a primitive type's field to its base type
    it.skipIf(getTestDbProvider() === 'mysql')(
        'reads a default of a primitive type as the value of its base type',
        async () => {
            const db = await createTestClient(`
type MyDate with DateTime {
    this DateTime
}

model Period {
    id    Int    @id @default(autoincrement())
    start MyDate @default("2024-01-01T00:00:00.000Z")
    end   DateTime

    @@validate(start < end, 'start must be before end')
}
`);
            await expect(
                db.period.create({ data: { end: new Date('2025-01-01T00:00:00.000Z') } }),
            ).resolves.toMatchObject({ start: new Date('2024-01-01T00:00:00.000Z') });
            await expect(
                db.period.create({ data: { end: new Date('2023-01-01T00:00:00.000Z') } }),
            ).toBeRejectedByValidation(['start must be before end']);
        },
    );

    // MySQL does not allow a default on a JSON column, and see above
    it.skipIf(getTestDbProvider() === 'mysql')('reads a default of a Json-based type as parsed JSON', async () => {
        const db = await createTestClient(`
type MyJson with Json {
    this Json
}

model Flag {
    id Int    @id @default(autoincrement())
    a  MyJson @default("false")
    b  Json

    @@validate(a == b, 'a must equal b')
}
`);
        await expect(db.flag.create({ data: { b: false } })).resolves.toMatchObject({ a: false, b: false });
        await expect(db.flag.create({ data: { b: true } })).toBeRejectedByValidation(['a must equal b']);
    });

    it('does not read the default of an @updatedAt field', async () => {
        const db = await createTestClient(`
model Record {
    id    Int      @id @default(autoincrement())
    stamp DateTime @default("2000-01-01T00:00:00.000Z") @updatedAt
    end   DateTime

    @@validate(!(end < stamp), 'stamp must not be after end')
}
`);
        // the create stores the current time in stamp, which is after end
        await expect(
            db.record.create({ data: { end: new Date('2005-01-01T00:00:00.000Z') } }),
        ).toBeRejectedByValidation(['stamp must not be after end']);
    });

    // list types are only supported on PostgreSQL
    it.skipIf(getTestDbProvider() !== 'postgresql')('compares DateTime list items by timestamp', async () => {
        const db = await createTestClient(`
model Calendar {
    id     Int        @id @default(autoincrement())
    dates  DateTime[]
    target DateTime

    @@validate(has(dates, target), 'dates must include target')
}
`);
        await expect(
            db.calendar.create({
                data: { dates: [new Date('2024-01-01T00:00:00.000Z')], target: new Date('2024-01-01T00:00:00.000Z') },
            }),
        ).resolves.toMatchObject({ target: new Date('2024-01-01T00:00:00.000Z') });
        await expect(
            db.calendar.create({
                data: { dates: [new Date('2024-01-01T00:00:00.000Z')], target: new Date('2025-01-01T00:00:00.000Z') },
            }),
        ).toBeRejectedByValidation(['dates must include target']);
    });

    it.skipIf(getTestDbProvider() !== 'postgresql')('does not read the default of a time-only field', async () => {
        const db = await createTestClient(`
model Shift {
    id    Int      @id @default(autoincrement())
    start DateTime @db.Time @default("1970-01-01T09:00:00.000Z")
    end   DateTime @db.Time

    @@validate(!(end < start), 'end must not be before start')
}
`);
        // end is stored as 08:00, which is before the stored 09:00 start
        await expect(db.shift.create({ data: { end: new Date('2025-01-01T08:00:00.000Z') } })).toBeRejectedByValidation(
            ['end must not be before start'],
        );
    });

    // list types are only supported on PostgreSQL
    it.skipIf(getTestDbProvider() !== 'postgresql')('compares BigInt list items by numeric value', async () => {
        const db = await createTestClient(
            `
model Bag {
    id     Int      @id @default(autoincrement())
    values BigInt[] @default([1])
    target BigInt

    @@validate(has(values, target), 'values must include target')
}
`,
            // $pushSchema cannot create a BigInt list column with a default
            { usePrismaPush: true },
        );
        await expect(db.bag.create({ data: { target: 1n } })).resolves.toMatchObject({ values: [1n] });
        await expect(db.bag.create({ data: { target: 2n } })).toBeRejectedByValidation(['values must include target']);
    });

    // list types are only supported on PostgreSQL
    it.skipIf(getTestDbProvider() !== 'postgresql')('does not equate a date with a number', async () => {
        const db = await createTestClient(`
model Log {
    id    Int        @id @default(autoincrement())
    dates DateTime[]

    @@validate(!has(dates, 0), 'dates must not include 0')
}
`);
        await expect(db.log.create({ data: { dates: [new Date(0)] } })).resolves.toMatchObject({
            dates: [new Date(0)],
        });
    });

    // list types are only supported on PostgreSQL
    it.skipIf(getTestDbProvider() !== 'postgresql')('compares Decimal list items by value', async () => {
        const db = await createTestClient(
            `
model Bag {
    id     Int       @id @default(autoincrement())
    values Decimal[] @default([1])
    target Decimal

    @@validate(has(values, target), 'values must include target')
}
`,
            // $pushSchema cannot create a Decimal list column with a default
            { usePrismaPush: true },
        );
        await expect(db.bag.create({ data: { target: new Decimal(1) } })).resolves.toMatchObject({
            target: new Decimal(1),
        });
        await expect(db.bag.create({ data: { target: new Decimal('1.5') } })).toBeRejectedByValidation([
            'values must include target',
        ]);
    });
});
