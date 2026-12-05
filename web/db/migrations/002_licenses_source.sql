-- 002: add licenses.source (comp | live | test) and backfill existing rows.
--
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file
-- (db.ts only bootstraps CREATE TABLE IF NOT EXISTS from 001; there is no migration
-- runner). It is a production database write: apply it by hand, once, only after
-- explicit sign-off, and run 002_licenses_source.dry-run.sql first to see the counts.
--
-- Backfill rule (requested by Security):
--   rows WITH a stripe_subscription_id    -> 'test'
--   rows WITHOUT a stripe_subscription_id -> 'comp'
-- Effect: after this runs, activate/validate reject every existing row that came from
-- a billing subscription (they are all treated as test-mode) and keep comp rows valid.
-- Rows written afterwards are stamped by the app ('live' in production).
--
-- Additive only: one new nullable column, one UPDATE limited to rows where source IS
-- NULL, one CHECK. No DROP, no DELETE, no existing column changed. Safe to re-run.
-- The app works with or without this column (it classifies unknown rows at read time).

BEGIN;

ALTER TABLE licenses ADD COLUMN IF NOT EXISTS source TEXT;

UPDATE licenses
SET source = CASE WHEN stripe_subscription_id IS NOT NULL THEN 'test' ELSE 'comp' END
WHERE source IS NULL;

-- Added after the backfill so every row already satisfies it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'licenses_source_check'
  ) THEN
    ALTER TABLE licenses
      ADD CONSTRAINT licenses_source_check CHECK (source IN ('comp', 'live', 'test'));
  END IF;
END
$$;

COMMIT;
