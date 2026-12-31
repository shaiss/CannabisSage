import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  clientIp,
  getAuthStore,
  getCrudGlobalRateLimiter,
  getCrudIpRateLimiter,
  getCrudSubjectRateLimiter,
  isSyncApiEnabled,
  isValidAuthSubject,
  noStoreJson,
  parseAuthProof,
  readJsonBody,
  requireActiveSession,
  verifyAuthProof,
  allowRate
} from '@/lib/sync-auth';
import { getSyncDataStore, isCanonicalUuid } from '@/lib/sync-data';

export const dynamic = 'force-dynamic';

/**
 * Hard-delete this account's sync data in one transaction via ON DELETE CASCADE
 * from sync_accounts. Requires bearer session AND auth_proof confirmation so a
 * stolen bearer token alone cannot wipe the account.
 * Does not claim backups or PITR history are erased.
 */
export async function DELETE(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    // Keep the disabled gate closed, and use a body the delete client can
    // tell apart from a confirmed missing account.
    return noStoreJson({ error: 'unavailable' }, 404);
  }

  try {
    const ip = clientIp(req);
    if (!(await allowRate(getCrudIpRateLimiter(), `account:ip:${ip}`))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const auth = await requireActiveSession(req);
    if (!auth.ok) {
      // A lost delete response can leave the client with a dead session.
      // Report 404 only when that account row is already gone. A missing
      // subject alone is not enough, because rotation can replace the subject
      // while the account remains.
      const probe = await readJsonBody(req);
      if (probe.ok && isCanonicalUuid(probe.value.account_id)) {
        const exists = await getSyncDataStore().accountExists(probe.value.account_id);
        if (!exists) return noStoreJson(SyncAuthErrors.notFound, 404);
      }
      return auth.response;
    }

    if (!(await allowRate(getCrudSubjectRateLimiter(), `account:account:${auth.session.accountId}`))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }
    if (!(await allowRate(getCrudGlobalRateLimiter(), 'account:global'))) {
      return noStoreJson(SyncAuthErrors.tooMany, 429);
    }

    const body = await readJsonBody(req);
    if (!body.ok) return body.response;

    const authSubject = body.value.auth_subject;
    const authProof = parseAuthProof(body.value.auth_proof);
    if (!isValidAuthSubject(authSubject) || !authProof) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const authStore = getAuthStore();
    const verifier = await authStore.lookupSubject(authSubject);
    if (!verifier || verifier.accountId !== auth.session.accountId) {
      return noStoreJson(SyncAuthErrors.unauthorized, 401);
    }

    const proofOk = await verifyAuthProof(
      authProof,
      verifier.verifierSalt,
      verifier.verifierHash
    );
    if (!proofOk) {
      return noStoreJson(SyncAuthErrors.unauthorized, 401);
    }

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
