#!/usr/bin/env node
/**
 * Smoke suite for gated sync data routes (PR 5). Mock DB only - zero Neon, zero network.
 *
 * Covers:
 *   - Fail-closed 404 unless SYNC_API_ENABLED === 'true' (before DB)
 *   - Bearer session required; auth_proof alone never authorizes
 *   - Key wraps / DEK wraps / records CRUD round trip on mocks
 *   - Stale record_version -> 409; new rows start at version 1
 *   - Hard delete of account sync data
 *   - No logging of bodies / tokens / ciphertext
 *   - Static ASCII / gate / auth_proof checks on route sources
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

function makeMemoryAuthStore() {
  const verifiers = new Map();
  const sessions = new Map();
  const byTokenHash = new Map();

  return {
    async lookupSubject(authSubject) {
      return verifiers.get(authSubject) || null;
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

function makeMemoryDataStore() {
  const keyWraps = new Map(); // accountId -> Map(wrapId -> row)
  const dekWraps = new Map(); // accountId -> Map(key -> row)
  const records = new Map(); // accountId -> Map(recordId -> row)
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
    async listKeyWraps(accountId) {
      return [...(keyWraps.get(accountId)?.values() || [])].map((r) => ({ ...r }));
    },
    async putKeyWrap(accountId, row) {
      accounts.add(accountId);
      const m = accountKeyMap(keyWraps, accountId);
      const stored = {
        ...row,
        accountId,
        nonce: Buffer.from(row.nonce),
        wrappedUmk: Buffer.from(row.wrappedUmk),
        kdfParams: { ...row.kdfParams }
      };
      m.set(row.wrapId, stored);
      return { ...stored };
    },
    async deleteKeyWrap(accountId, wrapId) {
      const m = keyWraps.get(accountId);
      if (!m || !m.has(wrapId)) return false;
      m.delete(wrapId);
      return true;
    },
    async listDekWraps(accountId) {
      return [...(dekWraps.get(accountId)?.values() || [])].map((r) => ({ ...r }));
    },
    async putDekWrap(accountId, row) {
      accounts.add(accountId);
      const m = accountKeyMap(dekWraps, accountId);
      const key = `${row.dekSlot}:${row.umkKeyVersion}:${row.dekKeyVersion}`;
      const stored = {
        ...row,
        accountId,
        nonce: Buffer.from(row.nonce),
        wrappedDek: Buffer.from(row.wrappedDek),
        kdfParams: { ...row.kdfParams }
      };
      m.set(key, stored);
      return { ...stored };
    },
    async deleteDekWrap(accountId, dekSlot, umkKeyVersion, dekKeyVersion) {
      const m = dekWraps.get(accountId);
      const key = `${dekSlot}:${umkKeyVersion}:${dekKeyVersion}`;
      if (!m || !m.has(key)) return false;
      m.delete(key);
      return true;
    },
    async listRecords(accountId) {
      return [...(records.get(accountId)?.values() || [])].map((r) => ({ ...r }));
    },
    async putRecord(accountId, input) {
      accounts.add(accountId);
      const m = accountKeyMap(records, accountId);
      const existing = m.get(input.recordId);
      if (input.expectedRecordVersion === 0) {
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
      return { ok: true };
    },
    async hardDeleteAccount(accountId) {
      if (!accounts.has(accountId) && !keyWraps.has(accountId) && !records.has(accountId)) {
        // Still allow delete if any child maps exist or account was ensured.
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
      return had;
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

function bearerReq(token, body) {
  if (body === undefined) {
    return makeRequest({
      headers: { authorization: `Bearer ${token}` }
    });
  }
  return jsonReq(body, { authorization: `Bearer ${token}` });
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
    ok(!/auth_proof/.test(src), `${rel} never references auth_proof`);
    ok(
      !/console\.(log|info|debug|warn|error)\s*\(/.test(src),
      `${rel} has no console logging`
    );
  }

  for (const rel of [
    'app/api/sync/key-wraps/route.ts',
    'app/api/sync/dek-wraps/route.ts',
    'app/api/sync/records/route.ts',
    'app/api/sync/account/route.ts'
  ]) {
    const src = fs.readFileSync(path.join(webRoot, rel), 'utf8');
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
  ok(/recordLock\(/.test(createBranch), 'record create takes a transaction advisory lock');
  ok(/recordLock\(/.test(updateBranch), 'record update takes a transaction advisory lock');
  ok(/recordLock\(/.test(deleteFn), 'record delete takes a transaction advisory lock');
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
    eq(res.body, { error: 'not_found' }, `${name} disabled generic body`);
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
  const { accountId, token } = await seedSession(authStore, routes.syncAuth);
  dataStore.ensureAccount(accountId);

  const wrapId = crypto.randomUUID();
  const nonce = opaqueNonce();
  const wrapped = opaqueWrap();
  const putWrap = await routes.keyWraps.PUT(
    bearerReq(token, {
      wrap_id: wrapId,
      wrap_kind: 'passphrase',
      key_version: 1,
      format_version: 1,
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt: 'abc' },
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
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt: 'abc' },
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
      kdf_params: { alg: 'PBKDF2-SHA-256', iterations: 600000, salt: 'abc' },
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

  const dekPut = await routes.dekWraps.PUT(
    bearerReq(token, {
      dek_slot: 0,
      umk_key_version: 1,
      dek_key_version: 1,
      format_version: 1,
      kdf_params: { salt: 'xyz' },
      nonce: b64url(opaqueNonce()),
      wrapped_dek: b64url(opaqueWrap())
    })
  );
  eq(dekPut.status, 200, 'put dek wrap 200');
  const dekList = await routes.dekWraps.GET(bearerReq(token));
  eq(dekList.body.wraps.length, 1, 'one dek wrap listed');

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
  eq((await routes.records.GET(bearerReq(token))).body.records.length, 0, 'records empty');

  const gone = await routes.records.DELETE(
    bearerReq(token, { record_id: recordId, expected_record_version: 2 })
  );
  eq(gone.status, 404, 'delete missing record -> 404');

  const delWrap = await routes.keyWraps.DELETE(bearerReq(token, { wrap_id: wrapId }));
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
      kdf_params: { salt: 'hard-delete' },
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

  const hard = await routes.account.DELETE(bearerReq(token));
  eq(hard.status, 200, 'hard delete 200');
  eq(hard.body, { ok: true }, 'hard delete ok only (no backup claim)');
  ok(!/backup|pitr|erase/i.test(JSON.stringify(hard.body)), 'response omits backup claims');
  eq(dataStore.records.has(accountId), false, 'records cleared');
  eq(dataStore.keyWraps.has(accountId), false, 'key wraps cleared');
  eq(dataStore.dekWraps.has(accountId), false, 'dek wraps cleared');
  eq(dataStore.accounts.has(accountId), false, 'account cleared');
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

console.log(`smoke-sync-routes: OK (${checks} checks)`);
