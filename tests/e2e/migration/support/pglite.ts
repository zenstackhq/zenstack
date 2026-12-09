import net from 'node:net';

/**
 * Which PostgreSQL the migration suite runs against, selected by `TEST_PG_DRIVER`:
 *
 * - `server` (default) — a real PostgreSQL server at `TEST_PG_HOST`/`TEST_PG_PORT`, with one
 *   database created per test. This is what CI runs.
 * - `pglite` — an in-process PGlite (PostgreSQL compiled to WebAssembly) per test, served over
 *   the wire protocol by `@electric-sql/pglite-socket`, so the engine, the introspectors and the
 *   Prisma CLI all connect to it with an ordinary `postgres://` URL. No Docker needed.
 *
 * PGlite limits worth knowing when a test fails only there:
 *
 * - It runs a single session. All connections share it and queries run one at a time; while
 *   one connection is inside a transaction, queries from the others wait. Tests of concurrent
 *   deploys, locking or isolation need a real server.
 * - The database name in the URL is ignored (every connection lands in `postgres`), so
 *   isolation comes from a fresh instance per test, not from `CREATE DATABASE`.
 * - The server lives in the test's own process: a child process started with `execSync`
 *   blocks the event loop and can't reach it. Run such processes asynchronously.
 * - Its PostgreSQL version follows PGlite's release, not CI's `postgres` image.
 */
export type PgDriver = 'server' | 'pglite';

export function pgDriver(): PgDriver {
    const value = process.env['TEST_PG_DRIVER'] ?? 'server';
    if (value !== 'server' && value !== 'pglite') {
        throw new Error(`Invalid TEST_PG_DRIVER "${value}": expected "server" or "pglite"`);
    }
    return value;
}

export interface PgliteServer {
    /** Connection URL for the instance. */
    url: string;

    stop(): Promise<void>;
}

/** Starts a fresh in-memory PGlite instance behind a socket server on a free local port. */
export async function startPglite(): Promise<PgliteServer> {
    // loaded lazily: runs against a real server never pay for the WebAssembly module
    const { PGlite } = await import('@electric-sql/pglite');
    const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');

    const db = await PGlite.create();
    for (let attempt = 0; ; attempt++) {
        const port = await freePort();
        // the engine, introspection and raw-data helpers each open their own pool
        const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 100 });
        try {
            await server.start();
        } catch (err) {
            // another process took the port between probing and listening
            if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && attempt < 5) {
                continue;
            }
            await db.close();
            throw err;
        }
        return {
            url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
            stop: async () => {
                await server.stop();
                await db.close();
            },
        };
    }
}

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}
