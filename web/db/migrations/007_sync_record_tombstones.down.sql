-- Down script for 007_sync_record_tombstones.sql.
--
-- NOT APPLIED AUTOMATICALLY. Production rollback only after explicit sign-off.

BEGIN;

DROP TABLE IF EXISTS public.sync_record_tombstones;

COMMIT;
