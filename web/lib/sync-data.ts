import { createHmac, createHash, timingSafeEqual } from 'crypto';
import { getSyncDb, type SyncSql } from './sync-db';
import {
  base64UrlDecode,
  base64UrlEncode,
  noStoreJson,
  SyncAuthErrors
} from './sync-auth';
import { NextResponse } from 'next/server';

/** Record / wrap JSON bodies: padded ciphertext up to 64 KiB + tag + encoding headroom. */
export const MAX_SYNC_DATA_BODY_BYTES = 96 * 1024;
export const NONCE_BYTES = 12;
export const MIN_WRAPPED_BYTES = 48;
export const MIN_CIPHERTEXT_BYTES = 1040;
/** Cursor list pages: default 50, hard cap 100 (keeps responses under host body limits). */
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 100;
/** Record pages stay small enough for Vercel's 4.5 MB response cap. */
export const MAX_RECORD_LIST_LIMIT = 32;
export const MAX_RECORD_PAGE_BYTES = Math.floor(2.5 * 1024 * 1024);
export const PBKDF2_MIN_ITERATIONS = 600000;
export const PBKDF2_MAX_ITERATIONS = 10000000;
export const SALT_B64URL_LENGTH = 22; // 16 bytes base64url-unpadded
/** Hard cap on wrapped UMK / DEK ciphertext bytes (32-byte key + 16-byte tag + headroom). */
export const MAX_WRAPPED_KEY_BYTES = 128;
/** Per-account live record quota (ciphertext rows, not including wraps). */
export const MAX_RECORDS_PER_ACCOUNT = 256;
/** Reject repeated identical list cursors that would loop forever. */
export const MAX_IDENTICAL_CURSOR_REPEATS = 2;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type KeyWrapRow = {
  accountId: string;
  wrapId: string;
  wrapKind: 'passphrase' | 'recovery';
  keyVersion: number;
  formatVersion: number;
  kdfParams: Record<string, unknown>;
  nonce: Buffer;
  wrappedUmk: Buffer;
};

export type DekWrapRow = {
  accountId: string;
  dekSlot: number;
  umkKeyVersion: number;
  dekKeyVersion: number;
  formatVersion: number;
  kdfParams: Record<string, unknown>;
  nonce: Buffer;
  wrappedDek: Buffer;
};

export type SyncRecordRow = {
  accountId: string;
  recordId: string;
  dekSlot: number;
  keyVersion: number;
  recordVersion: number;
  formatVersion: number;
  nonce: Buffer;
  ciphertext: Buffer;
  serverWrittenAt: Date;
};

export type ListPage<T> = {
  items: T[];
  nextCursor: string | null;
};

export type SyncDataStore = {
  listKeyWraps(
    accountId: string,
    opts?: { limit?: number; cursor?: string | null }
  ): Promise<ListPage<KeyWrapRow>>;
  /**
   * Upsert a key wrap. Rejects with conflict when the new key_version would
   * downgrade an existing wrap_id, or when another wrap_id already occupies
   * the same wrap_kind and key_version.
   */
  putKeyWrap(
    accountId: string,
    row: KeyWrapRow
  ): Promise<{ ok: true; row: KeyWrapRow } | { ok: false; conflict: true }>;
  /**
   * Delete only when the current key_version matches expectedKeyVersion.
   */
  deleteKeyWrap(
    accountId: string,
    wrapId: string,
    expectedKeyVersion: number
  ): Promise<{ ok: true } | { ok: false; notFound: true } | { ok: false; conflict: true }>;
  listDekWraps(
    accountId: string,
    opts?: { limit?: number; cursor?: string | null }
  ): Promise<ListPage<DekWrapRow>>;
  /**
   * Insert/upsert a DEK wrap. Rejects with conflict when a higher
   * (umk_key_version, dek_key_version) already exists for the same slot,
   * or when the exact tuple already stores a different nonce.
   */
  putDekWrap(
    accountId: string,
    row: DekWrapRow
  ): Promise<{ ok: true; row: DekWrapRow } | { ok: false; conflict: true }>;
  deleteDekWrap(
    accountId: string,
    dekSlot: number,
    umkKeyVersion: number,
    dekKeyVersion: number
  ): Promise<boolean>;
  listRecords(
    accountId: string,
    opts?: { limit?: number; cursor?: string | null }
  ): Promise<ListPage<SyncRecordRow>>;
  /**
   * Insert (expected=0, version=1) or update when current version matches
   * expected_record_version. Returns 'conflict' on stale version / bad create,
   * or when this slot already has a newer DEK generation.
   */
  putRecord(
    accountId: string,
    input: {
      recordId: string;
      dekSlot: number;
      keyVersion: number;
      formatVersion: number;
      recordVersion: number;
      expectedRecordVersion: number;
      nonce: Buffer;
      ciphertext: Buffer;
      restoreDeleted?: boolean;
    }
  ): Promise<{ ok: true; row: SyncRecordRow } | { ok: false; conflict: true }>;
  /**
   * Tombstones for records this account deleted. A create with
   * expected_record_version 0 is rejected while a tombstone exists.
   */
  listRecordTombstones(
    accountId: string,
    opts?: { limit?: number; cursor?: string | null }
  ): Promise<{
    items: Array<{ recordId: string; recordVersion: number }>;
    nextCursor: string | null;
  }>;
  /**
   * Delete only when the current record_version matches expectedRecordVersion.
   * Returns not_found when the row is absent, conflict when the version differs.
   */
  deleteRecord(
    accountId: string,
    recordId: string,
    expectedRecordVersion: number
  ): Promise<{ ok: true } | { ok: false; notFound: true } | { ok: false; conflict: true }>;
  /** Hard-delete the account row; child sync_* (and auth) rows cascade. */
  hardDeleteAccount(accountId: string): Promise<boolean>;
  /** True when the sync account row is still present. */
  accountExists(accountId: string): Promise<boolean>;
};

let injectedStore: SyncDataStore | null = null;

export function setSyncDataStoreForTests(store: SyncDataStore | null): void {
  injectedStore = store;
}

export function getSyncDataStore(): SyncDataStore {
  return injectedStore ?? createDbSyncDataStore();
}

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** PostgreSQL INTEGER upper bound for key/format/DEK version columns. */
export const PG_INT4_MAX = 2147483647;

export function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return null;
  }
  return value;
}

/** Positive integers that fit a PostgreSQL INTEGER column. */
export function parsePgInt(value: unknown): number | null {
  const n = parsePositiveInt(value);
  if (n === null || n > PG_INT4_MAX) return null;
  return n;
}

export function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function recordLock(
  sql: SyncSql,
  accountId: string,
  recordId: string
): ReturnType<SyncSql> {
  // Serialize create/update/delete for one record id. A missing-row SELECT
  // takes no row lock, so without this a concurrent insert can land between
  // the read and the versioned delete.
  return sql`SELECT pg_advisory_xact_lock(hashtext(${accountId}), hashtext(${recordId}))`;
}

function dekSlotLock(
  sql: SyncSql,
  accountId: string,
  dekSlot: number
): ReturnType<SyncSql> {
  // Serialize DEK wrap writes for one slot. Distinct version tuples use
  // different primary keys, so NOT EXISTS alone cannot stop a concurrent
  // lower-version insert from committing beside a higher version.
  const slotKey = 'dek-slot:' + String(dekSlot);
  return sql`SELECT pg_advisory_xact_lock(hashtext(${accountId}), hashtext(${slotKey}))`;
}

export function parseDekSlot(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 32767) {
    return null;
  }
  return value;
}

export function parseWrapKind(value: unknown): 'passphrase' | 'recovery' | null {
  if (value === 'passphrase' || value === 'recovery') return value;
  return null;
}

const B64URL_SALT_RE = /^[A-Za-z0-9_-]+$/;

function isValidSaltB64Url(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length !== SALT_B64URL_LENGTH) return false;
  if (!B64URL_SALT_RE.test(value)) return false;
  const buf = base64UrlDecode(value);
  return Boolean(buf && buf.length === 16 && base64UrlEncode(buf) === value);
}

/**
 * Strict KDF params matching extension v1:
 * - passphrase: { alg: "PBKDF2-SHA-256", iterations: int >= 600000, salt: b64url }
 * - recovery / DEK: { salt: b64url }
 * Exact key sets only; no extra fields.
 */
export function parseKdfParams(
  value: unknown,
  kind: 'passphrase' | 'recovery' | 'dek'
): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();

  if (kind === 'passphrase') {
    if (keys.length !== 3) return null;
    if (keys[0] !== 'alg' || keys[1] !== 'iterations' || keys[2] !== 'salt') return null;
    if (obj.alg !== 'PBKDF2-SHA-256') return null;
    if (
      typeof obj.iterations !== 'number' ||
      !Number.isInteger(obj.iterations) ||
      obj.iterations < PBKDF2_MIN_ITERATIONS ||
      obj.iterations > PBKDF2_MAX_ITERATIONS
    ) {
      return null;
    }
    if (!isValidSaltB64Url(obj.salt)) return null;
    return {
      alg: 'PBKDF2-SHA-256',
      iterations: obj.iterations,
      salt: obj.salt
    };
  }

  if (keys.length !== 1 || keys[0] !== 'salt') return null;
  if (!isValidSaltB64Url(obj.salt)) return null;
  return { salt: obj.salt };
}

export function parseListLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_LIST_LIMIT;
  }
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value)
        : NaN;
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIST_LIMIT;
  return Math.min(n, MAX_LIST_LIMIT);
}

export function parseRecordListLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') {
    return MAX_RECORD_LIST_LIMIT;
  }
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value)
        : NaN;
  if (!Number.isInteger(n) || n < 1) return MAX_RECORD_LIST_LIMIT;
  return Math.min(n, MAX_RECORD_LIST_LIMIT);
}

/**
 * Trim an already row-capped record page so the encoded JSON stays within
 * MAX_RECORD_PAGE_BYTES. Always keeps at least one row when the page is non-empty.
 */
export function fitRecordPageBytes(
  records: Array<Record<string, unknown>>,
  storeNextCursor: string | null
): { records: Array<Record<string, unknown>>; next_cursor: string | null } {
  const kept: Array<Record<string, unknown>> = [];
  let bytes = 64;
  for (let i = 0; i < records.length; i++) {
    const size = Buffer.byteLength(JSON.stringify(records[i]), 'utf8') + 1;
    if (kept.length > 0 && bytes + size > MAX_RECORD_PAGE_BYTES) {
      const last = kept[kept.length - 1];
      return {
        records: kept,
        next_cursor: typeof last.record_id === 'string' ? last.record_id : storeNextCursor
      };
    }
    kept.push(records[i]);
    bytes += size;
  }
  return { records: kept, next_cursor: storeNextCursor };
}

export function parseListCursor(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return null;
  if (value.length > 512) return null;
  return value;
}

function cursorHmacSecret(): Buffer {
  const explicit = (process.env.SYNC_CURSOR_HMAC_SECRET || '').trim();
  if (explicit) return createHash('sha256').update(explicit, 'utf8').digest();
  // Production must set an explicit secret. Do not derive one from the database
  // URL or fall back to a development value.
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') {
    throw new Error('SYNC_CURSOR_HMAC_SECRET is required');
  }
  return createHash('sha256').update('sync-cursor-dev', 'utf8').digest();
}

/**
 * Opaque list cursor: base64url(payload) + '.' + base64url(hmac).
 * Payload is account-bound so a stolen cursor cannot be reused cross-account.
 */
export function encodeOpaqueCursor(
  accountId: string,
  kind: 'uuid' | 'dek',
  raw: string | null
): string | null {
  if (!raw) return null;
  const payload = Buffer.from(
    JSON.stringify({ a: accountId, k: kind, c: raw }),
    'utf8'
  );
  const sig = createHmac('sha256', cursorHmacSecret()).update(payload).digest();
  return base64UrlEncode(payload) + '.' + base64UrlEncode(sig);
}

export function decodeOpaqueCursor(
  accountId: string,
  kind: 'uuid' | 'dek',
  value: unknown
): { ok: true; cursor: string | null } | { ok: false } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, cursor: null };
  }
  if (typeof value !== 'string' || value.length > 512) return { ok: false };
  const parts = value.split('.');
  if (parts.length !== 2) return { ok: false };
  const payload = base64UrlDecode(parts[0]);
  const sig = base64UrlDecode(parts[1]);
  if (!payload || !sig || sig.length !== 32) return { ok: false };
  const expected = createHmac('sha256', cursorHmacSecret()).update(payload).digest();
  if (expected.length !== sig.length || !timingSafeEqual(expected, sig)) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  const obj = parsed as Record<string, unknown>;
  if (obj.a !== accountId || obj.k !== kind || typeof obj.c !== 'string') return { ok: false };
  if (kind === 'uuid') {
    if (!isCanonicalUuid(obj.c)) return { ok: false };
    return { ok: true, cursor: obj.c };
  }
  const dek = parseDekListCursorRaw(obj.c);
  if (!dek.ok) return { ok: false };
  return { ok: true, cursor: dek.cursor };
}

/** UUID list cursor for key-wraps and records. Absent cursor is ok. */
export function parseUuidListCursor(
  value: unknown
): { ok: true; cursor: string | null } | { ok: false } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, cursor: null };
  }
  if (!isCanonicalUuid(value)) return { ok: false };
  return { ok: true, cursor: value };
}

const DEK_CURSOR_PART_RE = /^(0|[1-9][0-9]*)$/;

function parseDekListCursorRaw(
  value: string
): { ok: true; cursor: string | null } | { ok: false } {
  if (value.length > 200) return { ok: false };
  const parts = value.split(':');
  if (parts.length !== 3) return { ok: false };
  if (
    !DEK_CURSOR_PART_RE.test(parts[0]) ||
    !DEK_CURSOR_PART_RE.test(parts[1]) ||
    !DEK_CURSOR_PART_RE.test(parts[2])
  ) {
    return { ok: false };
  }
  const slot = Number(parts[0]);
  const umk = Number(parts[1]);
  const dek = Number(parts[2]);
  if (parseDekSlot(slot) === null) return { ok: false };
  if (parsePgInt(umk) === null || parsePgInt(dek) === null) return { ok: false };
  return { ok: true, cursor: value };
}

/** Composite dek_slot:umk_key_version:dek_key_version cursor. Absent cursor is ok. */
export function parseDekListCursor(
  value: unknown
): { ok: true; cursor: string | null } | { ok: false } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, cursor: null };
  }
  if (typeof value !== 'string') return { ok: false };
  return parseDekListCursorRaw(value);
}

export function parseByteField(
  value: unknown,
  expectedLen?: number
): Buffer | null {
  if (typeof value !== 'string') return null;
  const buf = base64UrlDecode(value);
  if (!buf) return null;
  if (expectedLen !== undefined && buf.length !== expectedLen) return null;
  return buf;
}

export function encodeKeyWrap(row: KeyWrapRow): Record<string, unknown> {
  return {
    account_id: row.accountId,
    wrap_id: row.wrapId,
    wrap_kind: row.wrapKind,
    key_version: row.keyVersion,
    format_version: row.formatVersion,
    kdf_params: row.kdfParams,
    nonce: base64UrlEncode(row.nonce),
    wrapped_umk: base64UrlEncode(row.wrappedUmk)
  };
}

export function encodeDekWrap(row: DekWrapRow): Record<string, unknown> {
  return {
    account_id: row.accountId,
    dek_slot: row.dekSlot,
    umk_key_version: row.umkKeyVersion,
    dek_key_version: row.dekKeyVersion,
    format_version: row.formatVersion,
    kdf_params: row.kdfParams,
    nonce: base64UrlEncode(row.nonce),
    wrapped_dek: base64UrlEncode(row.wrappedDek)
  };
}

export function encodeRecord(row: SyncRecordRow): Record<string, unknown> {
  return {
    account_id: row.accountId,
    record_id: row.recordId,
    dek_slot: row.dekSlot,
    key_version: row.keyVersion,
    record_version: row.recordVersion,
    format_version: row.formatVersion,
    nonce: base64UrlEncode(row.nonce),
    ciphertext: base64UrlEncode(row.ciphertext),
    server_written_at: row.serverWrittenAt.toISOString()
  };
}

function assertAccountId(accountId: string): void {
  if (!UUID_RE.test(accountId)) {
    throw new Error('invalid account_id');
  }
}

/**
 * Run tenant-scoped statements in one Neon HTTP transaction after setting
 * transaction-local app.account_id so FORCE RLS can see the row.
 */
async function tenantTransaction(
  accountId: string,
  build: (sql: SyncSql) => ReturnType<SyncSql>[]
): Promise<unknown[]> {
  assertAccountId(accountId);
  const db = getSyncDb();
  const results = await db.transaction((sql) => [
    sql`SELECT set_config('app.account_id', ${accountId}, true)`,
    ...build(sql)
  ]);
  return results.slice(1);
}

function asBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') {
    if (value.startsWith('\\x')) return Buffer.from(value.slice(2), 'hex');
    return Buffer.from(value, 'base64');
  }
  throw new Error('expected bytea');
}

function asJsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('expected jsonb object');
  }
  return value as Record<string, unknown>;
}

function mapKeyWrapRow(row: Record<string, unknown>): KeyWrapRow {
  return {
    accountId: String(row.account_id),
    wrapId: String(row.wrap_id),
    wrapKind: row.wrap_kind as 'passphrase' | 'recovery',
    keyVersion: Number(row.key_version),
    formatVersion: Number(row.format_version),
    kdfParams: asJsonObject(row.kdf_params),
    nonce: asBuffer(row.nonce),
    wrappedUmk: asBuffer(row.wrapped_umk)
  };
}

function mapDekWrapRow(row: Record<string, unknown>): DekWrapRow {
  return {
    accountId: String(row.account_id),
    dekSlot: Number(row.dek_slot),
    umkKeyVersion: Number(row.umk_key_version),
    dekKeyVersion: Number(row.dek_key_version),
    formatVersion: Number(row.format_version),
    kdfParams: asJsonObject(row.kdf_params),
    nonce: asBuffer(row.nonce),
    wrappedDek: asBuffer(row.wrapped_dek)
  };
}

function mapRecordRow(row: Record<string, unknown>): SyncRecordRow {
  return {
    accountId: String(row.account_id),
    recordId: String(row.record_id),
    dekSlot: Number(row.dek_slot),
    keyVersion: Number(row.key_version),
    recordVersion: Number(row.record_version),
    formatVersion: Number(row.format_version),
    nonce: asBuffer(row.nonce),
    ciphertext: asBuffer(row.ciphertext),
    serverWrittenAt: new Date(row.server_written_at as string | Date)
  };
}

function createDbSyncDataStore(): SyncDataStore {
  async function readMatchingRecord(
    accountId: string,
    input: {
      recordId: string;
      dekSlot: number;
      keyVersion: number;
      recordVersion: number;
      formatVersion: number;
      nonce: Buffer;
      ciphertext: Buffer;
    }
  ): Promise<SyncRecordRow | null> {
    const replay = await tenantTransaction(accountId, (sql) => [
      sql`
        SELECT account_id, record_id, dek_slot, key_version, record_version,
               format_version, nonce, ciphertext, server_written_at
        FROM sync_records
        WHERE account_id = ${accountId}::uuid
          AND record_id = ${input.recordId}::uuid
          AND record_version = ${input.recordVersion}
          AND format_version = ${input.formatVersion}
          AND dek_slot = ${input.dekSlot}
          AND key_version = ${input.keyVersion}
          AND nonce = ${input.nonce}
          AND ciphertext = ${input.ciphertext}
      `
    ]);
    const row = (replay[0] as Array<Record<string, unknown>>)?.[0];
    return row ? mapRecordRow(row) : null;
  }

  return {
    async listKeyWraps(accountId, opts) {
      const limit = Math.min(
        Math.max(opts?.limit ?? DEFAULT_LIST_LIMIT, 1),
        MAX_LIST_LIMIT
      );
      const cursor = opts?.cursor || null;
      if (cursor && !isCanonicalUuid(cursor)) {
        return { items: [], nextCursor: null };
      }
      const results = await tenantTransaction(accountId, (sql) => [
        cursor
          ? sql`
              SELECT account_id, wrap_id, wrap_kind, key_version, format_version,
                     kdf_params, nonce, wrapped_umk
              FROM sync_key_wraps
              WHERE account_id = ${accountId}::uuid
                AND wrap_id > ${cursor}::uuid
              ORDER BY wrap_id ASC
              LIMIT ${limit + 1}
            `
          : sql`
              SELECT account_id, wrap_id, wrap_kind, key_version, format_version,
                     kdf_params, nonce, wrapped_umk
              FROM sync_key_wraps
              WHERE account_id = ${accountId}::uuid
              ORDER BY wrap_id ASC
              LIMIT ${limit + 1}
            `
      ]);
      const rows = (results[0] as Array<Record<string, unknown>>) || [];
      const page = rows.slice(0, limit).map(mapKeyWrapRow);
      const nextCursor =
        rows.length > limit ? page[page.length - 1]?.wrapId ?? null : null;
      return { items: page, nextCursor };
    },

    async putKeyWrap(accountId, row) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT pg_advisory_xact_lock(
            hashtext(${accountId} || ':key-wrap:' || ${row.wrapKind})
          )
        `,
        sql`
          SELECT wrap_id
          FROM sync_key_wraps
          WHERE account_id = ${accountId}::uuid
            AND wrap_kind = ${row.wrapKind}
            AND key_version = ${row.keyVersion}
            AND wrap_id <> ${row.wrapId}::uuid
          FOR UPDATE
        `,
        sql`
          SELECT key_version, format_version, nonce, wrapped_umk, kdf_params
          FROM sync_key_wraps
          WHERE account_id = ${accountId}::uuid
            AND wrap_id = ${row.wrapId}::uuid
          FOR UPDATE
        `,
        sql`
          SELECT COALESCE(MAX(key_version), 0)::int AS max_version
          FROM sync_key_wraps
          WHERE account_id = ${accountId}::uuid
            AND wrap_kind = ${row.wrapKind}
        `,
        sql`
          INSERT INTO sync_key_wraps (
            account_id, wrap_id, wrap_kind, key_version, format_version,
            kdf_params, nonce, wrapped_umk
          )
          SELECT
            ${accountId}::uuid,
            ${row.wrapId}::uuid,
            ${row.wrapKind},
            ${row.keyVersion},
            ${row.formatVersion},
            ${JSON.stringify(row.kdfParams)}::jsonb,
            ${row.nonce},
            ${row.wrappedUmk}
          WHERE NOT EXISTS (
            SELECT 1
            FROM sync_key_wraps
            WHERE account_id = ${accountId}::uuid
              AND wrap_kind = ${row.wrapKind}
              AND key_version = ${row.keyVersion}
              AND wrap_id <> ${row.wrapId}::uuid
          )
          AND (
            NOT EXISTS (
              SELECT 1
              FROM sync_key_wraps
              WHERE account_id = ${accountId}::uuid
                AND wrap_kind = ${row.wrapKind}
                AND key_version > ${row.keyVersion}
            )
            OR EXISTS (
              SELECT 1
              FROM sync_key_wraps
              WHERE account_id = ${accountId}::uuid
                AND wrap_id = ${row.wrapId}::uuid
                AND wrap_kind = ${row.wrapKind}
                AND key_version = ${row.keyVersion}
                AND format_version = ${row.formatVersion}
                AND nonce = ${row.nonce}
                AND wrapped_umk = ${row.wrappedUmk}
                AND kdf_params = ${JSON.stringify(row.kdfParams)}::jsonb
            )
          )
          ON CONFLICT (account_id, wrap_id) DO UPDATE SET
            wrap_kind = EXCLUDED.wrap_kind,
            key_version = EXCLUDED.key_version,
            format_version = EXCLUDED.format_version,
            kdf_params = EXCLUDED.kdf_params,
            nonce = EXCLUDED.nonce,
            wrapped_umk = EXCLUDED.wrapped_umk
          WHERE sync_key_wraps.account_id = ${accountId}::uuid
            AND (
              sync_key_wraps.key_version < EXCLUDED.key_version
              OR (
                sync_key_wraps.key_version = EXCLUDED.key_version
                AND sync_key_wraps.format_version = EXCLUDED.format_version
                AND sync_key_wraps.nonce = EXCLUDED.nonce
                AND sync_key_wraps.wrapped_umk = EXCLUDED.wrapped_umk
                AND sync_key_wraps.kdf_params = EXCLUDED.kdf_params
                AND sync_key_wraps.wrap_kind = EXCLUDED.wrap_kind
              )
            )
          RETURNING account_id, wrap_id, wrap_kind, key_version, format_version,
                    kdf_params, nonce, wrapped_umk
        `
      ]);
      const occupied = results[1] as Array<{ wrap_id: string }>;
      if (occupied?.length) return { ok: false as const, conflict: true as const };
      const existing = results[2] as Array<{
        key_version: number;
        format_version: number;
        nonce: unknown;
        wrapped_umk: unknown;
      }>;
      const maxRows = results[3] as Array<{ max_version: number }>;
      const maxVersion = Number(maxRows?.[0]?.max_version ?? 0);
      if (!existing?.length && maxVersion > row.keyVersion) {
        return { ok: false as const, conflict: true as const };
      }
      const rows = results[4] as Array<Record<string, unknown>>;
      const out = rows?.[0];
      if (!out) {
        if (existing?.length && Number(existing[0].key_version) > row.keyVersion) {
          return { ok: false as const, conflict: true as const };
        }
        return { ok: false as const, conflict: true as const };
      }
      return { ok: true as const, row: mapKeyWrapRow(out) };
    },

    async deleteKeyWrap(accountId, wrapId, expectedKeyVersion) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT key_version
          FROM sync_key_wraps
          WHERE account_id = ${accountId}::uuid
            AND wrap_id = ${wrapId}::uuid
          FOR UPDATE
        `,
        sql`
          DELETE FROM sync_key_wraps
          WHERE account_id = ${accountId}::uuid
            AND wrap_id = ${wrapId}::uuid
            AND key_version = ${expectedKeyVersion}
          RETURNING wrap_id
        `
      ]);
      const found = results[0] as Array<{ key_version: number }>;
      const deleted = results[1] as Array<{ wrap_id: string }>;
      if (deleted?.length) return { ok: true as const };
      if (!found?.length) return { ok: false as const, notFound: true as const };
      return { ok: false as const, conflict: true as const };
    },

    async listDekWraps(accountId, opts) {
      const limit = Math.min(
        Math.max(opts?.limit ?? DEFAULT_LIST_LIMIT, 1),
        MAX_LIST_LIMIT
      );
      const parsedCursor = parseDekListCursor(opts?.cursor ?? null);
      if (!parsedCursor.ok) {
        return { items: [], nextCursor: null };
      }
      const cursor = parsedCursor.cursor;
      // Cursor encodes dek_slot:umk_key_version:dek_key_version
      let cursorSlot: number | null = null;
      let cursorUmk: number | null = null;
      let cursorDek: number | null = null;
      if (cursor) {
        const parts = cursor.split(':');
        cursorSlot = Number(parts[0]);
        cursorUmk = Number(parts[1]);
        cursorDek = Number(parts[2]);
      }
      const useCursor =
        cursorSlot !== null && cursorUmk !== null && cursorDek !== null;

      const results = await tenantTransaction(accountId, (sql) => [
        useCursor
          ? sql`
              SELECT account_id, dek_slot, umk_key_version, dek_key_version,
                     format_version, kdf_params, nonce, wrapped_dek
              FROM sync_dek_wraps
              WHERE account_id = ${accountId}::uuid
                AND (
                  dek_slot > ${cursorSlot!}
                  OR (dek_slot = ${cursorSlot!} AND umk_key_version > ${cursorUmk!})
                  OR (
                    dek_slot = ${cursorSlot!}
                    AND umk_key_version = ${cursorUmk!}
                    AND dek_key_version > ${cursorDek!}
                  )
                )
              ORDER BY dek_slot ASC, umk_key_version ASC, dek_key_version ASC
              LIMIT ${limit + 1}
            `
          : sql`
              SELECT account_id, dek_slot, umk_key_version, dek_key_version,
                     format_version, kdf_params, nonce, wrapped_dek
              FROM sync_dek_wraps
              WHERE account_id = ${accountId}::uuid
              ORDER BY dek_slot ASC, umk_key_version ASC, dek_key_version ASC
              LIMIT ${limit + 1}
            `
      ]);
      const rows = (results[0] as Array<Record<string, unknown>>) || [];
      const page = rows.slice(0, limit).map(mapDekWrapRow);
      let nextCursor: string | null = null;
      if (rows.length > limit && page.length) {
        const last = page[page.length - 1];
        nextCursor = `${last.dekSlot}:${last.umkKeyVersion}:${last.dekKeyVersion}`;
      }
      return { items: page, nextCursor };
    },

    async putDekWrap(accountId, row) {
      // Reject inserting a lower version for a slot when a higher one exists.
      // Exact (slot, umk, dek) upserts are allowed. Advisory lock serializes
      // concurrent inserts of different version tuples for the same slot.
      const results = await tenantTransaction(accountId, (sql) => [
        dekSlotLock(sql, accountId, row.dekSlot),
        sql`
          INSERT INTO sync_dek_wraps (
            account_id, dek_slot, umk_key_version, dek_key_version,
            format_version, kdf_params, nonce, wrapped_dek
          )
          SELECT
            ${accountId}::uuid,
            ${row.dekSlot},
            ${row.umkKeyVersion},
            ${row.dekKeyVersion},
            ${row.formatVersion},
            ${JSON.stringify(row.kdfParams)}::jsonb,
            ${row.nonce},
            ${row.wrappedDek}
          WHERE (
            NOT EXISTS (
              SELECT 1
              FROM sync_dek_wraps
              WHERE account_id = ${accountId}::uuid
                AND dek_slot = ${row.dekSlot}
                AND (
                  umk_key_version > ${row.umkKeyVersion}
                  OR (
                    umk_key_version = ${row.umkKeyVersion}
                    AND dek_key_version > ${row.dekKeyVersion}
                  )
                )
            )
            OR EXISTS (
              SELECT 1
              FROM sync_dek_wraps
              WHERE account_id = ${accountId}::uuid
                AND dek_slot = ${row.dekSlot}
                AND umk_key_version = ${row.umkKeyVersion}
                AND dek_key_version = ${row.dekKeyVersion}
                AND format_version = ${row.formatVersion}
                AND nonce = ${row.nonce}
                AND wrapped_dek = ${row.wrappedDek}
                AND kdf_params = ${JSON.stringify(row.kdfParams)}::jsonb
            )
          )
          ON CONFLICT (account_id, dek_slot, umk_key_version, dek_key_version)
          DO UPDATE SET
            format_version = EXCLUDED.format_version,
            kdf_params = EXCLUDED.kdf_params,
            nonce = EXCLUDED.nonce,
            wrapped_dek = EXCLUDED.wrapped_dek
          WHERE sync_dek_wraps.account_id = ${accountId}::uuid
            AND sync_dek_wraps.format_version = EXCLUDED.format_version
            AND sync_dek_wraps.nonce = EXCLUDED.nonce
            AND sync_dek_wraps.wrapped_dek = EXCLUDED.wrapped_dek
            AND sync_dek_wraps.kdf_params = EXCLUDED.kdf_params
          RETURNING account_id, dek_slot, umk_key_version, dek_key_version,
                    format_version, kdf_params, nonce, wrapped_dek
        `
      ]);
      const rows = results[1] as Array<Record<string, unknown>>;
      const out = rows?.[0];
      if (!out) return { ok: false as const, conflict: true as const };
      return { ok: true as const, row: mapDekWrapRow(out) };
    },

    async deleteDekWrap(accountId, dekSlot, umkKeyVersion, dekKeyVersion) {
      // Same slot lock as putDekWrap. An identical retry of an older wrap
      // must not insert after this delete commits beside a newer generation.
      const results = await tenantTransaction(accountId, (sql) => [
        dekSlotLock(sql, accountId, dekSlot),
        sql`
          DELETE FROM sync_dek_wraps
          WHERE account_id = ${accountId}::uuid
            AND dek_slot = ${dekSlot}
            AND umk_key_version = ${umkKeyVersion}
            AND dek_key_version = ${dekKeyVersion}
          RETURNING dek_slot
        `
      ]);
      const rows = results[1] as Array<{ dek_slot: number }>;
      return Boolean(rows?.length);
    },

    async listRecords(accountId, opts) {
      const limit = Math.min(
        Math.max(opts?.limit ?? DEFAULT_LIST_LIMIT, 1),
        MAX_LIST_LIMIT
      );
      const cursor = opts?.cursor || null;
      if (cursor && !isCanonicalUuid(cursor)) {
        return { items: [], nextCursor: null };
      }
      const results = await tenantTransaction(accountId, (sql) => [
        cursor
          ? sql`
              SELECT account_id, record_id, dek_slot, key_version, record_version,
                     format_version, nonce, ciphertext, server_written_at
              FROM sync_records
              WHERE account_id = ${accountId}::uuid
                AND record_id > ${cursor}::uuid
              ORDER BY record_id ASC
              LIMIT ${limit + 1}
            `
          : sql`
              SELECT account_id, record_id, dek_slot, key_version, record_version,
                     format_version, nonce, ciphertext, server_written_at
              FROM sync_records
              WHERE account_id = ${accountId}::uuid
              ORDER BY record_id ASC
              LIMIT ${limit + 1}
            `
      ]);
      const rows = (results[0] as Array<Record<string, unknown>>) || [];
      const page = rows.slice(0, limit).map(mapRecordRow);
      const nextCursor =
        rows.length > limit ? page[page.length - 1]?.recordId ?? null : null;
      return { items: page, nextCursor };
    },

    async putRecord(accountId, input) {
      if (input.restoreDeleted) {
        if (
          input.expectedRecordVersion < 1 ||
          input.recordVersion !== input.expectedRecordVersion + 1
        ) {
          return { ok: false as const, conflict: true as const };
        }
        // An identical restore retry must succeed even when the account is
        // already at the live-record quota or a newer DEK generation exists.
        const replayed = await readMatchingRecord(accountId, input);
        if (replayed) return { ok: true as const, row: replayed };
      }
      const newer = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT 1
          FROM sync_dek_wraps
          WHERE account_id = ${accountId}::uuid
            AND dek_slot = ${input.dekSlot}
            AND dek_key_version > ${input.keyVersion}
          LIMIT 1
        `,
        sql`
          SELECT count(*)::int AS n
          FROM sync_records
          WHERE account_id = ${accountId}::uuid
        `
      ]);
      if ((newer[0] as Array<unknown>)?.length) {
        return { ok: false as const, conflict: true as const };
      }
      const countRows = newer[1] as Array<{ n: number }>;
      const recordCount = Number(countRows?.[0]?.n ?? 0);
      if (input.restoreDeleted) {
        if (recordCount >= MAX_RECORDS_PER_ACCOUNT) {
          return { ok: false as const, conflict: true as const };
        }
        const restored = await tenantTransaction(accountId, (sql) => [
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${accountId}, 0))`,
          dekSlotLock(sql, accountId, input.dekSlot),
          recordLock(sql, accountId, input.recordId),
          sql`
            INSERT INTO sync_records (
              account_id, record_id, dek_slot, key_version, record_version,
              format_version, nonce, ciphertext, server_written_at
            )
            SELECT
              ${accountId}::uuid,
              ${input.recordId}::uuid,
              ${input.dekSlot},
              ${input.keyVersion},
              ${input.recordVersion},
              ${input.formatVersion},
              ${input.nonce},
              ${input.ciphertext},
              date_trunc('minute', now())
            WHERE NOT EXISTS (
              SELECT 1 FROM sync_records
              WHERE account_id = ${accountId}::uuid
                AND record_id = ${input.recordId}::uuid
            )
            AND EXISTS (
              SELECT 1 FROM sync_record_tombstones
              WHERE account_id = ${accountId}::uuid
                AND record_id = ${input.recordId}::uuid
                AND record_version = ${input.expectedRecordVersion}
            )
            AND NOT EXISTS (
              SELECT 1
              FROM sync_dek_wraps
              WHERE account_id = ${accountId}::uuid
                AND dek_slot = ${input.dekSlot}
                AND dek_key_version > ${input.keyVersion}
            )
            AND (
              SELECT count(*)::int
              FROM sync_records
              WHERE account_id = ${accountId}::uuid
            ) < ${MAX_RECORDS_PER_ACCOUNT}
            RETURNING account_id, record_id, dek_slot, key_version, record_version,
                      format_version, nonce, ciphertext, server_written_at
          `,
          sql`
            DELETE FROM sync_record_tombstones
            WHERE account_id = ${accountId}::uuid
              AND record_id = ${input.recordId}::uuid
              AND record_version = ${input.expectedRecordVersion}
              AND EXISTS (
                SELECT 1 FROM sync_records
                WHERE account_id = ${accountId}::uuid
                  AND record_id = ${input.recordId}::uuid
              )
          `
        ]);
        const restoredRows = restored[3] as Array<Record<string, unknown>>;
        let restoredRow = restoredRows?.[0];
        if (!restoredRow) {
          // A lost success leaves the live row in place and the tombstone gone.
          // Replay the same restore body as success when that row still matches.
          const replayed = await readMatchingRecord(accountId, input);
          if (replayed) return { ok: true as const, row: replayed };
          return { ok: false as const, conflict: true as const };
        }
        return { ok: true as const, row: mapRecordRow(restoredRow) };
      }

      if (input.expectedRecordVersion === 0) {
        if (input.recordVersion !== 1) {
          return { ok: false as const, conflict: true as const };
        }
        if (recordCount >= MAX_RECORDS_PER_ACCOUNT) {
          return { ok: false as const, conflict: true as const };
        }
        try {
          const results = await tenantTransaction(accountId, (sql) => [
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${accountId}, 0))`,
            dekSlotLock(sql, accountId, input.dekSlot),
            recordLock(sql, accountId, input.recordId),
            sql`
              INSERT INTO sync_records (
                account_id, record_id, dek_slot, key_version, record_version,
                format_version, nonce, ciphertext, server_written_at
              )
              SELECT
                ${accountId}::uuid,
                ${input.recordId}::uuid,
                ${input.dekSlot},
                ${input.keyVersion},
                ${input.recordVersion},
                ${input.formatVersion},
                ${input.nonce},
                ${input.ciphertext},
                date_trunc('minute', now())
              WHERE NOT EXISTS (
                SELECT 1
                FROM sync_dek_wraps
                WHERE account_id = ${accountId}::uuid
                  AND dek_slot = ${input.dekSlot}
                  AND dek_key_version > ${input.keyVersion}
              )
              AND (
                SELECT count(*)::int
                FROM sync_records
                WHERE account_id = ${accountId}::uuid
              ) < ${MAX_RECORDS_PER_ACCOUNT}
              AND NOT EXISTS (
                SELECT 1
                FROM sync_record_tombstones
                WHERE account_id = ${accountId}::uuid
                  AND record_id = ${input.recordId}::uuid
              )
              RETURNING account_id, record_id, dek_slot, key_version, record_version,
                        format_version, nonce, ciphertext, server_written_at
            `
          ]);
          const rows = results[3] as Array<Record<string, unknown>>;
          const out = rows?.[0];
          if (!out) return { ok: false as const, conflict: true as const };
          return {
            ok: true as const,
            row: {
              accountId: String(out.account_id),
              recordId: String(out.record_id),
              dekSlot: Number(out.dek_slot),
              keyVersion: Number(out.key_version),
              recordVersion: Number(out.record_version),
              formatVersion: Number(out.format_version),
              nonce: asBuffer(out.nonce),
              ciphertext: asBuffer(out.ciphertext),
              serverWrittenAt: new Date(out.server_written_at as string | Date)
            }
          };
        } catch (err) {
          // Unique violation => row already exists (stale create).
          if (
            err &&
            typeof err === 'object' &&
            ((err as { code?: string }).code === '23505' ||
              /duplicate key|unique constraint/i.test(
                String((err as { message?: string }).message || '')
              ))
          ) {
            return { ok: false as const, conflict: true as const };
          }
          throw err;
        }
      }

      // Exact same-version retry is idempotent when the payload matches.
      if (input.recordVersion === input.expectedRecordVersion) {
        const same = await tenantTransaction(accountId, (sql) => [
          recordLock(sql, accountId, input.recordId),
          sql`
            SELECT account_id, record_id, dek_slot, key_version, record_version,
                   format_version, nonce, ciphertext, server_written_at
            FROM sync_records
            WHERE account_id = ${accountId}::uuid
              AND record_id = ${input.recordId}::uuid
              AND record_version = ${input.recordVersion}
              AND format_version = ${input.formatVersion}
              AND dek_slot = ${input.dekSlot}
              AND key_version = ${input.keyVersion}
              AND nonce = ${input.nonce}
              AND ciphertext = ${input.ciphertext}
            FOR UPDATE
          `
        ]);
        const rows = same[1] as Array<Record<string, unknown>>;
        const out = rows?.[0];
        if (!out) return { ok: false as const, conflict: true as const };
        return {
          ok: true as const,
          row: {
            accountId: String(out.account_id),
            recordId: String(out.record_id),
            dekSlot: Number(out.dek_slot),
            keyVersion: Number(out.key_version),
            recordVersion: Number(out.record_version),
            formatVersion: Number(out.format_version),
            nonce: asBuffer(out.nonce),
            ciphertext: asBuffer(out.ciphertext),
            serverWrittenAt: new Date(out.server_written_at as string | Date)
          }
        };
      }

      if (input.recordVersion !== input.expectedRecordVersion + 1) {
        return { ok: false as const, conflict: true as const };
      }

      const results = await tenantTransaction(accountId, (sql) => [
        dekSlotLock(sql, accountId, input.dekSlot),
        recordLock(sql, accountId, input.recordId),
        sql`
          UPDATE sync_records
          SET dek_slot = ${input.dekSlot},
              key_version = ${input.keyVersion},
              record_version = ${input.recordVersion},
              nonce = ${input.nonce},
              ciphertext = ${input.ciphertext},
              server_written_at = date_trunc('minute', now())
          WHERE account_id = ${accountId}::uuid
            AND record_id = ${input.recordId}::uuid
            AND record_version = ${input.expectedRecordVersion}
            AND format_version = ${input.formatVersion}
            AND NOT EXISTS (
              SELECT 1
              FROM sync_dek_wraps
              WHERE account_id = ${accountId}::uuid
                AND dek_slot = ${input.dekSlot}
                AND dek_key_version > ${input.keyVersion}
            )
          RETURNING account_id, record_id, dek_slot, key_version, record_version,
                    format_version, nonce, ciphertext, server_written_at
        `
      ]);
      const rows = results[2] as Array<Record<string, unknown>>;
      const out = rows?.[0];
      if (!out) return { ok: false as const, conflict: true as const };
      return {
        ok: true as const,
        row: {
          accountId: String(out.account_id),
          recordId: String(out.record_id),
          dekSlot: Number(out.dek_slot),
          keyVersion: Number(out.key_version),
          recordVersion: Number(out.record_version),
          formatVersion: Number(out.format_version),
          nonce: asBuffer(out.nonce),
          ciphertext: asBuffer(out.ciphertext),
          serverWrittenAt: new Date(out.server_written_at as string | Date)
        }
      };
    },

    async deleteRecord(accountId, recordId, expectedRecordVersion) {
      // Advisory lock covers the missing-row case. FOR UPDATE then holds an
      // existing row so a concurrent delete cannot turn absence into 409.
      const results = await tenantTransaction(accountId, (sql) => [
        recordLock(sql, accountId, recordId),
        sql`
          SELECT record_version
          FROM sync_records
          WHERE account_id = ${accountId}::uuid
            AND record_id = ${recordId}::uuid
          FOR UPDATE
        `,
        sql`
          WITH deleted AS (
            DELETE FROM sync_records
            WHERE account_id = ${accountId}::uuid
              AND record_id = ${recordId}::uuid
              AND record_version = ${expectedRecordVersion}
            RETURNING record_id, record_version
          ),
          marked AS (
            INSERT INTO sync_record_tombstones (
              account_id, record_id, record_version, deleted_at
            )
            SELECT
              ${accountId}::uuid,
              deleted.record_id,
              deleted.record_version,
              date_trunc('minute', now())
            FROM deleted
            ON CONFLICT (account_id, record_id) DO UPDATE
            SET record_version = EXCLUDED.record_version,
                deleted_at = EXCLUDED.deleted_at
            RETURNING record_id
          )
          SELECT record_id FROM deleted
        `
      ]);
      const found = results[1] as Array<{ record_version: number }>;
      const deleted = results[2] as Array<{ record_id: string }>;
      if (deleted?.length) return { ok: true as const };
      if (!found?.length) return { ok: false as const, notFound: true as const };
      return { ok: false as const, conflict: true as const };
    },

    async listRecordTombstones(accountId, opts) {
      const limit = Math.min(
        Math.max(opts?.limit ?? DEFAULT_LIST_LIMIT, 1),
        MAX_RECORD_LIST_LIMIT
      );
      const cursor = opts?.cursor || null;
      if (cursor && !isCanonicalUuid(cursor)) {
        return { items: [], nextCursor: null };
      }
      const results = await tenantTransaction(accountId, (sql) => [
        cursor
          ? sql`
              SELECT record_id, record_version
              FROM sync_record_tombstones
              WHERE account_id = ${accountId}::uuid
                AND record_id > ${cursor}::uuid
              ORDER BY record_id ASC
              LIMIT ${limit + 1}
            `
          : sql`
              SELECT record_id, record_version
              FROM sync_record_tombstones
              WHERE account_id = ${accountId}::uuid
              ORDER BY record_id ASC
              LIMIT ${limit + 1}
            `
      ]);
      const rows = (results[0] as Array<Record<string, unknown>>) || [];
      const page = rows.slice(0, limit).map((row) => ({
        recordId: String(row.record_id),
        recordVersion: Number(row.record_version)
      }));
      const nextCursor =
        rows.length > limit ? page[page.length - 1]?.recordId ?? null : null;
      return { items: page, nextCursor };
    },

    async hardDeleteAccount(accountId) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          DELETE FROM sync_accounts
          WHERE account_id = ${accountId}::uuid
          RETURNING account_id
        `
      ]);
      const rows = results[0] as Array<{ account_id: string }>;
      return Boolean(rows?.length);
    },

    async accountExists(accountId) {
      if (!isCanonicalUuid(accountId)) return false;
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT account_id
          FROM sync_accounts
          WHERE account_id = ${accountId}::uuid
        `
      ]);
      const rows = results[0] as Array<{ account_id: string }>;
      return Boolean(rows?.length);
    }
  };
}

/** Generic conflict response (stale record_version). */
export function conflictResponse(): NextResponse {
  return noStoreJson(SyncAuthErrors.conflict, 409);
}
