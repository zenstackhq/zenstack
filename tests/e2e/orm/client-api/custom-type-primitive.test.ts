import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbNull, JsonNull, type ClientContract } from '@zenstackhq/orm';
import { schema } from '../schemas/custom-type-primitive/schema';
import { createTestClient } from '@zenstackhq/testtools';

describe('Custom type primitive tests', () => {
    let client: ClientContract<typeof schema>;

    beforeEach(async () => {
        client = await createTestClient(schema, {
            provider: 'postgresql',
        });
    });

    afterEach(async () => {
        await client?.$disconnect();
    });

    it('works with scalars', async () => {
        await expect(
            client.user.create({
                data: {
                    name: 'test',
                },
            }),
        ).resolves.toMatchObject({
            name: 'test',
        });

        await expect(
            client.user.create({
                data: {
                    name: 't',
                },
            }),
        ).rejects.toThrow(/Too small/);

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    age: 17,
                },
            }),
        ).rejects.toThrow(/Too small/);
    });

    it('works with arrays', async () => {
        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    contacts: ['+15555555555'],
                },
            }),
        ).resolves.toMatchObject({
            name: 'test',
            contacts: ['+15555555555'],
        });

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    contacts: ['15555555555'],
                },
            }),
        ).rejects.toThrow(/Invalid E.164/);

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    posts: {
                        create: {
                            tags: ['abc', '123'],
                        },
                    },
                },

                include: {
                    posts: true,
                },
            }),
        ).resolves.toMatchObject({
            name: 'test',
            posts: [
                {
                    tags: ['abc', '123'],
                },
            ],
        });

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    posts: {
                        create: {
                            tags: [''],
                        },
                    },
                },
            }),
        ).rejects.toThrow(/Too small/);

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    posts: {
                        create: {
                            tags: ['', ''],
                        },
                    },
                },
            }),
        ).rejects.toThrow(/Too small/);

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    posts: {
                        create: {
                            tags: ['a'],
                        },
                    },
                },
            }),
        ).rejects.toThrow(/Too small/);

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    posts: {
                        create: {
                            tags: [],
                        },
                    },
                },
            }),
        ).rejects.toThrow(/Too small/);

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    posts: {
                        create: {
                            tags: ['abc', '123', 'xyz', 'def'],
                        },
                    },
                },
            }),
        ).rejects.toThrow(/Too big/);

        await expect(
            client.user.create({
                data: {
                    name: 'test',
                    posts: {
                        create: {
                            tags: ['abcdefghijklm'],
                        },
                    },
                },
            }),
        ).rejects.toThrow(/Too big/);
    });

    it('converts array items to the base type', async () => {
        const user = await client.user.create({
            data: { name: 'test', scores: [1n, 12345678901234n] },
        });
        expect(user.scores).toEqual([1n, 12345678901234n]);

        const found = await client.user.findUniqueOrThrow({ where: { id: user.id } });
        expect(found.scores).toEqual([1n, 12345678901234n]);

        const post = await client.post.create({
            data: { tags: ['abc', '123'], author: { connect: { id: user.id } } },
            include: { author: true },
        });
        expect(post.author.scores).toEqual([1n, 12345678901234n]);
    });

    it('does not reject with compound indexes', async () => {
        await expect(
            client.user.create({
                data: {
                    id: 'user',
                    name: 'test',
                    posts: {
                        create: {
                            comments: {
                                create: {
                                    id: 'comment',
                                    content: 'test',
                                    authorId: 'user',
                                    likes: {
                                        create: {
                                            userId: 'user',
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            }),
        ).resolves.not.toThrow();
    });

    it('rejects Json null sentinels for optional primitive type defs', async () => {
        // @ts-expect-error Type 'DbNullClass' is not assignable to type 'number'.
        await expect(client.user.create({ data: { name: 'test', age: DbNull } })).toBeRejectedByValidation();
        // @ts-expect-error Type 'JsonNullClass' is not assignable to type 'number'.
        await expect(client.user.create({ data: { name: 'test', age: JsonNull } })).toBeRejectedByValidation();

        const user = await client.user.create({ data: { name: 'test' } });

        await expect(
            // @ts-expect-error Type 'DbNullClass' is not assignable to type 'number'.
            client.user.update({ where: { id: user.id }, data: { age: DbNull } }),
        ).toBeRejectedByValidation();

        await expect(
            // @ts-expect-error Type 'JsonNullClass' is not assignable to type 'number'.
            client.user.update({ where: { id: user.id }, data: { age: JsonNull } }),
        ).toBeRejectedByValidation();

        await expect(client.user.update({ where: { id: user.id }, data: { age: null } })).resolves.toMatchObject({
            age: null,
        });
    });

    it('does not apply type def validation to array filter values', async () => {
        // filter values aren't written, so `PostTag`'s `@length(1, 12)` shouldn't reject them
        await expect(client.post.findMany({ where: { tags: { has: '' } } })).resolves.toEqual([]);
        await expect(client.post.findMany({ where: { tags: { hasSome: ['abcdefghijklm'] } } })).resolves.toEqual([]);
        await expect(client.post.findMany({ where: { tags: { equals: [''] } } })).resolves.toEqual([]);
    });
});
