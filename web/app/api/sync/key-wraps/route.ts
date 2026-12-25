import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  isSyncApiEnabled,
  noStoreJson,
  readJsonBody,
  requireActiveSession,
  syncDisabledResponse
} from '@/lib/sync-auth';
import {
  MAX_SYNC_DATA_BODY_BYTES,
  MIN_WRAPPED_BYTES,
  NONCE_BYTES,
  encodeKeyWrap,
  getSyncDataStore,
  isCanonicalUuid,
  parseByteField,
  parseKdfParams,
  parsePositiveInt,
  parseWrapKind
} from '@/lib/sync-data';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const store = getSyncDataStore();
    const wraps = await store.listKeyWraps(auth.session.accountId);
    return noStoreJson({ wraps: wraps.map(encodeKeyWrap) });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}

export async function PUT(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const wrapId = body.value.wrap_id;
    const wrapKind = parseWrapKind(body.value.wrap_kind);
    const keyVersion = parsePositiveInt(body.value.key_version);
    const formatVersion = parsePositiveInt(body.value.format_version);
    const kdfParams = parseKdfParams(body.value.kdf_params);
    const nonce = parseByteField(body.value.nonce, NONCE_BYTES);
    const wrappedUmk = parseByteField(body.value.wrapped_umk);

    if (
      !isCanonicalUuid(wrapId) ||
      !wrapKind ||
      keyVersion === null ||
      formatVersion === null ||
      !kdfParams ||
      !nonce ||
      !wrappedUmk ||
      wrappedUmk.length < MIN_WRAPPED_BYTES
    ) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const row = await store.putKeyWrap(auth.session.accountId, {
      accountId: auth.session.accountId,
      wrapId,
      wrapKind,
      keyVersion,
      formatVersion,
      kdfParams,
      nonce,
      wrappedUmk
    });
    return noStoreJson({ wrap: encodeKeyWrap(row) });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}

export async function DELETE(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const wrapId = body.value.wrap_id;
    if (!isCanonicalUuid(wrapId)) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const deleted = await store.deleteKeyWrap(auth.session.accountId, wrapId);
    if (!deleted) {
      return noStoreJson(SyncAuthErrors.notFound, 404);
    }
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
