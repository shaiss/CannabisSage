import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { isProductionEnv } from './billing-mode';

let sql: NeonQueryFunction<false, false> | null = null;
let schemaReady: Promise<void> | null = null;

/** Prefer DATABASE_URL; accept POSTGRES_URL (Vercel/Neon Marketplace alias). */
export function databaseUrl(): string | null {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
  return url.trim() || null;
}

export function hasDatabaseUrl(): boolean {
  return databaseUrl() !== null;
}

/**
 * Dev-only file/.data fallback when ALLOW_DEV_MOCK=1 and no DATABASE_URL.
 * Closed in production regardless of any flag; production fails closed without a DB URL.
 */
export function allowDevFileStore(): boolean {
  return process.env.ALLOW_DEV_MOCK === '1' && !hasDatabaseUrl() && !isProductionEnv();
}

/**
 * Whether the dev-mock license mint may run. False when a database is
 * configured, and false when the optional licenses.source column is not
 * present. The file store records source on the row, so a missing column
 * applies only when a database is in use. The call site also applies the
 * existing environment flags.
 */
export async function allowDevMockMint(): Promise<boolean> {
  const databaseConfigured = hasDatabaseUrl();
  const sourcePresent = !databaseConfigured || (await hasSourceColumn());
  return !databaseConfigured && sourcePresent;
}

export function getSql(): NeonQueryFunction<false, false> {
  const url = databaseUrl();
  if (!url) {
    throw new Error(
      'DATABASE_URL (or POSTGRES_URL) is required for durable licenses. ' +
        'Set ALLOW_DEV_MOCK=1 only for local file-store development.'
    );
  }
  if (!sql) {
    sql = neon(url);
  }
  return sql;
}

let sourceColumnPresent = false;

/**
 * True when the optional `licenses.source` column exists (additive migration 002,
 * applied by hand; see web/db/migrations/002_licenses_source.sql). Read-only
 * catalog lookup that never alters the schema. Only a positive answer is cached,
 * so applying the migration is picked up without a redeploy; a failed lookup
 * reports false (the column-less path).
 */
export async function hasSourceColumn(): Promise<boolean> {
  if (sourceColumnPresent) return true;
  try {
    const db = getSql();
    const rows = (await db`
      SELECT 1 AS present
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'licenses'
        AND column_name = 'source'
      LIMIT 1
    `) as Array<{ present: number }>;
    sourceColumnPresent = rows.length > 0;
  } catch {
    return false;
  }
  return sourceColumnPresent;
}

/** Idempotent bootstrap matching web/db/migrations/001_licenses.sql */
export async function ensureLicenseSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const db = getSql();
      await db`
        CREATE TABLE IF NOT EXISTS licenses (
          license_key TEXT PRIMARY KEY,
          email TEXT,
          stripe_customer_id TEXT,
          stripe_subscription_id TEXT,
          status TEXT NOT NULL DEFAULT 'inactive'
            CHECK (status IN ('active', 'past_due', 'canceled', 'inactive')),
          current_period_end TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await db`
        CREATE UNIQUE INDEX IF NOT EXISTS licenses_stripe_subscription_id_uidx
          ON licenses (stripe_subscription_id)
          WHERE stripe_subscription_id IS NOT NULL
      `;
      await db`
        CREATE INDEX IF NOT EXISTS licenses_stripe_customer_id_idx
          ON licenses (stripe_customer_id)
          WHERE stripe_customer_id IS NOT NULL
      `;
      await db`
        CREATE INDEX IF NOT EXISTS licenses_status_idx
          ON licenses (status)
      `;
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  await schemaReady;
}
