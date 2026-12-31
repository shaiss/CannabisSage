-- Down script for 006_sync_deleted_subjects.sql.
--
-- NOT APPLIED AUTOMATICALLY. Production rollback only after explicit sign-off.
-- Apply 007_sync_record_tombstones.down.sql first when that migration is present.

BEGIN;

DROP FUNCTION IF EXISTS public.sync_auth_delete_account_remembering(TEXT, UUID, BYTEA);
DROP FUNCTION IF EXISTS public.sync_auth_forget_deleted_subject(TEXT);
DROP FUNCTION IF EXISTS public.sync_auth_lookup_deleted_subject(TEXT, UUID);
DROP FUNCTION IF EXISTS public.sync_auth_remember_deleted_subject(TEXT, UUID, BYTEA, BYTEA);
DROP FUNCTION IF EXISTS public.sync_auth_prune_deleted_subjects();
DROP TABLE IF EXISTS public.sync_deleted_auth_subjects;

COMMIT;
