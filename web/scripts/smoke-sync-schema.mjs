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

function readWeb(...parts) {
  return fs.readFileSync(path.join(webRoot, ...parts), 'utf8');
}

function assertAscii(label, text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    assert(code < 128, `${label} must be 100% ASCII (non-ASCII at index ${i}, code ${code})`);
  }
}

/**
 * Strip SQL line (-- ...) and nested block comments before DDL/policy
 * parsing. Comments become spaces so leftover text inside an outer
 * PostgreSQL comment cannot reach table or policy checks.
 */
function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inLine = false;
  let blockDepth = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < sql.length) {
    const c = sql[i];
    const n = sql[i + 1];
    if (inLine) {
      if (c === '\n') {
        inLine = false;
        out += '\n';
      } else {
        out += ' ';
      }
      i++;
      continue;
    }
    if (blockDepth > 0) {
      if (c === '/' && n === '*') {
        blockDepth++;
        out += '  ';
        i += 2;
        continue;
      }
      if (c === '*' && n === '/') {
        blockDepth--;
        out += '  ';
        i += 2;
        continue;
      }
      out += c === '\n' ? '\n' : ' ';
      i++;
      continue;
    }
    if (inSingle) {
      out += c;
      if (c === "'" && n === "'") {
        out += n;
        i += 2;
        continue;
      }
      if (c === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out += c;
      if (c === '"') inDouble = false;
      i++;
      continue;
    }
    if (c === '-' && n === '-') {
      inLine = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (c === '/' && n === '*') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      out += c;
      i++;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function tableBlock(sql, table) {
  const match = sql.match(
    new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\(([\\s\\S]*?)\\);`, 'i')
  );
  assert(match, `could not parse CREATE TABLE for ${table}`);
  return match[1];
}

function policyBlock(sql, table) {
  const match = sql.match(
    new RegExp(`CREATE POLICY \\w+ ON ${table}\\b([\\s\\S]*?);`, 'i')
  );
  assert(match, `could not parse CREATE POLICY for ${table}`);
  return match[0];
}

/** Return the first parenthesized expression after `keyword` in `text`. */
function parenExprAfter(text, keyword) {
  const start = text.search(new RegExp(keyword, 'i'));
  assert(start !== -1, `missing ${keyword} clause`);
  const open = text.indexOf('(', start);
  assert(open !== -1, `missing '(' after ${keyword}`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  assert(false, `unbalanced '(' after ${keyword}`);
  return '';
}

function normalizeSqlExpr(expr) {
  return expr.replace(/\s+/g, ' ').trim().toLowerCase();
}

const TENANT_EXPR = normalizeSqlExpr(
  "account_id = NULLIF(current_setting('app.account_id', true), '')::uuid"
);

function isExactTenantExpr(expr) {
  return normalizeSqlExpr(expr) === TENANT_EXPR;
}

const migration = readWeb('db/migrations/003_sync.sql');
const dryRun = readWeb('db/migrations/003_sync.dry-run.sql');
const dbTs = readWeb('lib/db.ts');
const migrationBody = stripSqlComments(migration);

assertAscii('003_sync.sql', migration);
assertAscii('003_sync.dry-run.sql', dryRun);
assertAscii('smoke-sync-schema.mjs', fs.readFileSync(path.join(__dirname, 'smoke-sync-schema.mjs'), 'utf8'));
const limitsMigration = readWeb('db/migrations/005_sync_limits.sql');
assertAscii('005_sync_limits.sql', limitsMigration);
assert(
  /FOR UPDATE SKIP LOCKED/.test(limitsMigration),
  '005_sync_limits.sql must skip locked expired rate-limit rows during cleanup'
);
assert(
  /GRANT EXECUTE ON FUNCTION public\.sync_auth_rotate_verifier\(uuid, bytea, bytea, bytea, uuid, text\) TO sync_app;/.test(
    limitsMigration
  ),
  '005_sync_limits.sql manual role setup must grant verifier rotation'
);
const deletedSubjectsMigration = readWeb('db/migrations/006_sync_deleted_subjects.sql');
assertAscii('006_sync_deleted_subjects.sql', deletedSubjectsMigration);
assert(
  /sync_deleted_auth_subjects/.test(deletedSubjectsMigration) &&
    /sync_auth_remember_deleted_subject/.test(deletedSubjectsMigration) &&
    /sync_auth_lookup_deleted_subject/.test(deletedSubjectsMigration) &&
    /sync_auth_forget_deleted_subject/.test(deletedSubjectsMigration) &&
    /sync_auth_delete_account_remembering/.test(deletedSubjectsMigration),
  '006_sync_deleted_subjects.sql must retain, forget, and atomically delete with remembered subjects'
);
assert(
  /PRIMARY KEY \(auth_subject, account_id\)/.test(deletedSubjectsMigration) &&
    /sync_auth_prune_deleted_subjects/.test(deletedSubjectsMigration) &&
    /INTERVAL '90 days'/.test(deletedSubjectsMigration) &&
    /LIMIT 1000/.test(deletedSubjectsMigration) &&
    /SET search_path = pg_catalog/.test(deletedSubjectsMigration) &&
    !/SET search_path = public/.test(deletedSubjectsMigration) &&
    /NOT APPLIED AUTOMATICALLY/.test(deletedSubjectsMigration),
  '006_sync_deleted_subjects.sql must squash reuse and 90-day retention with pg_catalog search_path'
);
for (const companion of [
  '005_sync_limits.dry-run.sql',
  '005_sync_limits.down.sql',
  '006_sync_deleted_subjects.dry-run.sql',
  '006_sync_deleted_subjects.down.sql',
  '007_sync_record_tombstones.sql',
  '007_sync_record_tombstones.dry-run.sql',
  '007_sync_record_tombstones.down.sql'
]) {
  assertAscii(companion, readWeb('db/migrations/' + companion));
}
assert(
  !fs.existsSync(path.join(webRoot, 'db/migrations/007_sync_deleted_subjects_reuse.sql')) &&
    !fs.existsSync(path.join(webRoot, 'db/migrations/008_sync_deleted_subjects_retention.sql')),
  'deleted-subject patches must stay folded into 006_sync_deleted_subjects.sql'
);
const tombstoneMigration = readWeb('db/migrations/007_sync_record_tombstones.sql');
assert(
  /sync_record_tombstones/.test(tombstoneMigration) &&
    /NOT APPLIED AUTOMATICALLY/.test(tombstoneMigration) &&
    /expected_record_version/.test(tombstoneMigration),
  '007_sync_record_tombstones.sql must keep deleted record ids and document the create rule'
);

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
  const block = tableBlock(migrationBody, table);
  assert(
    /REFERENCES sync_accounts\(account_id\) ON DELETE CASCADE/i.test(block),
    `${table} must REFERENCES sync_accounts(account_id) ON DELETE CASCADE`
  );
}

const syncTables = ['sync_accounts', 'sync_key_wraps', 'sync_dek_wraps', 'sync_records'];
for (const table of syncTables) {
  assert(
    new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`, 'i').test(migrationBody),
    `${table} must ENABLE ROW LEVEL SECURITY`
  );
  assert(
    new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`, 'i').test(migrationBody),
    `${table} must FORCE ROW LEVEL SECURITY`
  );
  const policy = policyBlock(migrationBody, table);
  const usingExpr = parenExprAfter(policy, 'USING\\s*');
  const checkExpr = parenExprAfter(policy, 'WITH CHECK\\s*');
  assert(
    isExactTenantExpr(usingExpr),
    `${table} RLS USING must be exactly the fail-closed app.account_id predicate`
  );
  assert(
    isExactTenantExpr(checkExpr),
    `${table} RLS WITH CHECK must be exactly the fail-closed app.account_id predicate`
  );
}

const tablesWithNonce = ['sync_key_wraps', 'sync_dek_wraps', 'sync_records'];
for (const table of tablesWithNonce) {
  const block = tableBlock(migrationBody, table);
  assert(
    /nonce\s+BYTEA\s+NOT NULL\s+CHECK\s*\(\s*octet_length\s*\(\s*nonce\s*\)\s*=\s*12\s*\)/i.test(block),
    `${table} must CHECK octet_length(nonce) = 12`
  );
  assert(
    /format_version\s+INTEGER\s+NOT NULL\s+CHECK\s*\(\s*format_version\s*>=\s*1\s*\)/i.test(block),
    `${table} must CHECK format_version >= 1`
  );
}

const dekBlock = tableBlock(migrationBody, 'sync_dek_wraps');
assert(/umk_key_version\s+INTEGER\s+NOT NULL\s+CHECK\s*\(\s*umk_key_version\s*>=\s*1\s*\)/i.test(dekBlock),
  'sync_dek_wraps must split umk_key_version');
assert(/dek_key_version\s+INTEGER\s+NOT NULL\s+CHECK\s*\(\s*dek_key_version\s*>=\s*1\s*\)/i.test(dekBlock),
  'sync_dek_wraps must split dek_key_version');
assert(
  /PRIMARY KEY\s*\(\s*account_id\s*,\s*dek_slot\s*,\s*umk_key_version\s*,\s*dek_key_version\s*\)/i.test(dekBlock),
  'sync_dek_wraps PK must include umk_key_version and dek_key_version'
);

const recordsBlock = tableBlock(migrationBody, 'sync_records');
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
  /CREATE ROLE sync_app|sync_app LOGIN|CREATE ROLE cannabissage_sync|cannabissage_sync LOGIN/i.test(
    migration
  ),
  '003_sync.sql must document least-privilege sync role creation (sync_app)'
);
assert(
  /Canonical role name is sync_app|cannabissage_sync/i.test(migration),
  '003_sync.sql must reconcile sync_app with the legacy cannabissage_sync name'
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
{
  const beginIdx = migration.search(/\bBEGIN;/i);
  const setConfigIdx = migration.search(/set_config\s*\(\s*'app\.account_id'/i);
  const commitIdx = migration.search(/\bCOMMIT;/i);
  assert(
    beginIdx !== -1 &&
      setConfigIdx !== -1 &&
      commitIdx !== -1 &&
      beginIdx < setConfigIdx &&
      setConfigIdx < commitIdx,
    '003_sync.sql must document BEGIN / set_config / COMMIT in that order on the same connection'
  );
}

const dryBody = stripSqlComments(dryRun);
const dryTrimmed = dryRun.replace(/\s+$/u, '');
assert(/ROLLBACK;\s*$/i.test(dryTrimmed), '003_sync.dry-run.sql must end with ROLLBACK;');
assert(
  /^\s*BEGIN;/i.test(dryBody),
  '003_sync.dry-run.sql must start its executable SQL with BEGIN;'
);
assert(
  !/\bCOMMIT(?:\s+AND\s+(?:NO\s+)?CHAIN)?\b/i.test(dryBody),
  '003_sync.dry-run.sql must not COMMIT (including AND CHAIN / AND NO CHAIN)'
);
assert(
  !/(?:^|;)\s*END(?:\s+(?:WORK|TRANSACTION))?(?:\s+AND\s+(?:NO\s+)?CHAIN)?\s*;/i.test(dryBody),
  '003_sync.dry-run.sql must not END the transaction (END / END WORK / END TRANSACTION / AND CHAIN commit)'
);

const limitsDryRun = readWeb('db/migrations/005_sync_limits.dry-run.sql');
assertAscii('005_sync_limits.dry-run.sql', limitsDryRun);
assert(
  /to_regclass\('public\.licenses'\)/.test(limitsDryRun) &&
    /sync_app_can_select_licenses/.test(limitsDryRun),
  '005 dry-run treats a missing licenses table as inaccessible'
);

const syncDbSource = readWeb('lib/sync-db.ts');
const applySource = fs.readFileSync(
  path.join(webRoot, 'scripts/apply-sync-schema-ci.mjs'),
  'utf8'
);
const isolationSource = fs.readFileSync(
  path.join(webRoot, 'scripts/smoke-sync-isolation.mjs'),
  'utf8'
);
assert(
  /params\.has\('host'\)/.test(syncDbSource) &&
    /params\.has\('hostaddr'\)/.test(syncDbSource) &&
    /searchParams\.has\('host'\)/.test(applySource) &&
    /searchParams\.has\('hostaddr'\)/.test(applySource) &&
    /searchParams\.has\('host'\)/.test(isolationSource) &&
    /searchParams\.has\('hostaddr'\)/.test(isolationSource),
  'loopback Postgres URLs reject a host or hostaddr query override'
);

console.log('smoke-sync-schema: OK');
