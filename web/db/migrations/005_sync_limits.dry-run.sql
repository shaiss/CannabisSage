-- Dry-run companion for 005_sync_limits.sql.
--
-- Read-only checks against a database that already has 003 and 004 applied.
-- Never run query 4 from operator notes that apply destructive deletes.
-- This file contains only SELECT / catalog probes.

-- 1. Role name: prefer sync_app; cannabissage_sync is the legacy example name.
SELECT rolname
FROM pg_roles
WHERE rolname IN ('sync_app', 'cannabissage_sync')
ORDER BY rolname;

-- 2. sync_rate_limits present after apply.
SELECT to_regclass('public.sync_rate_limits') AS sync_rate_limits;

-- 3. Helper functions present after apply.
SELECT p.proname
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('sync_rate_limit_hit', 'sync_auth_rotate_verifier')
ORDER BY p.proname;

-- 4. Confirm licenses remains unreachable to the sync role (read-only catalog).
-- A missing licenses table counts as inaccessible, so a sync-only database
-- does not fail this preflight.
SELECT CASE
  WHEN to_regclass('public.licenses') IS NULL THEN false
  ELSE has_table_privilege('sync_app', to_regclass('public.licenses'), 'SELECT')
END AS sync_app_can_select_licenses
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_app');
