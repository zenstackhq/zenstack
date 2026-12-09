import fs from 'node:fs';
import path from 'node:path';
import { CliError } from '../cli-error';
import { execPrisma } from '../utils/exec-utils';
import { generateTempPrismaSchema, getSchemaFile, requireDataSourceUrl } from './action-utils';
import { run as runNative } from './migrate-native';
import { isNativeEnabled, printNativeBanner } from './migration-support';
import { run as runSeed } from './seed';

type CommonOptions = {
    schema?: string;
    migrations?: string;
    skipSeed?: boolean;
    randomPrismaSchemaName?: boolean;
    /** Use the native ZenStack migration engine instead of Prisma. */
    native?: boolean;
};

type DevOptions = CommonOptions & {
    name?: string;
    createOnly?: boolean;
};

type ResetOptions = CommonOptions & {
    force?: boolean;
};

type DeployOptions = CommonOptions;

type StatusOptions = CommonOptions;

type ResolveOptions = CommonOptions & {
    applied?: string;
    rolledBack?: string;
};

/** Commands only the native engine implements. */
const NATIVE_ONLY_COMMANDS = ['baseline', 'diff'];

/**
 * CLI action for migration-related commands
 */
export async function run(command: string, options: CommonOptions) {
    if (isNativeEnabled(options.native)) {
        // route to the native ZenStack migration engine
        printNativeBanner();
        await runNative(command, options);
        return;
    }

    if (NATIVE_ONLY_COMMANDS.includes(command)) {
        throw new CliError(
            `\`migrate ${command}\` is only available with the native migration engine. Pass --native or set ZENSTACK_NATIVE_MIGRATE=1.`,
        );
    }

    const schemaFile = getSchemaFile(options.schema);

    // validate datasource url exists
    await requireDataSourceUrl(schemaFile);

    const prismaSchemaDir = options.migrations ? path.dirname(options.migrations) : undefined;
    const prismaSchemaFile = await generateTempPrismaSchema(schemaFile, {
        folder: prismaSchemaDir,
        randomName: options.randomPrismaSchemaName,
    });

    try {
        switch (command) {
            case 'dev':
                await runDev(prismaSchemaFile, options as DevOptions);
                break;

            case 'reset':
                await runReset(prismaSchemaFile, options as ResetOptions);
                break;

            case 'deploy':
                await runDeploy(prismaSchemaFile, options as DeployOptions);
                break;

            case 'status':
                await runStatus(prismaSchemaFile, options as StatusOptions);
                break;

            case 'resolve':
                await runResolve(prismaSchemaFile, options as ResolveOptions);
                break;
        }
    } finally {
        if (fs.existsSync(prismaSchemaFile)) {
            fs.unlinkSync(prismaSchemaFile);
        }
    }
}

function runDev(prismaSchemaFile: string, options: DevOptions) {
    try {
        const cmd = [
            'migrate dev',
            ` --schema "${prismaSchemaFile}"`,
            ' --skip-generate',
            ' --skip-seed',
            options.name ? ` --name "${options.name}"` : '',
            options.createOnly ? ' --create-only' : '',
        ].join('');
        execPrisma(cmd);
    } catch (err) {
        handleSubProcessError(err);
    }
}

async function runReset(prismaSchemaFile: string, options: ResetOptions) {
    try {
        const cmd = [
            'migrate reset',
            ` --schema "${prismaSchemaFile}"`,
            ' --skip-generate',
            ' --skip-seed',
            options.force ? ' --force' : '',
        ].join('');
        execPrisma(cmd);
    } catch (err) {
        handleSubProcessError(err);
    }

    if (!options.skipSeed) {
        await runSeed({ noWarnings: true, printStatus: true }, []);
    }
}

function runDeploy(prismaSchemaFile: string, _options: DeployOptions) {
    try {
        const cmd = ['migrate deploy', ` --schema "${prismaSchemaFile}"`].join('');
        execPrisma(cmd);
    } catch (err) {
        handleSubProcessError(err);
    }
}

function runStatus(prismaSchemaFile: string, _options: StatusOptions) {
    try {
        execPrisma(`migrate status --schema "${prismaSchemaFile}"`);
    } catch (err) {
        handleSubProcessError(err);
    }
}

function runResolve(prismaSchemaFile: string, options: ResolveOptions) {
    if (!options.applied && !options.rolledBack) {
        throw new CliError('Either --applied or --rolled-back option must be provided');
    }

    try {
        const cmd = [
            'migrate resolve',
            ` --schema "${prismaSchemaFile}"`,
            options.applied ? ` --applied "${options.applied}"` : '',
            options.rolledBack ? ` --rolled-back "${options.rolledBack}"` : '',
        ].join('');
        execPrisma(cmd);
    } catch (err) {
        handleSubProcessError(err);
    }
}

function handleSubProcessError(err: unknown) {
    if (err instanceof Error && 'status' in err && typeof err.status === 'number') {
        process.exit(err.status);
    } else {
        process.exit(1);
    }
}
