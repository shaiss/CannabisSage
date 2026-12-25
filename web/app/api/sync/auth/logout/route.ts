import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  extractBearerToken,
  getAuthStore,
  hashBearerToken,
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

    const store = getAuthStore();
    const revoked = await store.revokeSession(
      auth.session.sessionId,
      auth.session.accountId
    );
    if (!revoked) {
      // A concurrent logout, rotation, or prune may have revoked the row
      // after the lookup. That outcome is already logged out.
      const token = extractBearerToken(req);
      if (token) {
        const again = await store.lookupSession(hashBearerToken(token));
        if (!again || again.revokedAt) {
          return noStoreJson({ ok: true });
        }
      }
      return noStoreJson(SyncAuthErrors.server, 500);
    }
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
