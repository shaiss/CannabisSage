-- 007: Server-side record tombstones for deletes.
--
-- NOT APPLIED AUTOMATICALLY. Nothing in the app, the build, or CI runs this file
-- against production. It is a production database write: apply it by hand, once,
-- only after explicit sign-off, and run 007_sync_record_tombstones.dry-run.sql first.
--
-- Prerequisite: 003_sync.sql through 006_sync_deleted_subjects.sql.
--
-- Why this table exists:
-- A device that signs out clears its local sync copy. If that device later signs
-- in and still has the local profile store, a create with expected_record_version
-- 0 could upload a record that another device already deleted. Client-only
-- reconcile flags can miss that case when local sync state is gone. The server
-- therefore keeps the deleted record id and the version that was deleted.
-- A later create with expected_record_version 0 is rejected while the tombstone
-- exists. Recreating the record requires expected_record_version equal to the
-- tombstone version, which a signed-out device no longer has.
--
-- Tombstones cascade with the account. They store no ciphertext.
--
-- Rollback: 007_sync_record_tombstones.down.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.sync_record_tombstones (
  account_id     UUID NOT NULL REFERENCES public.sync_accounts(account_id) ON DELETE CASCADE,
  record_id      UUID NOT NULL,
  record_version BIGINT NOT NULL CHECK (record_version >= 1),
  deleted_at     TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', now()),
  PRIMARY KEY (account_id, record_id)
);

ALTER TABLE public.sync_record_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_record_tombstones FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sync_record_tombstones_tenant ON public.sync_record_tombstones;
CREATE POLICY sync_record_tombstones_tenant ON public.sync_record_tombstones
  FOR ALL
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

-- Role grant is environment-specific; keep commented to match 003_sync.sql style.
-- GRANT SELECT, INSERT, UPDATE, DELETE ON public.sync_record_tombstones TO sync_app;

COMMIT;
