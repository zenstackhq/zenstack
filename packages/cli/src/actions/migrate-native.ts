import {
    describeChange,
    renderSql,
    type DiffSource,
    type MigrationEngine,
    type SchemaChange,
} from '@zenstackhq/migration';
import colors from 'colors';
import { CliError } from '../cli-error';
import { logInfo, logSuccess, logWarning } from '../utils/log';
import { prepareEngine } from './migration-support';
import {
    confirmInteractively,
    createInteractiveDataLossConfirmer,
    createInteractiveRenameResolver,
} from './rename-prompt';
import { run as runSeed } from './seed';

type CommonOptions = {
    schema?: string;
    output?: string;
    migrations?: string;
    skipSeed?: boolean;
};

type DevOptions = CommonOptions & {
    name?: string;
    createOnly?: boolean;
};

type ResetOptions = CommonOptions & {
    force?: boolean;
};

type ResolveOptions = CommonOptions & {
    applied?: string;
    rolledBack?: string;
};

type DiffOptions = CommonOptions & {
    from?: string;
    to?: string;
    script?: boolean;
    exitCode?: boolean;
};

const DIFF_SOURCES: DiffSource[] = ['empty', 'schema', 'migrations', 'database'];

type DeployResult = Awaited<ReturnType<MigrationEngine['deploy']>>;

/**
 * CLI action for migration-related commands, backed by the native ZenStack migration engine.
 */
export async function run(command: string, options: CommonOptions) {
    switch (command) {
        case 'dev':
            await runDev(options as DevOptions);
            break;
        case 'baseline':
            await runBaseline(options as DevOptions);
            break;
        case 'reset':
            await runReset(options as ResetOptions);
            break;
        case 'deploy':
            await runDeploy(options);
            break;
        case 'status':
            await runStatus(options);
            break;
        case 'resolve':
            await runResolve(options as ResolveOptions);
            break;
        case 'diff':
            await runDiff(options as DiffOptions);
            break;
    }
}

async function runBaseline(options: DevOptions) {
    const { engine } = await prepareEngine(options);
    const result = await engine.baseline(options.name ?? 'baseline');
    if (result.created) {
        logSuccess(`Baselined: ${result.name}`);
        logInfo(
            'Recorded the current schema state as already applied. Future migrations diff forward from here, ' +
                'so your existing database is left untouched.',
        );
        reportUnsupported(result.changes);
    } else {
        logInfo('Nothing to baseline — the schema has no models.');
    }
}

/**
 * Prints the difference between two schema states — a summary, or with `--script` the SQL a
 * migration would run. With `--exit-code`, exits with 2 when they differ (for CI checks).
 */
async function runDiff(options: DiffOptions) {
    const from = parseDiffSource(options.from ?? 'migrations', '--from');
    const to = parseDiffSource(options.to ?? 'schema', '--to');
    if (to === 'database') {
        throw new CliError('`--to database` is not supported: the database can only be the `--from` side.');
    }
    const { engine, provider } = await prepareEngine(options);
    const { changes, snapshot } = await engine.diff(from, to);

    if (options.script) {
        const statements = await renderSql(changes, snapshot, provider);
        console.log(statements.length > 0 ? statements.join('\n\n') : '-- This is an empty migration.');
    } else if (changes.length === 0) {
        console.log('No difference detected.');
    } else {
        for (const change of changes) {
            console.log(`- ${describeChange(change)}`);
        }
    }
    if (options.exitCode && changes.length > 0) {
        process.exitCode = 2;
    }
}

function parseDiffSource(value: string, flag: string): DiffSource {
    if (!DIFF_SOURCES.includes(value as DiffSource)) {
        throw new CliError(`Invalid ${flag} "${value}": expected one of ${DIFF_SOURCES.join(', ')}.`);
    }
    return value as DiffSource;
}

async function runResolve(options: ResolveOptions) {
    if (!options.applied === !options.rolledBack) {
        throw new CliError(
            '`migrate resolve` requires exactly one of `--applied <migration>` or `--rolled-back <migration>`.',
        );
    }
    const { engine } = await prepareEngine(options);
    if (options.rolledBack) {
        try {
            await engine.resolveRolledBack(options.rolledBack);
        } catch (err) {
            throw new CliError(err instanceof Error ? err.message : String(err));
        }
        logSuccess(`Marked migration as rolled back: ${options.rolledBack}. The next deploy will retry it.`);
        return;
    }
    await engine.resolveApplied(options.applied!);
    logSuccess(`Marked migration as applied: ${options.applied}`);
}

async function runDev(options: DevOptions) {
    // interactively disambiguate renames vs drop+create when a TTY is available
    const resolver = createInteractiveRenameResolver();

    // with --create-only nothing gets applied, so destructive changes need no confirmation —
    // the warnings are printed after generation instead. Otherwise confirm interactively, or
    // refuse in a non-interactive session.
    const interactiveConfirmer = options.createOnly ? undefined : createInteractiveDataLossConfirmer();
    const confirmDataLoss = options.createOnly
        ? undefined
        : (interactiveConfirmer ??
          ((warnings: string[]) => {
              printDataLossWarnings(warnings);
              return false;
          }));

    const { engine } = await prepareEngine({ ...options, resolver, confirmDataLoss });

    // --create-only applies nothing and stays off the database
    if (!options.createOnly) {
        await checkDrift(engine);
    }

    // diff the compiled schema into a new migration
    const result = await engine.generate(options.name ?? 'migration');

    if (result.aborted) {
        if (interactiveConfirmer) {
            throw new CliError('Migration aborted. No migration was created and nothing was applied.');
        }
        throw new CliError(
            'Destructive or failing changes detected and confirmation is unavailable in a non-interactive session. ' +
                'Re-run in an interactive terminal to confirm, or use --create-only to author the migration and review it before applying.',
        );
    }

    if (result.created) {
        logSuccess(`Created migration: ${result.name}`);
        if (options.createOnly && result.warnings.length > 0) {
            printDataLossWarnings(result.warnings);
        }
        reportUnsupported(result.changes);
    } else {
        logInfo('No schema changes detected. Your migrations are up to date.');
    }

    if (options.createOnly) {
        return;
    }

    reportDeploy(await engine.deploy());
    await maybeSeed(options);
}

/**
 * Warns when the database no longer matches what its applied migrations describe (a manual
 * change, a `db push`, an unbaselined database), and offers a reset in an interactive session.
 * Declining — or a non-interactive session — continues with a warning: DDL hand-written into
 * a migration also shows up here, so drift alone doesn't block.
 */
async function checkDrift(engine: MigrationEngine) {
    const drift = await engine.detectDrift();
    if (drift.changes.length === 0) {
        return;
    }
    const against = drift.comparedTo ? `migration "${drift.comparedTo}"` : 'an empty migration history';
    logWarning(`\n⚠️  Drift detected: the database does not match ${against}. To bring it back in line:`);
    for (const change of drift.changes) {
        logWarning(`  - ${describeChange(change)}`);
    }
    const reset = await confirmInteractively('Reset the database to the migration history? All data will be lost.');
    if (reset) {
        reportDeploy(await engine.reset());
    } else {
        logWarning(
            'Continuing without a reset. If the drift is unintended, run "migrate reset", or ' +
                '"migrate baseline" to adopt a database that was never migrated with the native engine.\n',
        );
    }
}

function printDataLossWarnings(warnings: string[]) {
    logWarning('\n⚠️  Destructive or failing changes detected:');
    for (const warning of warnings) {
        logWarning(`  - ${warning}`);
    }
}

async function runDeploy(options: CommonOptions) {
    const { engine } = await prepareEngine(options);
    reportDeploy(await engine.deploy());
}

async function runStatus(options: CommonOptions) {
    const { engine } = await prepareEngine(options);
    const status = await engine.status();
    if (status.length === 0) {
        logInfo('No migrations found.');
        return;
    }
    for (const m of status) {
        const label = m.failed
            ? colors.red('failed')
            : m.applied
              ? m.unverified
                  ? colors.yellow('applied (unverified)')
                  : colors.green('applied')
              : colors.yellow('pending');
        logInfo(`  ${label}  ${m.name}`);
    }
    const failed = status.find((m) => m.failed);
    if (failed) {
        logWarning(
            `\nMigration "${failed.name}" failed and may be partially applied: ${failed.failed!.error}\n` +
                `Bring the database back to a consistent state, then run "migrate resolve --rolled-back ${failed.name}" ` +
                `to retry it, or "migrate resolve --applied ${failed.name}" if you completed it by hand.`,
        );
    }
}

async function runReset(options: ResetOptions) {
    const { engine } = await prepareEngine(options);
    logWarning('Dropping all tables and re-applying migrations. All data will be lost.');
    reportDeploy(await engine.reset());
    await maybeSeed(options);
}

function reportUnsupported(changes: SchemaChange[]) {
    const hasUnsupported = changes.some((c) => c.kind === 'unsupported');
    if (!hasUnsupported) {
        return;
    }
    logWarning('\nSome changes could not be generated automatically and need manual authoring:');
    for (const change of changes) {
        if (change.kind === 'unsupported') {
            logWarning(`  - ${change.description}`);
        }
    }
    logWarning('Edit the generated migration.ts before applying it.\n');
}

function reportDeploy(result: DeployResult) {
    if (result.error) {
        const message = result.error instanceof Error ? result.error.message : String(result.error);
        if (result.failed) {
            throw new CliError(
                `Migration "${result.failed}" failed: ${message}\n` +
                    'Migrations on this database are not transactional, so it may be partially applied. ' +
                    'Further deploys are blocked until you bring the database back to a consistent state and run ' +
                    `"migrate resolve --rolled-back ${result.failed}" (to retry it) or "--applied ${result.failed}" (if you completed it by hand).`,
            );
        }
        throw new CliError(`Migration failed: ${message}`);
    }
    if (result.unverified.length > 0) {
        logWarning(
            '\n⚠️  These migrations were applied by an earlier run that was interrupted before their checksums ' +
                'were recorded. Their current content has been recorded as-is and cannot be verified against ' +
                'what was actually applied:',
        );
        for (const name of result.unverified) {
            logWarning(`  - ${name}`);
        }
    }
    const applied = result.results?.filter((r) => r.status === 'Success') ?? [];
    if (applied.length === 0) {
        logInfo('No pending migrations to apply.');
        return;
    }
    for (const r of applied) {
        logSuccess(`Applied migration: ${r.migrationName}`);
    }
}

async function maybeSeed(options: CommonOptions) {
    if (!options.skipSeed) {
        await runSeed({ noWarnings: true, printStatus: true }, []);
    }
}
