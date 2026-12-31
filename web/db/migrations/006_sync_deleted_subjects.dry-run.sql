-- Dry-run companion for 006_sync_deleted_subjects.sql.
--
-- Read-only catalog checks. This file contains only SELECT probes.
-- Run after 003, 004, and 005 are applied. Does not apply 006.

-- 1. Marker table absent before apply, present after apply.
SELECT to_regclass('public.sync_deleted_auth_subjects') AS sync_deleted_auth_subjects;

-- 2. Helper functions present after apply.
SELECT p.proname
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'sync_auth_prune_deleted_subjects',
    'sync_auth_remember_deleted_subject',
    'sync_auth_lookup_deleted_subject',
    'sync_auth_forget_deleted_subject',
    'sync_auth_delete_account_remembering'
  )
ORDER BY p.proname;

-- 3. SECURITY DEFINER helpers use search_path pg_catalog after apply.
SELECT p.proname, p.proconfig
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname LIKE 'sync_auth_%deleted%'
ORDER BY p.proname;
