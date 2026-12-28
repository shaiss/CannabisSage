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
  syncDisabledResponse
} from '@/lib/sync-auth';
import {
  MAX_SYNC_DATA_BODY_BYTES,
  MIN_WRAPPED_BYTES,
  NONCE_BYTES,
  conflictResponse,
  encodeKeyWrap,
  getSyncDataStore,
  isCanonicalUuid,
  parseByteField,
  parseKdfParams,
  parseListLimit,
  parseUuidListCursor,
  parsePgInt,
  parseWrapKind
} from '@/lib/sync-data';

export const dynamic = 'force-dynamic';

function ipRateLimited(req: NextRequest, action: string): Response | null {
  const ip = clientIp(req);
  if (!getCrudIpRateLimiter().check(`${action}:ip:${ip}`)) {
    return noStoreJson(SyncAuthErrors.tooMany, 429);
  }
  return null;
}

function accountRateLimited(accountId: string, action: string): Response | null {
  if (!getCrudSubjectRateLimiter().check(`${action}:account:${accountId}`)) {
    return noStoreJson(SyncAuthErrors.tooMany, 429);
  }
  if (!getCrudGlobalRateLimiter().check(`${action}:global`)) {
    return noStoreJson(SyncAuthErrors.tooMany, 429);
  }
  return null;
}

export async function GET(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ipLimited = ipRateLimited(req, 'key-wraps');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = accountRateLimited(auth.session.accountId, 'key-wraps');
    if (limited) return limited;

    const limit = parseListLimit(req.nextUrl.searchParams.get('limit'));
    const parsedCursor = parseUuidListCursor(req.nextUrl.searchParams.get('cursor'));
    if (!parsedCursor.ok) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const page = await store.listKeyWraps(auth.session.accountId, {
      limit,
      cursor: parsedCursor.cursor
    });
    return noStoreJson({
      wraps: page.items.map(encodeKeyWrap),
      next_cursor: page.nextCursor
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
    const ipLimited = ipRateLimited(req, 'key-wraps');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = accountRateLimited(auth.session.accountId, 'key-wraps');
    if (limited) return limited;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const wrapId = body.value.wrap_id;
    const wrapKind = parseWrapKind(body.value.wrap_kind);
    const keyVersion = parsePgInt(body.value.key_version);
    const formatVersion = parsePgInt(body.value.format_version);
    const kdfParams = wrapKind
      ? parseKdfParams(
          body.value.kdf_params,
          wrapKind === 'passphrase' ? 'passphrase' : 'recovery'
        )
      : null;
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
    const result = await store.putKeyWrap(auth.session.accountId, {
      accountId: auth.session.accountId,
      wrapId,
      wrapKind,
      keyVersion,
      formatVersion,
      kdfParams,
      nonce,
      wrappedUmk
    });
    if (!result.ok) return conflictResponse();
    return noStoreJson({ wrap: encodeKeyWrap(result.row) });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}

export async function DELETE(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ipLimited = ipRateLimited(req, 'key-wraps');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = accountRateLimited(auth.session.accountId, 'key-wraps');
    if (limited) return limited;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const wrapId = body.value.wrap_id;
    const keyVersion = parsePgInt(body.value.key_version);
    if (!isCanonicalUuid(wrapId) || keyVersion === null) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const result = await store.deleteKeyWrap(
      auth.session.accountId,
      wrapId,
      keyVersion
    );
    if (!result.ok && 'conflict' in result && result.conflict) {
      return conflictResponse();
    }
    if (!result.ok) {
      return noStoreJson(SyncAuthErrors.notFound, 404);
    }
    return noStoreJson({ ok: true });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}
