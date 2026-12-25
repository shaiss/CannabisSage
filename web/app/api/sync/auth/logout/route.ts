import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  getAuthStore,
  isSyncApiEnabled,
  noStoreJson,
  requireActiveSession,
  syncDisabledResponse
} from '@/lib/sync-auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    await getAuthStore().revokeSession(auth.session.sessionId);
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
