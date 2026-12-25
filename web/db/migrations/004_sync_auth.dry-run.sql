-- 004 dry-run: preview sync auth DDL with no persist.
--
-- NOT APPLIED AUTOMATICALLY. Run against a throwaway or target database to
-- validate the statements. This file always ends in ROLLBACK (no COMMIT, no END).
--
-- Self-contained: creates a minimal sync_accounts stub (003 prerequisite shape)
-- inside the same rolled-back transaction so REFERENCES succeed on an empty DB.
-- Nothing is persisted.

BEGIN;

-- Dry-run-only prerequisite stub (003_sync.sql shape). Rolled back with everything else.
CREATE TABLE IF NOT EXISTS sync_accounts (
  account_id   UUID PRIMARY KEY,
  auth_subject TEXT UNIQUE NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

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

-- Catalog checks (within the same rolled-back transaction).
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema()
  AND c.relname IN ('sync_auth_verifiers', 'sync_sessions')
ORDER BY 1;

SELECT p.proname AS function_name,
       pg_get_function_identity_arguments(p.oid) AS args,
       p.prosecdef AS security_definer
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'sync_auth_lookup_subject',
    'sync_auth_lookup_session',
    'sync_auth_register_account'
  )
ORDER BY 1;

ROLLBACK;
