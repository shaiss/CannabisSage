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
      if (!isCanonicalUuid(probe.value.account_id)) {
        return noStoreJson(SyncAuthErrors.badRequest, 400);
      }
      const requestedAccountId = probe.value.account_id;
      const verifier = await authStore.lookupSubject(authSubject);
      if (!verifier) {
        const deleted = await authStore.lookupDeletedSubject(
          authSubject,
          requestedAccountId
        );
        if (!deleted) {
          await dummyVerifyAuthProof();
          // Unknown live and deleted subject: do not report success. A rotated-away
          // subject must not look like a successful wipe.
          return noStoreJson(SyncAuthErrors.unauthorized, 401);
        }
        const deletedProofOk = await verifyAuthProof(
          authProof,
          deleted.verifierSalt,
          deleted.verifierHash
        );
        if (!deletedProofOk) return noStoreJson(SyncAuthErrors.unauthorized, 401);
        if (requestedAccountId !== deleted.accountId) {
          return noStoreJson(SyncAuthErrors.unauthorized, 401);
        }
        // A remembered subject is not proof of wipe if the account is still
        // live (for example remember succeeded and hard-delete then failed).
        const stillExists = await getSyncDataStore().accountExists(deleted.accountId);
        if (stillExists) return noStoreJson(SyncAuthErrors.unauthorized, 401);
        return noStoreJson({ ok: true });
      }
      const accountId = verifier.accountId;
      if (requestedAccountId !== accountId) {
        // The subject may have been registered again after an earlier delete.
        // Check the earlier marker before the live verifier, because the new
        // account can use a different proof.
        const deleted = await authStore.lookupDeletedSubject(
          authSubject,
          requestedAccountId
        );
        if (deleted && deleted.accountId === requestedAccountId) {
          const deletedProofOk = await verifyAuthProof(
            authProof,
            deleted.verifierSalt,
            deleted.verifierHash
          );
          if (!deletedProofOk) return noStoreJson(SyncAuthErrors.unauthorized, 401);
          const stillExists = await getSyncDataStore().accountExists(deleted.accountId);
          if (stillExists) return noStoreJson(SyncAuthErrors.unauthorized, 401);
          return noStoreJson({ ok: true });
        }
        await dummyVerifyAuthProof();
        return noStoreJson(SyncAuthErrors.unauthorized, 401);
      }
      const proofOk = await verifyAuthProof(
        authProof,
        verifier.verifierSalt,
        verifier.verifierHash
      );
      if (!proofOk) return noStoreJson(SyncAuthErrors.unauthorized, 401);
      const exists = await getSyncDataStore().accountExists(accountId);
      if (!exists) return noStoreJson({ ok: true });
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

    const deleted = await authStore.deleteAccountRememberingSubject({
      authSubject,
      accountId: auth.session.accountId,
      verifierHash: verifier.verifierHash
    });
    if (!deleted) {
      // False can mean the verifier changed or the account row was not deleted.
      // Only a missing account is a confirmed wipe.
      const stillExists = await getSyncDataStore().accountExists(auth.session.accountId);
      if (stillExists) return noStoreJson(SyncAuthErrors.unauthorized, 401);
      return noStoreJson({ ok: true });
    }
    // Postgres cascades ciphertext with the account. Memory smoke stores keep
    // data separate, so attempt the data wipe after a successful auth deletion.
    // The account row is already gone if this follow-up fails.
    try {
      await getSyncDataStore().hardDeleteAccount(auth.session.accountId);
    } catch {
      // Confirmed wipe already committed.
    }
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
