#!/usr/bin/env node
/**
 * Apply the manual sync migrations to a disposable loopback Postgres.
 * Used by CI and local isolation checks. Refuses non-loopback hosts.
 * Does not touch production.
 *
 *   SYNC_CI_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
 *   SYNC_DATABASE_URL=postgres://sync_app:sync_app_ci@127.0.0.1:5432/cannabissage_sync_ci \
 *     node web/scripts/apply-sync-schema-ci.mjs
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../db/migrations');

function parseLoopback(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(label + ' must be a loopback Postgres URL');
  }
  const host = (parsed.hostname || '').toLowerCase();
  const okHost = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  const okProto = parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:';
  // pg lets a host or hostaddr query parameter replace the URL authority.
  const overridden = parsed.searchParams.has('host') || parsed.searchParams.has('hostaddr');
  if (!okHost || !okProto || overridden) {
    throw new Error(label + ' must be a loopback Postgres URL');
  }
  return parsed;
}

const adminUrl = (process.env.SYNC_CI_ADMIN_URL || '').trim();
const appUrl = (process.env.SYNC_DATABASE_URL || '').trim();
if (!adminUrl || !appUrl) {
  console.error('apply-sync-schema-ci: SYNC_CI_ADMIN_URL and SYNC_DATABASE_URL are required');
  process.exit(1);
}

const admin = parseLoopback(adminUrl, 'SYNC_CI_ADMIN_URL');
const app = parseLoopback(appUrl, 'SYNC_DATABASE_URL');
const dbName = decodeURIComponent(app.pathname.replace(/^\//, ''));
const role = decodeURIComponent(app.username || '');
const password = decodeURIComponent(app.password || '');
if (!/^[a-z_][a-z0-9_]*$/.test(dbName) || !/^[a-z_][a-z0-9_]*$/.test(role) || !password) {
  console.error('apply-sync-schema-ci: database, role, and password are required');
  process.exit(1);
}

const files = [
  '003_sync.sql',
  '004_sync_auth.sql',
  '005_sync_limits.sql',
  '006_sync_deleted_subjects.sql',
  '007_sync_record_tombstones.sql'
];

const adminClient = new pg.Client({ connectionString: admin.toString() });
await adminClient.connect();
try {
  const roleExists = await adminClient.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (!roleExists.rowCount) {
    await adminClient.query(
      `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${password.replace(/'/g, "''")}'`
    );
  }
  const dbExists = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (!dbExists.rowCount) {
    await adminClient.query(`CREATE DATABASE ${dbName} OWNER ${role}`);
  }
} finally {
  await adminClient.end();
}

const dbAdmin = new URL(admin.toString());
dbAdmin.pathname = '/' + dbName;
const client = new pg.Client({ connectionString: dbAdmin.toString() });
await client.connect();
try {
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await client.query(sql);
  }
  await client.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${role}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await client.query(`
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      sync_accounts, sync_key_wraps, sync_dek_wraps, sync_records,
      sync_auth_verifiers, sync_sessions, sync_rate_limits, sync_record_tombstones
    TO ${role}
  `);
  await client.query(`
    GRANT EXECUTE ON FUNCTION
      public.sync_auth_lookup_subject(text),
      public.sync_auth_lookup_session(bytea),
      public.sync_auth_register_account(text, bytea, bytea),
      public.sync_rate_limit_hit(text, integer, integer),
      public.sync_auth_rotate_verifier(uuid, bytea, bytea, bytea, uuid, text),
      public.sync_auth_prune_deleted_subjects(),
      public.sync_auth_remember_deleted_subject(text, uuid, bytea, bytea),
      public.sync_auth_lookup_deleted_subject(text, uuid),
      public.sync_auth_forget_deleted_subject(text),
      public.sync_auth_delete_account_remembering(text, uuid, bytea)
    TO ${role}
  `);
} finally {
  await client.end();
}

console.log('apply-sync-schema-ci: OK');
