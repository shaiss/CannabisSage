-- 003: E2EE sync schema (sync_accounts, sync_key_wraps, sync_dek_wraps, sync_records).
--
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file
-- (db.ts only bootstraps CREATE TABLE IF NOT EXISTS from 001; there is no migration
-- runner). It is a production database write: apply it by hand, once, only after
-- explicit sign-off, and run 003_sync.dry-run.sql first.
--
-- Completely unlinked from licenses and checkout identity: no foreign key to
-- licenses, no email column, no Stripe or purchaser identifier on any sync_* table.
-- Child tables use ON DELETE CASCADE so deleting a sync_accounts row removes wraps
-- and records in one statement.
--
-- Additive and idempotent for the objects below (IF NOT EXISTS / DROP POLICY IF
-- EXISTS). Safe to re-run. Does not touch licenses or any non-sync table.
--
-- ---------------------------------------------------------------------------
-- Least-privilege Neon sync role (manual; no password in this file)
-- ---------------------------------------------------------------------------
-- Create a dedicated role for /api/sync/* only. Do NOT grant it DDL. Do NOT grant
-- it any privilege on licenses (or other non-sync tables). Set the password via
-- the Neon console or a secret store -- never commit credentials.
--
-- Canonical role name is sync_app (see also 004_sync_auth.sql and 005_sync_limits.sql).
-- Earlier drafts used the example name cannabissage_sync; do not create both.
--
-- Example (adjust database/schema names to the target Neon project; re-run safe):
--
--   DO $$
--   BEGIN
--     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_app') THEN
--       CREATE ROLE sync_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
--     END IF;
--   END
--   $$;
--
--   GRANT USAGE ON SCHEMA public TO sync_app;
--   GRANT SELECT, INSERT, UPDATE, DELETE ON
--     sync_accounts, sync_key_wraps, sync_dek_wraps, sync_records
--     TO sync_app;
--   -- Intentionally omitted: any GRANT on licenses or other tables.
--   -- Intentionally omitted: CREATE / ALTER / DROP / TRUNCATE.
--
-- Application queries must also set the session GUC before touching sync_*.
-- Use is_local = true so the value dies with the transaction and cannot leak
-- onto a pooled connection. With is_local = true the setting applies only to
-- the current transaction, so BEGIN, set_config, the sync queries, and COMMIT
-- must run on the same connection:
--   BEGIN;
--   SELECT set_config('app.account_id', '<account-uuid>', true);
--   -- sync_* queries for that account
--   COMMIT;
-- RLS below fails closed when that setting is missing or empty.
-- Mapping auth_subject to account_id is an access-control concern for a later
-- change; this file keeps every sync_* policy fail-closed on app.account_id.

BEGIN;

CREATE TABLE IF NOT EXISTS sync_accounts (
  account_id   UUID PRIMARY KEY,
  auth_subject TEXT UNIQUE NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_key_wraps (
  account_id     UUID NOT NULL REFERENCES sync_accounts(account_id) ON DELETE CASCADE,
  wrap_id        UUID NOT NULL,
  wrap_kind      TEXT NOT NULL CHECK (wrap_kind IN ('passphrase', 'recovery')),
  key_version    INTEGER NOT NULL CHECK (key_version >= 1),
  format_version INTEGER NOT NULL CHECK (format_version >= 1),
  kdf_params     JSONB NOT NULL,
  nonce          BYTEA NOT NULL CHECK (octet_length(nonce) = 12),
  wrapped_umk    BYTEA NOT NULL CHECK (octet_length(wrapped_umk) >= 48),
  PRIMARY KEY (account_id, wrap_id)
);

CREATE TABLE IF NOT EXISTS sync_dek_wraps (
  account_id      UUID NOT NULL REFERENCES sync_accounts(account_id) ON DELETE CASCADE,
  dek_slot        SMALLINT NOT NULL,
  umk_key_version INTEGER NOT NULL CHECK (umk_key_version >= 1),
  dek_key_version INTEGER NOT NULL CHECK (dek_key_version >= 1),
  format_version  INTEGER NOT NULL CHECK (format_version >= 1),
  kdf_params      JSONB NOT NULL,
  nonce           BYTEA NOT NULL CHECK (octet_length(nonce) = 12),
  wrapped_dek     BYTEA NOT NULL CHECK (octet_length(wrapped_dek) >= 48),
  PRIMARY KEY (account_id, dek_slot, umk_key_version, dek_key_version)
);

CREATE TABLE IF NOT EXISTS sync_records (
  account_id        UUID NOT NULL REFERENCES sync_accounts(account_id) ON DELETE CASCADE,
  record_id         UUID NOT NULL,
  dek_slot          SMALLINT NOT NULL,
  key_version       INTEGER NOT NULL CHECK (key_version >= 1),
  record_version    BIGINT NOT NULL CHECK (record_version >= 1),
  format_version    INTEGER NOT NULL CHECK (format_version >= 1),
  nonce             BYTEA NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext        BYTEA NOT NULL CHECK (octet_length(ciphertext) >= 1040),
  server_written_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', now()),
  PRIMARY KEY (account_id, record_id)
);

ALTER TABLE sync_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE sync_key_wraps ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_key_wraps FORCE ROW LEVEL SECURITY;
ALTER TABLE sync_dek_wraps ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_dek_wraps FORCE ROW LEVEL SECURITY;
ALTER TABLE sync_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_records FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sync_accounts_tenant ON sync_accounts;
CREATE POLICY sync_accounts_tenant ON sync_accounts
  FOR ALL
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DROP POLICY IF EXISTS sync_key_wraps_tenant ON sync_key_wraps;
CREATE POLICY sync_key_wraps_tenant ON sync_key_wraps
  FOR ALL
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DROP POLICY IF EXISTS sync_dek_wraps_tenant ON sync_dek_wraps;
CREATE POLICY sync_dek_wraps_tenant ON sync_dek_wraps
  FOR ALL
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DROP POLICY IF EXISTS sync_records_tenant ON sync_records;
CREATE POLICY sync_records_tenant ON sync_records
  FOR ALL
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

COMMIT;
