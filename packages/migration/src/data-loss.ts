import { sql, type Kysely } from 'kysely';
import type { SchemaChange } from './diff';
import { providerTraits } from './provider-traits';
import { EMPTY_RENAME_PLAN, type RenamePlan } from './rename';
import type { ColumnSnapshot, Snapshot } from './types';

/** A single data-loss (or destructive) risk detected while diffing. */
export interface DataLossRisk {
    message: string;

    /** Physical table to probe for at-risk data (absent for risks that can't be probed). */
    table?: string;

    /** Column to probe (non-null check); absent means "any row in the table". */
    column?: string;

    /** Probe for NULLs in {@link column} instead of non-null values. */
    nulls?: boolean;
}

/**
 * A hook invoked before writing a migration that contains destructive changes. Receives
 * human-readable warning messages; return `false` to abort the migration.
 */
export type ConfirmDataLossCallback = (warnings: string[]) => boolean | Promise<boolean>;

/**
 * Scans a set of schema changes (plus the snapshots they were diffed from) for changes that
 * can destroy data: dropped tables/columns, columns lost in a SQLite table rebuild, and enum
 * value removals (which fail the migration if rows still use the removed values) — and for
 * changes that can't apply to existing rows: a required column added without a default, or an
 * optional column made required while it holds NULLs.
 */
export function dataLossWarnings(
    from: Snapshot,
    to: Snapshot,
    changes: SchemaChange[],
    plan: RenamePlan = EMPTY_RENAME_PLAN,
): DataLossRisk[] {
    const risks: DataLossRisk[] = [];

    for (const change of changes) {
        switch (change.kind) {
            case 'drop-table':
                risks.push({
                    message: `table "${change.table.name}" will be dropped (all its rows will be lost)`,
                    table: change.table.name,
                });
                break;

            case 'drop-column':
                risks.push({
                    message: `column "${change.table.name}.${change.column.name}" will be dropped (its data will be lost)`,
                    table: change.table.name,
                    column: change.column.name,
                });
                break;

            case 'add-column':
                if (needsValueForExistingRows(change.column)) {
                    risks.push(requiredColumnRisk(to.provider, change.table.name, change.column));
                }
                break;

            case 'alter-column':
                if (change.from.nullable && !change.to.nullable) {
                    risks.push(requiredNullsRisk(change.table.name, change.to.name));
                }
                break;

            case 'rebuild-table': {
                // a SQLite rebuild only copies `copyColumns` — anything else in the old table is lost
                const before = plan.tables.find((m) => m.to === change.table.name)?.from ?? change.table.name;
                const beforeTable = from.tables[before];
                if (!beforeTable) {
                    break;
                }
                const copied = new Set(change.copyColumns.map((c) => c.source));
                for (const column of Object.values(beforeTable.columns)) {
                    if (!copied.has(column.name)) {
                        risks.push({
                            message: `column "${change.table.name}.${column.name}" will be dropped (its data will be lost)`,
                            table: change.table.name,
                            column: column.name,
                        });
                    }
                }
                // columns new to the table get no value from the copy
                const targets = new Map(change.copyColumns.map((c) => [c.target, c.source]));
                for (const column of Object.values(change.table.columns)) {
                    const source = targets.get(column.name);
                    if (source === undefined) {
                        if (needsValueForExistingRows(column)) {
                            risks.push(requiredColumnRisk(to.provider, change.table.name, column));
                        }
                    } else if (beforeTable.columns[source]?.nullable && !column.nullable) {
                        risks.push(requiredNullsRisk(change.table.name, source));
                    }
                }
                break;
            }

            default:
                break;
        }
    }

    // Enum value removals are compared straight from the snapshots: providers lower them to
    // different change kinds (pg: recreate-enum, MySQL: alter-column with from === to), so the
    // change list isn't a reliable signal. SQLite stores enums as plain text (no enforcement,
    // and the diff emits nothing), so it's skipped.
    if (providerTraits(to.provider).enumStrategy !== 'text') {
        const newEnumOf = new Map(plan.enums.map((m) => [m.from, m.to]));
        for (const [name, before] of Object.entries(from.enums)) {
            const after = to.enums[newEnumOf.get(name) ?? name];
            if (!after) {
                continue; // drop-enum: any using column surfaces as its own change
            }
            const removed = before.values.filter((v) => !after.values.includes(v));
            if (removed.length > 0) {
                risks.push({
                    message: `values [${removed.join(', ')}] will be removed from enum "${name}" (the migration will fail if rows still use them)`,
                });
            }
        }
    }

    return risks;
}

/** A required column with nothing to fill existing rows with: no DB-level default or auto-increment. */
function needsValueForExistingRows(column: ColumnSnapshot): boolean {
    if (column.nullable || column.autoIncrement) {
        return false;
    }
    const def = column.default;
    return !def || def.kind === 'call' || def.kind === 'autoincrement';
}

function requiredColumnRisk(provider: Snapshot['provider'], table: string, column: ColumnSnapshot): DataLossRisk {
    const outcome = providerTraits(provider).alterColumnByRedefinition
        ? `MySQL fills existing rows with the type's implicit zero value ('' / 0) or fails for types without one`
        : 'the migration will fail';
    return {
        message:
            `required column "${table}.${column.name}" is added without a default, but the table has rows — ${outcome}. ` +
            'Add a default or make it optional, or use --create-only and backfill it in the migration',
        table,
    };
}

function requiredNullsRisk(table: string, column: string): DataLossRisk {
    return {
        message:
            `column "${table}.${column}" becomes required, but it holds NULLs — the migration will fail. ` +
            'Fill them first, or use --create-only and backfill them in the migration',
        table,
        column,
        nulls: true,
    };
}

/**
 * Data-aware filtering of {@link dataLossWarnings}: probes the live database and drops risks
 * that provably affect no rows (empty table / all-null column). Fail-safe — any probe error
 * (missing table/column, e.g. pending un-applied migrations) keeps the risk. Risks without a
 * `table` (enum value removals) are always kept.
 */
export async function filterDataLossRisks(db: Kysely<any>, risks: DataLossRisk[]): Promise<DataLossRisk[]> {
    const kept: DataLossRisk[] = [];
    for (const risk of risks) {
        if (!risk.table) {
            kept.push(risk);
            continue;
        }
        try {
            let query = db
                .selectFrom(risk.table)
                .select(sql`1`.as('x'))
                .limit(1);
            if (risk.column) {
                query = query.where(db.dynamic.ref(risk.column), risk.nulls ? 'is' : 'is not', null);
            }
            const row = await query.executeTakeFirst();
            if (row !== undefined) {
                kept.push(risk); // at least one row is at risk
            }
        } catch {
            // can't verify (table/column may not exist yet) — keep the warning
            kept.push(risk);
        }
    }
    return kept;
}
