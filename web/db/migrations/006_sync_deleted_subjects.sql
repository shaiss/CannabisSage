-- 006: Delete-confirmation markers for a lost account-delete response.
--
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file
-- against production. It is a production database write: apply it by hand, once,
-- only after explicit sign-off, and run 006_sync_deleted_subjects.dry-run.sql first.
--
-- Prerequisite: 003_sync.sql, 004_sync_auth.sql, and 005_sync_limits.sql.
-- Role sync_app must already exist before the GRANT statements below.
--
-- Squashes the earlier split of this table into one final shape:
--   - markers are keyed by (auth_subject, account_id) so a reused subject can
--     register again without blocking confirmation of an earlier wipe
--   - lookup ignores markers older than 90 days
--   - sync_auth_prune_deleted_subjects removes markers older than 90 days
--     Lookup already ignores expired markers. Physical removal needs that
--     function to run. This migration does not schedule production pruning.
--
-- SECURITY DEFINER functions set search_path to pg_catalog and qualify public
-- objects, matching 004_sync_auth.sql and 005_sync_limits.sql.
--
-- Rollback: 006_sync_deleted_subjects.down.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.sync_deleted_auth_subjects (
  auth_subject   TEXT NOT NULL,
  account_id     UUID NOT NULL,
  verifier_salt  BYTEA NOT NULL CHECK (octet_length(verifier_salt) = 16),
  verifier_hash  BYTEA NOT NULL CHECK (octet_length(verifier_hash) = 32),
  deleted_at     TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', now()),
  PRIMARY KEY (auth_subject, account_id)
);

CREATE INDEX IF NOT EXISTS sync_deleted_auth_subjects_deleted_at_idx
  ON public.sync_deleted_auth_subjects (deleted_at);

ALTER TABLE public.sync_deleted_auth_subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_deleted_auth_subjects FORCE ROW LEVEL SECURITY;

-- No tenant policy: rows outlive the account. Access only via SECURITY DEFINER.

CREATE OR REPLACE FUNCTION public.sync_auth_prune_deleted_subjects()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_deleted INTEGER;
BEGIN
  -- Bound each call so an idle backlog cannot stall delete or confirmation.
  -- Later calls remove the rest. Lookup already ignores expired markers.
  DELETE FROM public.sync_deleted_auth_subjects
  WHERE (auth_subject, account_id) IN (
    SELECT d.auth_subject, d.account_id
    FROM public.sync_deleted_auth_subjects AS d
    WHERE d.deleted_at < date_trunc('minute', now()) - INTERVAL '90 days'
    ORDER BY d.deleted_at ASC
    LIMIT 1000
  );
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_auth_remember_deleted_subject(
  p_auth_subject TEXT,
  p_account_id UUID,
  p_verifier_salt BYTEA,
  p_verifier_hash BYTEA
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  INSERT INTO public.sync_deleted_auth_subjects (
    auth_subject, account_id, verifier_salt, verifier_hash
  ) VALUES (
    p_auth_subject, p_account_id, p_verifier_salt, p_verifier_hash
  )
  ON CONFLICT (auth_subject, account_id) DO UPDATE
  SET verifier_salt = EXCLUDED.verifier_salt,
      verifier_hash = EXCLUDED.verifier_hash,
      deleted_at = date_trunc('minute', now());
$$;

CREATE OR REPLACE FUNCTION public.sync_auth_lookup_deleted_subject(
  p_auth_subject TEXT,
  p_account_id UUID DEFAULT NULL
) RETURNS TABLE (
  account_id UUID,
  verifier_salt BYTEA,
  verifier_hash BYTEA
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT d.account_id, d.verifier_salt, d.verifier_hash
  FROM public.sync_deleted_auth_subjects AS d
  WHERE d.auth_subject = p_auth_subject
    AND (p_account_id IS NULL OR d.account_id = p_account_id)
    AND d.deleted_at >= date_trunc('minute', now()) - INTERVAL '90 days'
  ORDER BY d.deleted_at DESC
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.sync_auth_forget_deleted_subject(
  p_auth_subject TEXT
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  DELETE FROM public.sync_deleted_auth_subjects
  WHERE auth_subject = p_auth_subject;
$$;

-- Remember the subject and delete the account in one transaction so a failed
-- wipe cannot leave a confirmatory marker while ciphertext remains.
CREATE OR REPLACE FUNCTION public.sync_auth_delete_account_remembering(
  p_auth_subject TEXT,
  p_account_id UUID,
  p_verifier_hash BYTEA
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_salt BYTEA;
  v_hash BYTEA;
  v_deleted UUID;
BEGIN
  SELECT v.verifier_salt, v.verifier_hash
  INTO v_salt, v_hash
  FROM public.sync_auth_verifiers AS v
  WHERE v.auth_subject = p_auth_subject
    AND v.account_id = p_account_id
  FOR UPDATE;
  IF v_salt IS NULL OR v_hash IS DISTINCT FROM p_verifier_hash THEN
    RETURN FALSE;
  END IF;

  INSERT INTO public.sync_deleted_auth_subjects (
    auth_subject, account_id, verifier_salt, verifier_hash
  ) VALUES (
    p_auth_subject, p_account_id, v_salt, v_hash
  )
  ON CONFLICT (auth_subject, account_id) DO UPDATE
  SET verifier_salt = EXCLUDED.verifier_salt,
      verifier_hash = EXCLUDED.verifier_hash,
      deleted_at = date_trunc('minute', now());

  DELETE FROM public.sync_accounts
  WHERE account_id = p_account_id
  RETURNING account_id INTO v_deleted;

  IF v_deleted IS NULL THEN
    DELETE FROM public.sync_deleted_auth_subjects
    WHERE auth_subject = p_auth_subject
      AND account_id = p_account_id;
    RETURN FALSE;
  END IF;
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_auth_prune_deleted_subjects() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_auth_remember_deleted_subject(TEXT, UUID, BYTEA, BYTEA) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_auth_lookup_deleted_subject(TEXT, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_auth_forget_deleted_subject(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_auth_delete_account_remembering(TEXT, UUID, BYTEA) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sync_auth_prune_deleted_subjects() TO sync_app;
GRANT EXECUTE ON FUNCTION public.sync_auth_remember_deleted_subject(TEXT, UUID, BYTEA, BYTEA) TO sync_app;
GRANT EXECUTE ON FUNCTION public.sync_auth_lookup_deleted_subject(TEXT, UUID) TO sync_app;
GRANT EXECUTE ON FUNCTION public.sync_auth_forget_deleted_subject(TEXT) TO sync_app;
GRANT EXECUTE ON FUNCTION public.sync_auth_delete_account_remembering(TEXT, UUID, BYTEA) TO sync_app;

COMMIT;
