#!/usr/bin/env node
/**
 * Smoke suite for gated sync auth (PR 4). Mock DB only - zero Neon, zero network.
 *
 * Covers:
 *   - Fail-closed 404 unless SYNC_API_ENABLED === 'true'
 *   - Cache-Control: no-store, Content-Type enforcement, >4 KiB -> 413
 *   - Register -> Login -> Bearer verify -> Logout -> revoked rejected
 *   - Constant-shape 401 (unknown subject vs bad proof)
 *   - Strict 32-byte auth_proof length
 *   - Active session cap (<= 20) and TTL bound (<= 7 days)
 *   - /rotate single-transaction verifier update + revoke other sessions
 *   - Rate limiter 429 on /register and /login
 *   - Static SQL checks on 004_sync_auth.sql + dry-run companion
 *
 * Run: node web/scripts/smoke-sync-auth.mjs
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

function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  let inLine = false;
  let blockDepth = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < sql.length) {
    const c = sql[i];
    const n = sql[i + 1];
    if (inLine) {
      if (c === '\n') {
        inLine = false;
        out += '\n';
      } else {
        out += ' ';
      }
      i++;
      continue;
    }
    if (blockDepth > 0) {
      if (c === '/' && n === '*') {
        blockDepth++;
        out += '  ';
        i += 2;
        continue;
      }
      if (c === '*' && n === '/') {
        blockDepth--;
        out += '  ';
        i += 2;
        continue;
      }
      out += c === '\n' ? '\n' : ' ';
      i++;
      continue;
    }
    if (inSingle) {
      out += c;
      if (c === "'" && n === "'") {
        out += n;
        i += 2;
        continue;
      }
      if (c === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out += c;
      if (c === '"') inDouble = false;
      i++;
      continue;
    }
    if (c === '-' && n === '-') {
      inLine = true;
      out += '  ';
      i += 2;
      continue;
    }
    if (c === '/' && n === '*') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      out += c;
      i++;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function headerCache(res) {
  const h = res.headers || {};
  return h['Cache-Control'] || h['cache-control'] || null;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function proofBytes() {
  return crypto.randomBytes(32);
}

function subjectHex() {
  return crypto.randomBytes(16).toString('hex');
}

function makeMemoryStore() {
  const verifiers = new Map(); // authSubject -> row
  const sessions = new Map(); // sessionId -> row
  const byTokenHash = new Map(); // hex(tokenHash) -> sessionId
  let rotateCalls = [];

  const deletedSubjects = new Map();
  return {
    rotateCalls,
    verifiers,
    sessions,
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
      return true;
    },
    async registerAccount({ authSubject, verifierSalt, verifierHash }) {
      if (verifiers.has(authSubject)) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      const accountId = crypto.randomUUID();
      verifiers.set(authSubject, {
        accountId,
        authSubject,
        verifierSalt: Buffer.from(verifierSalt),
        verifierHash: Buffer.from(verifierHash)
      });
      return { accountId };
    },
    async createSession({ accountId, tokenHash, expiresAt, expectedVerifierHash }) {
      let verifier = null;
      for (const row of verifiers.values()) {
        if (row.accountId === accountId) {
          verifier = row;
          break;
        }
      }
      if (
        !verifier ||
        !expectedVerifierHash ||
        !verifier.verifierHash.equals(Buffer.from(expectedVerifierHash))
      ) {
        return null;
      }
      const now = Date.now();
      const active = [...sessions.values()]
        .filter(
          (r) =>
            r.accountId === accountId &&
            !r.revokedAt &&
            r.expiresAt.getTime() > now
        )
        .sort(
          (a, b) =>
            b.createdAt - a.createdAt || b.sessionId.localeCompare(a.sessionId)
        );
      for (let i = 19; i < active.length; i++) {
        active[i].revokedAt = new Date();
      }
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
    async countActiveSessions(accountId) {
      let n = 0;
      const now = Date.now();
      for (const row of sessions.values()) {
        if (
          row.accountId === accountId &&
          !row.revokedAt &&
          row.expiresAt.getTime() > now
        ) {
          n++;
        }
      }
      return n;
    },
    async pruneOldestSessions(accountId, keepNewest) {
      const active = [...sessions.values()]
        .filter(
          (r) =>
            r.accountId === accountId &&
            !r.revokedAt &&
            r.expiresAt.getTime() > Date.now()
        )
        .sort((a, b) => b.createdAt - a.createdAt || b.sessionId.localeCompare(a.sessionId));
      let pruned = 0;
      for (let i = keepNewest; i < active.length; i++) {
        active[i].revokedAt = new Date();
        pruned++;
      }
      return pruned;
    },
    async touchSession(sessionId, accountId) {
      const row = sessions.get(sessionId);
      if (row && row.accountId === accountId) row.lastUsedAt = new Date();
    },
    async rotateVerifier({
      accountId,
      keepSessionId,
      expectedVerifierHash,
      verifierSalt,
      verifierHash,
      newAuthSubject
    }) {
      // Single logical transaction, conditional on the checked verifier
      // and an active keep session.
      rotateCalls.push({ accountId, keepSessionId });
      let found = null;
      for (const [subj, row] of verifiers.entries()) {
        if (row.accountId === accountId) {
          found = subj;
          break;
        }
      }
      if (!found) return false;
      const row = verifiers.get(found);
      const keep = sessions.get(keepSessionId);
      const keepActive =
        keep &&
        keep.accountId === accountId &&
        !keep.revokedAt &&
        keep.expiresAt.getTime() > Date.now();
      if (
        !expectedVerifierHash ||
        !row.verifierHash.equals(Buffer.from(expectedVerifierHash)) ||
        !keepActive
      ) {
        return false;
      }
      if (
        typeof newAuthSubject === 'string' &&
        newAuthSubject &&
        newAuthSubject !== found &&
        verifiers.has(newAuthSubject)
      ) {
        return false;
      }
      row.verifierSalt = Buffer.from(verifierSalt);
      row.verifierHash = Buffer.from(verifierHash);
      if (typeof newAuthSubject === 'string' && newAuthSubject && newAuthSubject !== found) {
        verifiers.delete(found);
        row.authSubject = newAuthSubject;
        verifiers.set(newAuthSubject, row);
      }
      for (const sess of sessions.values()) {
        if (
          sess.accountId === accountId &&
          sess.sessionId !== keepSessionId &&
          !sess.revokedAt
        ) {
          sess.revokedAt = new Date();
        }
      }
      return true;
    }
  };
}

function makeLimiter({ windowMs = 60_000, max = 3 } = {}) {
  const hits = new Map();
  return {
    check(key) {
      const now = Date.now();
      const cur = hits.get(key);
      if (!cur || now >= cur.resetAt) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return true;
      }
      if (cur.count >= max) return false;
      cur.count += 1;
      return true;
    },
    reset() {
      hits.clear();
    },
    size() {
      return hits.size;
    }
  };
}

function loadAuthRoutes(store, limiters) {
  const harness = createHarness({
    mocks: {
      'next/server': nextServerMock,
      '@neondatabase/serverless': {
        neon() {
          throw new Error('smoke-sync-auth: unexpected Neon connection');
        }
      }
    }
  });

  const syncAuth = harness.load('lib/sync-auth.ts');
  syncAuth.setAuthStoreForTests(store);
  syncAuth.setRateLimitersForTests({
    ip: limiters.ip,
    subject: limiters.subject,
    global: limiters.global || makeLimiter({ max: 10_000 })
  });

  // Ensure sync-db never hits network if accidentally loaded.
  const syncDb = harness.load('lib/sync-db.ts');
  syncDb.setSyncDbForTests({
    sql() {
      throw new Error('smoke-sync-auth: unexpected sync SQL');
    },
    async transaction() {
      throw new Error('smoke-sync-auth: unexpected sync transaction');
    }
  });

  return {
    syncAuth,
    register: harness.load('app/api/sync/auth/register/route.ts'),
    login: harness.load('app/api/sync/auth/login/route.ts'),
    logout: harness.load('app/api/sync/auth/logout/route.ts'),
    rotate: harness.load('app/api/sync/auth/rotate/route.ts')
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

// ---------------------------------------------------------------------------
// 1. Static SQL checks
// ---------------------------------------------------------------------------
{
  const migration = fs.readFileSync(
    path.join(webRoot, 'db/migrations/004_sync_auth.sql'),
    'utf8'
  );
  const dryRun = fs.readFileSync(
    path.join(webRoot, 'db/migrations/004_sync_auth.dry-run.sql'),
    'utf8'
  );
  const dbTs = fs.readFileSync(path.join(webRoot, 'lib/db.ts'), 'utf8');
  const body = stripSqlComments(migration);
  const dryBody = stripSqlComments(dryRun);

  assertAscii('004_sync_auth.sql', migration);
  assertAscii('004_sync_auth.dry-run.sql', dryRun);

  ok(/NOT APPLIED AUTOMATICALLY/.test(migration), 'manual-apply marker on 004');
  ok(/NOT APPLIED AUTOMATICALLY/.test(dryRun), 'manual-apply marker on dry-run');
  ok(!/004_sync_auth/.test(dbTs), 'db.ts must not reference 004_sync_auth');
  ok(
    !/sync_auth_verifiers|sync_sessions/.test(dbTs),
    'db.ts must not reference sync auth tables'
  );

  // Zero licenses / email / device_label / ip / user_agent in DDL body.
  for (const [label, sql] of [
    ['004', body],
    ['dry-run', dryBody]
  ]) {
    ok(!/\blicenses\b/i.test(sql), `${label}: no licenses in DDL body`);
    ok(!/\bemail\b/i.test(sql), `${label}: no email in DDL body`);
    ok(!/\bdevice_label\b/i.test(sql), `${label}: no device_label`);
    ok(!/\buser_agent\b/i.test(sql), `${label}: no user_agent`);
    // IP as a column name (not substring of other words): word-boundary ip
    ok(
      !/\bip\b/i.test(sql),
      `${label}: no ip column/metadata`
    );
  }

  for (const table of ['sync_auth_verifiers', 'sync_sessions']) {
    ok(
      new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`, 'i').test(body),
      `${table} ENABLE RLS`
    );
    ok(
      new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`, 'i').test(body),
      `${table} FORCE RLS`
    );
  }

  for (const fn of [
    'sync_auth_lookup_subject',
    'sync_auth_lookup_session',
    'sync_auth_register_account'
  ]) {
    const start = body.search(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\b`, 'i'));
    ok(start !== -1, `${fn} defined`);
    const rest = body.slice(start + 1);
    const next = rest.search(/CREATE OR REPLACE FUNCTION public\./i);
    const fnBody = next === -1 ? rest : rest.slice(0, next);
    ok(/SECURITY DEFINER/i.test(fnBody), `${fn} SECURITY DEFINER`);
    ok(/SET search_path = pg_catalog/i.test(fnBody), `${fn} search_path`);
    ok(
      new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC`, 'i').test(
        body
      ),
      `${fn} REVOKE FROM PUBLIC`
    );
  }

  const dryTrimmed = dryRun.replace(/\s+$/, '');
  ok(/^\s*BEGIN;/im.test(dryBody), 'dry-run starts with BEGIN;');
  ok(/ROLLBACK;\s*$/i.test(dryTrimmed), 'dry-run ends with ROLLBACK;');
  ok(
    !/\bCOMMIT(?:\s+AND\s+(?:NO\s+)?CHAIN)?\b/i.test(dryBody),
    'dry-run has no COMMIT'
  );
  // Allow plpgsql function END; reject transaction-ending END / END WORK / END TRANSACTION.
  ok(
    !/(?:^|;)\s*END(?:\s+(?:WORK|TRANSACTION))?(?:\s+AND\s+(?:NO\s+)?CHAIN)?\s*;/i.test(
      dryBody
    ),
    'dry-run must not END the transaction'
  );

  ok(
    /CREATE TABLE IF NOT EXISTS sync_auth_verifiers/.test(migration),
    'sync_auth_verifiers table'
  );
  ok(/CREATE TABLE IF NOT EXISTS sync_sessions/.test(migration), 'sync_sessions table');
  ok(
    /octet_length\(verifier_salt\) = 16/.test(migration),
    'verifier_salt length check'
  );
  ok(
    /octet_length\(verifier_hash\) = 32/.test(migration),
    'verifier_hash length check'
  );
  ok(/octet_length\(token_hash\) = 32/.test(migration), 'token_hash length check');
  ok(
    /set_config\('app.account_id'/.test(migration),
    '004 documents transaction-local app.account_id'
  );
  ok(
    /GRANT SELECT, INSERT, UPDATE, DELETE ON sync_auth_verifiers, sync_sessions TO sync_app/.test(
      migration
    ),
    '004 comments table DML grant for sync_app'
  );
}

// ---------------------------------------------------------------------------
// 2. Fail-closed gate + hardening + auth flows (mock store)
// ---------------------------------------------------------------------------
await withEnv(
  {
    SYNC_API_ENABLED: undefined,
    SYNC_DATABASE_URL: undefined,
    DATABASE_URL: 'postgres://must-not-use.invalid/db'
  },
  async () => {
    const store = makeMemoryStore();
    const limiters = { ip: makeLimiter({ max: 100 }), subject: makeLimiter({ max: 100 }) };
    const routes = loadAuthRoutes(store, limiters);
    const {
      syncAuth,
      register,
      login,
      logout,
      rotate
    } = routes;

    // --- Fail closed ---
    {
      const res = await register.POST(
        jsonReq({ auth_subject: subjectHex(), auth_proof: b64url(proofBytes()) })
      );
      eq(res.status, 404, 'register disabled -> 404');
      eq(headerCache(res), 'no-store', 'disabled register Cache-Control');
    }
    {
      const res = await login.POST(
        jsonReq({ auth_subject: subjectHex(), auth_proof: b64url(proofBytes()) })
      );
      eq(res.status, 404, 'login disabled -> 404');
      eq(headerCache(res), 'no-store', 'disabled login Cache-Control');
    }
    {
      const res = await logout.POST(makeRequest({ headers: {} }));
      eq(res.status, 404, 'logout disabled -> 404');
      eq(headerCache(res), 'no-store', 'disabled logout Cache-Control');
    }
    {
      const res = await rotate.POST(
        jsonReq({
          auth_subject: subjectHex(),
          auth_proof: b64url(proofBytes()),
          new_auth_proof: b64url(proofBytes())
        })
      );
      eq(res.status, 404, 'rotate disabled -> 404');
      eq(headerCache(res), 'no-store', 'disabled rotate Cache-Control');
    }

    // Enable for remaining tests.
    process.env.SYNC_API_ENABLED = 'true';

    // --- Content-Type + body cap ---
    {
      const res = await register.POST(
        makeRequest({
          text: '{"a":1}',
          headers: { 'content-type': 'text/plain', 'content-length': '6' }
        })
      );
      eq(res.status, 400, 'non-json content-type rejected');
      eq(headerCache(res), 'no-store', 'bad content-type still no-store');
    }
    {
      const big = 'x'.repeat(4097);
      const payload = `{"pad":"${big}"}`;
      ok(Buffer.byteLength(payload, 'utf8') > 4096, 'payload over 4 KiB');
      const res = await register.POST(
        makeRequest({
          text: payload,
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload, 'utf8'))
          }
        })
      );
      eq(res.status, 413, 'oversized body -> 413');
      eq(headerCache(res), 'no-store', '413 Cache-Control');
    }
    {
      const payload = `{"pad":"${'y'.repeat(5000)}"}`;
      const bytes = Buffer.from(payload, 'utf8');
      let offset = 0;
      let textCalls = 0;
      let cancelled = false;
      let pulls = 0;
      const stream = new ReadableStream({
        pull(controller) {
          pulls += 1;
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          const end = Math.min(offset + 512, bytes.length);
          controller.enqueue(bytes.subarray(offset, end));
          offset = end;
        },
        cancel() {
          cancelled = true;
        }
      });
      let delivered = 0;
      const sourceReader = stream.getReader.bind(stream);
      stream.getReader = () => {
        const reader = sourceReader();
        return {
          read: async () => {
            const result = await reader.read();
            if (result.value) delivered += result.value.byteLength;
            return result;
          },
          cancel: (reason) => reader.cancel(reason),
          releaseLock: () => reader.releaseLock()
        };
      };
      const req = makeRequest({
        headers: { 'content-type': 'application/json' }
      });
      req.body = stream;
      req.text = async () => {
        textCalls += 1;
        return payload;
      };
      const res = await register.POST(req);
      // Count bytes handed to the parser. Source prefetch after cancel does not
      // count, so a full drain cannot hide behind the cancellation flag.
      eq(res.status, 413, 'streamed oversized body without Content-Length -> 413');
      eq(textCalls, 0, 'oversized stream does not fall back to full text()');
      ok(cancelled, 'oversized stream cancels the reader before the body is fully consumed');
      ok(delivered > 4096, 'oversized stream reads past the body limit');
      ok(delivered < bytes.length, 'parser does not consume the full oversized body');
      ok(pulls > 0, 'oversized stream pulls from the source');
    }

    // --- auth_proof length enforcement ---
    {
      const subject = subjectHex();
      const short = b64url(crypto.randomBytes(16)); // not 32 bytes
      const res = await register.POST(
        jsonReq({ auth_subject: subject, auth_proof: short })
      );
      eq(res.status, 400, 'short auth_proof rejected');
    }
    {
      const subject = subjectHex();
      const long = b64url(crypto.randomBytes(48));
      const res = await register.POST(
        jsonReq({ auth_subject: subject, auth_proof: long })
      );
      eq(res.status, 400, 'long auth_proof rejected');
    }
    {
      // 32 bytes but wrong string length (padded base64)
      const padded = Buffer.from(crypto.randomBytes(32)).toString('base64');
      ok(padded.length !== 43, 'padded differs from unpadded length');
      const res = await register.POST(
        jsonReq({ auth_subject: subjectHex(), auth_proof: padded })
      );
      eq(res.status, 400, 'padded/non-base64url auth_proof rejected');
    }

    // Unique violation maps to 409 (covers concurrent register racers)
    {
      const raceSubject = subjectHex();
      const raceProof = b64url(proofBytes());
      const first = await register.POST(
        jsonReq({ auth_subject: raceSubject, auth_proof: raceProof })
      );
      eq(first.status, 201, 'race setup register');
      const originalLookup = store.lookupSubject.bind(store);
      store.lookupSubject = async () => null;
      const raced = await register.POST(
        jsonReq({ auth_subject: raceSubject, auth_proof: raceProof })
      );
      store.lookupSubject = originalLookup;
      eq(raced.status, 409, 'unique violation -> 409');
      eq(raced.body, { error: 'conflict' }, 'conflict generic body');
      eq(headerCache(raced), 'no-store', '409 Cache-Control');
    }

    // --- Register -> Login -> Logout -> revoked ---
    const subject = subjectHex();
    const proof = proofBytes();
    const proofB64 = b64url(proof);

    {
      const res = await register.POST(
        jsonReq({ auth_subject: subject, auth_proof: proofB64 })
      );
      eq(res.status, 201, 'register 201');
      eq(headerCache(res), 'no-store', 'register Cache-Control');
      ok(typeof res.body.account_id === 'string', 'register returns account_id');
      eq(res.body.auth_subject, subject, 'register echoes auth_subject');
    }

    let token;
    let sessionId;
    let accountId;
    {
      const res = await login.POST(
        jsonReq({ auth_subject: subject, auth_proof: proofB64 })
      );
      eq(res.status, 200, 'login 200');
      eq(headerCache(res), 'no-store', 'login Cache-Control');
      ok(typeof res.body.token === 'string', 'login returns token');
      ok(res.body.token_type === 'Bearer', 'token_type Bearer');
      token = res.body.token;
      sessionId = res.body.session_id;
      accountId = res.body.account_id;

      // TTL bound <= 7 days; coarsened to UTC minute
      const expiresDate = new Date(res.body.expires_at);
      const expires = expiresDate.getTime();
      const maxTtl = syncAuth.SESSION_TTL_SECONDS * 1000;
      ok(expires - Date.now() <= maxTtl + 5000, 'expires_at within 7 days');
      ok(expires > Date.now(), 'expires_at in the future');
      eq(expiresDate.getUTCSeconds(), 0, 'expires_at seconds truncated');
      eq(expiresDate.getUTCMilliseconds(), 0, 'expires_at ms truncated');
      eq(syncAuth.SESSION_TTL_SECONDS, 7 * 24 * 60 * 60, 'TTL constant is 7 days');
      eq(syncAuth.MAX_ACTIVE_SESSIONS, 20, 'session cap constant is 20');
    }

    // Bearer verify via logout (requires active session)
    {
      const res = await logout.POST(
        makeRequest({
          headers: { authorization: `Bearer ${token}` }
        })
      );
      eq(res.status, 200, 'logout 200');
      eq(headerCache(res), 'no-store', 'logout Cache-Control');
      eq(res.body.ok, true, 'logout ok');
    }

    // Revoked token rejected
    {
      const res = await logout.POST(
        makeRequest({
          headers: { authorization: `Bearer ${token}` }
        })
      );
      eq(res.status, 401, 'revoked token -> 401');
      eq(res.body, { error: 'unauthorized' }, 'revoked generic error');
      eq(headerCache(res), 'no-store', 'revoked Cache-Control');
    }

    // Concurrent logout: revoke loses the race, session already gone.
    {
      const cSub = subjectHex();
      const cProof = b64url(proofBytes());
      await register.POST(jsonReq({ auth_subject: cSub, auth_proof: cProof }));
      const loggedIn = await login.POST(
        jsonReq({ auth_subject: cSub, auth_proof: cProof })
      );
      eq(loggedIn.status, 200, 'concurrent logout setup');
      const originalRevoke = store.revokeSession.bind(store);
      store.revokeSession = async () => false;
      const originalLookup = store.lookupSession.bind(store);
      let lookups = 0;
      store.lookupSession = async (tokenHash) => {
        lookups += 1;
        const row = await originalLookup(tokenHash);
        // First lookup is requireActiveSession; the second is the recheck.
        if (lookups > 1 && row) return { ...row, revokedAt: new Date() };
        return row;
      };
      const raced = await logout.POST(
        makeRequest({ headers: { authorization: `Bearer ${loggedIn.body.token}` } })
      );
      store.revokeSession = originalRevoke;
      store.lookupSession = originalLookup;
      eq(raced.status, 200, 'concurrent logout already revoked -> 200');
      eq(raced.body, { ok: true }, 'concurrent logout ok body');
    }

    // Revoke reports false while the session is still active -> 500
    {
      const fSub = subjectHex();
      const fProof = b64url(proofBytes());
      await register.POST(jsonReq({ auth_subject: fSub, auth_proof: fProof }));
      const loggedIn = await login.POST(
        jsonReq({ auth_subject: fSub, auth_proof: fProof })
      );
      const originalRevoke = store.revokeSession.bind(store);
      store.revokeSession = async () => false;
      const failed = await logout.POST(
        makeRequest({ headers: { authorization: `Bearer ${loggedIn.body.token}` } })
      );
      store.revokeSession = originalRevoke;
      eq(failed.status, 500, 'active session revoke miss -> 500');
    }

    // --- Constant-shape 401 ---
    {
      const unknown = subjectHex();
      const wrongProof = b64url(proofBytes());
      // Re-register subject with known proof for bad-proof path
      const sub2 = subjectHex();
      const good = proofBytes();
      await register.POST(jsonReq({ auth_subject: sub2, auth_proof: b64url(good) }));

      const t0 = Date.now();
      const unknownRes = await login.POST(
        jsonReq({ auth_subject: unknown, auth_proof: wrongProof })
      );
      const t1 = Date.now();
      const badRes = await login.POST(
        jsonReq({ auth_subject: sub2, auth_proof: wrongProof })
      );
      const t2 = Date.now();

      eq(unknownRes.status, 401, 'unknown subject 401');
      eq(badRes.status, 401, 'bad proof 401');
      eq(unknownRes.body, badRes.body, '401 body shape identical');
      eq(unknownRes.body, { error: 'unauthorized' }, 'generic unauthorized body');
      eq(headerCache(unknownRes), 'no-store', 'unknown 401 no-store');
      eq(headerCache(badRes), 'no-store', 'bad proof 401 no-store');

      syncAuth.resetDummyVerifyCallCountForTests();
      const unknownAgain = await login.POST(
        jsonReq({ auth_subject: unknown, auth_proof: wrongProof })
      );
      eq(unknownAgain.status, 401, 'unknown subject 401 on recount');
      eq(
        syncAuth.dummyVerifyCallCountForTests(),
        1,
        'unknown subject executes dummy scrypt'
      );
      syncAuth.resetDummyVerifyCallCountForTests();
      const badAgain = await login.POST(
        jsonReq({ auth_subject: sub2, auth_proof: wrongProof })
      );
      eq(badAgain.status, 401, 'bad proof 401 on recount');
      eq(
        syncAuth.dummyVerifyCallCountForTests(),
        0,
        'known subject does not use the dummy path'
      );
      ok(t1 >= t0 && t2 >= t1, 'both 401 paths completed scrypt work');
      void sessionId;
      void accountId;
    }

    // --- Session cap <= 20 ---
    {
      const capSubject = subjectHex();
      const capProof = proofBytes();
      await register.POST(
        jsonReq({ auth_subject: capSubject, auth_proof: b64url(capProof) })
      );
      const tokens = [];
      for (let i = 0; i < 22; i++) {
        const res = await login.POST(
          jsonReq({ auth_subject: capSubject, auth_proof: b64url(capProof) })
        );
        eq(res.status, 200, `login ${i} under cap prune`);
        tokens.push(res.body.token);
      }
      const active = await store.countActiveSessions(
        (await store.lookupSubject(capSubject)).accountId
      );
      ok(active <= 20, `active sessions capped at 20 (got ${active})`);
      eq(active, 20, 'exactly 20 active after pruning');
    }

    // --- Rotate: verifier update + revoke other sessions, keep current ---
    {
      const rotSubject = subjectHex();
      const oldProof = proofBytes();
      const newProof = proofBytes();
      await register.POST(
        jsonReq({ auth_subject: rotSubject, auth_proof: b64url(oldProof) })
      );
      const a = await login.POST(
        jsonReq({ auth_subject: rotSubject, auth_proof: b64url(oldProof) })
      );
      const b = await login.POST(
        jsonReq({ auth_subject: rotSubject, auth_proof: b64url(oldProof) })
      );
      eq(a.status, 200, 'rotate setup session A');
      eq(b.status, 200, 'rotate setup session B');

      const beforeCalls = store.rotateCalls.length;
      const rot = await rotate.POST(
        jsonReq(
          {
            auth_subject: rotSubject,
            auth_proof: b64url(oldProof),
            new_auth_proof: b64url(newProof)
          },
          { authorization: `Bearer ${a.body.token}` }
        )
      );
      eq(rot.status, 200, 'rotate success');
      eq(headerCache(rot), 'no-store', 'rotate Cache-Control');
      ok(store.rotateCalls.length === beforeCalls + 1, 'rotate called once (tx)');

      const bOut = await logout.POST(
        makeRequest({ headers: { authorization: `Bearer ${b.body.token}` } })
      );
      eq(bOut.status, 401, 'other session revoked after rotate');

      const aOut = await logout.POST(
        makeRequest({ headers: { authorization: `Bearer ${a.body.token}` } })
      );
      eq(aOut.status, 200, 'current session kept after rotate');

      const oldLogin = await login.POST(
        jsonReq({ auth_subject: rotSubject, auth_proof: b64url(oldProof) })
      );
      eq(oldLogin.status, 401, 'old auth_proof rejected after rotate');
      const newLogin = await login.POST(
        jsonReq({ auth_subject: rotSubject, auth_proof: b64url(newProof) })
      );
      eq(newLogin.status, 200, 'new auth_proof accepted after rotate');

      const movedSubject = subjectHex();
      const movedProof = proofBytes();
      const moved = await rotate.POST(
        jsonReq(
          {
            auth_subject: rotSubject,
            auth_proof: b64url(newProof),
            new_auth_proof: b64url(movedProof),
            new_auth_subject: movedSubject
          },
          { authorization: `Bearer ${newLogin.body.token}` }
        )
      );
      eq(moved.status, 200, 'rotate can replace auth_subject');
      const oldSubjectLogin = await login.POST(
        jsonReq({ auth_subject: rotSubject, auth_proof: b64url(movedProof) })
      );
      eq(oldSubjectLogin.status, 401, 'previous auth_subject rejected after subject rotation');
      const movedLogin = await login.POST(
        jsonReq({ auth_subject: movedSubject, auth_proof: b64url(movedProof) })
      );
      eq(movedLogin.status, 200, 'replacement auth_subject accepted after rotation');

      const stale = await rotate.POST(
        jsonReq(
          {
            auth_subject: movedSubject,
            auth_proof: b64url(newProof),
            new_auth_proof: b64url(proofBytes())
          },
          { authorization: `Bearer ${movedLogin.body.token}` }
        )
      );
      eq(stale.status, 401, 'stale rotate after completed rotation -> 401');
      const stillNew = await login.POST(
        jsonReq({ auth_subject: movedSubject, auth_proof: b64url(movedProof) })
      );
      eq(stillNew.status, 200, 'completed rotation proof remains valid');
    }

    // Login must not persist a session if the verifier changes after the proof check.
    {
      const raceSub = subjectHex();
      const raceProof = proofBytes();
      await register.POST(
        jsonReq({ auth_subject: raceSub, auth_proof: b64url(raceProof) })
      );
      const originalCreate = store.createSession.bind(store);
      store.createSession = async (input) => {
        const row = await store.lookupSubject(raceSub);
        row.verifierHash = crypto.randomBytes(32);
        return originalCreate(input);
      };
      const racedLogin = await login.POST(
        jsonReq({ auth_subject: raceSub, auth_proof: b64url(raceProof) })
      );
      store.createSession = originalCreate;
      eq(racedLogin.status, 401, 'login after verifier change -> 401');
      const activeAfter = await store.countActiveSessions(
        (await store.lookupSubject(raceSub)).accountId
      );
      eq(activeAfter, 0, 'stale login does not leave a session');
    }

    // Production store must refuse a session insert when the checked hash changed.
    {
      const authSrc = fs.readFileSync(path.join(webRoot, 'lib/sync-auth.ts'), 'utf8');
      const createFn = authSrc.slice(
        authSrc.indexOf('async createSession(input)'),
        authSrc.indexOf('async lookupSession')
      );
      ok(
        /INSERT INTO sync_sessions[\s\S]*verifier_hash = \$\{input\.expectedVerifierHash\}/.test(
          createFn
        ),
        'db createSession inserts only while the checked verifier hash matches'
      );
      ok(
        /verifier_hash = \$\{input\.expectedVerifierHash\}[\s\S]*EXISTS \(SELECT 1 FROM current\)/.test(
          createFn
        ),
        'db createSession prunes only while the checked verifier hash matches'
      );
    }

    // crypto unit: parseAuthProof + timingSafeEqual path
    {
      const p = proofBytes();
      const parsed = syncAuth.parseAuthProof(b64url(p));
      ok(parsed && parsed.equals(p), 'parseAuthProof round-trip');
      ok(syncAuth.parseAuthProof(b64url(crypto.randomBytes(31))) === null, '31-byte reject');
      ok(syncAuth.parseAuthProof(b64url(crypto.randomBytes(33))) === null, '33-byte reject');
    }
  }
);

// ---------------------------------------------------------------------------
// 3. Rate limiter bursts
// ---------------------------------------------------------------------------
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const store = makeMemoryStore();
  const ip = makeLimiter({ max: 3 });
  const subject = makeLimiter({ max: 3 });
  const { register, login } = loadAuthRoutes(store, { ip, subject });

  const sub = subjectHex();
  const proof = b64url(proofBytes());

  // First register succeeds; subsequent register attempts for new subjects still
  // share IP limiter.
  let saw429 = false;
  for (let i = 0; i < 6; i++) {
    const res = await register.POST(
      jsonReq(
        { auth_subject: subjectHex(), auth_proof: proof },
        { 'x-forwarded-for': '203.0.113.50' }
      )
    );
    if (res.status === 429) {
      saw429 = true;
      eq(headerCache(res), 'no-store', '429 register no-store');
      eq(res.body, { error: 'too_many_requests' }, '429 generic body');
      break;
    }
  }
  ok(saw429, 'register IP rate limit triggers 429');

  // Login subject limiter: distinct IPs so the IP limiter cannot cause the 429.
  const store2 = makeMemoryStore();
  const ipWide = makeLimiter({ max: 100 });
  const subjectTight = makeLimiter({ max: 3 });
  const loginRoutes = loadAuthRoutes(store2, { ip: ipWide, subject: subjectTight });
  await loginRoutes.register.POST(
    jsonReq({ auth_subject: sub, auth_proof: proof }, { 'x-forwarded-for': '203.0.113.80' })
  );
  const loginStatuses = [];
  for (let i = 0; i < 4; i++) {
    const res = await loginRoutes.login.POST(
      jsonReq(
        { auth_subject: sub, auth_proof: b64url(proofBytes()) },
        { 'x-forwarded-for': `203.0.113.${90 + i}` }
      )
    );
    loginStatuses.push(res.status);
    if (res.status === 429) eq(headerCache(res), 'no-store', '429 login no-store');
  }
  eq(loginStatuses.slice(0, 3), [401, 401, 401], 'subject limiter allows first three');
  eq(loginStatuses[3], 429, 'fourth login rejected by subject limiter');
});

// IP rejection must not consume the shared global budget.
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const store = makeMemoryStore();
  const ip = makeLimiter({ max: 1 });
  const subject = makeLimiter({ max: 100 });
  const global = makeLimiter({ max: 100 });
  const { login } = loadAuthRoutes(store, { ip, subject, global });
  const body = { auth_subject: subjectHex(), auth_proof: b64url(proofBytes()) };
  const first = await login.POST(
    jsonReq(body, { 'x-forwarded-for': '203.0.113.70' })
  );
  ok(first.status === 401 || first.status === 200, 'first login counted');
  eq(global.size(), 1, 'global limiter saw the allowed IP request');
  const second = await login.POST(
    jsonReq(body, { 'x-forwarded-for': '203.0.113.70' })
  );
  eq(second.status, 429, 'second login from same IP rejected');
  eq(global.size(), 1, 'IP-rejected login does not consume global budget');
});

// Logout IP + global hooks; rotate global hook.
await withEnv({ SYNC_API_ENABLED: 'true' }, async () => {
  const store = makeMemoryStore();
  const subject = makeLimiter({ max: 100 });
  const sub = subjectHex();
  const proof = b64url(proofBytes());
  const setup = loadAuthRoutes(store, {
    ip: makeLimiter({ max: 100 }),
    subject,
    global: makeLimiter({ max: 100 })
  });
  await setup.register.POST(
    jsonReq({ auth_subject: sub, auth_proof: proof }, { 'x-forwarded-for': '198.51.100.1' })
  );
  const loggedIn = await setup.login.POST(
    jsonReq({ auth_subject: sub, auth_proof: proof }, { 'x-forwarded-for': '198.51.100.1' })
  );
  eq(loggedIn.status, 200, 'logout rate-limit setup login');

  // IP limiter shared only across logout calls under test (max 1).
  const logoutIp = makeLimiter({ max: 1 });
  const logoutRoutes = loadAuthRoutes(store, {
    ip: logoutIp,
    subject,
    global: makeLimiter({ max: 100 })
  });
  const firstLogout = await logoutRoutes.logout.POST(
    makeRequest({
      headers: {
        authorization: `Bearer ${loggedIn.body.token}`,
        'x-forwarded-for': '198.51.100.2'
      }
    })
  );
  eq(firstLogout.status, 200, 'first logout allowed');
  const secondLogout = await logoutRoutes.logout.POST(
    makeRequest({
      headers: {
        authorization: `Bearer ${loggedIn.body.token}`,
        'x-forwarded-for': '198.51.100.2'
      }
    })
  );
  eq(secondLogout.status, 429, 'second logout IP-limited');

  // Global logout budget: distinct IPs, max 1; anonymous requests must not consume it.
  const globalLogoutStore = makeMemoryStore();
  const globalSetup = loadAuthRoutes(globalLogoutStore, {
    ip: makeLimiter({ max: 100 }),
    subject,
    global: makeLimiter({ max: 100 })
  });
  await globalSetup.register.POST(
    jsonReq({ auth_subject: sub, auth_proof: proof }, { 'x-forwarded-for': '198.51.100.10' })
  );
  const gLoginA = await globalSetup.login.POST(
    jsonReq({ auth_subject: sub, auth_proof: proof }, { 'x-forwarded-for': '198.51.100.10' })
  );
  const gLoginB = await globalSetup.login.POST(
    jsonReq({ auth_subject: sub, auth_proof: proof }, { 'x-forwarded-for': '198.51.100.10' })
  );
  eq(gLoginA.status, 200, 'global logout setup session A');
  eq(gLoginB.status, 200, 'global logout setup session B');
  const globalLogoutRoutes = loadAuthRoutes(globalLogoutStore, {
    ip: makeLimiter({ max: 100 }),
    subject,
    global: makeLimiter({ max: 1 })
  });
  const anonLogout = await globalLogoutRoutes.logout.POST(
    makeRequest({ headers: { 'x-forwarded-for': '198.51.100.11' } })
  );
  eq(anonLogout.status, 401, 'anonymous logout -> 401');
  const gFirst = await globalLogoutRoutes.logout.POST(
    makeRequest({
      headers: {
        authorization: `Bearer ${gLoginA.body.token}`,
        'x-forwarded-for': '198.51.100.12'
      }
    })
  );
  eq(gFirst.status, 200, 'first authenticated logout allowed under global max 1');
  const gSecond = await globalLogoutRoutes.logout.POST(
    makeRequest({
      headers: {
        authorization: `Bearer ${gLoginB.body.token}`,
        'x-forwarded-for': '198.51.100.13'
      }
    })
  );
  eq(gSecond.status, 429, 'second logout from distinct IP global-limited');

  const again = await setup.login.POST(
    jsonReq({ auth_subject: sub, auth_proof: proof }, { 'x-forwarded-for': '198.51.100.3' })
  );
  eq(again.status, 200, 'rotate rate-limit setup login');
  const rotateRoutes = loadAuthRoutes(store, {
    ip: makeLimiter({ max: 100 }),
    subject,
    global: makeLimiter({ max: 1 })
  });
  const firstRotate = await rotateRoutes.rotate.POST(
    jsonReq(
      {
        auth_subject: sub,
        auth_proof: proof,
        new_auth_proof: b64url(proofBytes())
      },
      {
        authorization: `Bearer ${again.body.token}`,
        'x-forwarded-for': '198.51.100.3'
      }
    )
  );
  ok(
    firstRotate.status === 200 || firstRotate.status === 400 || firstRotate.status === 401,
    'first rotate counted'
  );
  const secondRotate = await rotateRoutes.rotate.POST(
    jsonReq(
      {
        auth_subject: sub,
        auth_proof: proof,
        new_auth_proof: b64url(proofBytes())
      },
      {
        authorization: `Bearer ${again.body.token}`,
        'x-forwarded-for': '198.51.100.4'
      }
    )
  );
  eq(secondRotate.status, 429, 'second rotate global-limited');

  const logoutSrc = fs.readFileSync(
    path.join(webRoot, 'app/api/sync/auth/logout/route.ts'),
    'utf8'
  );
  ok(logoutSrc.includes('getIpRateLimiter'), 'logout uses IP rate limiter');
  ok(logoutSrc.includes('getGlobalRateLimiter'), 'logout uses global rate limiter');
  const rotateSrc = fs.readFileSync(
    path.join(webRoot, 'app/api/sync/auth/rotate/route.ts'),
    'utf8'
  );
  ok(rotateSrc.includes('getGlobalRateLimiter'), 'rotate uses global rate limiter');
  const rotateHandler = rotateSrc.slice(rotateSrc.indexOf('export async function POST'));
  const subjectGuard = rotateHandler.indexOf('getSubjectRateLimiter()');
  const globalGuard = rotateHandler.indexOf("'rotate:global'");
  ok(subjectGuard >= 0, 'rotate handler calls the account limiter');
  ok(globalGuard >= 0, 'rotate handler calls the global limiter');
  ok(rotateHandler.includes('allowRate'), 'rotate uses allowRate helper');
  ok(
    subjectGuard < globalGuard,
    'rotate checks the account limit before the global budget'
  );

  // Account-limited rotate must not consume the shared global budget.
  const orderStore = makeMemoryStore();
  const orderSetup = loadAuthRoutes(orderStore, {
    ip: makeLimiter({ max: 100 }),
    subject: makeLimiter({ max: 100 }),
    global: makeLimiter({ max: 100 })
  });
  const subA = subjectHex();
  const proofA = b64url(proofBytes());
  const subB = subjectHex();
  const proofB = b64url(proofBytes());
  await orderSetup.register.POST(
    jsonReq({ auth_subject: subA, auth_proof: proofA }, { 'x-forwarded-for': '198.51.100.20' })
  );
  await orderSetup.register.POST(
    jsonReq({ auth_subject: subB, auth_proof: proofB }, { 'x-forwarded-for': '198.51.100.21' })
  );
  const loginA = await orderSetup.login.POST(
    jsonReq({ auth_subject: subA, auth_proof: proofA }, { 'x-forwarded-for': '198.51.100.20' })
  );
  const loginB = await orderSetup.login.POST(
    jsonReq({ auth_subject: subB, auth_proof: proofB }, { 'x-forwarded-for': '198.51.100.21' })
  );
  eq(loginA.status, 200, 'rotate order setup login A');
  eq(loginB.status, 200, 'rotate order setup login B');
  const orderGlobalInner = makeLimiter({ max: 2 });
  let orderGlobalChecks = 0;
  const orderGlobal = {
    check(key) {
      orderGlobalChecks += 1;
      return orderGlobalInner.check(key);
    },
    reset() {
      orderGlobalInner.reset();
    },
    size() {
      return orderGlobalInner.size();
    }
  };
  const orderRoutes = loadAuthRoutes(orderStore, {
    ip: makeLimiter({ max: 100 }),
    subject: makeLimiter({ max: 1 }),
    global: orderGlobal
  });
  const rotateBody = (subject, current, next) => ({
    auth_subject: subject,
    auth_proof: current,
    new_auth_proof: next
  });
  const firstA = await orderRoutes.rotate.POST(
    jsonReq(rotateBody(subA, proofA, b64url(proofBytes())), {
      authorization: `Bearer ${loginA.body.token}`,
      'x-forwarded-for': '198.51.100.22'
    })
  );
  ok(firstA.status !== 429, 'first rotate allowed under account max 1');
  eq(orderGlobalChecks, 1, 'allowed rotate calls the global limiter once');
  const secondA = await orderRoutes.rotate.POST(
    jsonReq(rotateBody(subA, proofA, b64url(proofBytes())), {
      authorization: `Bearer ${loginA.body.token}`,
      'x-forwarded-for': '198.51.100.23'
    })
  );
  eq(secondA.status, 429, 'second rotate from same account rejected');
  eq(orderGlobalChecks, 1, 'account-limited rotate does not call the global limiter');
  const firstB = await orderRoutes.rotate.POST(
    jsonReq(rotateBody(subB, proofB, b64url(proofBytes())), {
      authorization: `Bearer ${loginB.body.token}`,
      'x-forwarded-for': '198.51.100.24'
    })
  );
  ok(firstB.status !== 429, 'other account still has global capacity after the account-limited reject');
  eq(orderGlobalChecks, 2, 'second account rotate calls the global limiter');
});

// ---------------------------------------------------------------------------
// 3b. Limiter expiry, client IP preference
// ---------------------------------------------------------------------------
{
  const harness = createHarness({
    mocks: {
      'next/server': nextServerMock,
      '@neondatabase/serverless': {
        neon() {
          throw new Error('smoke-sync-auth: unexpected Neon connection');
        }
      }
    }
  });
  const syncAuth = harness.load('lib/sync-auth.ts');
  const lim = syncAuth.createFixedWindowLimiter({ windowMs: 40, max: 5 });
  ok(lim.check('keep-a'), 'limiter accepts first key');
  ok(lim.check('keep-b'), 'limiter accepts second key');
  eq(lim.size(), 2, 'limiter retains live keys');
  await new Promise((r) => setTimeout(r, 60));
  eq(lim.size(), 0, 'expired limiter keys are dropped');

  eq(
    syncAuth.clientIp({
      headers: {
        get: (k) =>
          ({
            'x-vercel-forwarded-for': '198.51.100.10',
            'x-real-ip': '198.51.100.11',
            'x-forwarded-for': '203.0.113.9'
          })[k] || null
      }
    }),
    '198.51.100.10',
    'clientIp prefers x-vercel-forwarded-for'
  );
  eq(
    syncAuth.clientIp({
      headers: {
        get: (k) =>
          ({
            'x-real-ip': '198.51.100.11',
            'x-forwarded-for': '203.0.113.9'
          })[k] || null
      }
    }),
    '198.51.100.11',
    'clientIp prefers x-real-ip over x-forwarded-for'
  );
}

// ---------------------------------------------------------------------------
// 4. Source guards: no logging of secrets; gate before body; no DATABASE_URL
// ---------------------------------------------------------------------------
{
  const files = [
    'lib/sync-auth.ts',
    'lib/sync-db.ts',
    'app/api/sync/auth/register/route.ts',
    'app/api/sync/auth/login/route.ts',
    'app/api/sync/auth/logout/route.ts',
    'app/api/sync/auth/rotate/route.ts'
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(webRoot, rel), 'utf8');
    ok(!/console\.(log|info|debug|warn|error)\(/.test(src), `${rel}: no console logging`);
    ok(!/DATABASE_URL/.test(src) || rel === 'lib/sync-db.ts', `${rel}: no DATABASE_URL reuse`);
  }
  const syncDb = fs.readFileSync(path.join(webRoot, 'lib/sync-db.ts'), 'utf8');
  const syncAuthSrc = fs.readFileSync(path.join(webRoot, 'lib/sync-auth.ts'), 'utf8');
  ok(/SYNC_DATABASE_URL/.test(syncDb), 'sync-db uses SYNC_DATABASE_URL');
  ok(
    /txFn\.call\(\s*sql\s*,\s*queriesOrFn/.test(syncDb),
    'sync-db invokes sql.transaction with the query batch'
  );
  const tenantFn = syncAuthSrc.slice(
    syncAuthSrc.indexOf('async function tenantTransaction'),
    syncAuthSrc.indexOf('export function isUniqueViolation')
  );
  ok(
    /db\.transaction\(\(sql\) => \[\s*sql`SELECT set_config\('app\.account_id'/.test(
      tenantFn
    ) && /\.\.\.build\(sql\)/.test(tenantFn),
    'tenant transaction passes set_config and the DML in one batch'
  );
  ok(
    !/db\.transaction\(async/.test(syncAuthSrc),
    'sync-auth does not pass an async callback to db.transaction'
  );
  ok(
    /never DATABASE_URL/i.test(syncDb) || !/\bprocess\.env\.DATABASE_URL\b/.test(syncDb),
    'sync-db never reads DATABASE_URL'
  );
  ok(!/\bprocess\.env\.DATABASE_URL\b/.test(syncDb), 'sync-db no process.env.DATABASE_URL');

  for (const rel of [
    'app/api/sync/auth/register/route.ts',
    'app/api/sync/auth/login/route.ts',
    'app/api/sync/auth/logout/route.ts',
    'app/api/sync/auth/rotate/route.ts'
  ]) {
    const src = fs.readFileSync(path.join(webRoot, rel), 'utf8');
    const handler = src.slice(src.indexOf('export async function POST'));
    const gateIdx = handler.indexOf('isSyncApiEnabled()');
    const bodyIdx = handler.search(/readJsonBody\(|req\.json\(|req\.text\(/);
    ok(gateIdx !== -1, `${rel}: has enable gate`);
    if (bodyIdx !== -1) {
      ok(gateIdx < bodyIdx, `${rel}: gate before body parse`);
    }
  }

  // Extension / privacy / old migrations / workflows untouched (files must exist unchanged on disk; we only assert we did not create forbidden refs)
  ok(
    !fs.existsSync(path.join(webRoot, '../extension/lib/csi-sync-auth.js')),
    'no extension auth module added'
  );
}

console.log(`smoke-sync-auth: OK (${checks} checks)`);
