import { neon, type NeonQueryFunction } from '@neondatabase/serverless';

/**
 * Sync database helper. Uses SYNC_DATABASE_URL only — never DATABASE_URL /
 * POSTGRES_URL / the licenses pool in web/lib/db.ts.
 *
 * Dependency injection: setSyncDbForTests() lets smoke tests run with a mock
 * and zero network/Neon calls.
 */

export type SyncSql = NeonQueryFunction<false, false>;

export type SyncDbClient = {
  sql: SyncSql;
  /** Run fn inside a single DB transaction when the driver supports it. */
  transaction<T>(fn: (sql: SyncSql) => Promise<T>): Promise<T>;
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
      async transaction<T>(fn: (tx: SyncSql) => Promise<T>): Promise<T> {
        // Neon HTTP tagged-template transaction API (0.10+).
        const txFn = (sql as SyncSql & {
          transaction?: (cb: (tx: SyncSql) => Promise<T>) => Promise<T>;
        }).transaction;
        if (typeof txFn === 'function') {
          return txFn.call(sql, fn);
        }
        // Fallback: single connection without multi-statement transaction.
        return fn(sql);
      }
    };
  }
  return cached;
}
