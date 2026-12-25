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

export type SyncDataStore = {
  listKeyWraps(accountId: string): Promise<KeyWrapRow[]>;
  putKeyWrap(accountId: string, row: KeyWrapRow): Promise<KeyWrapRow>;
  deleteKeyWrap(accountId: string, wrapId: string): Promise<boolean>;
  listDekWraps(accountId: string): Promise<DekWrapRow[]>;
  putDekWrap(accountId: string, row: DekWrapRow): Promise<DekWrapRow>;
  deleteDekWrap(
    accountId: string,
    dekSlot: number,
    umkKeyVersion: number,
    dekKeyVersion: number
  ): Promise<boolean>;
  listRecords(accountId: string): Promise<SyncRecordRow[]>;
  /**
   * Insert (expected=0, version=1) or update when current version matches
   * expected_record_version. Returns 'conflict' on stale version / bad create.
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
    }
  ): Promise<{ ok: true; row: SyncRecordRow } | { ok: false; conflict: true }>;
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

export function parseKdfParams(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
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

function createDbSyncDataStore(): SyncDataStore {
  return {
    async listKeyWraps(accountId) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT account_id, wrap_id, wrap_kind, key_version, format_version,
                 kdf_params, nonce, wrapped_umk
          FROM sync_key_wraps
          WHERE account_id = ${accountId}::uuid
        `
      ]);
      const rows = results[0] as Array<Record<string, unknown>>;
      return (rows || []).map((row) => ({
        accountId: String(row.account_id),
        wrapId: String(row.wrap_id),
        wrapKind: row.wrap_kind as 'passphrase' | 'recovery',
        keyVersion: Number(row.key_version),
        formatVersion: Number(row.format_version),
        kdfParams: asJsonObject(row.kdf_params),
        nonce: asBuffer(row.nonce),
        wrappedUmk: asBuffer(row.wrapped_umk)
      }));
    },

    async putKeyWrap(accountId, row) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          INSERT INTO sync_key_wraps (
            account_id, wrap_id, wrap_kind, key_version, format_version,
            kdf_params, nonce, wrapped_umk
          ) VALUES (
            ${accountId}::uuid,
            ${row.wrapId}::uuid,
            ${row.wrapKind},
            ${row.keyVersion},
            ${row.formatVersion},
            ${JSON.stringify(row.kdfParams)}::jsonb,
            ${row.nonce},
            ${row.wrappedUmk}
          )
          ON CONFLICT (account_id, wrap_id) DO UPDATE SET
            wrap_kind = EXCLUDED.wrap_kind,
            key_version = EXCLUDED.key_version,
            format_version = EXCLUDED.format_version,
            kdf_params = EXCLUDED.kdf_params,
            nonce = EXCLUDED.nonce,
            wrapped_umk = EXCLUDED.wrapped_umk
          WHERE sync_key_wraps.account_id = ${accountId}::uuid
          RETURNING account_id, wrap_id, wrap_kind, key_version, format_version,
                    kdf_params, nonce, wrapped_umk
        `
      ]);
      const rows = results[0] as Array<Record<string, unknown>>;
      const out = rows?.[0];
      if (!out) throw new Error('put key wrap failed');
      return {
        accountId: String(out.account_id),
        wrapId: String(out.wrap_id),
        wrapKind: out.wrap_kind as 'passphrase' | 'recovery',
        keyVersion: Number(out.key_version),
        formatVersion: Number(out.format_version),
        kdfParams: asJsonObject(out.kdf_params),
        nonce: asBuffer(out.nonce),
        wrappedUmk: asBuffer(out.wrapped_umk)
      };
    },

    async deleteKeyWrap(accountId, wrapId) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          DELETE FROM sync_key_wraps
          WHERE account_id = ${accountId}::uuid
            AND wrap_id = ${wrapId}::uuid
          RETURNING wrap_id
        `
      ]);
      const rows = results[0] as Array<{ wrap_id: string }>;
      return Boolean(rows?.length);
    },

    async listDekWraps(accountId) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT account_id, dek_slot, umk_key_version, dek_key_version,
                 format_version, kdf_params, nonce, wrapped_dek
          FROM sync_dek_wraps
          WHERE account_id = ${accountId}::uuid
        `
      ]);
      const rows = results[0] as Array<Record<string, unknown>>;
      return (rows || []).map((row) => ({
        accountId: String(row.account_id),
        dekSlot: Number(row.dek_slot),
        umkKeyVersion: Number(row.umk_key_version),
        dekKeyVersion: Number(row.dek_key_version),
        formatVersion: Number(row.format_version),
        kdfParams: asJsonObject(row.kdf_params),
        nonce: asBuffer(row.nonce),
        wrappedDek: asBuffer(row.wrapped_dek)
      }));
    },

    async putDekWrap(accountId, row) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          INSERT INTO sync_dek_wraps (
            account_id, dek_slot, umk_key_version, dek_key_version,
            format_version, kdf_params, nonce, wrapped_dek
          ) VALUES (
            ${accountId}::uuid,
            ${row.dekSlot},
            ${row.umkKeyVersion},
            ${row.dekKeyVersion},
            ${row.formatVersion},
            ${JSON.stringify(row.kdfParams)}::jsonb,
            ${row.nonce},
            ${row.wrappedDek}
          )
          ON CONFLICT (account_id, dek_slot, umk_key_version, dek_key_version)
          DO UPDATE SET
            format_version = EXCLUDED.format_version,
            kdf_params = EXCLUDED.kdf_params,
            nonce = EXCLUDED.nonce,
            wrapped_dek = EXCLUDED.wrapped_dek
          WHERE sync_dek_wraps.account_id = ${accountId}::uuid
          RETURNING account_id, dek_slot, umk_key_version, dek_key_version,
                    format_version, kdf_params, nonce, wrapped_dek
        `
      ]);
      const rows = results[0] as Array<Record<string, unknown>>;
      const out = rows?.[0];
      if (!out) throw new Error('put dek wrap failed');
      return {
        accountId: String(out.account_id),
        dekSlot: Number(out.dek_slot),
        umkKeyVersion: Number(out.umk_key_version),
        dekKeyVersion: Number(out.dek_key_version),
        formatVersion: Number(out.format_version),
        kdfParams: asJsonObject(out.kdf_params),
        nonce: asBuffer(out.nonce),
        wrappedDek: asBuffer(out.wrapped_dek)
      };
    },

    async deleteDekWrap(accountId, dekSlot, umkKeyVersion, dekKeyVersion) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          DELETE FROM sync_dek_wraps
          WHERE account_id = ${accountId}::uuid
            AND dek_slot = ${dekSlot}
            AND umk_key_version = ${umkKeyVersion}
            AND dek_key_version = ${dekKeyVersion}
          RETURNING dek_slot
        `
      ]);
      const rows = results[0] as Array<{ dek_slot: number }>;
      return Boolean(rows?.length);
    },

    async listRecords(accountId) {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT account_id, record_id, dek_slot, key_version, record_version,
                 format_version, nonce, ciphertext, server_written_at
          FROM sync_records
          WHERE account_id = ${accountId}::uuid
        `
      ]);
      const rows = results[0] as Array<Record<string, unknown>>;
      return (rows || []).map((row) => ({
        accountId: String(row.account_id),
        recordId: String(row.record_id),
        dekSlot: Number(row.dek_slot),
        keyVersion: Number(row.key_version),
        recordVersion: Number(row.record_version),
        formatVersion: Number(row.format_version),
        nonce: asBuffer(row.nonce),
        ciphertext: asBuffer(row.ciphertext),
        serverWrittenAt: new Date(row.server_written_at as string | Date)
      }));
    },

    async putRecord(accountId, input) {
      if (input.expectedRecordVersion === 0) {
        if (input.recordVersion !== 1) {
          return { ok: false as const, conflict: true as const };
        }
        try {
          const results = await tenantTransaction(accountId, (sql) => [
            recordLock(sql, accountId, input.recordId),
            sql`
              INSERT INTO sync_records (
                account_id, record_id, dek_slot, key_version, record_version,
                format_version, nonce, ciphertext, server_written_at
              ) VALUES (
                ${accountId}::uuid,
                ${input.recordId}::uuid,
                ${input.dekSlot},
                ${input.keyVersion},
                ${input.recordVersion},
                ${input.formatVersion},
                ${input.nonce},
                ${input.ciphertext},
                date_trunc('minute', now())
              )
              RETURNING account_id, record_id, dek_slot, key_version, record_version,
                        format_version, nonce, ciphertext, server_written_at
            `
          ]);
          const rows = results[1] as Array<Record<string, unknown>>;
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

      if (input.recordVersion !== input.expectedRecordVersion + 1) {
        return { ok: false as const, conflict: true as const };
      }

      const results = await tenantTransaction(accountId, (sql) => [
        recordLock(sql, accountId, input.recordId),
        sql`
          UPDATE sync_records
          SET dek_slot = ${input.dekSlot},
              key_version = ${input.keyVersion},
              record_version = ${input.recordVersion},
              format_version = ${input.formatVersion},
              nonce = ${input.nonce},
              ciphertext = ${input.ciphertext},
              server_written_at = date_trunc('minute', now())
          WHERE account_id = ${accountId}::uuid
            AND record_id = ${input.recordId}::uuid
            AND record_version = ${input.expectedRecordVersion}
          RETURNING account_id, record_id, dek_slot, key_version, record_version,
                    format_version, nonce, ciphertext, server_written_at
        `
      ]);
      const rows = results[1] as Array<Record<string, unknown>>;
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
          DELETE FROM sync_records
          WHERE account_id = ${accountId}::uuid
            AND record_id = ${recordId}::uuid
            AND record_version = ${expectedRecordVersion}
          RETURNING record_id
        `
      ]);
      const found = results[1] as Array<{ record_version: number }>;
      const deleted = results[2] as Array<{ record_id: string }>;
      if (deleted?.length) return { ok: true as const };
      if (!found?.length) return { ok: false as const, notFound: true as const };
      return { ok: false as const, conflict: true as const };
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
    }
  };
}

/** Generic conflict response (stale record_version). */
export function conflictResponse(): NextResponse {
  return noStoreJson(SyncAuthErrors.conflict, 409);
}
