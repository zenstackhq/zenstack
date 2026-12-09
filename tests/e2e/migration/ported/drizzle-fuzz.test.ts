import { expect } from 'vitest';
import { describeCases, type MigrationCase } from '../support/case-runner';

/**
 * Seeded random schema histories, after Drizzle Kit v1's fuzz suite (`drizzle-team/drizzle-orm`
 * branch `beta` @ fc08ea0, `drizzle-kit/tests/postgres/{fuzz.ts,fuzz.test.ts}`, Apache-2.0).
 * Drizzle generates random DDL histories and checks that its deltas rebuild every state; here each
 * history is a sequence of random ZModel states, and the case runner checks the same properties
 * it checks for every case: the database each flow evolves equals a fresh build of the last
 * state, nothing is left to migrate, and the seeded rows survive.
 *
 * The generator stays inside what every provider and flow supports without known gaps: models
 * with an `Int` id, optional scalar fields, `@unique`/`@@index`, and optional relations between
 * models. Field alters (type/nullability/default changes) are left out because `db push` can't
 * detect them yet (TODO.md §1); renames are left out because they need resolver answers.
 *
 * Case n uses seed `FUZZ_SEED + n` (default seed 20261208). `FUZZ_RUNS` sets the number of
 * histories (default 12), `FUZZ_SEED=random` picks a random first seed. A failing case's name
 * carries its seed; there is no automatic shrinking — re-run with `FUZZ_SEED=<seed> FUZZ_RUNS=1`.
 */

const SRC = 'drizzle:postgres/fuzz.test.ts (adapted generator)';

const FIRST_SEED =
    process.env['FUZZ_SEED'] === 'random'
        ? Math.floor(Math.random() * 1e9)
        : Number(process.env['FUZZ_SEED'] ?? 20261208);
const RUNS = Number(process.env['FUZZ_RUNS'] ?? 12);

/** mulberry32: small, deterministic PRNG. */
function prng(seed: number) {
    let a = seed >>> 0;
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        int: (n: number) => Math.floor(next() * n),
        pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
        chance: (p: number) => next() < p,
    };
}

type Random = ReturnType<typeof prng>;

const SCALARS = ['String', 'Int', 'Boolean', 'DateTime', 'Float'] as const;

interface Field {
    name: string;
    type: (typeof SCALARS)[number];
    unique: boolean;
    indexed: boolean;
}

interface Relation {
    /** Name of the FK field on the owning model. */
    field: string;
    target: string;
}

interface Model {
    name: string;
    fields: Field[];
    relations: Relation[];
}

type State = Model[];

function render(state: State): string {
    return state
        .map((m) => {
            const lines = [`    id Int @id`];
            for (const f of m.fields) {
                lines.push(`    ${f.name} ${f.type}?${f.unique ? ' @unique' : ''}`);
            }
            for (const r of m.relations) {
                lines.push(`    ${r.field}Id Int?`);
                lines.push(
                    `    ${r.field} ${r.target}? @relation("${m.name}_${r.field}", fields: [${r.field}Id], references: [id])`,
                );
            }
            // back-relation fields for every relation that targets this model
            for (const owner of state) {
                for (const r of owner.relations) {
                    if (r.target === m.name) {
                        lines.push(
                            `    ${owner.name}_${r.field}_back ${owner.name}[] @relation("${owner.name}_${r.field}")`,
                        );
                    }
                }
            }
            for (const f of m.fields) {
                if (f.indexed) {
                    lines.push(`    @@index([${f.name}])`);
                }
            }
            return `model ${m.name} {\n${lines.join('\n')}\n}`;
        })
        .join('\n');
}

function clone(state: State): State {
    return state.map((m) => ({
        ...m,
        fields: m.fields.map((f) => ({ ...f })),
        relations: m.relations.map((r) => ({ ...r })),
    }));
}

/** Applies one random operation; returns false when the chosen operation doesn't apply. */
function mutate(state: State, rnd: Random, counter: { n: number }): boolean {
    const fresh = (prefix: string) => `${prefix}${counter.n++}`;
    const op = rnd.pick([
        'addModel',
        'dropModel',
        'addField',
        'dropField',
        'toggleUnique',
        'toggleIndex',
        'addRelation',
        'dropRelation',
    ] as const);
    const model = state.length > 0 ? rnd.pick(state) : undefined;
    switch (op) {
        case 'addModel':
            state.push({ name: fresh('M'), fields: [], relations: [] });
            return true;
        case 'dropModel': {
            if (!model || state.length <= 1) {
                return false;
            }
            const idx = state.indexOf(model);
            state.splice(idx, 1);
            for (const m of state) {
                m.relations = m.relations.filter((r) => r.target !== model.name);
            }
            return true;
        }
        case 'addField':
            if (!model) {
                return false;
            }
            model.fields.push({
                name: fresh('f'),
                type: rnd.pick(SCALARS),
                unique: rnd.chance(0.2),
                indexed: rnd.chance(0.2),
            });
            return true;
        case 'dropField': {
            if (!model || model.fields.length === 0) {
                return false;
            }
            model.fields.splice(rnd.int(model.fields.length), 1);
            return true;
        }
        case 'toggleUnique': {
            const f = model && model.fields.length > 0 ? rnd.pick(model.fields) : undefined;
            if (!f) {
                return false;
            }
            f.unique = !f.unique;
            return true;
        }
        case 'toggleIndex': {
            const f = model && model.fields.length > 0 ? rnd.pick(model.fields) : undefined;
            if (!f) {
                return false;
            }
            f.indexed = !f.indexed;
            return true;
        }
        case 'addRelation': {
            if (!model) {
                return false;
            }
            model.relations.push({ field: fresh('r'), target: rnd.pick(state).name });
            return true;
        }
        case 'dropRelation': {
            if (!model || model.relations.length === 0) {
                return false;
            }
            model.relations.splice(rnd.int(model.relations.length), 1);
            return true;
        }
    }
}

function history(seed: number): string[] {
    const rnd = prng(seed);
    const counter = { n: 0 };
    let state: State = [{ name: 'M0', fields: [], relations: [] }];
    counter.n = 1;
    // a starting state with some content
    for (let i = 0; i < 4 + rnd.int(5); i++) {
        mutate(state, rnd, counter);
    }
    const steps = [render(state)];
    const length = 2 + rnd.int(3);
    while (steps.length < length + 1) {
        state = clone(state);
        let applied = 0;
        for (let i = 0; i < 1 + rnd.int(4); i++) {
            applied += mutate(state, rnd, counter) ? 1 : 0;
        }
        const body = render(state);
        if (applied > 0 && body !== steps[steps.length - 1]) {
            steps.push(body);
        }
    }
    return steps;
}

const CASES: MigrationCase[] = Array.from({ length: RUNS }, (_, n) => {
    const seed = FIRST_SEED + n;
    return {
        name: `random history (seed ${seed})`,
        source: SRC,
        steps: history(seed),
    };
});

describeCases('ported: random schema histories', CASES);

// the generator itself must be deterministic, or a failing seed can't be replayed
describeCases('ported: random schema histories (determinism)', [
    {
        name: 'the same seed yields the same history',
        source: SRC,
        steps: [`model M0 {\n    id Int @id\n}`],
        flows: ['dev'],
        assert: () => expect(history(FIRST_SEED)).toEqual(history(FIRST_SEED)),
    },
]);
