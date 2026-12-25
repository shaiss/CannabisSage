-- 004: Unlinked sync auth (sync_auth_verifiers, sync_sessions) + narrow SECURITY DEFINER lookups.
--
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file
-- (db.ts only bootstraps CREATE TABLE IF NOT EXISTS from 001; there is no migration
-- runner). It is a production database write: apply it by hand, once, only after
-- explicit sign-off, and run 004_sync_auth.dry-run.sql first.
--
-- Prerequisite: 003_sync.sql must already be applied (this file REFERENCES
-- sync_accounts). It does not ALTER sync_accounts columns, so it has zero DDL
-- conflict with 003_sync.sql.
--
-- Completely unlinked from licenses and checkout identity: no foreign key to
-- licenses, no email column, no Stripe or purchaser identifier, and no
-- device_label / IP / User-Agent metadata on sessions.
--
-- Additive and idempotent for the objects below (IF NOT EXISTS / CREATE OR
-- REPLACE / DROP POLICY IF EXISTS). Safe to re-run. Does not touch licenses or
-- any non-sync table.
--
-- ---------------------------------------------------------------------------
-- Least-privilege Neon sync role (manual; no password in this file)
-- ---------------------------------------------------------------------------
-- Grant table DML plus EXECUTE on the SECURITY DEFINER lookup/register helpers
-- to the sync app role only. Do NOT grant PUBLIC execute. Adjust the role name
-- to match the dedicated sync role created with 003_sync.sql.
--
-- Application queries that touch sync_auth_verifiers or sync_sessions must set
-- the session GUC in the same transaction (is_local = true):
--   BEGIN;
--   SELECT set_config('app.account_id', '<account-uuid>', true);
--   -- tenant DML
--   COMMIT;
--
--   -- GRANT SELECT, INSERT, UPDATE, DELETE ON
--   --   sync_auth_verifiers, sync_sessions TO sync_app;
--   -- REVOKE ALL ON FUNCTION public.sync_auth_lookup_subject(text) FROM PUBLIC;
--   -- REVOKE ALL ON FUNCTION public.sync_auth_lookup_session(bytea) FROM PUBLIC;
--   -- REVOKE ALL ON FUNCTION public.sync_auth_register_account(text, bytea, bytea) FROM PUBLIC;
--   -- GRANT EXECUTE ON FUNCTION public.sync_auth_lookup_subject(text) TO sync_app;
--   -- GRANT EXECUTE ON FUNCTION public.sync_auth_lookup_session(bytea) TO sync_app;
--   -- GRANT EXECUTE ON FUNCTION public.sync_auth_register_account(text, bytea, bytea) TO sync_app;
--
-- These functions must be owned by a role that can satisfy FORCE RLS for the
-- exact-match lookups (for example BYPASSRLS or the migration applier). The
-- sync_app role never receives ownership, DDL, or licenses access.

BEGIN;

CREATE TABLE IF NOT EXISTS sync_auth_verifiers (
  account_id     UUID PRIMARY KEY REFERENCES sync_accounts(account_id) ON DELETE CASCADE,
  auth_subject   TEXT NOT NULL UNIQUE,
  verifier_salt  BYTEA NOT NULL CHECK (octet_length(verifier_salt) = 16),
  verifier_hash  BYTEA NOT NULL CHECK (octet_length(verifier_hash) = 32),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', now())
);

CREATE TABLE IF NOT EXISTS sync_sessions (
  session_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   UUID NOT NULL REFERENCES sync_accounts(account_id) ON DELETE CASCADE,
  token_hash   BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', now()),
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS sync_sessions_account_active_idx
  ON sync_sessions (account_id, created_at)
  WHERE revoked_at IS NULL;

ALTER TABLE sync_auth_verifiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_auth_verifiers FORCE ROW LEVEL SECURITY;
ALTER TABLE sync_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sync_auth_verifiers_tenant ON sync_auth_verifiers;
CREATE POLICY sync_auth_verifiers_tenant ON sync_auth_verifiers
  FOR ALL
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DROP POLICY IF EXISTS sync_sessions_tenant ON sync_sessions;
CREATE POLICY sync_sessions_tenant ON sync_sessions
  FOR ALL
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- Exact-match subject lookup. Returns minimal verifier columns only.
CREATE OR REPLACE FUNCTION public.sync_auth_lookup_subject(p_auth_subject text)
RETURNS TABLE (
  account_id uuid,
  verifier_salt bytea,
  verifier_hash bytea
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT v.account_id, v.verifier_salt, v.verifier_hash
  FROM public.sync_auth_verifiers AS v
  WHERE v.auth_subject = p_auth_subject
  LIMIT 1;
$$;

-- Exact-match session lookup by token hash. Returns minimal session columns only.
CREATE OR REPLACE FUNCTION public.sync_auth_lookup_session(p_token_hash bytea)
RETURNS TABLE (
  session_id uuid,
  account_id uuid,
  expires_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT s.session_id, s.account_id, s.expires_at, s.revoked_at
  FROM public.sync_sessions AS s
  WHERE s.token_hash = p_token_hash
  LIMIT 1;
$$;

-- Register a new sync account + verifier. Inserts sync_accounts (auth_subject
-- from 003) and sync_auth_verifiers. LANGUAGE sql avoids a plpgsql END block.
CREATE OR REPLACE FUNCTION public.sync_auth_register_account(
  p_auth_subject text,
  p_verifier_salt bytea,
  p_verifier_hash bytea
)
RETURNS uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH new_account AS (
    INSERT INTO public.sync_accounts (account_id, auth_subject, created_at)
    SELECT gen_random_uuid(), p_auth_subject, now()
    WHERE p_auth_subject IS NOT NULL
      AND length(p_auth_subject) = 32
      AND p_verifier_salt IS NOT NULL
      AND octet_length(p_verifier_salt) = 16
      AND p_verifier_hash IS NOT NULL
      AND octet_length(p_verifier_hash) = 32
    RETURNING account_id
  ),
  new_verifier AS (
    INSERT INTO public.sync_auth_verifiers (
      account_id, auth_subject, verifier_salt, verifier_hash, updated_at
    )
    SELECT
      new_account.account_id,
      p_auth_subject,
      p_verifier_salt,
      p_verifier_hash,
      date_trunc('minute', now())
    FROM new_account
    RETURNING account_id
  )
  SELECT account_id FROM new_verifier;
$$;

REVOKE ALL ON FUNCTION public.sync_auth_lookup_subject(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_auth_lookup_session(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_auth_register_account(text, bytea, bytea) FROM PUBLIC;

-- Role grant is environment-specific; keep commented to match 003_sync.sql style.
-- GRANT SELECT, INSERT, UPDATE, DELETE ON sync_auth_verifiers, sync_sessions TO sync_app;
-- GRANT EXECUTE ON FUNCTION public.sync_auth_lookup_subject(text) TO sync_app;
-- GRANT EXECUTE ON FUNCTION public.sync_auth_lookup_session(bytea) TO sync_app;
-- GRANT EXECUTE ON FUNCTION public.sync_auth_register_account(text, bytea, bytea) TO sync_app;

COMMIT;
