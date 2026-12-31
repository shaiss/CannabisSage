import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import pg from 'pg';

/**
 * Sync database helper. Uses SYNC_DATABASE_URL only - never DATABASE_URL /
 * POSTGRES_URL / the licenses pool in web/lib/db.ts.
 *
 * Dependency injection: setSyncDbForTests() lets smoke tests run with a mock
 * and zero network/Neon calls.
 *
 * Neon HTTP `sql.transaction` is non-interactive: it accepts an array of
 * queries, or a non-async function that returns one. Queries in the array
 * run as a single Postgres transaction (required so transaction-local
 * set_config('app.account_id', ..., true) applies to the following statements).
 *
 * Loopback Postgres URLs (127.0.0.1, localhost, or ::1) use the `pg` Pool
 * adapter so Chrome and isolation smokes can run without a remote database.
 * Other non-Neon Postgres hosts are rejected.
 */

export type SyncSql = NeonQueryFunction<false, false>;
export type SyncQuery = ReturnType<SyncSql>;

export type SyncDbClient = {
  sql: SyncSql;
  transaction(
    queriesOrFn: SyncQuery[] | ((sql: SyncSql) => SyncQuery[])
  ): Promise<unknown[]>;
};

let injected: SyncDbClient | null = null;
let cached: SyncDbClient | null = null;

/** Prefer SYNC_DATABASE_URL only (never licenses DATABASE_URL). */
export function syncDatabaseUrl(): string | null {
  const url = process.env.SYNC_DATABASE_URL || '';
  return url.trim() || null;
}

export function hasSyncDatabaseUrl(): boolean {
  return syncDatabaseUrl() !== null;
}

/** Inject a mock client for unit/smoke tests (null clears). */
export function setSyncDbForTests(client: SyncDbClient | null): void {
  injected = client;
  if (client === null) cached = null;
}

function isNeonHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const host = (u.hostname || '').toLowerCase();
    return host.includes('neon.tech') || host.includes('neon.database');
  } catch {
    return false;
  }
}

function connectionHostOverridden(url: string): boolean {
  try {
    const params = new URL(url).searchParams;
    // pg lets a host or hostaddr query parameter replace the URL authority.
    return params.has('host') || params.has('hostaddr');
  } catch {
    return false;
  }
}

function isLoopbackPostgresUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return false;
    if (isNeonHttpUrl(url) || connectionHostOverridden(url)) return false;
    const host = (u.hostname || '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isPostgresUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.startsWith('postgres://') || lower.startsWith('postgresql://');
}

type QueryRunner = {
  query: (
    text: string,
    params?: unknown[]
  ) => Promise<{ rows: unknown[] }>;
};

function makePgSql(runner: QueryRunner): SyncSql {
  const sql = function sql(strings: TemplateStringsArray, ...values: unknown[]) {
    let text = '';
    const params: unknown[] = [];
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) {
        params.push(values[i]);
        text += '$' + params.length;
      }
    }
    let started: Promise<unknown[]> | null = null;
    const run = () => {
      if (!started) {
        started = Promise.resolve(runner.query(text, params)).then(
          (res) => res.rows as unknown[]
        );
      }
      return started;
    };
    return {
      then(
        onFulfilled?: ((value: unknown[]) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null
      ) {
        return run().then(onFulfilled as never, onRejected as never);
      }
    };
  };
  return sql as unknown as SyncSql;
}

function createPgSyncDb(connectionString: string): SyncDbClient {
  const pool = new pg.Pool({ connectionString, max: 8 });
  // Idle disconnects emit pool errors outside a request. Swallow them so the
  // process stays up and the next checkout can reconnect.
  pool.on('error', () => {});
  const sql = makePgSql(pool);
  return {
    sql,
    async transaction(queriesOrFn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txSql = makePgSql(client);
        const queries =
          typeof queriesOrFn === 'function'
            ? (queriesOrFn as (s: SyncSql) => SyncQuery[])(txSql)
            : queriesOrFn;
        const results: unknown[] = [];
        for (let i = 0; i < queries.length; i++) {
          results.push(await queries[i]);
        }
        await client.query('COMMIT');
        return results;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      } finally {
        client.release();
      }
    }
  };
}

function createNeonSyncDb(url: string): SyncDbClient {
  const sql = neon(url);
  return {
    sql,
    async transaction(queriesOrFn) {
      const txFn = sql.transaction;
      if (typeof txFn !== 'function') {
        throw new Error('sync db transaction API unavailable');
      }
      return txFn.call(sql, queriesOrFn as never) as Promise<unknown[]>;
    }
  };
}

export function getSyncDb(): SyncDbClient {
  if (injected) return injected;
  const url = syncDatabaseUrl();
  if (!url) {
    throw new Error('SYNC_DATABASE_URL is required for sync auth');
  }
  if (!cached) {
    if (connectionHostOverridden(url)) {
      throw new Error('SYNC_DATABASE_URL host is not supported');
    } else if (isLoopbackPostgresUrl(url)) {
      cached = createPgSyncDb(url);
    } else if (isPostgresUrl(url) && !isNeonHttpUrl(url)) {
      throw new Error('SYNC_DATABASE_URL host is not supported');
    } else {
      cached = createNeonSyncDb(url);
    }
  }
  return cached;
}
