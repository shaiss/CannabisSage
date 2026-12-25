import { NextRequest } from 'next/server';
import {
  MAX_ACTIVE_SESSIONS,
  SyncAuthErrors,
  createBearerToken,
  dummyVerifyAuthProof,
  getAuthStore,
  getGlobalRateLimiter,
  getIpRateLimiter,
  getSubjectRateLimiter,
  isSyncApiEnabled,
  isValidAuthSubject,
  noStoreJson,
  parseAuthProof,
  clientIp,
  readJsonBody,
  sessionExpiryFromNow,
  syncDisabledResponse,
  verifyAuthProof
} from '@/lib/sync-auth';

export const dynamic = 'force-dynamic';

/**
 * Constant-shape 401 for unknown auth_subject and bad auth_proof.
 * Runs a dummy scrypt verify on unknown subjects so timing matches.
 */
async function unauthorizedConstant(): Promise<Response> {
  return noStoreJson(SyncAuthErrors.unauthorized, 401);
}

export async function POST(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    if (!getGlobalRateLimiter().check('login:global')) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const ip = clientIp(req);
    if (!getIpRateLimiter().check(`login:ip:${ip}`)) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const body = await readJsonBody(req);
    if (!body.ok) return body.response;

    const authSubject = body.value.auth_subject;
    const authProof = parseAuthProof(body.value.auth_proof);

    if (!isValidAuthSubject(authSubject) || !authProof) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    if (!getSubjectRateLimiter().check(`login:subject:${authSubject}`)) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const store = getAuthStore();
    const verifier = await store.lookupSubject(authSubject);

    if (!verifier) {
      await dummyVerifyAuthProof();
      return unauthorizedConstant();
    }

    const ok = await verifyAuthProof(
      authProof,
      verifier.verifierSalt,
      verifier.verifierHash
    );
    if (!ok) {
      return unauthorizedConstant();
    }

    // Cap active sessions at MAX_ACTIVE_SESSIONS by pruning oldest first.
    const active = await store.countActiveSessions(verifier.accountId);
    if (active >= MAX_ACTIVE_SESSIONS) {
      await store.pruneOldestSessions(verifier.accountId, MAX_ACTIVE_SESSIONS - 1);
    }

    const { token, tokenHash } = createBearerToken();
    const expiresAt = sessionExpiryFromNow();
    const { sessionId } = await store.createSession({
      accountId: verifier.accountId,
      tokenHash,
      expiresAt
    });

    return noStoreJson({
      token,
      token_type: 'Bearer',
      expires_at: expiresAt.toISOString(),
      account_id: verifier.accountId,
      session_id: sessionId
    });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
