import { NextRequest } from 'next/server';
import { randomBytes } from 'crypto';
import {
  SyncAuthErrors,
  VERIFIER_SALT_BYTES,
  getAuthStore,
  getGlobalRateLimiter,
  getIpRateLimiter,
  getSubjectRateLimiter,
  hashAuthProof,
  isSyncApiEnabled,
  isValidAuthSubject,
  noStoreJson,
  parseAuthProof,
  readJsonBody,
  requireActiveSession,
  clientIp,
  syncDisabledResponse,
  verifyAuthProof,
  allowRate
} from '@/lib/sync-auth';

export const dynamic = 'force-dynamic';

/**
 * Compromise rotation: valid bearer session + current auth_proof + new_auth_proof.
 * Updates verifier_salt/verifier_hash and revokes all other sessions in one
 * store transaction (WHERE account_id = $1 AND session_id <> $2).
 *
 * auth_subject is required for exact-match verifier lookup (no enumeration).
 */
export async function POST(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ip = clientIp(req);
    if (!(await allowRate(getIpRateLimiter(), `rotate:ip:${ip}`))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    if (!(await allowRate(getSubjectRateLimiter(), `rotate:account:${auth.session.accountId}`))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    if (!(await allowRate(getGlobalRateLimiter(), 'rotate:global'))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const body = await readJsonBody(req);
    if (!body.ok) return body.response;

    const authSubject = body.value.auth_subject;
    const currentProof = parseAuthProof(body.value.auth_proof);
    const newProof = parseAuthProof(body.value.new_auth_proof);
    const newAuthSubject =
      body.value.new_auth_subject == null ? null : body.value.new_auth_subject;

    if (!isValidAuthSubject(authSubject) || !currentProof || !newProof) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }
    if (newAuthSubject != null && !isValidAuthSubject(newAuthSubject)) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    if (currentProof.equals(newProof)) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getAuthStore();
    const row = await store.lookupSubject(authSubject);
    if (!row || row.accountId !== auth.session.accountId) {
      return noStoreJson(SyncAuthErrors.unauthorized, 401);
    }

    const ok = await verifyAuthProof(currentProof, row.verifierSalt, row.verifierHash);
    if (!ok) {
      return noStoreJson(SyncAuthErrors.unauthorized, 401);
    }

    const salt = randomBytes(VERIFIER_SALT_BYTES);
    const hash = await hashAuthProof(newProof, salt);

    const rotated = await store.rotateVerifier({
      accountId: auth.session.accountId,
      keepSessionId: auth.session.sessionId,
      expectedVerifierHash: row.verifierHash,
      verifierSalt: salt,
      verifierHash: hash,
      newAuthSubject: newAuthSubject
    });
    if (!rotated) {
      return noStoreJson(SyncAuthErrors.unauthorized, 401);
    }

    return noStoreJson({ ok: true, account_id: auth.session.accountId });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
