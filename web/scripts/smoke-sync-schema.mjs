#!/usr/bin/env node
/**
 * Static smoke checks for the manual-apply E2EE sync schema migration.
 * Run from repo root: node web/scripts/smoke-sync-schema.mjs
 *
 * Does not connect to Neon or apply SQL. Verifies file conventions only.
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(webRoot, '..');

function readRepo(...parts) {
  return fs.readFileSync(path.join(repoRoot, ...parts), 'utf8');
}

function readWeb(...parts) {
  return fs.readFileSync(path.join(webRoot, ...parts), 'utf8');
}

function assertAscii(label, text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    assert(code < 128, `${label} must be 100% ASCII (non-ASCII at index ${i}, code ${code})`);
  }
}

/** Strip SQL line comments (-- ...) for DDL body checks. */
function stripSqlLineComments(sql) {
  return sql
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('--');
      return idx === -1 ? line : line.slice(0, idx);
    })
    .join('\n');
}

const migration = readWeb('db/migrations/003_sync.sql');
const dryRun = readWeb('db/migrations/003_sync.dry-run.sql');
const dbTs = readWeb('lib/db.ts');
const migrationBody = stripSqlLineComments(migration);

assertAscii('003_sync.sql', migration);
assertAscii('003_sync.dry-run.sql', dryRun);
assertAscii('smoke-sync-schema.mjs', fs.readFileSync(path.join(__dirname, 'smoke-sync-schema.mjs'), 'utf8'));

// Manual-apply convention (match 002): marked NOT APPLIED AUTOMATICALLY; db.ts must not auto-run it.
assert(
  /NOT APPLIED AUTOMATICALLY/.test(migration),
  '003_sync.sql must be marked NOT APPLIED AUTOMATICALLY'
);
assert(!/003_sync\.sql/.test(dbTs), 'web/lib/db.ts must not reference 003_sync.sql');
assert(
  !/sync_accounts|sync_key_wraps|sync_dek_wraps|sync_records/.test(dbTs),
  'web/lib/db.ts must not reference sync_* tables'
);
assert(
  /db\.ts only bootstraps CREATE TABLE IF NOT EXISTS from 001/.test(migration) ||
    /there is no migration\s+runner/i.test(migration),
  '003_sync.sql header must document that db.ts does not run it'
);

// sync_accounts stays completely unlinked from licenses / checkout email in DDL.
assert(
  !/\blicenses\b/i.test(migrationBody),
  '003_sync.sql DDL body must not reference licenses (unlink; comments may assert the negative)'
);
assert(
  !/\bemail\b/i.test(migrationBody),
  '003_sync.sql DDL body must not reference email (unlink; comments may assert the negative)'
);
assert(
  /CREATE TABLE IF NOT EXISTS sync_accounts\s*\(/.test(migration),
  'sync_accounts table must exist'
);
assert(
  !/REFERENCES\s+licenses\b/i.test(migration),
  'sync_accounts must not FK to licenses'
);

const childTables = ['sync_key_wraps', 'sync_dek_wraps', 'sync_records'];
for (const table of childTables) {
  const cascadeRe = new RegExp(
    `CREATE TABLE IF NOT EXISTS ${table}[\\s\\S]*?REFERENCES sync_accounts\\(account_id\\) ON DELETE CASCADE`,
    'i'
  );
  assert(cascadeRe.test(migration), `${table} must REFERENCES sync_accounts(account_id) ON DELETE CASCADE`);
}

const syncTables = ['sync_accounts', 'sync_key_wraps', 'sync_dek_wraps', 'sync_records'];
for (const table of syncTables) {
  assert(
    new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`, 'i').test(migration),
    `${table} must ENABLE ROW LEVEL SECURITY`
  );
  assert(
    new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`, 'i').test(migration),
    `${table} must FORCE ROW LEVEL SECURITY`
  );
  assert(
    new RegExp(
      `CREATE POLICY \\w+ ON ${table}[\\s\\S]*?account_id = NULLIF\\(current_setting\\('app\\.account_id', true\\), ''\\)::uuid`,
      'i'
    ).test(migration),
    `${table} RLS policy must fail closed on app.account_id`
  );
}

const tablesWithNonce = ['sync_key_wraps', 'sync_dek_wraps', 'sync_records'];
for (const table of tablesWithNonce) {
  const blockMatch = migration.match(
    new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\(([\\s\\S]*?)\\);`, 'i')
  );
  assert(blockMatch, `could not parse CREATE TABLE for ${table}`);
  const block = blockMatch[1];
  assert(
    /nonce\s+BYTEA\s+NOT NULL\s+CHECK\s*\(\s*octet_length\s*\(\s*nonce\s*\)\s*=\s*12\s*\)/i.test(block),
    `${table} must CHECK octet_length(nonce) = 12`
  );
  assert(
    /format_version\s+INTEGER\s+NOT NULL\s+CHECK\s*\(\s*format_version\s*>=\s*1\s*\)/i.test(block),
    `${table} must CHECK format_version >= 1`
  );
}

const dekBlockMatch = migration.match(
  /CREATE TABLE IF NOT EXISTS sync_dek_wraps\s*\(([\s\S]*?)\);/i
);
assert(dekBlockMatch, 'could not parse sync_dek_wraps');
const dekBlock = dekBlockMatch[1];
assert(/umk_key_version\s+INTEGER\s+NOT NULL\s+CHECK\s*\(\s*umk_key_version\s*>=\s*1\s*\)/i.test(dekBlock),
  'sync_dek_wraps must split umk_key_version');
assert(/dek_key_version\s+INTEGER\s+NOT NULL\s+CHECK\s*\(\s*dek_key_version\s*>=\s*1\s*\)/i.test(dekBlock),
  'sync_dek_wraps must split dek_key_version');
assert(
  /PRIMARY KEY\s*\(\s*account_id\s*,\s*dek_slot\s*,\s*umk_key_version\s*,\s*dek_key_version\s*\)/i.test(dekBlock),
  'sync_dek_wraps PK must include umk_key_version and dek_key_version'
);

const recordsBlockMatch = migration.match(
  /CREATE TABLE IF NOT EXISTS sync_records\s*\(([\s\S]*?)\);/i
);
assert(recordsBlockMatch, 'could not parse sync_records');
const recordsBlock = recordsBlockMatch[1];
assert(
  /server_written_at\s+TIMESTAMPTZ\s+NOT NULL\s+DEFAULT\s+date_trunc\s*\(\s*'minute'\s*,\s*now\s*\(\s*\)\s*\)/i.test(
    recordsBlock
  ),
  "sync_records.server_written_at must DEFAULT date_trunc('minute', now())"
);
assert(
  /ciphertext\s+BYTEA\s+NOT NULL\s+CHECK\s*\(\s*octet_length\s*\(\s*ciphertext\s*\)\s*>=\s*1040\s*\)/i.test(
    recordsBlock
  ),
  'sync_records.ciphertext must CHECK octet_length >= 1040'
);
assert(
  !/\b(terpene|taste_profile|product_id|store_name|health|cannabis)\b/i.test(recordsBlock),
  'sync_records must not have plaintext cannabis/health/profile columns'
);

assert(
  /CREATE ROLE cannabissage_sync|cannabissage_sync LOGIN/i.test(migration),
  '003_sync.sql must document least-privilege sync role creation'
);
assert(
  /GRANT SELECT,\s*INSERT,\s*UPDATE,\s*DELETE ON/i.test(migration),
  '003_sync.sql must document SELECT/INSERT/UPDATE/DELETE on sync_* only'
);
assert(
  /Intentionally omitted: any GRANT on licenses|Do NOT grant[\s\S]*licenses/i.test(migration),
  '003_sync.sql must document zero grants on licenses'
);
assert(
  !/PASSWORD\s+'[^']+'/i.test(migration),
  '003_sync.sql must not hardcode role passwords'
);

const dryTrimmed = dryRun.replace(/\s+$/u, '');
assert(/ROLLBACK;\s*$/i.test(dryTrimmed), '003_sync.dry-run.sql must end with ROLLBACK;');
assert(/^\s*BEGIN;/m.test(dryRun), '003_sync.dry-run.sql must start a transaction with BEGIN;');
assert(
  !/^\s*COMMIT;/m.test(dryRun),
  '003_sync.dry-run.sql must not COMMIT (dry-run only)'
);

console.log('smoke-sync-schema: OK');
