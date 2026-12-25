-- READ-ONLY dry-run for 003_sync.sql.
-- Applies the sync DDL inside a transaction, verifies catalog expectations, then
-- ROLLBACKs so nothing persists. Run this before applying 003_sync.sql by hand.
-- Contains no lasting writes: the transaction always ends in ROLLBACK.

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

-- Catalog checks (within the same rolled-back transaction).
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema()
  AND c.relname IN ('sync_accounts', 'sync_key_wraps', 'sync_dek_wraps', 'sync_records')
ORDER BY 1;

SELECT table_name, column_name, data_type
FROM information_schema.columns
WHERE table_schema = current_schema()
  AND table_name IN ('sync_accounts', 'sync_key_wraps', 'sync_dek_wraps', 'sync_records')
ORDER BY table_name, ordinal_position;

SELECT conrelid::regclass AS table_name, conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid::regclass::text IN (
  'sync_accounts', 'sync_key_wraps', 'sync_dek_wraps', 'sync_records'
)
ORDER BY 1, 2;

ROLLBACK;
