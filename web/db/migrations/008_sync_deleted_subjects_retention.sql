-- 008: Expire delete-confirmation markers after 90 days.
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file

BEGIN;

CREATE INDEX IF NOT EXISTS sync_deleted_auth_subjects_deleted_at_idx
  ON public.sync_deleted_auth_subjects (deleted_at);

CREATE OR REPLACE FUNCTION sync_auth_prune_deleted_subjects()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INTEGER;
BEGIN
  DELETE FROM public.sync_deleted_auth_subjects
  WHERE deleted_at < date_trunc('minute', now()) - INTERVAL '90 days';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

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
    AND d.deleted_at >= date_trunc('minute', now()) - INTERVAL '90 days'
  ORDER BY d.deleted_at DESC
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION sync_auth_prune_deleted_subjects() FROM PUBLIC;
REVOKE ALL ON FUNCTION sync_auth_lookup_deleted_subject(TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sync_auth_prune_deleted_subjects() TO sync_app;
GRANT EXECUTE ON FUNCTION sync_auth_lookup_deleted_subject(TEXT, UUID) TO sync_app;

COMMIT;
