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
  encodeDekWrap,
  getSyncDataStore,
  parseByteField,
  parseDekSlot,
  parseKdfParams,
  parsePositiveInt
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
    const wraps = await store.listDekWraps(auth.session.accountId);
    return noStoreJson({ wraps: wraps.map(encodeDekWrap) });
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

    const dekSlot = parseDekSlot(body.value.dek_slot);
    const umkKeyVersion = parsePositiveInt(body.value.umk_key_version);
    const dekKeyVersion = parsePositiveInt(body.value.dek_key_version);
    const formatVersion = parsePositiveInt(body.value.format_version);
    const kdfParams = parseKdfParams(body.value.kdf_params);
    const nonce = parseByteField(body.value.nonce, NONCE_BYTES);
    const wrappedDek = parseByteField(body.value.wrapped_dek);

    if (
      dekSlot === null ||
      umkKeyVersion === null ||
      dekKeyVersion === null ||
      formatVersion === null ||
      !kdfParams ||
      !nonce ||
      !wrappedDek ||
      wrappedDek.length < MIN_WRAPPED_BYTES
    ) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const row = await store.putDekWrap(auth.session.accountId, {
      accountId: auth.session.accountId,
      dekSlot,
      umkKeyVersion,
      dekKeyVersion,
      formatVersion,
      kdfParams,
      nonce,
      wrappedDek
    });
    return noStoreJson({ wrap: encodeDekWrap(row) });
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

    const dekSlot = parseDekSlot(body.value.dek_slot);
    const umkKeyVersion = parsePositiveInt(body.value.umk_key_version);
    const dekKeyVersion = parsePositiveInt(body.value.dek_key_version);

    if (dekSlot === null || umkKeyVersion === null || dekKeyVersion === null) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const deleted = await store.deleteDekWrap(
      auth.session.accountId,
      dekSlot,
      umkKeyVersion,
      dekKeyVersion
    );
    if (!deleted) {
      return noStoreJson(SyncAuthErrors.notFound, 404);
    }
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
