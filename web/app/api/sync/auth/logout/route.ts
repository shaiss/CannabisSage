import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  clientIp,
  extractBearerToken,
  getAuthStore,
  getGlobalRateLimiter,
  getIpRateLimiter,
  hashBearerToken,
  isSyncApiEnabled,
  noStoreJson,
  requireActiveSession,
  syncDisabledResponse,
  allowRate
} from '@/lib/sync-auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ip = clientIp(req);
    if (!(await allowRate(getIpRateLimiter(), `logout:ip:${ip}`))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    // Charge the shared logout budget only after a valid session is confirmed,
    // so anonymous traffic cannot exhaust logout for everyone.
    if (!(await allowRate(getGlobalRateLimiter(), 'logout:global'))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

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
