-- 005: Sync rate-limit buckets, role name reconciliation, and auth_subject mirror.
--
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file
-- (db.ts only bootstraps CREATE TABLE IF NOT EXISTS from 001; there is no migration
-- runner). It is a production database write: apply it by hand, once, only after
-- explicit sign-off, and run 005_sync_limits.dry-run.sql first.
--
-- Prerequisite: 003_sync.sql and 004_sync_auth.sql must already be applied.
--
-- Additive and idempotent for the objects below (IF NOT EXISTS / CREATE OR
-- REPLACE / DROP POLICY IF EXISTS). Safe to re-run. Does not touch licenses or
-- any non-sync table.
--
-- Apply order for undeployed sync schema on a fresh database:
--   1. 003_sync.sql
--   2. 004_sync_auth.sql
--   3. 005_sync_limits.sql
--   4. 006_sync_deleted_subjects.sql
--   5. 007_sync_record_tombstones.sql
--
-- Rollback: 005_sync_limits.down.sql, after 007 and 006 down scripts.
--
-- ---------------------------------------------------------------------------
-- Least-privilege Neon sync role (canonical name: sync_app)
-- ---------------------------------------------------------------------------
-- 003_sync.sql comments used the example name cannabissage_sync; 004_sync_auth.sql
-- used sync_app. Canonical role name is sync_app. If an earlier manual apply
-- created cannabissage_sync, rename it (or create sync_app and grant the same
-- DML) before enabling SYNC_API_ENABLED. Do NOT grant DDL or licenses access.
--
-- Example (adjust database/schema names; re-run safe; password via console):
--
--   DO $$
--   BEGIN
--     IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cannabissage_sync')
--        AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_app') THEN
--       ALTER ROLE cannabissage_sync RENAME TO sync_app;
--     ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_app') THEN
--       CREATE ROLE sync_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
--     END IF;
--   END
--   $$;
--
--   GRANT USAGE ON SCHEMA public TO sync_app;
--   GRANT SELECT, INSERT, UPDATE, DELETE ON
--     sync_accounts, sync_key_wraps, sync_dek_wraps, sync_records,
--     sync_auth_verifiers, sync_sessions, sync_rate_limits
--     TO sync_app;
--   GRANT EXECUTE ON FUNCTION public.sync_auth_lookup_subject(text) TO sync_app;
--   GRANT EXECUTE ON FUNCTION public.sync_auth_lookup_session(bytea) TO sync_app;
--   GRANT EXECUTE ON FUNCTION public.sync_auth_register_account(text, bytea, bytea) TO sync_app;
--   GRANT EXECUTE ON FUNCTION public.sync_rate_limit_hit(text, integer, integer) TO sync_app;
--   GRANT EXECUTE ON FUNCTION public.sync_auth_rotate_verifier(uuid, bytea, bytea, bytea, uuid, text) TO sync_app;
--   -- Intentionally omitted: any GRANT on licenses or other tables.
--   -- Intentionally omitted: CREATE / ALTER / DROP / TRUNCATE.

BEGIN;

-- Shared fixed-window counters for /api/sync/* across serverless instances.
CREATE TABLE IF NOT EXISTS sync_rate_limits (
  bucket_key   TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  hit_count    INTEGER NOT NULL CHECK (hit_count >= 0),
  expires_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS sync_rate_limits_expires_idx
  ON sync_rate_limits (expires_at);

ALTER TABLE sync_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_rate_limits FORCE ROW LEVEL SECURITY;

-- Rate-limit rows are not tenant data. Allow the sync app role to manage them
-- when app.account_id is unset (global limiter) or set (account limiter).
DROP POLICY IF EXISTS sync_rate_limits_app ON sync_rate_limits;
CREATE POLICY sync_rate_limits_app ON sync_rate_limits
  FOR ALL
  USING (true)
  WITH CHECK (true);

-- Atomic fixed-window hit. Returns true when under max_hits for this window.
CREATE OR REPLACE FUNCTION public.sync_rate_limit_hit(
  p_bucket_key text,
  p_window_ms integer,
  p_max_hits integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_window interval;
  v_count integer;
  v_start timestamptz;
  v_expires timestamptz;
BEGIN
  IF p_bucket_key IS NULL OR length(p_bucket_key) = 0 THEN
    RETURN false;
  END IF;
  IF p_window_ms IS NULL OR p_window_ms < 1000 OR p_window_ms > 3600000 THEN
    RETURN false;
  END IF;
  IF p_max_hits IS NULL OR p_max_hits < 1 OR p_max_hits > 100000 THEN
    RETURN false;
  END IF;

  v_window := make_interval(secs => p_window_ms / 1000.0);

  INSERT INTO public.sync_rate_limits AS r (bucket_key, window_start, hit_count, expires_at)
  VALUES (p_bucket_key, v_now, 1, v_now + v_window)
  ON CONFLICT (bucket_key) DO UPDATE
    SET window_start = CASE
          WHEN r.expires_at <= v_now THEN v_now
          ELSE r.window_start
        END,
        hit_count = CASE
          WHEN r.expires_at <= v_now THEN 1
          ELSE r.hit_count + 1
        END,
        expires_at = CASE
          WHEN r.expires_at <= v_now THEN v_now + v_window
          ELSE r.expires_at
        END
  RETURNING hit_count, window_start, expires_at
  INTO v_count, v_start, v_expires;

  DELETE FROM public.sync_rate_limits
  WHERE bucket_key IN (
    SELECT bucket_key
    FROM public.sync_rate_limits
    WHERE expires_at < v_now
    ORDER BY expires_at
    LIMIT 32
    FOR UPDATE SKIP LOCKED
  );

  RETURN v_count <= p_max_hits;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_rate_limit_hit(text, integer, integer) FROM PUBLIC;
-- GRANT EXECUTE ON FUNCTION public.sync_rate_limit_hit(text, integer, integer) TO sync_app;

-- Keep sync_accounts.auth_subject aligned when rotation renames the subject.
CREATE OR REPLACE FUNCTION public.sync_auth_rotate_verifier(
  p_account_id uuid,
  p_expected_hash bytea,
  p_verifier_salt bytea,
  p_verifier_hash bytea,
  p_keep_session_id uuid,
  p_new_auth_subject text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  IF p_new_auth_subject IS NOT NULL AND length(p_new_auth_subject) <> 32 THEN
    RETURN false;
  END IF;
  IF p_new_auth_subject IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.sync_auth_lookup_subject(p_new_auth_subject) AS hit
    WHERE hit.account_id <> p_account_id
  ) THEN
    RETURN false;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_id::text, 0));

  UPDATE public.sync_auth_verifiers
  SET verifier_salt = p_verifier_salt,
      verifier_hash = p_verifier_hash,
      auth_subject = COALESCE(p_new_auth_subject, auth_subject),
      updated_at = date_trunc('minute', now())
  WHERE account_id = p_account_id
    AND verifier_hash = p_expected_hash
    AND EXISTS (
      SELECT 1
      FROM public.sync_sessions
      WHERE session_id = p_keep_session_id
        AND account_id = p_account_id
        AND revoked_at IS NULL
        AND expires_at > now()
    );
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RETURN false;
  END IF;

  IF p_new_auth_subject IS NOT NULL THEN
    UPDATE public.sync_accounts
    SET auth_subject = p_new_auth_subject
    WHERE account_id = p_account_id;
  END IF;

  UPDATE public.sync_sessions
  SET revoked_at = date_trunc('minute', now())
  WHERE account_id = p_account_id
    AND session_id <> p_keep_session_id
    AND revoked_at IS NULL;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_auth_rotate_verifier(uuid, bytea, bytea, bytea, uuid, text) FROM PUBLIC;
-- GRANT EXECUTE ON FUNCTION public.sync_auth_rotate_verifier(uuid, bytea, bytea, bytea, uuid, text) TO sync_app;

COMMIT;
