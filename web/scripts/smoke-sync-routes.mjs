#!/usr/bin/env node
/**
 * Smoke suite for gated sync data routes (PR 5 + PR 6 hardening).
 * Mock DB only - zero Neon, zero network.
 *
 * Covers:
 *   - Fail-closed 404 unless SYNC_API_ENABLED === 'true' (before DB)
 *   - Bearer session required; auth_proof alone never authorizes data writes
 *   - Key wraps / DEK wraps / records CRUD round trip on mocks
 *   - Cursor pagination on list endpoints
 *   - Strict parseKdfParams (exact key sets + PBKDF2 bounds)
 *   - CRUD rate limits (IP + per-account + global)
 *   - Monotonic wrap version checks (409 on downgrade)
 *   - DELETE /account requires auth_proof in addition to bearer
 *   - Stale record_version -> 409; new rows start at version 1
 *   - Hard delete of account sync data
 *   - No logging of bodies / tokens / ciphertext
 *   - Static ASCII / gate checks on route sources
 *
 * Run: node web/scripts/smoke-sync-routes.mjs
 */
import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  createHarness,
  nextServerMock,
  makeRequest,
  withEnv,
  webRoot
} from './lib/ts-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks += 1;
};
const eq = (a, b, msg) => {
  assert.deepStrictEqual(a, b, msg);
  checks += 1;
};

function assertAscii(label, text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    assert(code < 128, `${label} must be 100% ASCII (non-ASCII at index ${i})`);
  }
  checks += 1;
}

function headerCache(res) {
  const h = res.headers || {};
  return h['Cache-Control'] || h['cache-control'] || null;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function opaqueNonce() {
  return crypto.randomBytes(12);
}

function opaqueWrap() {
  return crypto.randomBytes(48);
}

function opaqueCiphertext() {
  return crypto.randomBytes(1040);
}

/** 16-byte salt as base64url-unpadded (22 chars), matching extension v1. */
function validSalt() {
  return b64url(crypto.randomBytes(16));
}

function makeMemoryAuthStore() {
  const verifiers = new Map();
  const deletedSubjects = new Map();
  const sessions = new Map();
  const byTokenHash = new Map();

  return {
    deletedSubjects,
    async lookupSubject(authSubject) {
      return verifiers.get(authSubject) || null;
    },
    async rememberDeletedSubject({ authSubject, accountId, verifierSalt, verifierHash }) {
      const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
      for (const [key, row] of [...deletedSubjects.entries()]) {
        if (row.deletedAt < cutoff) deletedSubjects.delete(key);
      }
      deletedSubjects.set(authSubject + ':' + accountId, {
        accountId,
        authSubject,
        verifierSalt: Buffer.from(verifierSalt),
        verifierHash: Buffer.from(verifierHash),
        deletedAt: Date.now()
      });
    },
    async lookupDeletedSubject(authSubject, accountId) {
      const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
      for (const [key, row] of [...deletedSubjects.entries()]) {
        if (row.deletedAt < cutoff) deletedSubjects.delete(key);
      }
      if (accountId) return deletedSubjects.get(authSubject + ':' + accountId) || null;
      for (const row of deletedSubjects.values()) {
        if (row.authSubject === authSubject) return row;
      }
      return null;
    },
    async forgetDeletedSubject(authSubject) {
      for (const key of [...deletedSubjects.keys()]) {
        if (key.startsWith(authSubject + ':')) deletedSubjects.delete(key);
      }
    },
    async deleteAccountRememberingSubject({ authSubject, accountId, verifierHash }) {
      const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
      for (const [key, marker] of [...deletedSubjects.entries()]) {
        if (marker.deletedAt < cutoff) deletedSubjects.delete(key);
      }
      const row = verifiers.get(authSubject);
      if (
        !row ||
        row.accountId !== accountId ||
        !row.verifierHash.equals(Buffer.from(verifierHash))
      ) {
        return false;
      }
      deletedSubjects.set(authSubject + ':' + row.accountId, {
        accountId: row.accountId,
        authSubject,
        verifierSalt: Buffer.from(row.verifierSalt),
        verifierHash: Buffer.from(row.verifierHash),
        deletedAt: Date.now()
      });
      verifiers.delete(authSubject);
      for (const [sessionId, session] of sessions.entries()) {
        if (session.accountId === accountId) {
          sessions.delete(sessionId);
          byTokenHash.delete(Buffer.from(session.tokenHash).toString('hex'));
        }
      }
      return true;
    },
    async registerAccount({ authSubject, verifierSalt, verifierHash }) {
      const accountId = crypto.randomUUID();
      verifiers.set(authSubject, {
        accountId,
        authSubject,
        verifierSalt: Buffer.from(verifierSalt),
        verifierHash: Buffer.from(verifierHash)
      });
      return { accountId };
    },
    async createSession({ accountId, tokenHash, expiresAt }) {
      const sessionId = crypto.randomUUID();
      const row = {
        sessionId,
        accountId,
        tokenHash: Buffer.from(tokenHash),
        createdAt: new Date(),
        expiresAt: new Date(expiresAt),
        revokedAt: null,
        lastUsedAt: null
      };
      sessions.set(sessionId, row);
      byTokenHash.set(Buffer.from(tokenHash).toString('hex'), sessionId);
      return { sessionId };
    },
    async lookupSession(tokenHash) {
      const id = byTokenHash.get(Buffer.from(tokenHash).toString('hex'));
      if (!id) return null;
      const row = sessions.get(id);
      return row ? { ...row, tokenHash: Buffer.from(row.tokenHash) } : null;
    },
    async revokeSession(sessionId, accountId) {
      const row = sessions.get(sessionId);
      if (!row || row.accountId !== accountId || row.revokedAt) return false;
      row.revokedAt = new Date();
      return true;
    },
    async countActiveSessions() {
      return 0;
    },
    async pruneOldestSessions() {
      return 0;
    },
    async touchSession() {},
    async rotateVerifier() {
      return false;
    },
    // Test helpers
    _sessions: sessions,
    _verifiers: verifiers
  };
}

function paginateSorted(items, cursorKey, opts) {
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 100);
  const cursor = opts?.cursor || null;
  let filtered = items.slice().sort((a, b) => {
    const ka = String(a[cursorKey]);
    const kb = String(b[cursorKey]);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  if (cursor) {
    filtered = filtered.filter((row) => String(row[cursorKey]) > cursor);
  }
  const page = filtered.slice(0, limit);
  const nextCursor =
    filtered.length > limit ? String(page[page.length - 1][cursorKey]) : null;
  return { items: page.map((r) => ({ ...r })), nextCursor };
}

function makeMemoryDataStore() {
  const keyWraps = new Map(); // accountId -> Map(wrapId -> row)
  const dekWraps = new Map(); // accountId -> Map(key -> row)
  const records = new Map(); // accountId -> Map(recordId -> row)
  const tombstones = new Map(); // accountId -> Map(recordId -> row)
  const accounts = new Set();

  function accountKeyMap(root, accountId) {
    if (!root.has(accountId)) root.set(accountId, new Map());
    return root.get(accountId);
  }

  return {
    keyWraps,
    dekWraps,
    records,
    accounts,
    ensureAccount(accountId) {
      accounts.add(accountId);
    },
    async listKeyWraps(accountId, opts) {
      const items = [...(keyWraps.get(accountId)?.values() || [])];
      return paginateSorted(items, 'wrapId', opts);
    },
    async putKeyWrap(accountId, row) {
      accounts.add(accountId);
      const m = accountKeyMap(keyWraps, accountId);
      const existing = m.get(row.wrapId);
      if (existing && existing.keyVersion > row.keyVersion) {
        return { ok: false, conflict: true };
      }
      for (const other of m.values()) {
        if (
          other.wrapId !== row.wrapId &&
          other.wrapKind === row.wrapKind &&
          other.keyVersion === row.keyVersion
        ) {
          return { ok: false, conflict: true };
        }
      }
      const stored = {
        ...row,
        accountId,
        nonce: Buffer.from(row.nonce),
        wrappedUmk: Buffer.from(row.wrappedUmk),
        kdfParams: { ...row.kdfParams }
      };
      m.set(row.wrapId, stored);
      return { ok: true, row: { ...stored } };
    },
    async deleteKeyWrap(accountId, wrapId, expectedKeyVersion) {
      const m = keyWraps.get(accountId);
      const row = m?.get(wrapId);
      if (!row) return { ok: false, notFound: true };
      if (row.keyVersion !== expectedKeyVersion) {
        return { ok: false, conflict: true };
      }
      m.delete(wrapId);
      return { ok: true };
    },
    async listDekWraps(accountId, opts) {
      const items = [...(dekWraps.get(accountId)?.values() || [])];
      const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 100);
      const cursor = opts?.cursor || null;
      let sorted = items.slice().sort((a, b) => {
        if (a.dekSlot !== b.dekSlot) return a.dekSlot - b.dekSlot;
        if (a.umkKeyVersion !== b.umkKeyVersion) {
          return a.umkKeyVersion - b.umkKeyVersion;
        }
        return a.dekKeyVersion - b.dekKeyVersion;
      });
      if (cursor) {
        const parts = cursor.split(':').map(Number);
        if (parts.length === 3) {
          sorted = sorted.filter((row) => {
            if (row.dekSlot > parts[0]) return true;
            if (row.dekSlot < parts[0]) return false;
            if (row.umkKeyVersion > parts[1]) return true;
            if (row.umkKeyVersion < parts[1]) return false;
            return row.dekKeyVersion > parts[2];
          });
        }
      }
      const page = sorted.slice(0, limit);
      let nextCursor = null;
      if (sorted.length > limit && page.length) {
        const last = page[page.length - 1];
        nextCursor = `${last.dekSlot}:${last.umkKeyVersion}:${last.dekKeyVersion}`;
      }
      return { items: page.map((r) => ({ ...r })), nextCursor };
    },
    async putDekWrap(accountId, row) {
      accounts.add(accountId);
      const m = accountKeyMap(dekWraps, accountId);
      for (const existing of m.values()) {
        if (existing.dekSlot !== row.dekSlot) continue;
        if (
          existing.umkKeyVersion > row.umkKeyVersion ||
          (existing.umkKeyVersion === row.umkKeyVersion &&
            existing.dekKeyVersion > row.dekKeyVersion)
        ) {
          return { ok: false, conflict: true };
        }
      }
      const key = `${row.dekSlot}:${row.umkKeyVersion}:${row.dekKeyVersion}`;
      const prior = m.get(key);
      if (
        prior &&
        (!prior.nonce.equals(Buffer.from(row.nonce)) ||
          !prior.wrappedDek.equals(Buffer.from(row.wrappedDek)) ||
          JSON.stringify(prior.kdfParams) !== JSON.stringify(row.kdfParams))
      ) {
        return { ok: false, conflict: true };
      }
      const stored = {
        ...row,
        accountId,
        nonce: Buffer.from(row.nonce),
        wrappedDek: Buffer.from(row.wrappedDek),
        kdfParams: { ...row.kdfParams }
      };
      m.set(key, stored);
      return { ok: true, row: { ...stored } };
    },
    async deleteDekWrap(accountId, dekSlot, umkKeyVersion, dekKeyVersion) {
      const m = dekWraps.get(accountId);
      const key = `${dekSlot}:${umkKeyVersion}:${dekKeyVersion}`;
      if (!m || !m.has(key)) return false;
      m.delete(key);
      return true;
    },
    async listRecords(accountId, opts) {
      const items = [...(records.get(accountId)?.values() || [])];
      return paginateSorted(items, 'recordId', opts);
    },
    async listRecordTombstones(accountId, opts) {
      const items = [...(tombstones.get(accountId)?.values() || [])];
      return paginateSorted(items, 'recordId', {
        limit: Math.min(Math.max(opts?.limit ?? 50, 1), 32),
        cursor: opts?.cursor || null
      });
    },
    async putRecord(accountId, input) {
      accounts.add(accountId);
      const m = accountKeyMap(records, accountId);
      const existing = m.get(input.recordId);
      const marked = tombstones.get(accountId)?.get(input.recordId);
      if (input.restoreDeleted) {
        if (
          existing &&
          existing.recordVersion === input.recordVersion &&
          existing.formatVersion === input.formatVersion &&
          existing.dekSlot === input.dekSlot &&
          existing.keyVersion === input.keyVersion &&
          Buffer.compare(existing.nonce, input.nonce) === 0 &&
          Buffer.compare(existing.ciphertext, input.ciphertext) === 0
        ) {
          return { ok: true, row: { ...existing } };
        }
      }
      const wrapsNow = dekWraps.get(accountId);
      if (wrapsNow) {
        for (const wrap of wrapsNow.values()) {
          if (wrap.dekSlot === input.dekSlot && wrap.dekKeyVersion > input.keyVersion) {
            return { ok: false, conflict: true };
          }
        }
      }
      if (input.restoreDeleted) {
        if (
          existing ||
          !marked ||
          marked.recordVersion !== input.expectedRecordVersion ||
          input.recordVersion !== input.expectedRecordVersion + 1
        ) {
          return { ok: false, conflict: true };
        }
        tombstones.get(accountId).delete(input.recordId);
        const restored = {
          accountId,
          recordId: input.recordId,
          dekSlot: input.dekSlot,
          keyVersion: input.keyVersion,
          recordVersion: input.recordVersion,
          formatVersion: input.formatVersion,
          nonce: Buffer.from(input.nonce),
          ciphertext: Buffer.from(input.ciphertext),
          serverWrittenAt: new Date(Date.UTC(2026, 0, 1, 12, 2, 0))
        };
        m.set(input.recordId, restored);
        return { ok: true, row: { ...restored } };
      } else if (input.expectedRecordVersion === 0 && marked) {
        return { ok: false, conflict: true };
      }
      if (input.expectedRecordVersion === 0 && !input.restoreDeleted) {
        if (input.recordVersion !== 1 || existing) {
          return { ok: false, conflict: true };
        }
        const row = {
          accountId,
          recordId: input.recordId,
          dekSlot: input.dekSlot,
          keyVersion: input.keyVersion,
          recordVersion: input.recordVersion,
          formatVersion: input.formatVersion,
          nonce: Buffer.from(input.nonce),
          ciphertext: Buffer.from(input.ciphertext),
          serverWrittenAt: new Date(Date.UTC(2026, 0, 1, 12, 0, 0))
        };
        m.set(input.recordId, row);
        return { ok: true, row: { ...row } };
      }
      if (
        !existing ||
        existing.recordVersion !== input.expectedRecordVersion ||
        input.recordVersion !== input.expectedRecordVersion + 1
      ) {
        return { ok: false, conflict: true };
      }
      const row = {
        accountId,
        recordId: input.recordId,
        dekSlot: input.dekSlot,
        keyVersion: input.keyVersion,
        recordVersion: input.recordVersion,
        formatVersion: input.formatVersion,
        nonce: Buffer.from(input.nonce),
        ciphertext: Buffer.from(input.ciphertext),
        serverWrittenAt: new Date(Date.UTC(2026, 0, 1, 12, 1, 0))
      };
      m.set(input.recordId, row);
      return { ok: true, row: { ...row } };
    },
    async deleteRecord(accountId, recordId, expectedRecordVersion) {
      const m = records.get(accountId);
      const row = m?.get(recordId);
      if (!row) return { ok: false, notFound: true };
      if (row.recordVersion !== expectedRecordVersion) {
        return { ok: false, conflict: true };
      }
      m.delete(recordId);
      accountKeyMap(tombstones, accountId).set(recordId, {
        recordId,
        recordVersion: expectedRecordVersion
      });
      return { ok: true };
    },
    async hardDeleteAccount(accountId) {
      if (!accounts.has(accountId) && !keyWraps.has(accountId) && !records.has(accountId)) {
        if (!dekWraps.has(accountId)) return false;
      }
      const had =
        accounts.has(accountId) ||
        keyWraps.has(accountId) ||
        dekWraps.has(accountId) ||
        records.has(accountId);
      accounts.delete(accountId);
      keyWraps.delete(accountId);
      dekWraps.delete(accountId);
      records.delete(accountId);
      tombstones.delete(accountId);
      return had;
    },
    async accountExists(accountId) {
      return accounts.has(accountId);
    }
  };
}

function makeLimiter({ max = 10_000 } = {}) {
  return {
    check() {
      return true;
    },
    reset() {},
    size() {
      return 0;
    }
  };
}

function loadRoutes(authStore, dataStore) {
  const harness = createHarness({
    mocks: {
      'next/server': nextServerMock,
      '@neondatabase/serverless': {
        neon() {
          throw new Error('smoke-sync-routes: unexpected Neon connection');
        }
      }
    }
  });

  const syncAuth = harness.load('lib/sync-auth.ts');
  syncAuth.setAuthStoreForTests(authStore);
  syncAuth.setRateLimitersForTests({
    ip: makeLimiter(),
    subject: makeLimiter(),
    global: makeLimiter()
  });
  syncAuth.setCrudRateLimitersForTests({
    ip: makeLimiter(),
    subject: makeLimiter(),
    global: makeLimiter()
  });

  const syncDb = harness.load('lib/sync-db.ts');
  syncDb.setSyncDbForTests({
    sql() {
      throw new Error('smoke-sync-routes: unexpected sync SQL');
    },
    async transaction() {
      throw new Error('smoke-sync-routes: unexpected sync transaction');
    }
  });

  const syncData = harness.load('lib/sync-data.ts');
  syncData.setSyncDataStoreForTests(dataStore);

  return {
    syncAuth,
    syncData,
    keyWraps: harness.load('app/api/sync/key-wraps/route.ts'),
    dekWraps: harness.load('app/api/sync/dek-wraps/route.ts'),
    records: harness.load('app/api/sync/records/route.ts'),
    account: harness.load('app/api/sync/account/route.ts')
  };
}

function jsonReq(body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return makeRequest({
    text,
    json: typeof body === 'string' ? undefined : body,
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text, 'utf8')),
      ...headers
    }
  });
}

function bearerReq(token, body, extra = {}) {
  if (body === undefined) {
    return makeRequest({
      headers: { authorization: `Bearer ${token}`, ...(extra.headers || {}) },
      query: extra.query || {}
    });
  }
  return jsonReq(body, { authorization: `Bearer ${token}`, ...(extra.headers || {}) });
}

async function seedSession(authStore, syncAuth) {
  const accountId = crypto.randomUUID();
  const subject = crypto.randomBytes(16).toString('hex');
  const proof = crypto.randomBytes(32);
  const salt = crypto.randomBytes(16);
  const hash = await syncAuth.hashAuthProof(proof, salt);
  authStore._verifiers.set(subject, {
    accountId,
    authSubject: subject,
    verifierSalt: salt,
    verifierHash: hash
  });
  const { token, tokenHash } = syncAuth.createBearerToken();
  const expiresAt = syncAuth.sessionExpiryFromNow();
  await authStore.createSession({ accountId, tokenHash, expiresAt });
  return { accountId, token, subject, proof };
}

const routeFiles = [
  'app/api/sync/key-wraps/route.ts',
  'app/api/sync/dek-wraps/route.ts',
  'app/api/sync/records/route.ts',
  'app/api/sync/account/route.ts',
  'lib/sync-data.ts'
];

// ---------------------------------------------------------------------------
// 1. Static checks
// ---------------------------------------------------------------------------
{
  for (const rel of routeFiles) {
    const src = fs.readFileSync(path.join(webRoot, rel), 'utf8');
    assertAscii(rel, src);
    // account DELETE requires auth_proof; other data routes must not.
    if (rel.endsWith('account/route.ts')) {
      ok(/auth_proof/.test(src), `${rel} requires auth_proof on delete`);
    } else if (rel.endsWith('route.ts')) {
      ok(!/auth_proof/.test(src), `${rel} never references auth_proof`);
    }
    ok(
      !/console\.(log|info|debug|warn|error)\s*\(/.test(src),
      `${rel} has no console logging`
    );
  }

  const dataSrcEarly = fs.readFileSync(path.join(webRoot, 'lib/sync-data.ts'), 'utf8');
  ok(dataSrcEarly.includes('parseListLimit'), 'pagination limit helper present');
  ok(dataSrcEarly.includes('parseUuidListCursor'), 'uuid list cursor helper present');
  ok(dataSrcEarly.includes('parseDekListCursor'), 'dek list cursor helper present');
  ok(dataSrcEarly.includes('dekSlotLock'), 'dek slot advisory lock helper present');
  ok(dataSrcEarly.includes('MAX_LIST_LIMIT'), 'list limit cap present');
  ok(dataSrcEarly.includes('PBKDF2_MIN_ITERATIONS'), 'strict kdf iterations bound');
  ok(/parseKdfParams\([\s\S]*kind/.test(dataSrcEarly), 'parseKdfParams is kind-aware');

  for (const rel of [
    'app/api/sync/key-wraps/route.ts',
    'app/api/sync/dek-wraps/route.ts',
    'app/api/sync/records/route.ts',
    'app/api/sync/account/route.ts'
  ]) {
    const src = fs.readFileSync(path.join(webRoot, rel), 'utf8');
    ok(src.includes('getCrudIpRateLimiter'), `${rel} uses CRUD IP limiter`);
    ok(src.includes('getCrudSubjectRateLimiter'), `${rel} uses CRUD account limiter`);
    ok(src.includes('getCrudGlobalRateLimiter'), `${rel} uses CRUD global limiter`);
    ok(!src.includes('getIpRateLimiter('), `${rel} does not reuse login IP limiter`);
    if (rel.endsWith('account/route.ts')) {
      ok(
        src.includes('getAccountProbeIpRateLimiter'),
        `${rel} uses account-probe IP limiter for sessionless confirm`
      );
      ok(
        src.includes('dummyVerifyAuthProof'),
        `${rel} dummy-verifies unknown subjects on sessionless confirm`
      );
    }
    // Gate must appear before requireActiveSession / store access in each handler.
    const handlers = ['GET', 'PUT', 'DELETE', 'POST']
      .map((m) => {
        const re = new RegExp(`export async function ${m}\\(`);
        const idx = src.search(re);
        return idx < 0 ? null : { m, idx };
      })
      .filter(Boolean);
    const expected =
      rel.endsWith('account/route.ts') ? ['DELETE'] : ['GET', 'PUT', 'DELETE'];
    for (const m of expected) {
      ok(
        src.includes(`export async function ${m}(`),
        `${rel} exports ${m}`
      );
    }
    ok(handlers.length >= expected.length, `${rel} exports required handlers`);
    for (const { m, idx } of handlers) {
      const body = src.slice(idx);
      const gate = body.indexOf('isSyncApiEnabled');
      const auth = body.indexOf('requireActiveSession');
      const store = body.search(/getSyncDataStore|getAuthStore/);
      ok(gate >= 0, `${rel} ${m} gates on SYNC_API_ENABLED`);
      ok(auth >= 0, `${rel} ${m} requires bearer session`);
      ok(gate < auth, `${rel} ${m} gates before auth`);
      if (store >= 0) ok(gate < store, `${rel} ${m} gates before store`);
    }
  }

  const dataSrc = fs.readFileSync(path.join(webRoot, 'lib/sync-data.ts'), 'utf8');
  ok(dataSrc.includes("set_config('app.account_id'"), 'sync-data sets app.account_id');
  ok(dataSrc.includes("from './sync-db'") || dataSrc.includes('getSyncDb'), 'uses sync db helper');
  ok(dataSrc.includes('account_id = ${accountId}'), 'sync-data scopes by account_id');
  ok(dataSrc.includes('expectedRecordVersion'), 'optimistic concurrency field present');
  ok(/record_version\s*=\s*\$\{input\.expectedRecordVersion\}/.test(dataSrc), 'update checks expected version');
  const putFn = dataSrc.slice(
    dataSrc.indexOf('async putRecord'),
    dataSrc.indexOf('async deleteRecord')
  );
  const createBranch = putFn.slice(
    0,
    putFn.indexOf('input.recordVersion !== input.expectedRecordVersion + 1')
  );
  const updateBranch = putFn.slice(
    putFn.indexOf('input.recordVersion !== input.expectedRecordVersion + 1')
  );
  const deleteFn = dataSrc.slice(
    dataSrc.indexOf('async deleteRecord'),
    dataSrc.indexOf('async hardDeleteAccount')
  );
  ok(putFn.includes('INSERT INTO sync_records'), 'putRecord slice includes create');
  ok(updateBranch.includes('UPDATE sync_records'), 'putRecord slice includes update');
  ok(
    /DELETE FROM sync_records[\s\S]*record_version\s*=\s*\$\{expectedRecordVersion\}/.test(
      deleteFn
    ),
    'delete SQL checks expected version'
  );
  ok(/FOR UPDATE/.test(deleteFn), 'delete locks the row before classifying conflict');
  ok(dataSrc.includes('pg_advisory_xact_lock'), 'advisory lock SQL is present');
  ok(/recordLock\(/.test(putFn), 'record create takes a transaction advisory lock');
  ok(/recordLock\(/.test(updateBranch), 'record update takes a transaction advisory lock');
  ok(/recordLock\(/.test(deleteFn), 'record delete takes a transaction advisory lock');
  const dekDeleteFn = dataSrc.slice(
    dataSrc.indexOf('async deleteDekWrap'),
    dataSrc.indexOf('async listRecords')
  );
  ok(/dekSlotLock\(/.test(dekDeleteFn), 'dek wrap delete takes the slot lock');
  ok(dataSrc.includes('parsePgInt'), 'INTEGER version columns use a bounded parser');

  // Auth helpers used by follow-ups stay ASCII in the three named files.
  for (const rel of ['lib/sync-auth.ts', 'lib/sync-db.ts', 'scripts/smoke-sync-auth.mjs']) {
    assertAscii(rel, fs.readFileSync(path.join(webRoot, rel), 'utf8'));
  }
  const authSrc = fs.readFileSync(path.join(webRoot, 'lib/sync-auth.ts'), 'utf8');
  ok(!authSrc.includes('scryptSync'), 'hashAuthProof uses async scrypt');
  ok(authSrc.includes('function scryptAsync'), 'async scrypt helper present');
  ok(/scrypt\(password, salt, keylen, options/.test(authSrc), 'async scrypt wired');
  ok(authSrc.includes('setUTCSeconds(0, 0)'), 'expires_at minute-coarsened');
}

// ---------------------------------------------------------------------------
// 2. Fail-closed 404 when disabled
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: undefined }, async () => {
  let dbTouched = false;
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const origPut = dataStore.putKeyWrap.bind(dataStore);
  dataStore.putKeyWrap = async (...args) => {
    dbTouched = true;
    return origPut(...args);
  };
  const routes = loadRoutes(authStore, dataStore);
  const { token } = await seedSession(authStore, routes.syncAuth);

  for (const [name, fn] of [
    ['keyWraps.GET', () => routes.keyWraps.GET(bearerReq(token))],
    ['keyWraps.PUT', () => routes.keyWraps.PUT(bearerReq(token, { wrap_id: crypto.randomUUID() }))],
    ['dekWraps.GET', () => routes.dekWraps.GET(bearerReq(token))],
    ['records.GET', () => routes.records.GET(bearerReq(token))],
    ['records.PUT', () => routes.records.PUT(bearerReq(token, { record_id: crypto.randomUUID() }))],
    ['account.DELETE', () => routes.account.DELETE(bearerReq(token))]
  ]) {
    const res = await fn();
    eq(res.status, 404, `${name} disabled -> 404`);
    eq(headerCache(res), 'no-store', `${name} disabled Cache-Control`);
    if (name === 'account.DELETE') {
      eq(res.body, { error: 'unavailable' }, 'account delete disabled body');
    } else {
      eq(res.body, { error: 'not_found' }, `${name} disabled generic body`);
    }
  }
  ok(!dbTouched, 'disabled gate does not touch data store');
});

await withEnv({ SYNC_API_ENABLED: 'false' }, async () => {
  const routes = loadRoutes(makeMemoryAuthStore(), makeMemoryDataStore());
  const res = await routes.records.GET(makeRequest({ headers: {} }));
  eq(res.status, 404, 'SYNC_API_ENABLED=false -> 404');
});

// ---------------------------------------------------------------------------
// 3. Auth required; auth_proof never accepted
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const seeded = await seedSession(authStore, routes.syncAuth);

  const noAuth = await routes.records.GET(makeRequest({ headers: {} }));
  eq(noAuth.status, 401, 'missing bearer -> 401');
  eq(noAuth.body, { error: 'unauthorized' }, 'missing bearer generic');

  const proofOnly = await routes.records.PUT(
    jsonReq({
      auth_proof: b64url(seeded.proof),
      record_id: crypto.randomUUID(),
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 1,
      expected_record_version: 0,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(opaqueCiphertext())
    })
  );
  eq(proofOnly.status, 401, 'auth_proof without bearer -> 401');
  eq(dataStore.records.size, 0, 'auth_proof does not write records');
});

// ---------------------------------------------------------------------------
// 4. CRUD round trip + optimistic concurrency + hard delete
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const seeded = await seedSession(authStore, routes.syncAuth);
  const { accountId, token } = seeded;
  dataStore.ensureAccount(accountId);

  const wrapId = crypto.randomUUID();
  const nonce = opaqueNonce();
  const wrapped = opaqueWrap();
  const passSalt = validSalt();
  const putWrap = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: wrapId,
      wrap_kind: 'passphrase',
      key_version: 1,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt: passSalt },
      nonce: b64url(nonce),
      wrapped_umk: b64url(wrapped)
    })
  );
  const oversizedWrap = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: wrapId,
      wrap_kind: 'passphrase',
      key_version: 2147483648,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt: passSalt },
      nonce: b64url(nonce),
      wrapped_umk: b64url(wrapped)
    })
  );
  eq(oversizedWrap.status, 400, 'key_version above INTEGER max -> 400');
  const unsafeWrap = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: wrapId,
      wrap_kind: 'passphrase',
      key_version: 1e100,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt: passSalt },
      nonce: b64url(nonce),
      wrapped_umk: b64url(wrapped)
    })
  );
  eq(unsafeWrap.status, 400, 'non-safe key_version -> 400');

  eq(putWrap.status, 200, 'put key wrap 200');
  eq(headerCache(putWrap), 'no-store', 'put key wrap Cache-Control');
  eq(putWrap.body.wrap.wrap_id, wrapId, 'key wrap id echoed');
  eq(putWrap.body.wrap.nonce, b64url(nonce), 'key wrap nonce opaque');
  eq(putWrap.body.wrap.wrapped_umk, b64url(wrapped), 'key wrap ciphertext opaque');

  const listWraps = await routes.keyWraps.GET(bearerReq(token));
  eq(listWraps.status, 200, 'list key wraps 200');
  eq(listWraps.body.wraps.length, 1, 'one key wrap listed');
  eq(listWraps.body.next_cursor, null, 'single-page key wraps have null next_cursor');

  const badKdf = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: crypto.randomUUID(),
      wrap_kind: 'passphrase',
      key_version: 1,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 100000, salt: passSalt },
      nonce: b64url(opaqueNonce()),
      wrapped_umk: b64url(opaqueWrap())
    })
  );
  eq(badKdf.status, 400, 'passphrase iterations below floor -> 400');

  const extraKdf = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: crypto.randomUUID(),
      wrap_kind: 'recovery',
      key_version: 1,
      format_version: 1,
      kdf_params: { salt: validSalt(), extra: true },
      nonce: b64url(opaqueNonce()),
      wrapped_umk: b64url(opaqueWrap())
    })
  );
  eq(extraKdf.status, 400, 'extra kdf_params keys -> 400');

  const dekSalt = validSalt();
  const dekPut = await routes.dekWraps.PUT(
    bearerReq(token, {
      dek_slot: 0,
      umk_key_version: 1,
      dek_key_version: 1,
      format_version: 1,
      kdf_params: { salt: dekSalt },
      nonce: b64url(opaqueNonce()),
      wrapped_dek: b64url(opaqueWrap())
    })
  );
  eq(dekPut.status, 200, 'put dek wrap 200');
  const dekList = await routes.dekWraps.GET(bearerReq(token));
  eq(dekList.body.wraps.length, 1, 'one dek wrap listed');
  eq(dekList.body.next_cursor, null, 'single-page dek wraps have null next_cursor');

  const recordId = crypto.randomUUID();
  const ct1 = opaqueCiphertext();
  const create = await routes.records.PUT(
    bearerReq(token, {
      record_id: recordId,
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 1,
      expected_record_version: 0,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(ct1)
    })
  );
  const unsafeRecord = await routes.records.PUT(
    bearerReq(token, {
      record_id: recordId,
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 1e100,
      expected_record_version: 0,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(ct1)
    })
  );
  eq(unsafeRecord.status, 400, 'non-safe record_version -> 400');

  eq(create.status, 200, 'create record 200');
  eq(create.body.record.record_version, 1, 'new row starts at version 1');
  eq(create.body.record.ciphertext, b64url(ct1), 'record ciphertext opaque');

  const staleCreate = await routes.records.PUT(
    bearerReq(token, {
      record_id: recordId,
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 1,
      expected_record_version: 0,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(opaqueCiphertext())
    })
  );
  eq(staleCreate.status, 409, 'duplicate create -> 409');
  eq(staleCreate.body, { error: 'conflict' }, 'stale create generic conflict');

  const staleUpdate = await routes.records.PUT(
    bearerReq(token, {
      record_id: recordId,
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 3,
      expected_record_version: 2,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(opaqueCiphertext())
    })
  );
  eq(staleUpdate.status, 409, 'stale expected_record_version -> 409');
  eq(headerCache(staleUpdate), 'no-store', '409 Cache-Control');

  const ct2 = opaqueCiphertext();
  const update = await routes.records.PUT(
    bearerReq(token, {
      record_id: recordId,
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 2,
      expected_record_version: 1,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(ct2)
    })
  );
  eq(update.status, 200, 'update record 200');
  eq(update.body.record.record_version, 2, 'record version bumped');

  const listed = await routes.records.GET(bearerReq(token));
  eq(listed.status, 200, 'list records 200');
  eq(listed.body.records.length, 1, 'one record listed');
  eq(listed.body.records[0].record_version, 2, 'listed version is 2');
  eq(listed.body.next_cursor, null, 'single-page records have null next_cursor');

  const staleDelete = await routes.records.DELETE(
    bearerReq(token, { record_id: recordId, expected_record_version: 1 })
  );
  eq(staleDelete.status, 409, 'stale delete expected_record_version -> 409');
  eq(staleDelete.body, { error: 'conflict' }, 'stale delete generic conflict');

  const missingVersion = await routes.records.DELETE(
    bearerReq(token, { record_id: recordId })
  );
  eq(missingVersion.status, 400, 'delete without expected_record_version -> 400');

  const delRec = await routes.records.DELETE(
    bearerReq(token, { record_id: recordId, expected_record_version: 2 })
  );
  eq(delRec.status, 200, 'delete record 200');
  const afterDelete = await routes.records.GET(bearerReq(token));
  eq(afterDelete.body.records.length, 0, 'records empty');
  eq(afterDelete.body.tombstones.length, 1, 'delete lists a tombstone');
  eq(afterDelete.body.tombstones[0].record_id, recordId, 'tombstone record id');
  eq(afterDelete.body.tombstones[0].record_version, 2, 'tombstone keeps deleted version');
  eq(afterDelete.body.tombstone_next_cursor, null, 'single tombstone page has null cursor');

  const resurrect = await routes.records.PUT(
    bearerReq(token, {
      record_id: recordId,
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 1,
      expected_record_version: 0,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(opaqueCiphertext())
    })
  );
  eq(resurrect.status, 409, 'fresh create cannot resurrect a deleted record');

  const restoreBody = {
    record_id: recordId,
    dek_slot: 0,
    key_version: 1,
    format_version: 1,
    record_version: 3,
    expected_record_version: 2,
    restore_deleted: true,
    nonce: b64url(opaqueNonce()),
    ciphertext: b64url(opaqueCiphertext())
  };
  const restored = await routes.records.PUT(bearerReq(token, restoreBody));
  eq(restored.status, 200, 'explicit restore recreates a deleted record');
  const restoreRetry = await routes.records.PUT(bearerReq(token, restoreBody));
  eq(restoreRetry.status, 200, 'identical restore retry stays successful');

  const delRestored = await routes.records.DELETE(
    bearerReq(token, { record_id: recordId, expected_record_version: 3 })
  );
  eq(delRestored.status, 200, 'delete restored record 200');
  const gone = await routes.records.DELETE(
    bearerReq(token, { record_id: recordId, expected_record_version: 3 })
  );
  eq(gone.status, 404, 'delete missing record -> 404');

  const staleWrapDelete = await routes.keyWraps.DELETE(
    bearerReq(token, { wrap_id: wrapId, key_version: 99 })
  );
  eq(staleWrapDelete.status, 409, 'key wrap delete version mismatch -> 409');

  const delWrap = await routes.keyWraps.DELETE(
    bearerReq(token, { wrap_id: wrapId, key_version: 1 })
  );
  eq(delWrap.status, 200, 'delete key wrap 200');
  eq((await routes.keyWraps.GET(bearerReq(token))).body.wraps.length, 0, 'key wraps empty');

  const delDek = await routes.dekWraps.DELETE(
    bearerReq(token, {
      dek_slot: 0,
      umk_key_version: 1,
      dek_key_version: 1
    })
  );
  eq(delDek.status, 200, 'delete dek wrap 200');
  eq((await routes.dekWraps.GET(bearerReq(token))).body.wraps.length, 0, 'dek wraps empty');

  // Re-create for hard-delete coverage
  await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: crypto.randomUUID(),
      wrap_kind: 'recovery',
      key_version: 1,
      format_version: 1,
      kdf_params: { salt: validSalt() },
      nonce: b64url(opaqueNonce()),
      wrapped_umk: b64url(opaqueWrap())
    })
  );
  await routes.records.PUT(
    bearerReq(token, {
      record_id: crypto.randomUUID(),
      dek_slot: 0,
      key_version: 1,
      format_version: 1,
      record_version: 1,
      expected_record_version: 0,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(opaqueCiphertext())
    })
  );
  ok(dataStore.records.get(accountId)?.size >= 1, 'record present before hard delete');
  ok(dataStore.keyWraps.get(accountId)?.size >= 1, 'key wrap present before hard delete');

  const bearerOnlyDelete = await routes.account.DELETE(bearerReq(token, {}));
  eq(bearerOnlyDelete.status, 400, 'account delete without auth_proof -> 400');

  const wrongProofDelete = await routes.account.DELETE(
    bearerReq(token, {
      auth_subject: seeded.subject,
      auth_proof: b64url(crypto.randomBytes(32))
    })
  );
  eq(wrongProofDelete.status, 401, 'account delete bad auth_proof -> 401');
  ok(dataStore.records.has(accountId), 'bad proof does not wipe records');

  const hard = await routes.account.DELETE(
    bearerReq(token, {
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  eq(hard.status, 200, 'hard delete 200');
  eq(hard.body, { ok: true }, 'hard delete ok only (no backup claim)');
  ok(!/backup|pitr|erase/i.test(JSON.stringify(hard.body)), 'response omits backup claims');
  eq(dataStore.records.has(accountId), false, 'records cleared');
  eq(dataStore.keyWraps.has(accountId), false, 'key wraps cleared');
  eq(dataStore.dekWraps.has(accountId), false, 'dek wraps cleared');
  eq(dataStore.accounts.has(accountId), false, 'account cleared');

  for (const row of authStore._sessions.values()) row.revokedAt = new Date();
  authStore._verifiers.delete(seeded.subject);

  const repeatDelete = await routes.account.DELETE(
    bearerReq(token, {
      account_id: accountId,
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  // Deleted subjects are retained so a lost success can be confirmed with
  // subject+proof without probing bare account_id existence.
  eq(repeatDelete.status, 200, 'repeat delete after cascade confirms the wipe');
  eq(repeatDelete.body, { ok: true }, 'repeat delete body confirms the wipe');

  const missingAccountConfirm = await routes.account.DELETE(
    bearerReq(token, {
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  eq(missingAccountConfirm.status, 400, 'delete confirmation without account_id -> 400');

  const wrongDeletedProof = await routes.account.DELETE(
    bearerReq(token, {
      account_id: accountId,
      auth_subject: seeded.subject,
      auth_proof: b64url(crypto.randomBytes(32))
    })
  );
  eq(wrongDeletedProof.status, 401, 'deleted subject with wrong proof -> 401');
});

await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const seeded = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(seeded.accountId);
  const verifier = authStore._verifiers.get(seeded.subject);
  await authStore.rememberDeletedSubject({
    authSubject: seeded.subject,
    accountId: seeded.accountId,
    verifierSalt: verifier.verifierSalt,
    verifierHash: verifier.verifierHash
  });
  authStore._verifiers.delete(seeded.subject);
  const prematureRemember = await routes.account.DELETE(
    bearerReq('dead-session', {
      account_id: seeded.accountId,
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  eq(
    prematureRemember.status,
    401,
    'remembered subject on a still-live account does not confirm delete'
  );
  ok(dataStore.accounts.has(seeded.accountId), 'premature remember leaves the live account');
});

await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const seeded = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(seeded.accountId);
  const originalDelete = authStore.deleteAccountRememberingSubject.bind(authStore);
  authStore.deleteAccountRememberingSubject = async () => false;
  const failedLive = await routes.account.DELETE(
    bearerReq(seeded.token, {
      account_id: seeded.accountId,
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  eq(failedLive.status, 401, 'failed delete while the account is live is not reported missing');
  ok(dataStore.accounts.has(seeded.accountId), 'failed delete leaves the live account');
  authStore.deleteAccountRememberingSubject = originalDelete;
});

await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const first = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(first.accountId);
  const hard = await routes.account.DELETE(
    bearerReq(first.token, {
      account_id: first.accountId,
      auth_subject: first.subject,
      auth_proof: b64url(first.proof)
    })
  );
  eq(hard.status, 200, 'first account delete succeeds before subject reuse');
  const replacementId = crypto.randomUUID();
  const salt = crypto.randomBytes(16);
  const hash = await routes.syncAuth.hashAuthProof(first.proof, salt);
  authStore._verifiers.set(first.subject, {
    accountId: replacementId,
    authSubject: first.subject,
    verifierSalt: salt,
    verifierHash: hash
  });
  dataStore.ensureAccount(replacementId);
  const reused = await routes.account.DELETE(
    bearerReq('dead-session', {
      account_id: first.accountId,
      auth_subject: first.subject,
      auth_proof: b64url(first.proof)
    })
  );
  eq(reused.status, 200, 'lost delete can still be confirmed after the subject is reused');
  ok(dataStore.accounts.has(replacementId), 'confirming the earlier wipe leaves the replacement account');
  const second = await seedSession(authStore, routes.syncAuth);
  // Keep the replacement subject and proof from the first account.
  authStore._verifiers.delete(second.subject);
  const replacement = authStore._verifiers.get(first.subject);
  const { token: replacementToken, tokenHash } = routes.syncAuth.createBearerToken();
  await authStore.createSession({
    accountId: replacement.accountId,
    tokenHash,
    expiresAt: routes.syncAuth.sessionExpiryFromNow()
  });
  const deleteReplacement = await routes.account.DELETE(
    bearerReq(replacementToken, {
      account_id: replacementId,
      auth_subject: first.subject,
      auth_proof: b64url(first.proof)
    })
  );
  eq(deleteReplacement.status, 200, 'replacement account can be deleted');
  const confirmFirst = await routes.account.DELETE(
    bearerReq('dead-session', {
      account_id: first.accountId,
      auth_subject: first.subject,
      auth_proof: b64url(first.proof)
    })
  );
  eq(confirmFirst.status, 200, 'deleting the replacement does not erase the earlier marker');
});

await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const seeded = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(seeded.accountId);
  const hard = await routes.account.DELETE(
    bearerReq(seeded.token, {
      account_id: seeded.accountId,
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  eq(hard.status, 200, 'delete succeeds before retention expiry check');
  const marker = await authStore.lookupDeletedSubject(seeded.subject, seeded.accountId);
  ok(marker, 'fresh delete marker is retained');
  marker.deletedAt = Date.now() - 91 * 24 * 60 * 60 * 1000;
  const expired = await routes.account.DELETE(
    bearerReq('dead-session', {
      account_id: seeded.accountId,
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  eq(expired.status, 401, 'marker older than 90 days does not confirm delete');
  eq(
    await authStore.lookupDeletedSubject(seeded.subject, seeded.accountId),
    null,
    'expired delete marker is removed on lookup'
  );
});

await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const stale = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(stale.accountId);
  const staleDelete = await routes.account.DELETE(
    bearerReq(stale.token, {
      account_id: stale.accountId,
      auth_subject: stale.subject,
      auth_proof: b64url(stale.proof)
    })
  );
  eq(staleDelete.status, 200, 'first delete retains a confirmation marker');
  const staleMarker = authStore.deletedSubjects.get(stale.subject + ':' + stale.accountId);
  ok(staleMarker, 'first delete marker is stored');
  staleMarker.deletedAt = Date.now() - 91 * 24 * 60 * 60 * 1000;
  const fresh = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(fresh.accountId);
  const freshDelete = await routes.account.DELETE(
    bearerReq(fresh.token, {
      account_id: fresh.accountId,
      auth_subject: fresh.subject,
      auth_proof: b64url(fresh.proof)
    })
  );
  eq(freshDelete.status, 200, 'later authenticated delete succeeds');
  eq(
    authStore.deletedSubjects.get(stale.subject + ':' + stale.accountId),
    undefined,
    'authenticated delete prunes markers older than 90 days'
  );
});

await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const seeded = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(seeded.accountId);
  authStore._verifiers.delete(seeded.subject);
  const missingSubject = await routes.account.DELETE(
    bearerReq('dead-session', {
      account_id: seeded.accountId,
      auth_subject: seeded.subject,
      auth_proof: b64url(seeded.proof)
    })
  );
  eq(missingSubject.status, 401, 'missing subject on a live account -> 401');
  ok(dataStore.accounts.has(seeded.accountId), 'missing subject does not delete the live account');
});

// ---------------------------------------------------------------------------
// 5. No logging of bodies / tokens (monkey-patch console)
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const { token } = await seedSession(authStore, routes.syncAuth);

  const secretToken = token;
  const secretCt = b64url(opaqueCiphertext());
  const logs = [];
  const methods = ['log', 'info', 'debug', 'warn', 'error'];
  const originals = {};
  for (const m of methods) {
    originals[m] = console[m];
    console[m] = (...args) => {
      logs.push(args.map(String).join(' '));
    };
  }
  try {
    await routes.records.PUT(
      bearerReq(secretToken, {
        record_id: crypto.randomUUID(),
        dek_slot: 0,
        key_version: 1,
        format_version: 1,
        record_version: 1,
        expected_record_version: 0,
        nonce: b64url(opaqueNonce()),
        ciphertext: secretCt
      })
    );
  } finally {
    for (const m of methods) console[m] = originals[m];
  }
  const joined = logs.join('\n');
  ok(!joined.includes(secretToken), 'console never sees bearer token');
  ok(!joined.includes(secretCt), 'console never sees ciphertext');
  ok(!/Authorization/i.test(joined), 'console never sees Authorization');
});

// ---------------------------------------------------------------------------
// 6. Cursor pagination
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const { accountId, token } = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(accountId);

  const ids = [];
  for (let i = 0; i < 5; i++) {
    const id = crypto.randomUUID();
    ids.push(id);
    const put = await routes.records.PUT(
      bearerReq(token, {
        record_id: id,
        dek_slot: 0,
        key_version: 1,
        format_version: 1,
        record_version: 1,
        expected_record_version: 0,
        nonce: b64url(opaqueNonce()),
        ciphertext: b64url(opaqueCiphertext())
      })
    );
    eq(put.status, 200, `pagination seed record ${i}`);
  }
  ids.sort();

  const page1 = await routes.records.GET(
    bearerReq(token, undefined, { query: { limit: '2' } })
  );
  eq(page1.status, 200, 'page1 200');
  eq(page1.body.records.length, 2, 'page1 size 2');
  ok(page1.body.next_cursor, 'page1 has next_cursor');
  eq(page1.body.records[0].record_id, ids[0], 'page1 starts at lowest id');

  const page2 = await routes.records.GET(
    bearerReq(token, undefined, {
      query: { limit: '2', cursor: page1.body.next_cursor }
    })
  );
  eq(page2.body.records.length, 2, 'page2 size 2');
  ok(page2.body.next_cursor, 'page2 has next_cursor');
  eq(page2.body.records[0].record_id, ids[2], 'page2 continues after cursor');
  eq(page2.body.tombstones.length, 0, 'record continuation does not restart tombstones');
  eq(page2.body.tombstone_next_cursor, null, 'record continuation leaves tombstone cursor idle');

  const page3 = await routes.records.GET(
    bearerReq(token, undefined, {
      query: { limit: '2', cursor: page2.body.next_cursor }
    })
  );
  eq(page3.body.records.length, 1, 'page3 final size 1');
  eq(page3.body.next_cursor, null, 'page3 next_cursor null');

  const capped = await routes.records.GET(
    bearerReq(token, undefined, { query: { limit: '1000' } })
  );
  eq(capped.body.records.length, 5, 'limit capped; all fit in one page');
  eq(capped.body.next_cursor, null, 'capped full page next_cursor null');

  for (const id of ids) {
    const del = await routes.records.DELETE(
      bearerReq(token, { record_id: id, expected_record_version: 1 })
    );
    eq(del.status, 200, `pagination seed delete ${id}`);
  }
  const tombPage1 = await routes.records.GET(
    bearerReq(token, undefined, { query: { limit: '2' } })
  );
  eq(tombPage1.body.tombstones.length, 2, 'tombstone page1 size 2');
  ok(tombPage1.body.tombstone_next_cursor, 'tombstone page1 has next cursor');
  eq(tombPage1.body.tombstones[0].record_id, ids[0], 'tombstone page1 starts at lowest id');
  const tombPage2 = await routes.records.GET(
    bearerReq(token, undefined, {
      query: { limit: '2', tombstone_cursor: tombPage1.body.tombstone_next_cursor }
    })
  );
  eq(tombPage2.body.tombstones.length, 2, 'tombstone page2 size 2');
  ok(tombPage2.body.tombstone_next_cursor, 'tombstone page2 has next cursor');
  eq(tombPage2.body.tombstones[0].record_id, ids[2], 'tombstone page2 continues after cursor');
  eq(tombPage2.body.records.length, 0, 'tombstone continuation does not restart records');
  eq(tombPage2.body.next_cursor, null, 'tombstone continuation leaves record cursor idle');
  const tombPage3 = await routes.records.GET(
    bearerReq(token, undefined, {
      query: { limit: '2', tombstone_cursor: tombPage2.body.tombstone_next_cursor }
    })
  );
  eq(tombPage3.body.tombstones.length, 1, 'tombstone page3 final size 1');
  eq(tombPage3.body.tombstone_next_cursor, null, 'tombstone page3 next cursor null');
  const badTombstoneCursor = await routes.records.GET(
    bearerReq(token, undefined, { query: { tombstone_cursor: 'not-a-cursor' } })
  );
  eq(badTombstoneCursor.status, 400, 'malformed tombstone cursor -> 400');

  const bigIds = [];
  for (let i = 0; i < 34; i++) {
    const id = crypto.randomUUID();
    bigIds.push(id);
    const put = await routes.records.PUT(
      bearerReq(token, {
        record_id: id,
        dek_slot: 0,
        key_version: 1,
        format_version: 1,
        record_version: 1,
        expected_record_version: 0,
        nonce: b64url(opaqueNonce()),
        ciphertext: b64url(crypto.randomBytes(65536))
      })
    );
    eq(put.status, 200, `byte-budget seed ${i}`);
  }
  const budgetPage = await routes.records.GET(
    bearerReq(token, undefined, { query: { limit: '100' } })
  );
  eq(budgetPage.status, 200, 'byte-budget page 200');
  ok(budgetPage.body.records.length <= 32, 'record page capped at 32 rows');
  ok(
    Buffer.byteLength(JSON.stringify(budgetPage.body), 'utf8') <= Math.floor(2.5 * 1024 * 1024),
    'record page stays within 2.5 MB'
  );
  ok(budgetPage.body.next_cursor, 'byte-budget page exposes next_cursor');

  const badRecordCursor = await routes.records.GET(
    bearerReq(token, undefined, { query: { cursor: 'not-a-uuid' } })
  );
  eq(badRecordCursor.status, 400, 'malformed record cursor -> 400');
  eq(headerCache(badRecordCursor), 'no-store', 'malformed record cursor Cache-Control');

  const badWrapCursor = await routes.keyWraps.GET(
    bearerReq(token, undefined, { query: { cursor: 'not-a-uuid' } })
  );
  eq(badWrapCursor.status, 400, 'malformed key-wrap cursor -> 400');

  const badDekCursor = await routes.dekWraps.GET(
    bearerReq(token, undefined, { query: { cursor: 'not-a-cursor' } })
  );
  eq(badDekCursor.status, 400, 'malformed dek-wrap cursor -> 400');
});

// ---------------------------------------------------------------------------
// 7. Monotonic wrap versions
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const routes = loadRoutes(authStore, dataStore);
  const { token } = await seedSession(authStore, routes.syncAuth);

  const wrapId = crypto.randomUUID();
  const salt = validSalt();
  const first = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: wrapId,
      wrap_kind: 'passphrase',
      key_version: 2,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt },
      nonce: b64url(opaqueNonce()),
      wrapped_umk: b64url(opaqueWrap())
    })
  );
  eq(first.status, 200, 'key wrap v2 ok');

  const down = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: wrapId,
      wrap_kind: 'passphrase',
      key_version: 1,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt },
      nonce: b64url(opaqueNonce()),
      wrapped_umk: b64url(opaqueWrap())
    })
  );
  eq(down.status, 409, 'key wrap downgrade -> 409');

  const dekSalt = validSalt();
  eq(
    (
      await routes.dekWraps.PUT(
        bearerReq(token, {
          dek_slot: 1,
          umk_key_version: 2,
          dek_key_version: 1,
          format_version: 1,
          kdf_params: { salt: dekSalt },
          nonce: b64url(opaqueNonce()),
          wrapped_dek: b64url(opaqueWrap())
        })
      )
    ).status,
    200,
    'dek wrap high version ok'
  );
  eq(
    (
      await routes.dekWraps.PUT(
        bearerReq(token, {
          dek_slot: 1,
          umk_key_version: 1,
          dek_key_version: 1,
          format_version: 1,
          kdf_params: { salt: validSalt() },
          nonce: b64url(opaqueNonce()),
          wrapped_dek: b64url(opaqueWrap())
        })
      )
    ).status,
    409,
    'dek wrap lower umk version -> 409'
  );

  const rival = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: crypto.randomUUID(),
      wrap_kind: 'passphrase',
      key_version: 2,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt },
      nonce: b64url(opaqueNonce()),
      wrapped_umk: b64url(opaqueWrap())
    })
  );
  eq(rival.status, 409, 'second passphrase wrap at the same version -> 409');

  const dekNonce = opaqueNonce();
  const dekBody = b64url(opaqueWrap());
  const dekSaltPublish = validSalt();
  const dekFirst = await routes.dekWraps.PUT(
    bearerReq(token, {
      dek_slot: 2,
      umk_key_version: 1,
      dek_key_version: 1,
      format_version: 1,
      kdf_params: { salt: dekSaltPublish },
      nonce: b64url(dekNonce),
      wrapped_dek: dekBody
    })
  );
  eq(dekFirst.status, 200, 'dek wrap first publish ok');
  const dekRetry = await routes.dekWraps.PUT(
    bearerReq(token, {
      dek_slot: 2,
      umk_key_version: 1,
      dek_key_version: 1,
      format_version: 1,
      kdf_params: { salt: dekSaltPublish },
      nonce: b64url(dekNonce),
      wrapped_dek: dekBody
    })
  );
  eq(dekRetry.status, 200, 'identical dek wrap retry ok');
  const dekSaltClash = await routes.dekWraps.PUT(
    bearerReq(token, {
      dek_slot: 2,
      umk_key_version: 1,
      dek_key_version: 1,
      format_version: 1,
      kdf_params: { salt: validSalt() },
      nonce: b64url(dekNonce),
      wrapped_dek: dekBody
    })
  );
  eq(dekSaltClash.status, 409, 'changed dek wrap salt at the same tuple -> 409');
  const dekClash = await routes.dekWraps.PUT(
    bearerReq(token, {
      dek_slot: 2,
      umk_key_version: 1,
      dek_key_version: 1,
      format_version: 1,
      kdf_params: { salt: validSalt() },
      nonce: b64url(opaqueNonce()),
      wrapped_dek: b64url(opaqueWrap())
    })
  );
  eq(dekClash.status, 409, 'different dek wrap at the same tuple -> 409');

  const newerDek = await routes.dekWraps.PUT(
    bearerReq(token, {
      dek_slot: 2,
      umk_key_version: 2,
      dek_key_version: 2,
      format_version: 1,
      kdf_params: { salt: validSalt() },
      nonce: b64url(opaqueNonce()),
      wrapped_dek: b64url(opaqueWrap())
    })
  );
  eq(newerDek.status, 200, 'newer dek generation ok');
  const staleRecord = await routes.records.PUT(
    bearerReq(token, {
      record_id: crypto.randomUUID(),
      dek_slot: 2,
      key_version: 1,
      format_version: 1,
      record_version: 1,
      expected_record_version: 0,
      nonce: b64url(opaqueNonce()),
      ciphertext: b64url(opaqueCiphertext())
    })
  );
  eq(staleRecord.status, 409, 'record write older than the slot dek generation -> 409');
});

// ---------------------------------------------------------------------------
// 8. CRUD rate limits
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const authStore = makeMemoryAuthStore();
  const dataStore = makeMemoryDataStore();
  const harness = createHarness({
    mocks: {
      'next/server': nextServerMock,
      '@neondatabase/serverless': {
        neon() {
          throw new Error('smoke-sync-routes: unexpected Neon connection');
        }
      }
    }
  });
  const syncAuth = harness.load('lib/sync-auth.ts');
  syncAuth.setAuthStoreForTests(authStore);
  const ipLimiter = syncAuth.createFixedWindowLimiter({ windowMs: 60_000, max: 1 });
  const accountLimiter = syncAuth.createFixedWindowLimiter({ windowMs: 60_000, max: 100 });
  const globalLimiter = syncAuth.createFixedWindowLimiter({ windowMs: 60_000, max: 100 });
  syncAuth.setCrudRateLimitersForTests({
    ip: ipLimiter,
    subject: accountLimiter,
    global: globalLimiter
  });
  const syncDb = harness.load('lib/sync-db.ts');
  syncDb.setSyncDbForTests({
    sql() {
      throw new Error('unexpected');
    },
    async transaction() {
      throw new Error('unexpected');
    }
  });
  const syncData = harness.load('lib/sync-data.ts');
  syncData.setSyncDataStoreForTests(dataStore);
  const records = harness.load('app/api/sync/records/route.ts');

  const { token } = await seedSession(authStore, syncAuth);
  const first = await records.GET(
    bearerReq(token, undefined, { headers: { 'x-forwarded-for': '203.0.113.50' } })
  );
  eq(first.status, 200, 'first records GET allowed');
  const second = await records.GET(
    bearerReq(token, undefined, { headers: { 'x-forwarded-for': '203.0.113.50' } })
  );
  eq(second.status, 429, 'second records GET same IP rate limited');
  const unauth = await records.GET(
    makeRequest({ headers: { 'x-forwarded-for': '203.0.113.50' } })
  );
  eq(unauth.status, 429, 'IP limit runs before session lookup');
});

await withEnv(
  { NODE_ENV: 'production', VERCEL_ENV: 'production', SYNC_CURSOR_HMAC_SECRET: undefined },
  async () => {
    const harness = createHarness({
      mocks: {
        'next/server': nextServerMock,
        '@neondatabase/serverless': {
          neon() {
            throw new Error('smoke-sync-routes: unexpected Neon connection');
          }
        }
      }
    });
    const syncData = harness.load('lib/sync-data.ts');
    let threw = false;
    try {
      syncData.encodeOpaqueCursor(
        '00000000-0000-4000-8000-000000000001',
        'uuid',
        '00000000-0000-4000-8000-000000000002'
      );
    } catch (err) {
      threw = /SYNC_CURSOR_HMAC_SECRET is required/.test(String(err && err.message));
    }
    ok(threw, 'production cursor HMAC fails closed without SYNC_CURSOR_HMAC_SECRET');
  }
);

console.log(`smoke-sync-routes: OK (${checks} checks)`);
