import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  VERIFIER_SALT_BYTES,
  getAuthStore,
  getGlobalRateLimiter,
  getIpRateLimiter,
  getSubjectRateLimiter,
  hashAuthProof,
  isSyncApiEnabled,
  isUniqueViolation,
  isValidAuthSubject,
  noStoreJson,
  parseAuthProof,
  clientIp,
  readJsonBody,
  syncDisabledResponse,
  allowRate
} from '@/lib/sync-auth';
import { randomBytes } from 'crypto';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  // Fail closed before any DB or body work unless explicitly enabled.
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ip = clientIp(req);
    if (!(await allowRate(getIpRateLimiter(), `register:ip:${ip}`))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    if (!(await allowRate(getGlobalRateLimiter(), 'register:global'))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const body = await readJsonBody(req);
    if (!body.ok) return body.response;

    const authSubject = body.value.auth_subject;
    const authProof = parseAuthProof(body.value.auth_proof);

    if (!isValidAuthSubject(authSubject) || !authProof) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    if (!(await allowRate(getSubjectRateLimiter(), `register:subject:${authSubject}`))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const store = getAuthStore();
    const existing = await store.lookupSubject(authSubject);
    if (existing) {
      return noStoreJson(SyncAuthErrors.conflict, 409);
    }

    const salt = randomBytes(VERIFIER_SALT_BYTES);
    const hash = await hashAuthProof(authProof, salt);
    const { accountId } = await store.registerAccount({
      authSubject,
      verifierSalt: salt,
      verifierHash: hash
    });

    return noStoreJson({ account_id: accountId, auth_subject: authSubject }, 201);
  } catch (err) {
    if (isUniqueViolation(err)) {
      return noStoreJson(SyncAuthErrors.conflict, 409);
    }
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
