import { neon, type NeonQueryFunction } from '@neondatabase/serverless';

/**
 * Sync database helper. Uses SYNC_DATABASE_URL only — never DATABASE_URL /
 * POSTGRES_URL / the licenses pool in web/lib/db.ts.
 *
 * Dependency injection: setSyncDbForTests() lets smoke tests run with a mock
 * and zero network/Neon calls.
 *
 * Neon HTTP `sql.transaction` is non-interactive: it accepts an array of
 * queries, or a non-async function that returns one. Queries in the array
 * run as a single Postgres transaction (required so transaction-local
 * set_config('app.account_id', ..., true) applies to the following statements).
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

export function getSyncDb(): SyncDbClient {
  if (injected) return injected;
  const url = syncDatabaseUrl();
  if (!url) {
    throw new Error('SYNC_DATABASE_URL is required for sync auth');
  }
  if (!cached) {
    const sql = neon(url);
    cached = {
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
  return cached;
}
