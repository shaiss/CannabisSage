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
  MIN_CIPHERTEXT_BYTES,
  NONCE_BYTES,
  conflictResponse,
  encodeRecord,
  getSyncDataStore,
  isCanonicalUuid,
  parseByteField,
  parseDekSlot,
  parseUuidListCursor,
  parseRecordListLimit,
  fitRecordPageBytes,
  parseNonNegativeInt,
  parsePgInt,
  parsePositiveInt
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
    const ipLimited = ipRateLimited(req, 'records');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = accountRateLimited(auth.session.accountId, 'records');
    if (limited) return limited;

    const limit = parseRecordListLimit(req.nextUrl.searchParams.get('limit'));
    const parsedCursor = parseUuidListCursor(req.nextUrl.searchParams.get('cursor'));
    if (!parsedCursor.ok) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const page = await store.listRecords(auth.session.accountId, {
      limit,
      cursor: parsedCursor.cursor
    });
    const fitted = fitRecordPageBytes(
      page.items.map(encodeRecord),
      page.nextCursor
    );
    return noStoreJson({
      records: fitted.records,
      next_cursor: fitted.next_cursor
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
    const ipLimited = ipRateLimited(req, 'records');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = accountRateLimited(auth.session.accountId, 'records');
    if (limited) return limited;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const recordId = body.value.record_id;
    const dekSlot = parseDekSlot(body.value.dek_slot);
    const keyVersion = parsePgInt(body.value.key_version);
    const formatVersion = parsePgInt(body.value.format_version);
    const recordVersion = parsePositiveInt(body.value.record_version);
    const expectedRecordVersion = parseNonNegativeInt(
      body.value.expected_record_version
    );
    const nonce = parseByteField(body.value.nonce, NONCE_BYTES);
    const ciphertext = parseByteField(body.value.ciphertext);

    if (
      !isCanonicalUuid(recordId) ||
      dekSlot === null ||
      keyVersion === null ||
      formatVersion === null ||
      recordVersion === null ||
      expectedRecordVersion === null ||
      !nonce ||
      !ciphertext ||
      ciphertext.length < MIN_CIPHERTEXT_BYTES
    ) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const result = await store.putRecord(auth.session.accountId, {
      recordId,
      dekSlot,
      keyVersion,
      formatVersion,
      recordVersion,
      expectedRecordVersion,
      nonce,
      ciphertext
    });
    if (!result.ok) {
      return conflictResponse();
    }
    return noStoreJson({ record: encodeRecord(result.row) });
  } catch {
    return noStoreJson(SyncAuthErrors.server, 500);
  }
}

export async function DELETE(req: NextRequest) {
  if (!isSyncApiEnabled()) {
    return syncDisabledResponse();
  }

  try {
    const ipLimited = ipRateLimited(req, 'records');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = accountRateLimited(auth.session.accountId, 'records');
    if (limited) return limited;

    const body = await readJsonBody(req, MAX_SYNC_DATA_BODY_BYTES);
    if (!body.ok) return body.response;

    const recordId = body.value.record_id;
    const expectedRecordVersion = parsePositiveInt(body.value.expected_record_version);
    if (!isCanonicalUuid(recordId) || expectedRecordVersion === null) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    const result = await store.deleteRecord(
      auth.session.accountId,
      recordId,
      expectedRecordVersion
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
