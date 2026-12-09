import type { DataSourceProviderType } from '@zenstackhq/schema';
import {
    DummyDriver,
    Kysely,
    MysqlAdapter,
    MysqlIntrospector,
    MysqlQueryCompiler,
    PostgresAdapter,
    PostgresIntrospector,
    PostgresQueryCompiler,
    SqliteAdapter,
    SqliteIntrospector,
    SqliteQueryCompiler,
    type CompiledQuery,
    type DatabaseConnection,
    type Dialect,
    type QueryResult,
} from 'kysely';
import { evaluateMigrateBody } from './applier';
import { generateMigrateBody } from './codegen';
import type { SchemaChange } from './diff';
import type { Snapshot } from './types';

/**
 * Renders schema changes as the SQL statements their generated migration would execute, by
 * evaluating the same `migrate` body `migration.ts` gets against a driver that records the
 * compiled queries instead of running them. Parameters are inlined as literals.
 */
export async function renderSql(
    changes: SchemaChange[],
    snapshot: Snapshot,
    provider: DataSourceProviderType,
): Promise<string[]> {
    const statements: string[] = [];
    const db = new Kysely<any>({
        dialect: recordingDialect(provider, (query) => statements.push(`${inlineParameters(query, provider)};`)),
    });
    try {
        await evaluateMigrateBody(db, generateMigrateBody(changes, provider, snapshot));
    } finally {
        await db.destroy();
    }
    return statements;
}

function recordingDialect(provider: DataSourceProviderType, record: (query: CompiledQuery) => void): Dialect {
    class RecordingDriver extends DummyDriver {
        override async acquireConnection(): Promise<DatabaseConnection> {
            return {
                executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
                    record(query);
                    return { rows: [] };
                },
                // eslint-disable-next-line require-yield
                streamQuery: async function* () {
                    throw new Error('streaming is not supported while rendering SQL');
                },
            };
        }
    }
    const parts = {
        postgresql: [PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler],
        mysql: [MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler],
        sqlite: [SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler],
    } as const;
    const [Adapter, Introspector, Compiler] = parts[provider];
    return {
        createAdapter: () => new Adapter(),
        createDriver: () => new RecordingDriver(),
        createIntrospector: (db) => new Introspector(db),
        createQueryCompiler: () => new Compiler(),
    };
}

/** Replaces `$n` (PostgreSQL) / `?` placeholders with SQL literals. */
function inlineParameters(query: CompiledQuery, provider: DataSourceProviderType): string {
    const literal = (value: unknown): string => {
        if (value === null || value === undefined) {
            return 'NULL';
        }
        if (typeof value === 'number' || typeof value === 'bigint') {
            return String(value);
        }
        if (typeof value === 'boolean') {
            return provider === 'postgresql' ? String(value) : value ? '1' : '0';
        }
        return `'${String(value).replace(/'/g, "''")}'`;
    };
    const params = query.parameters;
    if (params.length === 0) {
        return query.sql;
    }
    if (provider === 'postgresql') {
        return query.sql.replace(/\$(\d+)/g, (_, i: string) => literal(params[Number(i) - 1]));
    }
    let i = 0;
    return query.sql.replace(/\?/g, () => literal(params[i++]));
}
