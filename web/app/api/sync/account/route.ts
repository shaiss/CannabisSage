import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  clientIp,
  dummyVerifyAuthProof,
  getAccountProbeGlobalRateLimiter,
  getAccountProbeIpRateLimiter,
  getAccountProbeSubjectRateLimiter,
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
      // Confirm deletion only with the recovery-derived subject and proof so
      // a bare account UUID is not an unauthenticated existence oracle.
      // Bound this proof check like login: IP + global + subject limiters, and
      // dummy-verify unknown subjects so timing matches a real check.
      if (!(await allowRate(getAccountProbeIpRateLimiter(), `account-probe:ip:${ip}`))) {
        return noStoreJson(SyncAuthErrors.tooMany, 429);
      }
      if (!(await allowRate(getAccountProbeGlobalRateLimiter(), 'account-probe:global'))) {
        return noStoreJson(SyncAuthErrors.tooMany, 429);
      }
      const probe = await readJsonBody(req);
      if (!probe.ok) return auth.response;
      const authSubject = probe.value.auth_subject;
      const authProof = parseAuthProof(probe.value.auth_proof);
      if (!isValidAuthSubject(authSubject) || !authProof) return auth.response;
      if (
        !(await allowRate(
          getAccountProbeSubjectRateLimiter(),
          `account-probe:subject:${authSubject}`
        ))
      ) {
        return noStoreJson(SyncAuthErrors.tooMany, 429);
      }
      const authStore = getAuthStore();
      const verifier = await authStore.lookupSubject(authSubject);
      if (!verifier) {
        const deleted = await authStore.lookupDeletedSubject(authSubject);
        if (!deleted) {
          await dummyVerifyAuthProof();
          // Unknown live and deleted subject: do not report 404. A rotated-away
          // subject must not look like a successful wipe.
          return noStoreJson(SyncAuthErrors.unauthorized, 401);
        }
        const deletedProofOk = await verifyAuthProof(
          authProof,
          deleted.verifierSalt,
          deleted.verifierHash
        );
        if (!deletedProofOk) return noStoreJson(SyncAuthErrors.unauthorized, 401);
        if (
          isCanonicalUuid(probe.value.account_id) &&
          probe.value.account_id !== deleted.accountId
        ) {
          return noStoreJson(SyncAuthErrors.unauthorized, 401);
        }
        // A remembered subject is not proof of wipe if the account is still
        // live (for example remember succeeded and hard-delete then failed).
        const stillExists = await getSyncDataStore().accountExists(deleted.accountId);
        if (stillExists) return noStoreJson(SyncAuthErrors.unauthorized, 401);
        return noStoreJson(SyncAuthErrors.notFound, 404);
      }
      const proofOk = await verifyAuthProof(
        authProof,
        verifier.verifierSalt,
        verifier.verifierHash
      );
      if (!proofOk) return noStoreJson(SyncAuthErrors.unauthorized, 401);
      const accountId = verifier.accountId;
      if (
        isCanonicalUuid(probe.value.account_id) &&
        probe.value.account_id !== accountId
      ) {
        return noStoreJson(SyncAuthErrors.unauthorized, 401);
      }
      const exists = await getSyncDataStore().accountExists(accountId);
      if (!exists) return noStoreJson(SyncAuthErrors.notFound, 404);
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

    await authStore.rememberDeletedSubject({
      authSubject,
      accountId: auth.session.accountId,
      verifierSalt: verifier.verifierSalt,
      verifierHash: verifier.verifierHash
    });
    const store = getSyncDataStore();
    let deleted = false;
    try {
      deleted = await store.hardDeleteAccount(auth.session.accountId);
    } catch (hardDeleteErr) {
      await authStore.forgetDeletedSubject(authSubject);
      throw hardDeleteErr;
    }
    if (!deleted) {
      await authStore.forgetDeletedSubject(authSubject);
      return noStoreJson(SyncAuthErrors.notFound, 404);
    }
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
