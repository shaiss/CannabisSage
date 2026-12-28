import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  isSyncApiEnabled,
  noStoreJson,
  requireActiveSession,
  syncDisabledResponse
} from '@/lib/sync-auth';
import { getSyncDataStore } from '@/lib/sync-data';

export const dynamic = 'force-dynamic';

/**
 * Hard-delete this account's sync data in one transaction via ON DELETE CASCADE
 * from sync_accounts. Does not claim backups or PITR history are erased.
 */
export async function DELETE(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const store = getSyncDataStore();
    const deleted = await store.hardDeleteAccount(auth.session.accountId);
    if (!deleted) {
      return noStoreJson(SyncAuthErrors.notFound, 404);
    }
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
