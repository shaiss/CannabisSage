-- Down script for 005_sync_limits.sql.
--
-- NOT APPLIED AUTOMATICALLY. Production rollback only after explicit sign-off.
-- Apply 007 and 006 down scripts first when those migrations are present.
-- Drops rate-limit objects and the rotate helper introduced by 005. Does not
-- drop 003/004 tables or the sync_app role.

BEGIN;

DROP FUNCTION IF EXISTS public.sync_rate_limit_hit(text, integer, integer);
DROP FUNCTION IF EXISTS public.sync_auth_rotate_verifier(uuid, bytea, bytea, bytea, uuid, text);
DROP TABLE IF EXISTS public.sync_rate_limits;

COMMIT;
