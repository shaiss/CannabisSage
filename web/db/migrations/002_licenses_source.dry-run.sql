-- READ-ONLY preview for 002_licenses_source.sql. Contains SELECTs only; changes nothing.
-- Uses only columns that exist today, so it runs before the migration.

-- 1) What the backfill would set, split by current status.
SELECT
  CASE WHEN stripe_subscription_id IS NOT NULL THEN 'test' ELSE 'comp' END AS would_set_source,
  status,
  COUNT(*) AS rows
FROM licenses
GROUP BY 1, 2
ORDER BY 1, 2;

-- 2) Totals.
SELECT
  COUNT(*) AS total_rows,
  COUNT(*) FILTER (WHERE stripe_subscription_id IS NOT NULL) AS would_become_test,
  COUNT(*) FILTER (WHERE stripe_subscription_id IS NULL) AS would_become_comp
FROM licenses;

-- 3) Rows that would stop activating/validating (would become 'test') but are active today.
SELECT COUNT(*) AS active_rows_that_would_stop_working
FROM licenses
WHERE stripe_subscription_id IS NOT NULL
  AND status IN ('active', 'past_due')
  AND (current_period_end IS NULL OR current_period_end > NOW());

-- 4) Comp rows that would stay valid (no subscription id). Worth eyeballing: each should be hand-issued.
SELECT license_key, status, email, created_at
FROM licenses
WHERE stripe_subscription_id IS NULL
ORDER BY created_at;

-- 5) Is the column already there? (0 rows = not applied yet)
SELECT column_name
FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'licenses' AND column_name = 'source';
