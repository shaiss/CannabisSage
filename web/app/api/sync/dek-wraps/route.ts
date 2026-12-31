import { NextRequest } from 'next/server';
import {
  SyncAuthErrors,
  clientIp,
  getCrudGlobalRateLimiter,
  getCrudIpRateLimiter,
  getCrudSubjectRateLimiter,
  isSyncApiEnabled,
  noStoreJson,
  readJsonBody,
  requireActiveSession,
  syncDisabledResponse,
  allowRate
} from '@/lib/sync-auth';
import {
  MAX_SYNC_DATA_BODY_BYTES,
  MIN_WRAPPED_BYTES,
  MAX_WRAPPED_KEY_BYTES,
  NONCE_BYTES,
  conflictResponse,
  encodeDekWrap,
  getSyncDataStore,
  parseByteField,
  parseDekSlot,
  parseKdfParams,
  parseListLimit,
  parsePgInt,
  decodeOpaqueCursor,
  encodeOpaqueCursor
} from '@/lib/sync-data';

export const dynamic = 'force-dynamic';

async function ipRateLimited(req: NextRequest, action: string): Promise<Response | null> {
  const ip = clientIp(req);
  if (!(await allowRate(getCrudIpRateLimiter(), `${action}:ip:${ip}`))) {
    return noStoreJson(SyncAuthErrors.tooMany, 429);
  }
  return null;
}

async function accountRateLimited(accountId: string, action: string): Promise<Response | null> {
  if (!(await allowRate(getCrudSubjectRateLimiter(), `${action}:account:${accountId}`))) {
    return noStoreJson(SyncAuthErrors.tooMany, 429);
  }
  if (!(await allowRate(getCrudGlobalRateLimiter(), `${action}:global`))) {
    return noStoreJson(SyncAuthErrors.tooMany, 429);
  }
  return null;
}

export async function GET(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ipLimited = await ipRateLimited(req, 'dek-wraps');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = await accountRateLimited(auth.session.accountId, 'dek-wraps');
    if (limited) return limited;

    const limit = parseListLimit(req.nextUrl.searchParams.get('limit'));
    const parsedCursor = decodeOpaqueCursor(
      auth.session.accountId,
      'dek',
      req.nextUrl.searchParams.get('cursor')
    );
    if (!parsedCursor.ok) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const page = await store.listDekWraps(auth.session.accountId, {
      limit,
      cursor: parsedCursor.cursor
    });
    return noStoreJson({
      wraps: page.items.map(encodeDekWrap),
      next_cursor: encodeOpaqueCursor(auth.session.accountId, 'dek', page.nextCursor)
    });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}

export async function PUT(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ipLimited = await ipRateLimited(req, 'dek-wraps');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = await accountRateLimited(auth.session.accountId, 'dek-wraps');
    if (limited) return limited;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const dekSlot = parseDekSlot(body.value.dek_slot);
    const umkKeyVersion = parsePgInt(body.value.umk_key_version);
    const dekKeyVersion = parsePgInt(body.value.dek_key_version);
    const formatVersion = parsePgInt(body.value.format_version);
    const kdfParams = parseKdfParams(body.value.kdf_params, 'dek');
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
      wrappedDek.length < MIN_WRAPPED_BYTES ||
      wrappedDek.length > MAX_WRAPPED_KEY_BYTES
    ) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const result = await store.putDekWrap(auth.session.accountId, {
      accountId: auth.session.accountId,
      dekSlot,
      umkKeyVersion,
      dekKeyVersion,
      formatVersion,
      kdfParams,
      nonce,
      wrappedDek
    });
    if (!result.ok) return conflictResponse();
    return noStoreJson({ wrap: encodeDekWrap(result.row) });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}

export async function DELETE(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ipLimited = await ipRateLimited(req, 'dek-wraps');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = await accountRateLimited(auth.session.accountId, 'dek-wraps');
    if (limited) return limited;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const dekSlot = parseDekSlot(body.value.dek_slot);
    const umkKeyVersion = parsePgInt(body.value.umk_key_version);
    const dekKeyVersion = parsePgInt(body.value.dek_key_version);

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
