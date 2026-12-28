import { createPolicyTestClient } from '@zenstackhq/testtools';
import { describe, expect, it } from 'vitest';

// https://github.com/zenstackhq/zenstack/issues/2987
describe('Regression for issue 2987', () => {
    const authTypes = `
type Membership {
    orgId Int
}

type Auth {
    id          Int
    memberships Membership[]
    @@auth
}
`;

    const schema = (rule: string, prefix = '') => `
${authTypes}
${prefix}

model User {
    id    Int    @id
    posts Post[]
    @@allow('create', true)
    @@allow('read', ${rule})
}

model Post {
    id     Int  @id
    orgId  Int
    user   User @relation(fields: [userId], references: [id])
    userId Int
    @@allow('all', true)
}
`;

    it('compiles an auth() predicate reading an enclosing relation predicate item to SQL', async () => {
        const db = await createPolicyTestClient(schema('posts?[p, auth().memberships?[orgId == p.orgId]]'));

        await db.$unuseAll().user.create({
            data: { id: 1, posts: { create: [{ id: 1, orgId: 1 }] } },
        });
        await db.$unuseAll().user.create({
            data: { id: 2, posts: { create: [{ id: 2, orgId: 2 }] } },
        });

        const readable = async (memberships: { orgId: number }[]) =>
            (await db.$setAuth({ id: 1, memberships }).user.findMany({ orderBy: { id: 'asc' } })).map((u: any) => u.id);

        await expect(readable([{ orgId: 1 }])).resolves.toEqual([1]);
        await expect(readable([{ orgId: 2 }])).resolves.toEqual([2]);
        await expect(readable([{ orgId: 1 }, { orgId: 2 }])).resolves.toEqual([1, 2]);
        await expect(readable([])).resolves.toEqual([]);
    });

    it('lets a nested collection predicate shadow the enclosing row binding', async () => {
        const db = await createPolicyTestClient(
            schema('posts?[p, auth().memberships?[m, m.orgId == p.orgId && auth().memberships?[p, p.orgId == 1]]]'),
        );

        await db.$unuseAll().user.create({
            data: { id: 1, posts: { create: [{ id: 1, orgId: 1 }] } },
        });
        await db.$unuseAll().user.create({
            data: { id: 2, posts: { create: [{ id: 2, orgId: 2 }] } },
        });

        const readable = async (memberships: { orgId: number }[]) =>
            (await db.$setAuth({ id: 1, memberships }).user.findMany({ orderBy: { id: 'asc' } })).map((u: any) => u.id);

        await expect(readable([{ orgId: 1 }])).resolves.toEqual([1]);
        await expect(readable([{ orgId: 1 }, { orgId: 2 }])).resolves.toEqual([1, 2]);
        await expect(readable([{ orgId: 2 }])).resolves.toEqual([]);
    });

    it.each([
        ['?', [1, 2], []],
        ['!', [2], []],
        ['^', [3], [1, 2, 3]],
    ] as const)('supports the "%s" collection predicate operator over auth() items', async (op, nonEmpty, empty) => {
        const db = await createPolicyTestClient(schema(`posts${op}[p, auth().memberships?[orgId == p.orgId]]`));

        await db.$unuseAll().user.create({
            data: {
                id: 1,
                posts: {
                    create: [
                        { id: 1, orgId: 1 },
                        { id: 2, orgId: 2 },
                    ],
                },
            },
        });
        await db.$unuseAll().user.create({
            data: { id: 2, posts: { create: [{ id: 3, orgId: 1 }] } },
        });
        await db.$unuseAll().user.create({
            data: { id: 3, posts: { create: [{ id: 4, orgId: 3 }] } },
        });

        const readable = async (memberships: { orgId: number }[]) =>
            (await db.$setAuth({ id: 1, memberships }).user.findMany({ orderBy: { id: 'asc' } })).map((u: any) => u.id);

        await expect(readable([{ orgId: 1 }])).resolves.toEqual(nonEmpty);
        await expect(readable([])).resolves.toEqual(empty);
    });

    // `!` (every) and `^` (none) hold over an empty auth list, `?` (some) does not.
    const innerOperatorCases: [string, { orgId: number }[], number[]][] = [
        ['?', [{ orgId: 1 }], [1, 2]],
        ['?', [{ orgId: 1 }, { orgId: 2 }], [1, 2]],
        ['?', [], []],
        ['!', [{ orgId: 1 }], [1, 2]],
        ['!', [{ orgId: 1 }, { orgId: 1 }], [1, 2]],
        ['!', [{ orgId: 1 }, { orgId: 2 }], []],
        ['!', [], [1, 2, 3]],
        ['^', [{ orgId: 1 }], [1, 3]],
        ['^', [{ orgId: 1 }, { orgId: 2 }], [3]],
        ['^', [], [1, 2, 3]],
    ];

    it.each(innerOperatorCases)(
        'supports the "%s" collection predicate operator inside auth()',
        async (op, memberships, expected) => {
            const db = await createPolicyTestClient(schema(`posts?[p, auth().memberships${op}[orgId == p.orgId]]`));

            await db.$unuseAll().user.create({
                data: {
                    id: 1,
                    posts: {
                        create: [
                            { id: 1, orgId: 1 },
                            { id: 2, orgId: 2 },
                        ],
                    },
                },
            });
            await db.$unuseAll().user.create({
                data: { id: 2, posts: { create: [{ id: 3, orgId: 1 }] } },
            });
            await db.$unuseAll().user.create({
                data: { id: 3, posts: { create: [{ id: 4, orgId: 3 }] } },
            });

            await expect(
                db
                    .$setAuth({ id: 1, memberships })
                    .user.findMany({ orderBy: { id: 'asc' } })
                    .then((users: any[]) => users.map((u) => u.id)),
            ).resolves.toEqual(expected);
        },
    );

    it('reads a relation collection rooted at the enclosing row binding', async () => {
        const db = await createPolicyTestClient(`
${authTypes}

model User {
    id    Int    @id
    posts Post[]
    @@allow('create', true)
    @@allow('read', posts?[p, auth().memberships?[m, p.comments?[c, c.orgId == m.orgId]]])
}

model Post {
    id       Int        @id
    orgId    Int
    user     User       @relation(fields: [userId], references: [id])
    userId   Int
    comments Comment[]
    @@allow('all', true)
}

model Comment {
    id     Int  @id
    orgId  Int
    post   Post @relation(fields: [postId], references: [id])
    postId Int
    @@allow('all', true)
}
`);

        await db.$unuseAll().user.create({
            data: { id: 1, posts: { create: [{ id: 1, orgId: 1, comments: { create: [{ id: 1, orgId: 1 }] } }] } },
        });
        await db.$unuseAll().user.create({
            data: { id: 2, posts: { create: [{ id: 2, orgId: 2, comments: { create: [{ id: 2, orgId: 2 }] } }] } },
        });

        await expect(
            db
                .$setAuth({ id: 1, memberships: [{ orgId: 1 }] })
                .user.findMany({ orderBy: { id: 'asc' } })
                .then((users: any[]) => users.map((u) => u.id)),
        ).resolves.toEqual([1]);
    });

    it('reads a field through a relation of the enclosing row binding', async () => {
        const db = await createPolicyTestClient(`
${authTypes}

model User {
    id    Int    @id
    orgId Int
    posts Post[]
    @@allow('create', true)
    @@allow('read', posts?[p, auth().memberships?[orgId == p.user.orgId]])
}

model Post {
    id     Int  @id
    orgId  Int
    user   User @relation(fields: [userId], references: [id])
    userId Int
    @@allow('all', true)
}
`);

        await db.$unuseAll().user.create({
            data: { id: 1, orgId: 1, posts: { create: [{ id: 1, orgId: 2 }] } },
        });
        await db.$unuseAll().user.create({
            data: { id: 2, orgId: 2, posts: { create: [{ id: 2, orgId: 1 }] } },
        });

        const readable = async (memberships: { orgId: number }[]) =>
            (await db.$setAuth({ id: 1, memberships }).user.findMany({ orderBy: { id: 'asc' } })).map((u: any) => u.id);

        await expect(readable([{ orgId: 1 }])).resolves.toEqual([1]);
        await expect(readable([{ orgId: 2 }])).resolves.toEqual([2]);
    });

    it('matches the predicate in a ZModel function body', async () => {
        const seed = async (db: any) => {
            await db.$unuseAll().user.create({
                data: { id: 1, posts: { create: [{ id: 1, orgId: 1 }] } },
            });
            await db.$unuseAll().user.create({
                data: { id: 2, posts: { create: [{ id: 2, orgId: 2 }] } },
            });
        };

        const direct = await createPolicyTestClient(schema('posts?[p, auth().memberships?[orgId == p.orgId]]'));
        const inBody = await createPolicyTestClient(
            schema(
                'posts?[p, inMyOrg(p)]',
                `function inMyOrg(p: Post): Boolean {
    auth().memberships?[m, m.orgId == p.orgId]
}`,
            ),
        );
        await seed(direct);
        await seed(inBody);

        const ids = async (db: any, memberships: any[]) =>
            (await db.$setAuth({ id: 1, memberships }).user.findMany({ orderBy: { id: 'asc' } })).map((u: any) => u.id);

        const cases: [{ orgId: number }[], number[]][] = [
            [[{ orgId: 1 }], [1]],
            [[{ orgId: 2 }], [2]],
            [
                [{ orgId: 1 }, { orgId: 2 }],
                [1, 2],
            ],
            [[], []],
        ];
        for (const [memberships, expected] of cases) {
            await expect(ids(direct, memberships)).resolves.toEqual(expected);
            await expect(ids(inBody, memberships)).resolves.toEqual(expected);
        }
    });
});
