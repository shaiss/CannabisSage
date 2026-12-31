import { createHash, randomBytes, scrypt, timingSafeEqual } from 'crypto';
import { NextResponse } from 'next/server';
import { getSyncDb, hasSyncDatabaseUrl, type SyncSql } from './sync-db';

function scryptAsync(
  password: Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derived) => {
      if (err) reject(err);
      else resolve(Buffer.from(derived));
    });
  });
}

/** auth_proof is exactly 32 bytes (256-bit) base64url-unpadded (43 chars). */
export const AUTH_PROOF_BYTES = 32;
export const AUTH_PROOF_B64URL_LENGTH = 43;
export const VERIFIER_SALT_BYTES = 16;
export const VERIFIER_HASH_BYTES = 32;
export const TOKEN_BYTES = 32;
export const AUTH_SUBJECT_LENGTH = 32;
/** Bound session TTL: 7 days. */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Cap active non-revoked sessions per account. */
export const MAX_ACTIVE_SESSIONS = 20;
export const MAX_BODY_BYTES = 4096;

/** scrypt parameters (explicit N/r/p). auth_proof is already 256-bit entropy. */
export const SCRYPT_N = 16384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;

const GENERIC_UNAUTHORIZED = { error: 'unauthorized' } as const;
const GENERIC_BAD_REQUEST = { error: 'bad_request' } as const;
const GENERIC_CONFLICT = { error: 'conflict' } as const;
const GENERIC_TOO_MANY = { error: 'too_many_requests' } as const;
const GENERIC_PAYLOAD_TOO_LARGE = { error: 'payload_too_large' } as const;
const GENERIC_NOT_FOUND = { error: 'not_found' } as const;
const GENERIC_SERVER = { error: 'server_error' } as const;

export type VerifierRow = {
  accountId: string;
  authSubject: string;
  verifierSalt: Buffer;
  verifierHash: Buffer;
};

export type SessionRow = {
  sessionId: string;
  accountId: string;
  tokenHash: Buffer;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
};

export type DeletedVerifierRow = {
  accountId: string;
  authSubject: string;
  verifierSalt: Buffer;
  verifierHash: Buffer;
};

export type AuthStore = {
  lookupSubject(authSubject: string): Promise<VerifierRow | null>;
  rememberDeletedSubject(input: {
    authSubject: string;
    accountId: string;
    verifierSalt: Buffer;
    verifierHash: Buffer;
  }): Promise<void>;
  lookupDeletedSubject(
    authSubject: string,
    accountId?: string | null
  ): Promise<DeletedVerifierRow | null>;
  forgetDeletedSubject(authSubject: string): Promise<void>;
  /**
   * Atomically remember the subject for post-delete confirmation and hard-delete
   * the account. Returns false when the subject is no longer current or the
   * account is already gone.
   */
  deleteAccountRememberingSubject(input: {
    authSubject: string;
    accountId: string;
    verifierHash: Buffer;
  }): Promise<boolean>;
  registerAccount(input: {
    authSubject: string;
    verifierSalt: Buffer;
    verifierHash: Buffer;
  }): Promise<{ accountId: string }>;
  /**
   * Atomically prune to the session cap and insert a new session, but only
   * while the account verifier hash still matches the proof that was checked.
   * Returns null when the verifier changed (for example after rotation).
   */
  createSession(input: {
    accountId: string;
    tokenHash: Buffer;
    expiresAt: Date;
    expectedVerifierHash: Buffer;
  }): Promise<{ sessionId: string } | null>;
  lookupSession(tokenHash: Buffer): Promise<SessionRow | null>;
  revokeSession(sessionId: string, accountId: string): Promise<boolean>;
  countActiveSessions(accountId: string): Promise<number>;
  pruneOldestSessions(accountId: string, keepNewest: number): Promise<number>;
  touchSession(sessionId: string, accountId: string): Promise<void>;
  /**
   * Single transaction: update verifier salt/hash and revoke all other sessions
   * only if the checked verifier hash is still current and the keep session
   * is still active. Returns false when a concurrent rotation won.
   */
  rotateVerifier(input: {
    accountId: string;
    keepSessionId: string;
    expectedVerifierHash: Buffer;
    verifierSalt: Buffer;
    verifierHash: Buffer;
    newAuthSubject?: string | null;
  }): Promise<boolean>;
};

export type RateLimiter = {
  /** Returns true when the key is allowed; false when limited. */
  check(key: string): boolean | Promise<boolean>;
  reset(): void;
  /** Number of keys currently retained (for smoke / diagnostics). */
  size(): number;
};

/** Normalize sync or async limiter results. */
export async function allowRate(limiter: RateLimiter, key: string): Promise<boolean> {
  return await limiter.check(key);
}

export const LOGIN_RATE_WINDOW_MS = 60_000;
export const LOGIN_IP_MAX = 20;
export const LOGIN_SUBJECT_MAX = 10;
export const LOGIN_GLOBAL_MAX = 120;
export const LOGOUT_IP_MAX = 60;
export const LOGOUT_GLOBAL_MAX = 600;
export const ROTATE_IP_MAX = 20;
export const ROTATE_SUBJECT_MAX = 10;
export const ROTATE_GLOBAL_MAX = 120;
export const CRUD_IP_MAX = 300;
export const CRUD_SUBJECT_MAX = 240;
export const CRUD_GLOBAL_MAX = 2400;

let injectedStore: AuthStore | null = null;
let injectedIpLimiter: RateLimiter | null = null;
let injectedSubjectLimiter: RateLimiter | null = null;
let injectedGlobalLimiter: RateLimiter | null = null;
let injectedCrudIpLimiter: RateLimiter | null = null;
let injectedCrudSubjectLimiter: RateLimiter | null = null;
let injectedCrudGlobalLimiter: RateLimiter | null = null;
const liveIp = { value: null as RateLimiter | null };
const liveSubject = { value: null as RateLimiter | null };
const liveGlobal = { value: null as RateLimiter | null };
const liveCrudIp = { value: null as RateLimiter | null };
const liveCrudSubject = { value: null as RateLimiter | null };
const liveCrudGlobal = { value: null as RateLimiter | null };

export function setAuthStoreForTests(store: AuthStore | null): void {
  injectedStore = store;
}

export function setRateLimitersForTests(opts: {
  ip?: RateLimiter | null;
  subject?: RateLimiter | null;
  global?: RateLimiter | null;
} | null): void {
  if (!opts) {
    injectedIpLimiter = null;
    injectedSubjectLimiter = null;
    injectedGlobalLimiter = null;
    liveIp.value = null;
    liveSubject.value = null;
    liveGlobal.value = null;
    return;
  }
  if ('ip' in opts) injectedIpLimiter = opts.ip ?? null;
  if ('subject' in opts) injectedSubjectLimiter = opts.subject ?? opts.ip ?? null;
  if ('global' in opts) injectedGlobalLimiter = opts.global ?? null;
}

export function setCrudRateLimitersForTests(opts: {
  ip?: RateLimiter | null;
  subject?: RateLimiter | null;
  global?: RateLimiter | null;
} | null): void {
  if (!opts) {
    injectedCrudIpLimiter = null;
    injectedCrudSubjectLimiter = null;
    injectedCrudGlobalLimiter = null;
    liveCrudIp.value = null;
    liveCrudSubject.value = null;
    liveCrudGlobal.value = null;
    return;
  }
  if ('ip' in opts) injectedCrudIpLimiter = opts.ip ?? null;
  if ('subject' in opts) injectedCrudSubjectLimiter = opts.subject ?? opts.ip ?? null;
  if ('global' in opts) injectedCrudGlobalLimiter = opts.global ?? null;
}

export function isSyncApiEnabled(): boolean {
  return process.env.SYNC_API_ENABLED === 'true';
}

export function noStoreJson(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...extraHeaders }
  });
}

export function syncDisabledResponse(): NextResponse {
  return noStoreJson(GENERIC_NOT_FOUND, 404);
}

/** Crockford base32 alphabet (excludes I L O U) plus hex letters - 32-char opaque handle. */
const AUTH_SUBJECT_RE = /^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{32}$/;

export function isValidAuthSubject(value: unknown): value is string {
  return typeof value === 'string' && AUTH_SUBJECT_RE.test(value);
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64url');
}

export function base64UrlDecode(text: string): Buffer | null {
  if (typeof text !== 'string' || text.length === 0 || !B64URL_RE.test(text)) return null;
  try {
    const buf = Buffer.from(text, 'base64url');
    // Reject padded input and non-canonical encodings by re-encoding.
    if (base64UrlEncode(buf) !== text) return null;
    return buf;
  } catch {
    return null;
  }
}

/**
 * Parse auth_proof: strictly 32-byte base64url-unpadded (43 chars).
 * Reject any other length.
 */
export function parseAuthProof(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  if (value.length !== AUTH_PROOF_B64URL_LENGTH) return null;
  const buf = base64UrlDecode(value);
  if (!buf || buf.length !== AUTH_PROOF_BYTES) return null;
  return buf;
}

export function generateAuthSubject(): string {
  return randomBytes(16).toString('hex');
}

export function generateAuthProof(): Buffer {
  return randomBytes(AUTH_PROOF_BYTES);
}

export async function hashAuthProof(proof: Buffer, salt: Buffer): Promise<Buffer> {
  if (proof.length !== AUTH_PROOF_BYTES) throw new Error('invalid proof length');
  if (salt.length !== VERIFIER_SALT_BYTES) throw new Error('invalid salt length');
  // Node crypto.scrypt (async) with explicit N/r/p. auth_proof is already 256-bit.
  return scryptAsync(proof, salt, VERIFIER_HASH_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024
  });
}

export async function verifyAuthProof(
  proof: Buffer,
  salt: Buffer,
  expectedHash: Buffer
): Promise<boolean> {
  const actual = await hashAuthProof(proof, salt);
  if (actual.length !== expectedHash.length) return false;
  return timingSafeEqual(actual, expectedHash);
}

let dummyVerifyCalls = 0;

/** Dummy scrypt verify so unknown-subject login timing matches a real verify. */
export async function dummyVerifyAuthProof(): Promise<void> {
  dummyVerifyCalls += 1;
  const proof = Buffer.alloc(AUTH_PROOF_BYTES, 1);
  const salt = Buffer.alloc(VERIFIER_SALT_BYTES, 2);
  await hashAuthProof(proof, salt);
}

/** Test hook: how many times the unknown-subject dummy verify ran. */
export function dummyVerifyCallCountForTests(): number {
  return dummyVerifyCalls;
}

export function resetDummyVerifyCallCountForTests(): void {
  dummyVerifyCalls = 0;
}

export function hashBearerToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export function createBearerToken(): { token: string; tokenHash: Buffer } {
  const raw = randomBytes(TOKEN_BYTES);
  const token = base64UrlEncode(raw);
  return { token, tokenHash: hashBearerToken(token) };
}

/** Session expiry truncated to UTC minute precision (metadata hygiene). */
export function sessionExpiryFromNow(now = Date.now()): Date {
  const ms = now + SESSION_TTL_SECONDS * 1000;
  const d = new Date(ms);
  d.setUTCSeconds(0, 0);
  return d;
}

const LIMITER_MAX_KEYS = 10_000;

export function createFixedWindowLimiter(opts: {
  windowMs: number;
  max: number;
  maxKeys?: number;
}): RateLimiter {
  const hits = new Map<string, { count: number; resetAt: number }>();
  const maxKeys = opts.maxKeys ?? LIMITER_MAX_KEYS;

  function pruneExpired(now: number): void {
    for (const [k, v] of hits) {
      if (now >= v.resetAt) hits.delete(k);
    }
  }

  function capSize(): void {
    while (hits.size >= maxKeys) {
      const first = hits.keys().next().value;
      if (first === undefined) break;
      hits.delete(first);
    }
  }

  return {
    check(key: string): boolean {
      const now = Date.now();
      pruneExpired(now);
      const cur = hits.get(key);
      if (!cur || now >= cur.resetAt) {
        capSize();
        hits.set(key, { count: 1, resetAt: now + opts.windowMs });
        return true;
      }
      if (cur.count >= opts.max) return false;
      cur.count += 1;
      return true;
    },
    reset(): void {
      hits.clear();
    },
    size(): number {
      pruneExpired(Date.now());
      return hits.size;
    }
  };
}

/**
 * Postgres-backed fixed-window limiter shared across serverless instances.
 * Falls closed (deny) when the database call fails.
 */
export function createDbFixedWindowLimiter(opts: {
  windowMs: number;
  max: number;
}): RateLimiter {
  let lastSize = 0;
  return {
    async check(key: string): Promise<boolean> {
      try {
        const db = getSyncDb();
        const storedKey = createHash('sha256').update(String(key), 'utf8').digest('hex');
        const rows = (await db.sql`
          SELECT public.sync_rate_limit_hit(
            ${storedKey},
            ${opts.windowMs},
            ${opts.max}
          ) AS allowed
        `) as Array<{ allowed: boolean }>;
        const allowed = Boolean(rows?.[0]?.allowed);
        lastSize = allowed ? lastSize + 1 : lastSize;
        return allowed;
      } catch (err) {
        // Fail closed, but do not disguise a database failure as a used-up budget.
        throw err;
      }
    },
    reset(): void {
      lastSize = 0;
    },
    size(): number {
      return lastSize;
    }
  };
}

function pickLimiter(
  injected: RateLimiter | null,
  cache: { value: RateLimiter | null },
  memory: RateLimiter,
  dbFactory: () => RateLimiter
): RateLimiter {
  if (injected) return injected;
  if (!cache.value) {
    cache.value = hasSyncDatabaseUrl() ? dbFactory() : memory;
  }
  return cache.value;
}

const memoryIpLimiter = createFixedWindowLimiter({
  windowMs: LOGIN_RATE_WINDOW_MS,
  max: LOGIN_IP_MAX
});
const memorySubjectLimiter = createFixedWindowLimiter({
  windowMs: LOGIN_RATE_WINDOW_MS,
  max: LOGIN_SUBJECT_MAX
});
const memoryGlobalLimiter = createFixedWindowLimiter({
  windowMs: LOGIN_RATE_WINDOW_MS,
  max: LOGIN_GLOBAL_MAX
});
const memoryCrudIpLimiter = createFixedWindowLimiter({
  windowMs: LOGIN_RATE_WINDOW_MS,
  max: CRUD_IP_MAX
});
const memoryCrudSubjectLimiter = createFixedWindowLimiter({
  windowMs: LOGIN_RATE_WINDOW_MS,
  max: CRUD_SUBJECT_MAX
});
const memoryCrudGlobalLimiter = createFixedWindowLimiter({
  windowMs: LOGIN_RATE_WINDOW_MS,
  max: CRUD_GLOBAL_MAX
});

export function getIpRateLimiter(): RateLimiter {
  return pickLimiter(injectedIpLimiter, liveIp, memoryIpLimiter, () =>
    createDbFixedWindowLimiter({ windowMs: LOGIN_RATE_WINDOW_MS, max: LOGIN_IP_MAX })
  );
}

export function getSubjectRateLimiter(): RateLimiter {
  return pickLimiter(injectedSubjectLimiter, liveSubject, memorySubjectLimiter, () =>
    createDbFixedWindowLimiter({ windowMs: LOGIN_RATE_WINDOW_MS, max: LOGIN_SUBJECT_MAX })
  );
}

export function getGlobalRateLimiter(): RateLimiter {
  return pickLimiter(injectedGlobalLimiter, liveGlobal, memoryGlobalLimiter, () =>
    createDbFixedWindowLimiter({ windowMs: LOGIN_RATE_WINDOW_MS, max: LOGIN_GLOBAL_MAX })
  );
}

export function getCrudIpRateLimiter(): RateLimiter {
  return pickLimiter(injectedCrudIpLimiter, liveCrudIp, memoryCrudIpLimiter, () =>
    createDbFixedWindowLimiter({ windowMs: LOGIN_RATE_WINDOW_MS, max: CRUD_IP_MAX })
  );
}

export function getCrudSubjectRateLimiter(): RateLimiter {
  return pickLimiter(injectedCrudSubjectLimiter, liveCrudSubject, memoryCrudSubjectLimiter, () =>
    createDbFixedWindowLimiter({ windowMs: LOGIN_RATE_WINDOW_MS, max: CRUD_SUBJECT_MAX })
  );
}

export function getCrudGlobalRateLimiter(): RateLimiter {
  return pickLimiter(injectedCrudGlobalLimiter, liveCrudGlobal, memoryCrudGlobalLimiter, () =>
    createDbFixedWindowLimiter({ windowMs: LOGIN_RATE_WINDOW_MS, max: CRUD_GLOBAL_MAX })
  );
}

/** Sessionless delete-confirmation probes share login budgets (not CRUD). */
export function getAccountProbeIpRateLimiter(): RateLimiter {
  return getIpRateLimiter();
}

export function getAccountProbeSubjectRateLimiter(): RateLimiter {
  return getSubjectRateLimiter();
}

export function getAccountProbeGlobalRateLimiter(): RateLimiter {
  return getGlobalRateLimiter();
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function isMissingRotateHelper(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  if (e.code === '42883') return true;
  return (
    typeof e.message === 'string' &&
    /function .*sync_auth_rotate_verifier.* does not exist/i.test(e.message)
  );
}

export function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  if (e.code === '23505') return true;
  return typeof e.message === 'string' && /duplicate key|unique constraint/i.test(e.message);
}

function asBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') {
    // Neon may return hex (\x...) or base64 depending on driver settings.
    if (value.startsWith('\\x')) return Buffer.from(value.slice(2), 'hex');
    return Buffer.from(value, 'base64');
  }
  throw new Error('expected bytea');
}

function createDbAuthStore(): AuthStore {
  const db = getSyncDb();

  return {
    async lookupSubject(authSubject: string): Promise<VerifierRow | null> {
      const rows = (await db.sql`
        SELECT account_id, verifier_salt, verifier_hash
        FROM sync_auth_lookup_subject(${authSubject})
      `) as Array<{
        account_id: string;
        verifier_salt: unknown;
        verifier_hash: unknown;
      }>;
      if (!rows.length) return null;
      const row = rows[0];
      return {
        accountId: String(row.account_id),
        authSubject,
        verifierSalt: asBuffer(row.verifier_salt),
        verifierHash: asBuffer(row.verifier_hash)
      };
    },

    async rememberDeletedSubject(input): Promise<void> {
      await db.sql`SELECT sync_auth_prune_deleted_subjects()`;
      await db.sql`
        SELECT sync_auth_remember_deleted_subject(
          ${input.authSubject},
          ${input.accountId}::uuid,
          ${input.verifierSalt},
          ${input.verifierHash}
        )
      `;
    },

    async lookupDeletedSubject(
      authSubject: string,
      accountId?: string | null
    ): Promise<DeletedVerifierRow | null> {
      await db.sql`SELECT sync_auth_prune_deleted_subjects()`;
      const rows = (await db.sql`
        SELECT account_id, verifier_salt, verifier_hash
        FROM sync_auth_lookup_deleted_subject(
          ${authSubject},
          ${accountId || null}::uuid
        )
      `) as Array<{
        account_id: string;
        verifier_salt: unknown;
        verifier_hash: unknown;
      }>;
      if (!rows.length) return null;
      const row = rows[0];
      return {
        accountId: String(row.account_id),
        authSubject,
        verifierSalt: asBuffer(row.verifier_salt),
        verifierHash: asBuffer(row.verifier_hash)
      };
    },

    async forgetDeletedSubject(authSubject: string): Promise<void> {
      await db.sql`SELECT sync_auth_forget_deleted_subject(${authSubject})`;
    },

    async deleteAccountRememberingSubject(input): Promise<boolean> {
      await db.sql`SELECT sync_auth_prune_deleted_subjects()`;
      const rows = (await db.sql`
        SELECT sync_auth_delete_account_remembering(
          ${input.authSubject},
          ${input.accountId}::uuid,
          ${input.verifierHash}
        ) AS deleted
      `) as Array<{ deleted: boolean | null }>;
      return rows[0]?.deleted === true;
    },

    async registerAccount(input): Promise<{ accountId: string }> {
      const rows = (await db.sql`
        SELECT sync_auth_register_account(
          ${input.authSubject},
          ${input.verifierSalt},
          ${input.verifierHash}
        ) AS account_id
      `) as Array<{ account_id: string | null }>;
      const accountId = rows[0]?.account_id;
      if (!accountId) throw new Error('register failed');
      return { accountId: String(accountId) };
    },

    async createSession(input): Promise<{ sessionId: string } | null> {
      const keepNewest = MAX_ACTIVE_SESSIONS - 1;
      const results = await tenantTransaction(input.accountId, (sql) => [
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.accountId}, 0))`,
        sql`
          WITH current AS (
            SELECT 1
            FROM sync_auth_verifiers
            WHERE account_id = ${input.accountId}::uuid
              AND verifier_hash = ${input.expectedVerifierHash}
          ),
          ranked AS (
            SELECT session_id,
                   row_number() OVER (ORDER BY created_at DESC, session_id DESC) AS rn
            FROM sync_sessions
            WHERE account_id = ${input.accountId}::uuid
              AND revoked_at IS NULL
              AND expires_at > now()
          ),
          doomed AS (
            SELECT session_id FROM ranked
            WHERE rn > ${keepNewest}
              AND EXISTS (SELECT 1 FROM current)
          )
          UPDATE sync_sessions s
          SET revoked_at = date_trunc('minute', now())
          FROM doomed d
          WHERE s.session_id = d.session_id
            AND s.account_id = ${input.accountId}::uuid
          RETURNING s.session_id
        `,
        sql`
          INSERT INTO sync_sessions (account_id, token_hash, expires_at)
          SELECT
            ${input.accountId}::uuid,
            ${input.tokenHash},
            date_trunc('minute', ${input.expiresAt.toISOString()}::timestamptz)
          WHERE EXISTS (
            SELECT 1
            FROM sync_auth_verifiers
            WHERE account_id = ${input.accountId}::uuid
              AND verifier_hash = ${input.expectedVerifierHash}
          )
          RETURNING session_id
        `
      ]);
      const rows = results[2] as Array<{ session_id: string }>;
      if (!rows?.[0]?.session_id) return null;
      return { sessionId: String(rows[0].session_id) };
    },

    async lookupSession(tokenHash: Buffer): Promise<SessionRow | null> {
      const rows = (await db.sql`
        SELECT session_id, account_id, expires_at, revoked_at
        FROM sync_auth_lookup_session(${tokenHash})
      `) as Array<{
        session_id: string;
        account_id: string;
        expires_at: string | Date;
        revoked_at: string | Date | null;
      }>;
      if (!rows.length) return null;
      const row = rows[0];
      return {
        sessionId: String(row.session_id),
        accountId: String(row.account_id),
        tokenHash,
        createdAt: new Date(0),
        expiresAt: new Date(row.expires_at),
        revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
        lastUsedAt: null
      };
    },

    async revokeSession(sessionId: string, accountId: string): Promise<boolean> {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          UPDATE sync_sessions
          SET revoked_at = date_trunc('minute', now())
          WHERE session_id = ${sessionId}::uuid
            AND account_id = ${accountId}::uuid
            AND revoked_at IS NULL
          RETURNING session_id
        `
      ]);
      const rows = results[0] as Array<{ session_id: string }>;
      return Boolean(rows?.length);
    },

    async countActiveSessions(accountId: string): Promise<number> {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          SELECT count(*)::int AS n
          FROM sync_sessions
          WHERE account_id = ${accountId}::uuid
            AND revoked_at IS NULL
            AND expires_at > now()
        `
      ]);
      const rows = results[0] as Array<{ n: number }>;
      return Number(rows?.[0]?.n ?? 0);
    },

    async pruneOldestSessions(accountId: string, keepNewest: number): Promise<number> {
      const results = await tenantTransaction(accountId, (sql) => [
        sql`
          WITH ranked AS (
            SELECT session_id,
                   row_number() OVER (ORDER BY created_at DESC, session_id DESC) AS rn
            FROM sync_sessions
            WHERE account_id = ${accountId}::uuid
              AND revoked_at IS NULL
              AND expires_at > now()
          ),
          doomed AS (
            SELECT session_id FROM ranked WHERE rn > ${keepNewest}
          )
          UPDATE sync_sessions s
          SET revoked_at = date_trunc('minute', now())
          FROM doomed d
          WHERE s.session_id = d.session_id
            AND s.account_id = ${accountId}::uuid
          RETURNING s.session_id
        `
      ]);
      const rows = results[0] as Array<{ session_id: string }>;
      return rows?.length ?? 0;
    },

    async touchSession(sessionId: string, accountId: string): Promise<void> {
      await tenantTransaction(accountId, (sql) => [
        sql`
          UPDATE sync_sessions
          SET last_used_at = date_trunc('minute', now())
          WHERE session_id = ${sessionId}::uuid
            AND account_id = ${accountId}::uuid
        `
      ]);
    },

    async rotateVerifier(input): Promise<boolean> {
      const nextSubject =
        typeof input.newAuthSubject === 'string' && input.newAuthSubject
          ? input.newAuthSubject
          : null;
      // Prefer the 005 helper so sync_accounts.auth_subject stays aligned.
      try {
        const rows = (await db.sql`
          SELECT public.sync_auth_rotate_verifier(
            ${input.accountId}::uuid,
            ${input.expectedVerifierHash},
            ${input.verifierSalt},
            ${input.verifierHash},
            ${input.keepSessionId}::uuid,
            ${nextSubject}
          ) AS ok
        `) as Array<{ ok: boolean }>;
        if (typeof rows?.[0]?.ok === 'boolean') return Boolean(rows[0].ok);
      } catch (err) {
        // Fall back only when 005 is not applied. Any other failure, including a
        // lost response after the helper committed, must not run the legacy update.
        if (!isMissingRotateHelper(err)) throw err;
      }
      const results = await tenantTransaction(input.accountId, (sql) => [
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.accountId}, 0))`,
        sql`
          UPDATE sync_auth_verifiers
          SET verifier_salt = ${input.verifierSalt},
              verifier_hash = ${input.verifierHash},
              auth_subject = COALESCE(${nextSubject}, auth_subject),
              updated_at = date_trunc('minute', now())
          WHERE account_id = ${input.accountId}::uuid
            AND verifier_hash = ${input.expectedVerifierHash}
            AND EXISTS (
              SELECT 1
              FROM sync_sessions
              WHERE session_id = ${input.keepSessionId}::uuid
                AND account_id = ${input.accountId}::uuid
                AND revoked_at IS NULL
                AND expires_at > now()
            )
            AND (
              ${nextSubject}::text IS NULL
              OR NOT EXISTS (
                SELECT 1
                FROM sync_auth_lookup_subject(${nextSubject})
                WHERE account_id <> ${input.accountId}::uuid
              )
            )
          RETURNING account_id
        `,
        sql`
          UPDATE sync_accounts
          SET auth_subject = ${nextSubject}
          WHERE account_id = ${input.accountId}::uuid
            AND ${nextSubject}::text IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM sync_auth_verifiers
              WHERE account_id = ${input.accountId}::uuid
                AND verifier_hash = ${input.verifierHash}
            )
        `,
        sql`
          UPDATE sync_sessions
          SET revoked_at = date_trunc('minute', now())
          WHERE account_id = ${input.accountId}::uuid
            AND session_id <> ${input.keepSessionId}::uuid
            AND revoked_at IS NULL
            AND EXISTS (
              SELECT 1
              FROM sync_auth_verifiers
              WHERE account_id = ${input.accountId}::uuid
                AND verifier_hash = ${input.verifierHash}
            )
        `
      ]);
      const updated = results[1] as Array<{ account_id: string }>;
      return Boolean(updated?.length);
    }
  };
}

export function getAuthStore(): AuthStore {
  return injectedStore ?? createDbAuthStore();
}

type RequestLike = {
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
  body?: ReadableStream<Uint8Array> | null;
};

class BodyTooLargeError extends Error {
  constructor() {
    super('body too large');
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Read at most maxBytes from the request stream. Cancels the reader on overflow
 * so an omitted Content-Length cannot force a full buffer first.
 */
async function readBodyCapped(req: RequestLike, maxBytes: number): Promise<string> {
  const stream = req.body;
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new BodyTooLargeError();
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // cancel() already released the lock
      }
    }
    const buf = Buffer.concat(
      chunks.map((c) => Buffer.from(c)),
      total
    );
    return buf.toString('utf8');
  }

  const raw = await req.text();
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw new BodyTooLargeError();
  return raw;
}

/**
 * Strict JSON body reader: Content-Type application/json, <= 4096 bytes.
 * Never logs the body.
 */
export async function readJsonBody(
  req: RequestLike,
  maxBytes = MAX_BODY_BYTES
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: NextResponse }
> {
  const ct = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    return { ok: false, response: noStoreJson(GENERIC_BAD_REQUEST, 400) };
  }

  const declared = req.headers.get('content-length');
  if (declared !== null && declared !== '') {
    const n = Number(declared);
    if (!Number.isFinite(n) || n < 0 || n > maxBytes) {
      return { ok: false, response: noStoreJson(GENERIC_PAYLOAD_TOO_LARGE, 413) };
    }
  }

  let raw: string;
  try {
    raw = await readBodyCapped(req, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return { ok: false, response: noStoreJson(GENERIC_PAYLOAD_TOO_LARGE, 413) };
    }
    return { ok: false, response: noStoreJson(GENERIC_BAD_REQUEST, 400) };
  }

  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength > maxBytes) {
    return { ok: false, response: noStoreJson(GENERIC_PAYLOAD_TOO_LARGE, 413) };
  }

  let parsed: unknown;
  try {
    parsed = raw.length ? JSON.parse(raw) : null;
  } catch {
    return { ok: false, response: noStoreJson(GENERIC_BAD_REQUEST, 400) };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, response: noStoreJson(GENERIC_BAD_REQUEST, 400) };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Client IP for rate-limit keys. Prefer headers the host overwrites
 * (Vercel sets x-vercel-forwarded-for / x-real-ip / x-forwarded-for).
 * Fall back to the first x-forwarded-for hop for local/dev.
 */
export function clientIp(req: RequestLike): string {
  const vercelFwd = req.headers.get('x-vercel-forwarded-for');
  if (vercelFwd) {
    const first = vercelFwd.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const real = req.headers.get('x-real-ip');
  if (real) return real.trim().slice(0, 64);
  const fwd = req.headers.get('x-forwarded-for');
  if (fwd) {
    const first = fwd.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  return 'unknown';
}

export function extractBearerToken(req: RequestLike): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return null;
  const token = m[1].trim();
  if (!token || token.length > 128) return null;
  return token;
}

export async function requireActiveSession(
  req: RequestLike
): Promise<
  | { ok: true; session: SessionRow; token: string }
  | { ok: false; response: NextResponse }
> {
  const token = extractBearerToken(req);
  if (!token) {
    return { ok: false, response: noStoreJson(GENERIC_UNAUTHORIZED, 401) };
  }
  const tokenHash = hashBearerToken(token);
  const store = getAuthStore();
  const session = await store.lookupSession(tokenHash);
  if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
    return { ok: false, response: noStoreJson(GENERIC_UNAUTHORIZED, 401) };
  }
  return { ok: true, session, token };
}

export const SyncAuthErrors = {
  unauthorized: GENERIC_UNAUTHORIZED,
  badRequest: GENERIC_BAD_REQUEST,
  conflict: GENERIC_CONFLICT,
  tooMany: GENERIC_TOO_MANY,
  payloadTooLarge: GENERIC_PAYLOAD_TOO_LARGE,
  notFound: GENERIC_NOT_FOUND,
  server: GENERIC_SERVER
} as const;
