-- Dry-run companion for 007_sync_record_tombstones.sql.
--
-- Read-only catalog checks. This file contains only SELECT probes.
-- Run after 003 through 006 are applied. Does not apply 007.

-- 1. Tombstone table absent before apply, present after apply.
SELECT to_regclass('public.sync_record_tombstones') AS sync_record_tombstones;

-- 2. Tenant policy present after apply.
SELECT pol.polname
FROM pg_policy pol
JOIN pg_class c ON c.oid = pol.polrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'sync_record_tombstones'
ORDER BY pol.polname;
