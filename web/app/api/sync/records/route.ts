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
  MIN_CIPHERTEXT_BYTES,
  NONCE_BYTES,
  conflictResponse,
  encodeRecord,
  getSyncDataStore,
  isCanonicalUuid,
  parseByteField,
  parseDekSlot,
  parseRecordListLimit,
  fitRecordPageBytes,
  parseNonNegativeInt,
  parsePgInt,
  parsePositiveInt,
  decodeOpaqueCursor,
  encodeOpaqueCursor,
  MAX_RECORDS_PER_ACCOUNT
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
    const ipLimited = await ipRateLimited(req, 'records');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = await accountRateLimited(auth.session.accountId, 'records');
    if (limited) return limited;

    const limit = parseRecordListLimit(req.nextUrl.searchParams.get('limit'));
    const parsedCursor = decodeOpaqueCursor(
      auth.session.accountId,
      'uuid',
      req.nextUrl.searchParams.get('cursor')
    );
    const parsedTombstoneCursor = decodeOpaqueCursor(
      auth.session.accountId,
      'uuid',
      req.nextUrl.searchParams.get('tombstone_cursor')
    );
    if (!parsedCursor.ok || !parsedTombstoneCursor.ok) {
      return noStoreJson(SyncAuthErrors.badRequest, 400);
    }

    const store = getSyncDataStore();
    // A request that continues only one list must not restart the other.
    // The first page sends neither cursor and returns both first pages.
    const recordCursor = req.nextUrl.searchParams.get('cursor');
    const tombstoneCursor = req.nextUrl.searchParams.get('tombstone_cursor');
    const pageRecords = !tombstoneCursor || Boolean(recordCursor);
    const pageTombstones = !recordCursor || Boolean(tombstoneCursor);

    let fitted = {
      records: [] as Array<Record<string, unknown>>,
      next_cursor: null as string | null
    };
    if (pageRecords) {
      const page = await store.listRecords(auth.session.accountId, {
        limit,
        cursor: parsedCursor.cursor
      });
      fitted = fitRecordPageBytes(
        page.items.map(encodeRecord),
        page.nextCursor
      );
    }
    let fittedTombstones = {
      records: [] as Array<Record<string, unknown>>,
      next_cursor: null as string | null
    };
    if (pageTombstones) {
      const tombstonePage = await store.listRecordTombstones(auth.session.accountId, {
        limit,
        cursor: parsedTombstoneCursor.cursor
      });
      fittedTombstones = fitRecordPageBytes(
        tombstonePage.items.map((row) => ({
          record_id: row.recordId,
          record_version: row.recordVersion
        })),
        tombstonePage.nextCursor
      );
    }
    return noStoreJson({
      records: fitted.records,
      next_cursor: encodeOpaqueCursor(auth.session.accountId, 'uuid', fitted.next_cursor),
      tombstones: fittedTombstones.records,
      tombstone_next_cursor: encodeOpaqueCursor(
        auth.session.accountId,
        'uuid',
        fittedTombstones.next_cursor
      )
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
    const ipLimited = await ipRateLimited(req, 'records');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = await accountRateLimited(auth.session.accountId, 'records');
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
    const restoreDeleted = body.value.restore_deleted === true;
    const nonce = parseByteField(body.value.nonce, NONCE_BYTES);
    const ciphertext = parseByteField(body.value.ciphertext);

    if (
      !isCanonicalUuid(recordId) ||
      dekSlot === null ||
      keyVersion === null ||
      formatVersion === null ||
      recordVersion === null ||
      expectedRecordVersion === null ||
      (body.value.restore_deleted !== undefined &&
        body.value.restore_deleted !== true &&
        body.value.restore_deleted !== false) ||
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
      ciphertext,
      restoreDeleted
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
    const ipLimited = await ipRateLimited(req, 'records');
    if (ipLimited) return ipLimited;

    const auth = await requireActiveSession(req);
    if (!auth.ok) return auth.response;

    const limited = await accountRateLimited(auth.session.accountId, 'records');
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
