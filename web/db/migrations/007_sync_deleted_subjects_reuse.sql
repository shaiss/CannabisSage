-- 007: Keep one delete-confirmation marker per account so a reused recovery
-- subject can register again without blocking confirmation of the earlier wipe.
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file

BEGIN;

ALTER TABLE public.sync_deleted_auth_subjects
  DROP CONSTRAINT IF EXISTS sync_deleted_auth_subjects_pkey;
ALTER TABLE public.sync_deleted_auth_subjects
  ADD PRIMARY KEY (auth_subject, account_id);

CREATE OR REPLACE FUNCTION sync_auth_remember_deleted_subject(
  p_auth_subject TEXT,
  p_account_id UUID,
  p_verifier_salt BYTEA,
  p_verifier_hash BYTEA
) RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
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

DROP FUNCTION IF EXISTS sync_auth_lookup_deleted_subject(TEXT);

CREATE OR REPLACE FUNCTION sync_auth_lookup_deleted_subject(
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
SET search_path = public
AS $$
  SELECT d.account_id, d.verifier_salt, d.verifier_hash
  FROM public.sync_deleted_auth_subjects AS d
  WHERE d.auth_subject = p_auth_subject
    AND (p_account_id IS NULL OR d.account_id = p_account_id)
  ORDER BY d.deleted_at DESC
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION sync_auth_delete_account_remembering(
  p_auth_subject TEXT,
  p_account_id UUID,
  p_verifier_hash BYTEA
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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

REVOKE ALL ON FUNCTION sync_auth_remember_deleted_subject(TEXT, UUID, BYTEA, BYTEA) FROM PUBLIC;
REVOKE ALL ON FUNCTION sync_auth_lookup_deleted_subject(TEXT, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION sync_auth_delete_account_remembering(TEXT, UUID, BYTEA) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sync_auth_remember_deleted_subject(TEXT, UUID, BYTEA, BYTEA) TO sync_app;
GRANT EXECUTE ON FUNCTION sync_auth_lookup_deleted_subject(TEXT, UUID) TO sync_app;
GRANT EXECUTE ON FUNCTION sync_auth_delete_account_remembering(TEXT, UUID, BYTEA) TO sync_app;

COMMIT;
