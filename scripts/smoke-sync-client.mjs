#!/usr/bin/env node
/**
 * Headless checks for extension/lib/csi-sync-client.js (gated sync client).
 * Mock fetch + mock chrome.storage. Zero live network.
 *
 * Run: node scripts/smoke-sync-client.mjs
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';
import { webcrypto } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const ext = path.join(root, 'extension');
const cryptoPath = path.join(ext, 'lib/csi-sync-crypto.js');
const vaultPath = path.join(ext, 'lib/csi-sync-vault.js');
const statePath = path.join(ext, 'lib/csi-sync-client-state.js');
const mergePath = path.join(ext, 'lib/csi-sync-client-merge.js');
const clientPath = path.join(ext, 'lib/csi-sync-client.js');

const RUNTIME_ID = 'csi-extension-id';
const PASSPHRASE = 'correct horse battery staple!!';

let checks = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
  checks += 1;
}

async function assertRejects(fn, msg) {
  let threw = false;
  try {
    await fn();
  } catch (e) {
    threw = true;
  }
  assert(threw, msg || 'expected throw');
}

function assertAscii(filePath) {
  const buf = fs.readFileSync(filePath);
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 128) {
      throw new Error(path.basename(filePath) + ' must be ASCII at ' + i);
    }
  }
  checks += 1;
}

function makeStorageArea() {
  const store = Object.create(null);
  return {
    _store: store,
    get(keys, cb) {
      const out = {};
      const list = Array.isArray(keys) ? keys : keys == null ? Object.keys(store) : [keys];
      for (const k of list) {
        if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = structuredClone(store[k]);
      }
      cb(out);
    },
    set(obj, cb) {
      for (const k of Object.keys(obj)) store[k] = obj[k];
      cb();
    },
    remove(keys, cb) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete store[k];
      cb();
    }
  };
}

function makeChromeMock() {
  return {
    runtime: {
      id: RUNTIME_ID,
      lastError: null,
      sendMessage: function () {}
    },
    storage: {
      local: makeStorageArea(),
      session: makeStorageArea(),
      sync: makeStorageArea()
    }
  };
}

function b64url(u8) {
  return Buffer.from(u8).toString('base64url');
}

async function unlockVault(vault) {
  const prepared = await vault.prepareSetup();
  const setup = await vault.completeSetup({
    passphrase: PASSPHRASE,
    recoveryKeySavedConfirmed: true,
    recoveryConfirm: prepared.recoveryDisplay
  });
  assert(setup.unlocked, 'vault unlocked');
  setup.recoveryDisplay = prepared.recoveryDisplay;
  return setup;
}

function loadClient(chrome, fetchFn) {
  const sandbox = {
    console,
    chrome,
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    Buffer,
    Uint8Array,
    Array,
    Object,
    Promise,
    Error,
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Map,
    Set,
    indexedDB: globalThis.indexedDB,
    structuredClone,
    queueMicrotask,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    fetch: fetchFn,
    globalThis: null
  };
  sandbox.globalThis = sandbox;
  sandbox.CSI = {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(cryptoPath, 'utf8'), sandbox, { filename: 'csi-sync-crypto.js' });
  vm.runInContext(fs.readFileSync(vaultPath, 'utf8'), sandbox, { filename: 'csi-sync-vault.js' });
  vm.runInContext(fs.readFileSync(statePath, 'utf8'), sandbox, { filename: 'csi-sync-client-state.js' });
  vm.runInContext(fs.readFileSync(mergePath, 'utf8'), sandbox, { filename: 'csi-sync-client-merge.js' });
  vm.runInContext(fs.readFileSync(clientPath, 'utf8'), sandbox, { filename: 'csi-sync-client.js' });
  return {
    client: sandbox.CSI.syncClient,
    vault: sandbox.CSI.syncVault,
    crypto: sandbox.CSI.syncCrypto,
    state: sandbox.CSI.syncClientState,
    chrome
  };
}

function makeMockApi() {
  const state = {
    subjects: new Map(),
    sessions: new Map(),
    deletedSubjects: new Map(),
    keyWraps: new Map(),
    dekWraps: new Map(),
    records: new Map(),
    tombstones: new Map(),
    calls: []
  };

  function json(status, body) {
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return JSON.stringify(body);
      }
    };
  }

  async function fetchFn(url, init) {
    state.calls.push({ url, method: init.method, body: init.body, headers: init.headers });
    const u = new URL(url);
    const path = u.pathname;
    const method = init.method || 'GET';
    const auth = (init.headers && init.headers.Authorization) || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    let body = null;
    if (init.body) body = JSON.parse(init.body);

    if (path === '/api/sync/auth/register' && method === 'POST') {
      if (state.subjects.has(body.auth_subject)) return json(409, { error: 'conflict' });
      const accountId = webcrypto.randomUUID();
      state.subjects.set(body.auth_subject, {
        accountId,
        proof: body.auth_proof
      });
      return json(201, { account_id: accountId, auth_subject: body.auth_subject });
    }
    if (path === '/api/sync/auth/login' && method === 'POST') {
      const row = state.subjects.get(body.auth_subject);
      if (!row || row.proof !== body.auth_proof) return json(401, { error: 'unauthorized' });
      const tok = b64url(webcrypto.getRandomValues(new Uint8Array(32)));
      state.sessions.set(tok, { accountId: row.accountId });
      return json(200, {
        token: tok,
        token_type: 'Bearer',
        account_id: row.accountId,
        session_id: webcrypto.randomUUID(),
        expires_at: new Date(Date.now() + 86400000).toISOString()
      });
    }
    if (path === '/api/sync/auth/logout' && method === 'POST') {
      if (token) state.sessions.delete(token);
      return json(200, { ok: true });
    }
    if (path === '/api/sync/auth/rotate' && method === 'POST') {
      const sess = state.sessions.get(token);
      if (!sess) return json(401, { error: 'unauthorized' });
      const row = state.subjects.get(body.auth_subject);
      if (!row || row.proof !== body.auth_proof) return json(401, { error: 'unauthorized' });
      if (body.new_auth_subject && body.new_auth_subject !== body.auth_subject) {
        if (state.subjects.has(body.new_auth_subject)) return json(409, { error: 'conflict' });
      }
      row.proof = body.new_auth_proof;
      if (body.new_auth_subject && body.new_auth_subject !== body.auth_subject) {
        state.subjects.delete(body.auth_subject);
        state.subjects.set(body.new_auth_subject, row);
      }
      return json(200, { ok: true });
    }

    // Sessionless account wipe confirmation is handled below without a bearer.
    if (path === '/api/sync/account' && method === 'DELETE') {
      const session = token ? state.sessions.get(token) : null;
      function wipeAccount(id, subject, proof) {
        state.keyWraps.delete(id);
        state.dekWraps.delete(id);
        state.records.delete(id);
        state.tombstones.delete(id);
        state.subjects.delete(subject);
        state.deletedSubjects.set(subject, { accountId: id, proof: proof });
        if (token) state.sessions.delete(token);
        return json(200, { ok: true });
      }
      if (!session) {
        const uuidRe =
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (!body || !uuidRe.test(String(body.account_id || ''))) {
          return json(400, { error: 'bad_request' });
        }
        const deleted = state.deletedSubjects.get(body.auth_subject);
        if (
          deleted &&
          deleted.accountId === body.account_id &&
          deleted.proof === body.auth_proof
        ) {
          return json(200, { ok: true });
        }
        const live = state.subjects.get(body.auth_subject);
        if (
          live &&
          live.accountId === body.account_id &&
          live.proof === body.auth_proof
        ) {
          return json(401, { error: 'unauthorized' });
        }
        return json(401, { error: 'unauthorized' });
      }
      const row = state.subjects.get(body.auth_subject);
      if (
        !row ||
        row.accountId !== session.accountId ||
        row.proof !== body.auth_proof
      ) {
        return json(401, { error: 'unauthorized' });
      }
      return wipeAccount(session.accountId, body.auth_subject, body.auth_proof);
    }

    const sess = token ? state.sessions.get(token) : null;
    if (!sess && path.startsWith('/api/sync/')) {
      return json(401, { error: 'unauthorized' });
    }
    const accountId = sess && sess.accountId;

    if (path === '/api/sync/key-wraps' && method === 'PUT') {
      if (!state.keyWraps.has(accountId)) state.keyWraps.set(accountId, new Map());
      const m = state.keyWraps.get(accountId);
      const existing = m.get(body.wrap_id);
      if (existing && existing.key_version > body.key_version) {
        return json(409, { error: 'conflict' });
      }
      m.set(body.wrap_id, body);
      return json(200, { wrap: Object.assign({ account_id: accountId }, body) });
    }
    if (path === '/api/sync/key-wraps' && method === 'GET') {
      const items = [...(state.keyWraps.get(accountId)?.values() || [])].map((row) =>
        Object.assign({ account_id: accountId }, row)
      );
      return json(200, { wraps: items, next_cursor: null });
    }
    if (path === '/api/sync/key-wraps' && method === 'DELETE') {
      const m = state.keyWraps.get(accountId);
      if (m) m.delete(body.wrap_id);
      return json(200, { ok: true });
    }
    if (path === '/api/sync/dek-wraps' && method === 'PUT') {
      if (!state.dekWraps.has(accountId)) state.dekWraps.set(accountId, new Map());
      const key = `${body.dek_slot}:${body.umk_key_version}:${body.dek_key_version}`;
      state.dekWraps.get(accountId).set(key, body);
      return json(200, { wrap: Object.assign({ account_id: accountId }, body) });
    }
    if (path === '/api/sync/dek-wraps' && method === 'GET') {
      const items = [...(state.dekWraps.get(accountId)?.values() || [])].map((row) =>
        Object.assign({ account_id: accountId }, row)
      );
      return json(200, { wraps: items, next_cursor: null });
    }
    if (path === '/api/sync/dek-wraps' && method === 'DELETE') {
      const key = `${body.dek_slot}:${body.umk_key_version}:${body.dek_key_version}`;
      const m = state.dekWraps.get(accountId);
      if (m) m.delete(key);
      return json(200, { ok: true });
    }
    if (path === '/api/sync/records' && method === 'DELETE') {
      const m = state.records.get(accountId);
      const existing = m && m.get(body.record_id);
      if (!existing) return json(404, { error: 'not_found' });
      if (
        body.expected_record_version != null &&
        existing.record_version !== body.expected_record_version
      ) {
        return json(409, { error: 'conflict' });
      }
      m.delete(body.record_id);
      if (!state.tombstones.has(accountId)) state.tombstones.set(accountId, new Map());
      state.tombstones.get(accountId).set(body.record_id, {
        record_id: body.record_id,
        record_version: existing.record_version
      });
      return json(200, { ok: true });
    }
    if (path === '/api/sync/records' && method === 'PUT') {
      const wraps = state.dekWraps.get(accountId);
      if (wraps) {
        for (const wrap of wraps.values()) {
          if (wrap.dek_slot === body.dek_slot && wrap.dek_key_version > body.key_version) {
            return json(409, { error: 'conflict' });
          }
        }
      }
      if (!state.records.has(accountId)) state.records.set(accountId, new Map());
      if (!state.tombstones.has(accountId)) state.tombstones.set(accountId, new Map());
      const m = state.records.get(accountId);
      const tombs = state.tombstones.get(accountId);
      const existing = m.get(body.record_id);
      const tomb = tombs.get(body.record_id);
      if (body.restore_deleted === true) {
        if (!tomb || tomb.record_version !== body.expected_record_version) {
          return json(409, { error: 'conflict' });
        }
        if (existing && existing.record_version === body.record_version) {
          // Idempotent retry of the winning upload.
          if (existing.nonce === body.nonce) {
            return json(200, { record: existing });
          }
          // Another device already restored a different payload at this version.
          return json(409, { error: 'conflict' });
        }
        if (existing) return json(409, { error: 'conflict' });
        const row = Object.assign({ account_id: accountId }, body);
        delete row.restore_deleted;
        m.set(body.record_id, row);
        tombs.delete(body.record_id);
        return json(200, { record: row });
      }
      if (tomb) return json(409, { error: 'conflict' });
      if (body.expected_record_version === 0) {
        if (existing) return json(409, { error: 'conflict' });
      } else if (
        !existing ||
        existing.record_version !== body.expected_record_version
      ) {
        return json(409, { error: 'conflict' });
      }
      const row = Object.assign({ account_id: accountId }, body);
      m.set(body.record_id, row);
      return json(200, { record: row });
    }
    // wraps PUT bodies already carry base64url strings from the client.
    if (path === '/api/sync/records' && method === 'GET') {
      const limit = Math.min(Number(u.searchParams.get('limit') || 50), 100);
      const cursor = u.searchParams.get('cursor');
      const tombstoneCursor = u.searchParams.get('tombstone_cursor');
      const pageRecords = !tombstoneCursor || Boolean(cursor);
      const pageTombstones = !cursor || Boolean(tombstoneCursor);
      let recordPage = [];
      let next = null;
      if (pageRecords) {
        let items = [...(state.records.get(accountId)?.values() || [])].sort((a, b) =>
          a.record_id < b.record_id ? -1 : 1
        );
        if (cursor) items = items.filter((r) => r.record_id > cursor);
        recordPage = items.slice(0, limit);
        next = items.length > limit ? recordPage[recordPage.length - 1].record_id : null;
      }
      let tombPage = [];
      let tombNext = null;
      if (pageTombstones) {
        let items = [...(state.tombstones.get(accountId)?.values() || [])].sort((a, b) =>
          a.record_id < b.record_id ? -1 : 1
        );
        if (tombstoneCursor) items = items.filter((r) => r.record_id > tombstoneCursor);
        tombPage = items.slice(0, limit);
        tombNext = items.length > limit ? tombPage[tombPage.length - 1].record_id : null;
      }
      return json(200, {
        records: recordPage,
        next_cursor: next,
        tombstones: tombPage,
        tombstone_next_cursor: tombNext
      });
    }
    return json(404, { error: 'not_found' });
  }

  return { fetchFn, state };
}

async function main() {
  assertAscii(clientPath);
  assertAscii(statePath);
  assertAscii(mergePath);
  assertAscii(path.join(root, 'scripts/smoke-sync-client.mjs'));

  const src = fs.readFileSync(clientPath, 'utf8');
  assert(!/\beval\b/.test(src), 'client must not eval');
  assert(!src.includes('Math.random'), 'client must not Math.random');

  const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  assert(manifest.version === '1.3.34', 'manifest version unchanged');
  const manifestSrc = fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8');
  assert(!manifestSrc.includes('csi-sync-client'), 'manifest does not list client');

  // -----------------------------------------------------------------------
  // Disabled by default: zero network
  // -----------------------------------------------------------------------
  {
    let fetchCalls = 0;
    const { client, chrome } = loadClient(makeChromeMock(), async () => {
      fetchCalls += 1;
      throw new Error('network should not run');
    });
    assert(client.isEnabled() === false, 'client disabled by default');
    const st = await client.status();
    assert(st.enabled === false, 'status.enabled false');
    await assertRejects(() => client.login({ recoveryKey: 'x' }), 'login rejected when disabled');
    assert(fetchCalls === 0, 'zero network when disabled');
    assert(
      client.mountPopupUi({
        body: { appendChild() { throw new Error('no'); } },
        getElementById() { return null; },
        createElement() { throw new Error('no'); },
        querySelector() { return null; }
      }) === false,
      'mountPopupUi no-op when disabled'
    );
    assert(!Object.keys(chrome.storage.local._store).length, 'no local writes when disabled');
  }

  // -----------------------------------------------------------------------
  // Opt-in register / login / logout + bearer only in session
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const unlocked = await unlockVault(vault);

    const recovery = await sc.generateRecoveryKey();
    const enabled = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: unlocked.recoveryDisplay,
      passphrase: PASSPHRASE,
      authSubject: '0123456789abcdef0123456789abcdef'
    });
    assert(enabled.accountId, 'register returns accountId');
    assert(enabled.authSubject === '0123456789abcdef0123456789abcdef', 'auth subject echoed');

    const bearer = await client._testOnly.loadBearer();
    assert(bearer && bearer.token, 'bearer stored in session');
    assert(
      chrome.storage.session._store[client.BEARER_SESSION_KEY] != null,
      'bearer in chrome.storage.session'
    );
    assert(
      chrome.storage.local._store[client.BEARER_SESSION_KEY] == null,
      'bearer never in chrome.storage.local'
    );
    assert(
      chrome.storage.sync._store[client.BEARER_SESSION_KEY] == null,
      'bearer never in chrome.storage.sync'
    );
    const localDump = JSON.stringify(chrome.storage.local._store);
    assert(localDump.indexOf(bearer.token) === -1, 'local store has no bearer token string');

    await client.logout();
    assert((await client._testOnly.loadBearer()) == null, 'logout clears bearer');

    const loggedIn = await client.login({
      authSubject: '0123456789abcdef0123456789abcdef',
      recoveryKey: recovery.display,
      vaultRecoveryKey: unlocked.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    assert(loggedIn.accountId === enabled.accountId, 'login same account');

    await vault.lock();
    const afterLock = await client.status();
    assert(afterLock.loggedIn === false, 'lock clears logged-in status');
    assert((await client._testOnly.loadBearer()) == null, 'lock clears bearer');
    await assertRejects(async () => {
      await client.uploadKeyWraps([]);
    }, 'locked vault rejects sync upload');
  }

  // -----------------------------------------------------------------------
  // Idle lock drops the session bearer without an explicit lock message
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    let now = 1_000_000;
    vault._testOnly.setNow(function () {
      return now;
    });
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay,
      idleTimeoutMs: 1000
    });
    const rec = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: rec.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE,
      authSubject: 'cccccccccccccccccccccccccccccccc'
    });
    assert((await client._testOnly.loadBearer()) != null, 'bearer present before idle');
    now += 1001;
    const idleStatus = await client.status();
    assert(idleStatus.loggedIn === false, 'idle lock reports logged out');
    assert((await client._testOnly.loadBearer()) == null, 'idle lock clears bearer');
  }

  // -----------------------------------------------------------------------
  // Encrypt/upload wraps + records, paginated download/decrypt, conflict merge
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);

    const recovery = await sc.generateRecoveryKey();
    const prepared = await vault.prepareSetup();
    const setup = await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    assert(setup.unlocked, 'vault unlocked for sync');

    // Use vault recovery for auth_proof? Register uses a separate recovery for
    // this smoke so deriveAuthProof is exercised explicitly.
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE,
      authSubject: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    });

    const meta = vault._testOnly.getMeta();
    assert(meta.account_id === reg.accountId, 'vault wraps rebound to server account');
    const slotMap = meta.slot_to_record_type;
    await client.uploadKeyWraps(meta.umk_wraps);
    await client.uploadDekWraps(meta.dek_wraps);
    assert(api.state.keyWraps.get(reg.accountId).size >= 1, 'key wraps uploaded');
    assert(api.state.dekWraps.get(reg.accountId).size >= 1, 'dek wraps uploaded');

    const downloaded = await client.downloadKeyWraps();
    assert(downloaded[0].nonce instanceof Uint8Array, 'downloaded wrap nonce decoded');
    const recWrap = downloaded.find((w) => w.wrap_kind === 'recovery');
    const opened = await sc.unwrapUmkWithRecovery(recWrap, prepared.recoveryDisplay);
    assert(opened, 'downloaded recovery wrap unwraps under server account');

    const ring = vault._testOnly.getRing();
    const dek = ring.getDek(0);
    const accountId = reg.accountId;
    const recordId = webcrypto.randomUUID();
    const up = await client.uploadRecordWithConflictMerge({
      dek,
      accountId,
      recordId,
      dekSlot: 0,
      keyVersion: 1,
      expectedRecordVersion: 0,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['relax'] },
      slotToRecordType: slotMap
    });
    assert(up.ok && up.recordVersion === 1, 'record uploaded at v1');

    // Force a conflict: plant a newer remote ciphertext at version 2.
    const existing = api.state.records.get(reg.accountId).get(recordId);
    const remoteEnc = await sc.encryptRecord({
      dek,
      accountId,
      recordId,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 2,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['remote'] }
    });
    existing.record_version = 2;
    existing.expected_record_version = 1;
    existing.nonce = b64url(remoteEnc.nonce);
    existing.ciphertext = b64url(remoteEnc.ciphertext);

    await assertRejects(async () => {
      await client.uploadRecordWithConflictMerge({
        dek,
        accountId,
        recordId,
        dekSlot: 0,
        keyVersion: 1,
        expectedRecordVersion: 1,
        recordType: 'taste_profile',
        schemaVersion: 2,
        payload: { goals: ['local'] },
        slotToRecordType: slotMap
      });
    }, 'concurrent edits to the same field surface a conflict');

    const fieldId = webcrypto.randomUUID();
    await client.uploadRecordWithConflictMerge({
      dek,
      accountId,
      recordId: fieldId,
      dekSlot: 0,
      keyVersion: 1,
      expectedRecordVersion: 0,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['relax'], note: 'base', weight: 0.35 },
      slotToRecordType: slotMap
    });
    const fieldRow = api.state.records.get(reg.accountId).get(fieldId);
    const remoteField = await sc.encryptRecord({
      dek,
      accountId,
      recordId: fieldId,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 2,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['relax'], note: 'remote', weight: 0.35 }
    });
    fieldRow.record_version = 2;
    fieldRow.expected_record_version = 1;
    fieldRow.nonce = b64url(remoteField.nonce);
    fieldRow.ciphertext = b64url(remoteField.ciphertext);
    const fieldMerge = await client.uploadRecordWithConflictMerge({
      dek,
      accountId,
      recordId: fieldId,
      dekSlot: 0,
      keyVersion: 1,
      expectedRecordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['local'], note: 'base', weight: 0.35 },
      slotToRecordType: slotMap
    });
    assert(fieldMerge.ok && fieldMerge.merged === true, 'three-way merge keeps both field edits');
    const mergedRow = api.state.records.get(reg.accountId).get(fieldId);
    const mergedPlain = await sc.decryptRecord(
      {
        account_id: accountId,
        record_id: fieldId,
        dek_slot: 0,
        key_version: mergedRow.key_version,
        record_version: mergedRow.record_version,
        format_version: mergedRow.format_version,
        nonce: Buffer.from(mergedRow.nonce, 'base64url'),
        ciphertext: Buffer.from(mergedRow.ciphertext, 'base64url')
      },
      dek,
      { slotToRecordType: slotMap }
    );
    assert(
      mergedPlain.payload.goals &&
        mergedPlain.payload.goals[0] === 'local' &&
        mergedPlain.payload.note === 'remote' &&
        mergedPlain.payload.weight === 0.35,
      'conflict merge keeps the local edit and the remote field'
    );

    const goneId = webcrypto.randomUUID();
    await client.uploadRecordWithConflictMerge({
      dek,
      accountId,
      recordId: goneId,
      dekSlot: 0,
      keyVersion: 1,
      expectedRecordVersion: 0,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { gone: true },
      slotToRecordType: slotMap
    });
    api.state.records.get(reg.accountId).delete(goneId);
    await assertRejects(async () => {
      await client.uploadRecordWithConflictMerge({
        dek,
        accountId,
        recordId: goneId,
        dekSlot: 0,
        keyVersion: 1,
        expectedRecordVersion: 1,
        recordType: 'taste_profile',
        schemaVersion: 2,
        payload: { gone: false },
        slotToRecordType: slotMap
      });
    }, 'deleted remote record is not recreated');

    for (let i = 0; i < 3; i++) {
      await client.uploadRecordWithConflictMerge({
        dek,
        accountId,
        recordId: webcrypto.randomUUID(),
        dekSlot: 0,
        keyVersion: 1,
        expectedRecordVersion: 0,
        recordType: 'taste_profile',
        schemaVersion: 2,
        payload: { i },
        slotToRecordType: slotMap
      });
    }

    const deks = {};
    for (let s = 0; s <= 4; s++) {
      try {
        deks[s] = ring.getDek(s);
      } catch (e) {
        /* slot may be absent */
      }
    }
    const decrypted = await client.downloadAndDecryptRecords({
      deks,
      slotToRecordType: slotMap
    });
    assert(decrypted.length >= 4, 'paginated download decrypts records');
    assert(
      decrypted.some((r) => r.record_type === 'taste_profile'),
      'record_type recovered from envelope'
    );
  }

  // -----------------------------------------------------------------------
  // Client-side export + delete synced data
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const unlockedExport = await unlockVault(vault);
    const rec = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: rec.display,
      vaultRecoveryKey: unlockedExport.recoveryDisplay,
      passphrase: PASSPHRASE,
      authSubject: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    });

    const beforeCalls = api.state.calls.length;
    const bundle = await client.exportPlaintextBundle({
      accountId: '11111111-1111-4111-8111-111111111111',
      records: [
        {
          record_id: webcrypto.randomUUID(),
          record_type: 'taste_profile',
          schema_version: 2,
          payload: { ok: true }
        }
      ]
    });
    assert(bundle.format === 'cannabissage-sync-export', 'export format');
    assert(bundle.records.length === 1, 'export has records');
    assert(api.state.calls.length === beforeCalls, 'export never hits network');

    const del = await client.deleteSyncedData({ recoveryKey: rec.display });
    assert(del.ok, 'delete synced data ok');
    assert(
      /not claim/i.test(del.note) || /are not claimed/i.test(del.note),
      'delete note avoids PITR erase claim'
    );
    assert((await client._testOnly.loadBearer()) == null, 'delete clears bearer');
    assert((await client._testOnly.loadMeta()) == null, 'delete clears meta');
  }

  // -----------------------------------------------------------------------
  // Popup hygiene: password inputs + autocomplete off
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const { client, vault } = loadClient(chrome, async () => {
      throw new Error('no network');
    });
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);

    const created = [];
    const fakeDoc = {
      body: {
        appendChild(node) {
          created.push(node);
        }
      },
      getElementById() {
        return null;
      },
      createElement(tag) {
        const el = {
          tagName: String(tag).toUpperCase(),
          children: [],
          style: {},
          value: '',
          textContent: '',
          className: '',
          id: '',
          type: '',
          attrs: {},
          setAttribute(k, v) {
            this.attrs[k] = v;
            if (k === 'autocomplete') this.autocomplete = v;
          },
          appendChild(child) {
            this.children.push(child);
          },
          addEventListener() {},
          querySelectorAll(sel) {
            const out = [];
            const walk = (n) => {
              if (!n) return;
              if (
                sel.includes('password') &&
                (n.type === 'password' || n.attrs['data-csi-sensitive'] === '1')
              ) {
                out.push(n);
              }
              (n.children || []).forEach(walk);
            };
            walk(this);
            return out;
          }
        };
        created.push(el);
        return el;
      },
      querySelector() {
        return null;
      }
    };
    assert(vault.mountPopupUi(fakeDoc) === true, 'vault UI mounts when enabled');
    assert(client.mountPopupUi(fakeDoc) === true, 'client UI mounts when enabled');
    const passwords = created.filter((el) => el.type === 'password');
    assert(passwords.length >= 2, 'password inputs present');
    assert(
      passwords.every((el) => el.attrs.autocomplete === 'off'),
      'password inputs autocomplete=off'
    );
  }


  // -----------------------------------------------------------------------
  // Runtime messages resolve vault keys; expiry and lock races drop bearer
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    assert(reg.authSubject.length === 32, 'derived auth subject length');
    const again = await sc.deriveAuthSubject(await sc.decodeRecoveryKey(recovery.display));
    assert(again === reg.authSubject, 'auth subject recoverable from recovery key');

    const meta = vault._testOnly.getMeta();
    await client.uploadKeyWraps(meta.umk_wraps);
    await client.uploadDekWraps(meta.dek_wraps);
    const recordId = webcrypto.randomUUID();
    const sender = { id: RUNTIME_ID };
    const uploaded = await client.handleRuntimeMessage(
      {
        type: 'CSI_SYNC_CLIENT',
        op: 'uploadRecord',
        payload: {
          recordId,
          dekSlot: 0,
          recordType: 'taste_profile',
          schemaVersion: 2,
          payload: { goals: ['runtime'] }
        }
      },
      sender
    );
    assert(uploaded && uploaded.ok, 'runtime upload resolves vault DEK');

    const downloaded = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'downloadAndDecryptRecords', payload: {} },
      sender
    );
    assert(downloaded && downloaded.ok && downloaded.records.length >= 1, 'runtime decrypt uses vault DEKs');

    const bearer = await client._testOnly.loadBearer();
    bearer.expires_at = new Date(Date.now() - 1000).toISOString();
    chrome.storage.session._store[client.BEARER_SESSION_KEY] = bearer;
    const expired = await client.status();
    assert(expired.loggedIn === false, 'expired bearer reports logged out');
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    let release;
    let holdLogin = false;
    let entered;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const loginHeld = new Promise((resolve) => {
      entered = resolve;
    });
    const { client, vault, crypto: sc } = loadClient(chrome, async (url, init) => {
      if (holdLogin && String(url).includes('/api/sync/auth/login')) {
        entered();
        await gate;
      }
      return api.fetchFn(url, init);
    });
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const unlockedRace = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: unlockedRace.recoveryDisplay,
      passphrase: PASSPHRASE,
      authSubject: 'dddddddddddddddddddddddddddddddd'
    });
    await client.logout();
    holdLogin = true;
    const pending = client.login({
      authSubject: 'dddddddddddddddddddddddddddddddd',
      recoveryKey: recovery.display,
      vaultRecoveryKey: unlockedRace.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await loginHeld;
    await vault.lock();
    release();
    await assertRejects(() => pending, 'login finishing after lock is rejected');
    assert((await client._testOnly.loadBearer()) == null, 'lock race stores no bearer');
  }

  // -----------------------------------------------------------------------
  // Fresh device can log in and restore wraps with recovery + passphrase
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chromeA = makeChromeMock();
    const a = loadClient(chromeA, api.fetchFn);
    a.client._testOnly.setEnabled(true);
    a.vault._testOnly.setEnabled(true);
    const unlocked = await unlockVault(a.vault);
    const recovery = await a.crypto.generateRecoveryKey();
    const reg = await a.client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: unlocked.recoveryDisplay,
      passphrase: PASSPHRASE,
      authSubject: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    });
    const meta = a.vault._testOnly.getMeta();
    await a.client.uploadKeyWraps(meta.umk_wraps);
    await a.client.uploadDekWraps(meta.dek_wraps);

    const chromeB = makeChromeMock();
    const b = loadClient(chromeB, api.fetchFn);
    b.client._testOnly.setEnabled(true);
    b.vault._testOnly.setEnabled(true);
    const restored = await b.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: unlocked.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    assert(restored.accountId === reg.accountId, 'fresh device login restores account');
    const st = await b.vault.status();
    assert(st.configured && st.unlocked, 'fresh device vault restored and unlocked');
  }

  // -----------------------------------------------------------------------
  // Field add/remove merges, rotation passphrase check, rollback, lost rotate
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE,
      authSubject: 'ffffffffffffffffffffffffffffffff'
    });
    const meta = vault._testOnly.getMeta();
    await client.uploadKeyWraps(meta.umk_wraps);
    await client.uploadDekWraps(meta.dek_wraps);
    const slotMap = meta.slot_to_record_type;
    const dek = vault._testOnly.getRing().getDek(0);
    const accountId = reg.accountId;

    const addId = webcrypto.randomUUID();
    await client.uploadRecordWithConflictMerge({
      dek,
      accountId,
      recordId: addId,
      dekSlot: 0,
      keyVersion: 1,
      expectedRecordVersion: 0,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['relax'], note: 'base' },
      slotToRecordType: slotMap
    });
    const addRow = api.state.records.get(accountId).get(addId);
    const remoteAdd = await sc.encryptRecord({
      dek,
      accountId,
      recordId: addId,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 2,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['relax'], note: 'remote' }
    });
    addRow.record_version = 2;
    addRow.nonce = b64url(remoteAdd.nonce);
    addRow.ciphertext = b64url(remoteAdd.ciphertext);
    const addMerge = await client.uploadRecordWithConflictMerge({
      dek,
      accountId,
      recordId: addId,
      dekSlot: 0,
      keyVersion: 1,
      expectedRecordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['relax'], note: 'base', extra: 'local' },
      slotToRecordType: slotMap
    });
    assert(addMerge.ok && addMerge.payload.extra === 'local' && addMerge.payload.note === 'remote', 'added field merges with remote edit');

    const newRecovery = await sc.generateRecoveryKey();
    await assertRejects(async () => {
      await client.rotateAuthProof({
        currentRecoveryKey: recovery.display,
        vaultRecoveryKey: prepared.recoveryDisplay,
        newRecoveryKey: recovery.display,
        passphrase: PASSPHRASE
      });
    }, 'rotation rejects an unchanged recovery key');
    await assertRejects(async () => {
      await client.rotateAuthProof({
        currentRecoveryKey: recovery.display,
        vaultRecoveryKey: prepared.recoveryDisplay,
        newRecoveryKey: newRecovery.display,
        passphrase: 'wrong horse battery staple!!'
      });
    }, 'rotation rejects an unverified passphrase');
    const mistypedAuth = await sc.generateRecoveryKey();
    await assertRejects(async () => {
      await client.rotateAuthProof({
        currentRecoveryKey: mistypedAuth.display,
        vaultRecoveryKey: prepared.recoveryDisplay,
        newRecoveryKey: newRecovery.display,
        passphrase: PASSPHRASE
      });
    }, 'rotation rejects a mistyped current auth key before staging');
    assert(!(await vault.hasPendingRotation()), 'mistyped auth key stages no rotation');
    const still = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(still.unlocked, 'wrong rotation passphrase leaves the vault passphrase unchanged');

    const otherChrome = makeChromeMock();
    const other = loadClient(otherChrome, api.fetchFn);
    other.client._testOnly.setEnabled(true);
    other.vault._testOnly.setEnabled(true);
    const otherPrepared = await other.vault.prepareSetup();
    await other.vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: otherPrepared.recoveryDisplay
    });
    const otherRecovery = await sc.generateRecoveryKey();
    const otherReg = await other.client.enableAndRegister({
      recoveryKey: otherRecovery.display,
      vaultRecoveryKey: otherPrepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    assert(otherReg.accountId !== reg.accountId, 'foreign recovery key belongs to another account');
    const metaBeforeForeign = await client._testOnly.loadMeta();
    await assertRejects(async () => {
      await client.rotateAuthProof({
        currentRecoveryKey: recovery.display,
        vaultRecoveryKey: prepared.recoveryDisplay,
        newRecoveryKey: otherRecovery.display,
        passphrase: PASSPHRASE
      });
    }, 'rotation rejects a recovery key owned by another account');
    assert(!(await vault.hasPendingRotation()), 'foreign recovery key stages no local commit');
    const metaAfterForeign = await client._testOnly.loadMeta();
    assert(
      metaAfterForeign.auth_subject === metaBeforeForeign.auth_subject,
      'foreign recovery key leaves auth subject unchanged'
    );
    assert(
      metaAfterForeign.account_id === reg.accountId,
      'foreign recovery key leaves account id unchanged'
    );

    const recordId = webcrypto.randomUUID();
    await client.uploadRecordWithConflictMerge({
      dek,
      accountId,
      recordId,
      dekSlot: 0,
      keyVersion: 1,
      expectedRecordVersion: 0,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { goals: ['keep'] },
      slotToRecordType: slotMap
    });

    const realFetch = api.fetchFn;
    let failRotate = true;
    client._testOnly.setFetch(async (url, init) => {
      const path = new URL(url).pathname;
      if (failRotate && path === '/api/sync/auth/rotate') {
        return {
          ok: false,
          status: 500,
          async text() {
            return JSON.stringify({ error: 'server' });
          }
        };
      }
      return realFetch(url, init);
    });
    await assertRejects(async () => {
      await client.rotateAuthProof({
        currentRecoveryKey: recovery.display,
        vaultRecoveryKey: prepared.recoveryDisplay,
        newRecoveryKey: newRecovery.display,
        passphrase: PASSPHRASE
      });
    }, 'failed rotation throws');
    failRotate = false;
    const wrapsAfterFail = await client.downloadKeyWraps();
    const localVersion = vault._testOnly.getMeta().umk_key_version;
    assert(
      wrapsAfterFail.every((w) => w.key_version <= localVersion),
      'failed rotation deletes the uncommitted wraps'
    );
    const decryptedAfterFail = await client.downloadAndDecryptRecords();
    assert(
      decryptedAfterFail.some((r) => r.record_id === recordId && r.payload.goals[0] === 'keep'),
      'failed rotation leaves records decryptable'
    );
    const synced = await client.syncLocalWraps();
    assert(synced.ok, 'sync is not blocked after a failed rotation');

    let dropRotate = true;
    client._testOnly.setFetch(async (url, init) => {
      const path = new URL(url).pathname;
      const res = await realFetch(url, init);
      if (dropRotate && path === '/api/sync/auth/rotate' && res.ok) {
        dropRotate = false;
        throw new Error('rotate response lost');
      }
      return res;
    });
    const rotated = await client.rotateAuthProof({
      currentRecoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      newRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(rotated.ok, 'lost rotate response still commits when the server accepted it');
    const after = await client.downloadAndDecryptRecords();
    assert(
      after.some((r) => r.record_id === recordId && r.payload.goals[0] === 'keep'),
      'committed rotation keeps records decryptable'
    );
    await vault.lock();
    const unlockedNew = await vault.unlockWithRecovery(newRecovery.display);
    assert(unlockedNew.unlocked, 'vault still unlocks after committed rotation');

    const chromeFresh = makeChromeMock();
    const fresh = loadClient(chromeFresh, api.fetchFn);
    fresh.client._testOnly.setEnabled(true);
    fresh.vault._testOnly.setEnabled(true);
    const freshLogin = await fresh.client.login({
      recoveryKey: newRecovery.display,
      vaultRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(freshLogin.accountId === reg.accountId, 'replacement recovery key restores the account');

    const staleSubject = await sc.deriveAuthSubject(
      await sc.decodeRecoveryKey(recovery.display)
    );
    const chromeStale = makeChromeMock();
    chromeStale.storage.local._store.csi_sync_client_state = {
      v: 1,
      meta: {
        account_id: reg.accountId,
        auth_subject: staleSubject,
        enabled_at: Date.now()
      },
      byAccount: {},
      deletePending: null,
      deleteAttempt: null,
      forgetPending: null,
      conflict: null,
      rotationCleanup: null
    };
    const stale = loadClient(chromeStale, api.fetchFn);
    stale.client._testOnly.setEnabled(true);
    stale.vault._testOnly.setEnabled(true);
    const staleLogin = await stale.client.login({
      recoveryKey: newRecovery.display,
      vaultRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(staleLogin.accountId === reg.accountId, 'login retries the derived subject after a stale subject');
    chromeStale.storage.local._store.csi_sync_client_state.meta.auth_subject = staleSubject;
    const staleDelete = await stale.client.deleteSyncedData({ recoveryKey: newRecovery.display });
    assert(staleDelete.ok, 'delete retries the derived subject after a stale subject');
  }

  // -----------------------------------------------------------------------
  // Profile metadata merge, deletion propagation, and read-only download bases
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    const synced = await client.syncNow();
    assert(synced.ok, 'initial profile sync uploads');
    const remoteAfterUpload = await client.downloadRecords();
    assert(remoteAfterUpload.length === 1, 'first sync creates one profile record');
    const recordId = remoteAfterUpload[0].record_id;

    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const stateAfterForget = chrome.storage.local._store.csi_sync_client_state || {};
    const basesAfterDelete =
      (stateAfterForget.byAccount &&
        stateAfterForget.byAccount[reg.accountId] &&
        stateAfterForget.byAccount[reg.accountId].bases) ||
      {};
    const baseDump = JSON.stringify(basesAfterDelete || {});
    assert(baseDump.indexOf('calm') === -1, 'deleted profile is cleared from merge bases');
    await client.syncNow();
    const remoteAfterDelete = await client.downloadRecords();
    assert(
      !remoteAfterDelete.some((row) => row.record_id === recordId),
      'sync deletes the remote profile after a local delete'
    );
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'sync does not restore a profile the user deleted'
    );
    const stateAfterDelete = chrome.storage.local._store.csi_sync_client_state || {};
    const localTombs =
      (stateAfterDelete.byAccount &&
        stateAfterDelete.byAccount[reg.accountId] &&
        stateAfterDelete.byAccount[reg.accountId].localTombstones) ||
      {};
    assert(
      !Object.prototype.hasOwnProperty.call(localTombs, recordId),
      'sync clears a local tombstone after the remote delete finishes'
    );
    const restoreCalls = api.state.calls.filter(
      (c) => c.method === 'PUT' && c.url.includes('/api/sync/records') && c.body && c.body.includes('restore_deleted')
    );
    // Recreate below should use restore_deleted once; capture baseline.
    const restoreBeforeRecreate = restoreCalls.length;

    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 2,
      rev: 2
    };
    await client.syncNow();
    const restoreCallsAfter = api.state.calls.filter(
      (c) =>
        c.method === 'PUT' &&
        c.url.includes('/api/sync/records') &&
        c.body &&
        c.body.includes('"restore_deleted":true')
    );
    assert(
      restoreCallsAfter.length > restoreBeforeRecreate,
      'recreate after delete uses restore_deleted with the tombstone version'
    );
    const uploaded = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(uploaded && uploaded.payload.goals[0] === 'calm', 'profile uploads again after delete');

    chrome.storage.local._store.csi_taste_profile = {
      goals: ['local-edit'],
      note: 'base',
      updatedAt: 3,
      rev: 3
    };
    const keys = await vault.getUnlockedSyncKeys();
    const remoteEdit = await sc.encryptRecord({
      dek: keys.deks[0],
      accountId: reg.accountId,
      recordId: uploaded.record_id,
      dekSlot: 0,
      keyVersion: keys.dekKeyVersion,
      recordVersion: uploaded.record_version + 1,
      recordType: 'taste_profile',
      schemaVersion: uploaded.schema_version || 1,
      payload: { goals: ['calm'], note: 'remote-edit', updatedAt: 4, rev: 4 }
    });
    const bearer = await client._testOnly.loadBearer();
    const put = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: remoteEdit.record_id,
        dek_slot: remoteEdit.dek_slot,
        key_version: remoteEdit.key_version,
        format_version: remoteEdit.format_version,
        record_version: remoteEdit.record_version,
        expected_record_version: uploaded.record_version,
        nonce: b64url(remoteEdit.nonce),
        ciphertext: b64url(remoteEdit.ciphertext)
      })
    });
    assert(put.ok, 'remote profile edit stored');
    await client.syncNow();
    const mergedProfile = chrome.storage.local._store.csi_taste_profile;
    assert(mergedProfile.goals[0] === 'local-edit', 'sync keeps the local profile edit');
    assert(mergedProfile.note === 'remote-edit', 'sync keeps the remote profile edit');
    assert(mergedProfile.updatedAt === 4 && mergedProfile.rev === 5, 'sync advances the merged profile revision');

    const beforeDownload = {
      goals: ['local-edit'],
      note: 'remote-edit',
      updatedAt: 4,
      rev: 4
    };
    chrome.storage.local._store.csi_taste_profile = beforeDownload;
    const later = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    const remoteAgain = await sc.encryptRecord({
      dek: keys.deks[0],
      accountId: reg.accountId,
      recordId: later.record_id,
      dekSlot: 0,
      keyVersion: keys.dekKeyVersion,
      recordVersion: later.record_version + 1,
      recordType: 'taste_profile',
      schemaVersion: later.schema_version || 1,
      payload: { goals: ['local-edit'], note: 'remote-again', updatedAt: 6, rev: 6 }
    });
    const putAgain = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: remoteAgain.record_id,
        dek_slot: remoteAgain.dek_slot,
        key_version: remoteAgain.key_version,
        format_version: remoteAgain.format_version,
        record_version: remoteAgain.record_version,
        expected_record_version: later.record_version,
        nonce: b64url(remoteAgain.nonce),
        ciphertext: b64url(remoteAgain.ciphertext)
      })
    });
    assert(putAgain.ok, 'second remote profile edit stored');
    await client.downloadAndDecryptRecords();
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'remote-edit',
      'read-only download leaves the local profile unchanged'
    );
    await client.syncNow();
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'remote-again',
      'read-only download does not turn a stale local profile into an overwrite'
    );

    const versionsBeforePeek = JSON.stringify(
      (((chrome.storage.local._store.csi_sync_client_state || {}).byAccount || {})[reg.accountId] || {})
        .versions || {}
    );
    delete chrome.storage.local._store.csi_taste_profile;
    await client.downloadAndDecryptRecords();
    assert(
      JSON.stringify(
        (((chrome.storage.local._store.csi_sync_client_state || {}).byAccount || {})[reg.accountId] || {})
          .versions || {}
      ) === versionsBeforePeek,
      'read-only download does not record a version for a profile it did not apply'
    );
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'recreated',
      updatedAt: 7,
      rev: 7
    };
    await client.forgetRecordType('taste_profile');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'recreated',
      updatedAt: 8,
      rev: 8
    };
    const recreated = await client.syncNow();
    assert(recreated.ok, 'recreated profile syncs after a local delete');
    const remoteRecreated = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(
      remoteRecreated && remoteRecreated.payload.note === 'recreated',
      'recreated profile replaces the remote copy instead of conflicting'
    );

    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'sync-start',
      updatedAt: 11,
      rev: 11
    };
    const realFetch = api.fetchFn;
    let editedDuringUpload = false;
    client._testOnly.setFetch(async (url, init) => {
      const path = new URL(url).pathname;
      if (
        !editedDuringUpload &&
        path === '/api/sync/records' &&
        init &&
        init.method === 'PUT'
      ) {
        editedDuringUpload = true;
        chrome.storage.local._store.csi_taste_profile = {
          goals: ['fresh'],
          note: 'during-sync',
          updatedAt: 12,
          rev: 12
        };
      }
      return realFetch(url, init);
    });
    const raced = await client.syncNow();
    client._testOnly.setFetch(realFetch);
    assert(raced.ok && editedDuringUpload, 'sync saw a profile edit during upload');
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'during-sync',
      'sync keeps a profile edit saved during upload'
    );

    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'edited-after-sync',
      updatedAt: 9,
      rev: 9
    };
    const remoteBeforeEditDelete = (await client.downloadRecords()).find(
      (row) => row.record_id === remoteRecreated.record_id
    );
    const deletedRemote = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: remoteRecreated.record_id,
        expected_record_version: remoteBeforeEditDelete.record_version
      })
    });
    assert(deletedRemote.ok, 'remote profile deleted under a local edit');
    await assertRejects(async () => {
      await client.syncNow();
    }, 'local edit conflicts with a remote deletion');
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'edited-after-sync',
      'conflict keeps the edited local profile'
    );

    const basesNow =
      (((chrome.storage.local._store.csi_sync_client_state || {}).byAccount || {})[reg.accountId] || {})
        .bases || {};
    const baseProfile = basesNow[remoteRecreated.record_id];
    assert(baseProfile, 'deletion conflict leaves the synced profile base');
    chrome.storage.local._store.csi_taste_profile = structuredClone(baseProfile);
    await client.syncNow();
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'matching the base applies the remote deletion'
    );
    chrome.storage.local._store.csi_taste_profile = {
      schemaVersion: 2,
      goals: ['calm'],
      updatedAt: 20,
      rev: 20,
      boughtBefore: {}
    };
    await client.syncNow();
    // Edit during restore_deleted: delete remotely, then recreate while mutating
    // the local store mid-PUT. Adoption must keep the in-flight edit.
    const remoteAfterRecreate = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(remoteAfterRecreate, 'recreate-after-peer-delete left a live profile');
    const restoreEditBearer = await client._testOnly.loadBearer();
    const deletedForRestoreEdit = await api.fetchFn(
      'https://cannabissage.app/api/sync/records',
      {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer ' + restoreEditBearer.token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          record_id: remoteAfterRecreate.record_id,
          expected_record_version: remoteAfterRecreate.record_version
        })
      }
    );
    assert(deletedForRestoreEdit.ok, 'remote delete for restore-edit race');
    chrome.storage.local._store.csi_taste_profile = structuredClone(
      remoteAfterRecreate.payload
    );
    await client.syncNow();
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'matching base clears local before restore-edit race'
    );
    chrome.storage.local._store.csi_taste_profile = {
      schemaVersion: 2,
      goals: ['calm'],
      note: 'restore-start',
      updatedAt: 30,
      rev: 30,
      boughtBefore: {}
    };
    const restoreFetch = api.fetchFn;
    let editedDuringRestore = false;
    let peerUpdatedAfterRestore = false;
    client._testOnly.setFetch(async (url, init) => {
      const path = new URL(url).pathname;
      const isRestorePut =
        path === '/api/sync/records' &&
        init &&
        init.method === 'PUT' &&
        init.body &&
        String(init.body).includes('"restore_deleted":true');
      if (!editedDuringRestore && isRestorePut) {
        editedDuringRestore = true;
        chrome.storage.local._store.csi_taste_profile = {
          schemaVersion: 2,
          goals: ['calm'],
          note: 'during-restore',
          updatedAt: 31,
          rev: 31,
          boughtBefore: {}
        };
      }
      const res = await restoreFetch(url, init);
      if (isRestorePut && res && res.ok && !peerUpdatedAfterRestore) {
        peerUpdatedAfterRestore = true;
        const chromePeer = makeChromeMock();
        const peer = loadClient(chromePeer, restoreFetch);
        peer.client._testOnly.setEnabled(true);
        peer.vault._testOnly.setEnabled(true);
        await peer.client.login({
          authSubject: reg.authSubject,
          recoveryKey: recovery.display,
          vaultRecoveryKey: prepared.recoveryDisplay,
          passphrase: PASSPHRASE
        });
        await peer.client.syncNow();
        chromePeer.storage.local._store.csi_taste_profile = {
          schemaVersion: 2,
          goals: ['calm', 'relaxation'],
          note: 'restore-start',
          updatedAt: 32,
          rev: 32,
          boughtBefore: {}
        };
        const peerSynced = await peer.client.syncNow();
        assert(peerSynced.ok, 'peer updates the restored profile before the rewrite upload');
      }
      return res;
    });
    const restoreRaced = await client.syncNow();
    client._testOnly.setFetch(restoreFetch);
    assert(
      restoreRaced.ok && editedDuringRestore && peerUpdatedAfterRestore,
      'sync saw an edit during restore and a concurrent peer update'
    );
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'during-restore',
      'restore adopt keeps a profile edit saved during restore_deleted'
    );
    assert(
      chrome.storage.local._store.csi_taste_profile.goals.indexOf('relaxation') !== -1,
      'restore rewrite 409 merges against the accepted restore payload'
    );

    const beforeLimit = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    const localBought = {};
    const remoteBought = {};
    for (let n = 0; n < 199; n++) {
      const url = 'https://example.com/p/' + n;
      localBought[url] = 'fine';
      remoteBought[url] = 'fine';
    }
    localBought['https://example.com/p/local'] = 'rebuy';
    remoteBought['https://example.com/p/remote'] = 'never';
    chrome.storage.local._store.csi_taste_profile = {
      schemaVersion: 2,
      goals: ['calm'],
      updatedAt: 21,
      rev: 21,
      boughtBefore: localBought
    };
    const limitKeys = await vault.getUnlockedSyncKeys();
    const remoteLimit = await sc.encryptRecord({
      dek: limitKeys.deks[0],
      accountId: reg.accountId,
      recordId: beforeLimit.record_id,
      dekSlot: 0,
      keyVersion: limitKeys.dekKeyVersion,
      recordVersion: beforeLimit.record_version + 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: {
        schemaVersion: 2,
        goals: ['calm'],
        updatedAt: 22,
        rev: 22,
        boughtBefore: remoteBought
      }
    });
    const limitBearer = await client._testOnly.loadBearer();
    const limitPut = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + limitBearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: remoteLimit.record_id,
        dek_slot: remoteLimit.dek_slot,
        key_version: remoteLimit.key_version,
        format_version: remoteLimit.format_version,
        record_version: remoteLimit.record_version,
        expected_record_version: beforeLimit.record_version,
        nonce: b64url(remoteLimit.nonce),
        ciphertext: b64url(remoteLimit.ciphertext)
      })
    });
    assert(limitPut.ok, 'remote profile with 200 bought-before entries stored');
    await assertRejects(() => client.syncNow(), 'merged profile over the bought-before limit conflicts');
    assert(
      Object.keys(chrome.storage.local._store.csi_taste_profile.boughtBefore).length === 200,
      'limit conflict keeps the local profile'
    );

    const merged = client._testOnly.mergePayloads(
      { boughtBefore: { a: 'fine' }, rev: 1 },
      { boughtBefore: { a: 'fine', b: 'rebuy' }, rev: 2 },
      { boughtBefore: { a: 'never' }, rev: 3 }
    );
    assert(merged.payload.boughtBefore.b === 'rebuy', 'nested merge keeps a local bought-before add');
    assert(merged.payload.boughtBefore.a === 'never', 'nested merge keeps a remote bought-before edit');

    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"note":"kept"}');
    const protoMerged = client._testOnly.mergePayloads(
      { note: 'base' },
      protoPayload,
      { note: 'base' }
    );
    assert(
      Object.prototype.hasOwnProperty.call(protoMerged.payload, '__proto__'),
      'merge stores an own __proto__ field'
    );
    assert(protoMerged.payload.note === 'kept', 'merge keeps fields beside __proto__');
    assert({}.polluted !== true, 'merge does not change Object.prototype');

    const nestedProtoLocal = JSON.parse('{"prefs":{"a":1,"__proto__":{"flag":true}}}');
    const nestedProtoMerged = client._testOnly.mergePayloads(
      { prefs: { a: 1 } },
      nestedProtoLocal,
      { prefs: { a: 2 } }
    );
    assert(
      Object.prototype.hasOwnProperty.call(nestedProtoMerged.payload.prefs, '__proto__'),
      'nested merge stores an own __proto__ field'
    );
    assert(nestedProtoMerged.payload.prefs.a === 2, 'nested merge keeps a remote sibling edit');
    assert(
      nestedProtoMerged.payload.prefs.__proto__.flag === true,
      'nested merge keeps a local __proto__ add'
    );
    assert({}.flag !== true, 'nested merge does not change Object.prototype');

    const liveBearer = await client._testOnly.loadBearer();
    assert(liveBearer && liveBearer.token, 'bearer present before server revoke');
    api.state.sessions.delete(liveBearer.token);
    await assertRejects(() => client.syncNow(), 'revoked bearer fails sync');
    assert((await client._testOnly.loadBearer()) == null, 'revoked bearer is cleared');
    const st = await client.status();
    assert(st.loggedIn === false, 'revoked bearer reports logged out');
  }


  // -----------------------------------------------------------------------
  // Consolidated atomic state + delete-confirm + rotation crash + no-resurrect
  // -----------------------------------------------------------------------
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const state = await client._testOnly.loadState();
    assert(state && state.v === 1, 'sync state uses versioned record');
    assert(state.meta && state.meta.account_id === reg.accountId, 'meta lives in consolidated state');
    assert(
      chrome.storage.local._store.csi_sync_client_meta == null,
      'legacy meta key is not written for new accounts'
    );

    const accountId = reg.accountId;
    await client._testOnly.saveDeletePending(accountId, { confirmed: true });
    const mid = await client._testOnly.loadState();
    mid.meta = { account_id: accountId, auth_subject: mid.meta.auth_subject, record_ids: {} };
    chrome.storage.local._store.csi_sync_client_state = mid;
    const settled = await client.deleteSyncedData({ recoveryKey: recovery.display });
    assert(settled.ok, 'confirmed delete marker finishes local purge');
    assert((await client._testOnly.loadDeletePending()) == null, 'delete marker cleared');
    assert((await client._testOnly.loadMeta()) == null, 'meta cleared after confirmed purge');
  }

  {
    // Lost wipe response: server deleted, bearer gone, deleteAttempt remains.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const proof = await client._testOnly.deriveProofB64(recovery.display);
    const subject = (await client._testOnly.loadMeta()).auth_subject;
    // Simulate server wipe that the client never saw.
    await api.fetchFn(client.DEFAULT_API_BASE + '/api/sync/account', {
      method: 'DELETE',
      headers: {
        Authorization:
          'Bearer ' + (await client._testOnly.loadBearer()).token,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        auth_subject: subject,
        auth_proof: proof,
        account_id: reg.accountId
      })
    });
    await client._testOnly.clearBearer();
    await client._testOnly.saveDeleteAttempt(reg.accountId, subject);
    const retried = await client.deleteSyncedData({ recoveryKey: recovery.display });
    assert(retried.ok, 'lost wipe confirms via deleteAttempt without a live session');
    assert((await client._testOnly.loadMeta()) == null, 'lost-wipe retry clears meta');
    assert(
      (await client._testOnly.loadDeleteAttempt()) == null,
      'lost-wipe retry clears deleteAttempt'
    );
  }

  {
    // Concurrent updateState writers must not drop each other's fields.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, state: store } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    await Promise.all([
      store.updateState((s) => {
        s.meta = { account_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', auth_subject: 'a'.repeat(32) };
      }),
      store.updateState((s) => {
        s.deletePending = { account_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', confirmed: true };
      })
    ]);
    const st = await store.loadState();
    assert(st.meta && st.meta.account_id, 'concurrent writer kept meta');
    assert(st.deletePending && st.deletePending.confirmed, 'concurrent writer kept deletePending');
  }

  {
    const merged = (() => {
      const api = makeMockApi();
      const chrome = makeChromeMock();
      const { client } = loadClient(chrome, api.fetchFn);
      client._testOnly.setEnabled(true);
      return client._testOnly.mergePayloads(
        { goals: ['calm'], note: 'base', updatedAt: 1, rev: 1 },
        { goals: ['local'], note: 'base', updatedAt: 2, rev: 2 },
        { goals: ['calm'], note: 'remote', updatedAt: 3, rev: 3 }
      );
    })();
    assert(merged.merged === true, 'field-level merge succeeds with base');
    assert(merged.payload.goals[0] === 'local', 'local goal kept');
    assert(merged.payload.note === 'remote', 'remote note kept');
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    let conflicted = false;
    try {
      client._testOnly.mergePayloads(undefined, { a: 1 }, { a: 2 });
    } catch (e) {
      conflicted = e && e.message === 'conflict';
    }
    assert(conflicted, 'merge without base conflicts when payloads differ');
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const journal = new Map();
    globalThis.indexedDB = {
      open() {
        const req = {};
        queueMicrotask(() => {
          const db = {
            objectStoreNames: { contains: () => true },
            transaction() {
              const store = {
                get(key) {
                  const r = {};
                  queueMicrotask(() => {
                    r.result = journal.has(key) ? journal.get(key) : undefined;
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                },
                put(val, key) {
                  journal.set(key, structuredClone(val));
                  const r = {};
                  queueMicrotask(() => {
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                },
                delete(key) {
                  journal.delete(key);
                  const r = {};
                  queueMicrotask(() => {
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                }
              };
              const tx = {
                objectStore: () => store,
                oncomplete: null,
                onabort: null,
                onerror: null
              };
              queueMicrotask(() => {
                if (tx.oncomplete) tx.oncomplete();
              });
              return tx;
            },
            close() {}
          };
          req.result = db;
          if (req.onupgradeneeded) req.onupgradeneeded();
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      }
    };
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const session = await client._testOnly.loadBearer();
    const snapshot = {
      rotationId: 'rot-test',
      phase: 'started',
      uploaded: [],
      records: [],
      uploadedUmkWraps: [],
      uploadedDekWraps: [],
      newUmkWraps: [],
      newDekWraps: []
    };
    await client._testOnly.saveRotationRollback(snapshot);
    snapshot.phase = 'wraps_deleted';
    await client._testOnly.saveRotationRollback(snapshot);
    const pending = await client._testOnly.loadRotationRollback();
    assert(pending && pending.phase === 'wraps_deleted', 'crash leaves wraps_deleted rollback marker');
    await client._testOnly.rollbackFailedRotation(session, pending);
    const cleared = await client._testOnly.loadRotationRollback();
    assert(cleared == null, 'retry finishes and clears rollback marker idempotently');
    delete globalThis.indexedDB;
  }

  {
    const api = makeMockApi();
    const chromeA = makeChromeMock();
    const a = loadClient(chromeA, api.fetchFn);
    a.client._testOnly.setEnabled(true);
    a.vault._testOnly.setEnabled(true);
    const prepared = await a.vault.prepareSetup();
    await a.vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await a.crypto.generateRecoveryKey();
    const reg = await a.client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chromeA.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    await a.client.syncNow();
    const remote = await a.client.downloadRecords();
    assert(remote.length === 1, 'device A uploaded profile');
    const recordId = remote[0].record_id;

    // Device B keeps the pre-delete sync client state + local profile, but
    // restores the vault via login like a second browser profile would.
    const chromeB = makeChromeMock();
    const syncState = structuredClone(chromeA.storage.local._store.csi_sync_client_state);
    const localProfile = structuredClone(chromeA.storage.local._store.csi_taste_profile);
    const b = loadClient(chromeB, api.fetchFn);
    b.client._testOnly.setEnabled(true);
    b.vault._testOnly.setEnabled(true);
    await b.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chromeB.storage.local._store.csi_sync_client_state = syncState;
    chromeB.storage.local._store.csi_taste_profile = localProfile;

    delete chromeA.storage.local._store.csi_taste_profile;
    await a.client.forgetRecordType('taste_profile');
    await a.client.syncNow();
    assert(api.state.tombstones.get(reg.accountId)?.has(recordId), 'server tombstone exists');

    await b.client.syncNow();
    assert(chromeB.storage.local._store.csi_taste_profile == null, 'device B cleared local profile');
    const resurrectPuts = api.state.calls.filter(
      (c) =>
        c.method === 'PUT' &&
        c.url.includes('/api/sync/records') &&
        c.body &&
        c.body.includes(recordId) &&
        c.body.includes('restore_deleted')
    );
    assert(resurrectPuts.length === 0, 'signed-out stale device does not restore_deleted');

    // Recreate intent from the first deletion must not restore a later tombstone.
    chromeB.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'b-recreate',
      updatedAt: 2,
      rev: 2
    };
    chromeA.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'a-restore',
      updatedAt: 2,
      rev: 2
    };
    await a.client.syncNow();
    delete chromeA.storage.local._store.csi_taste_profile;
    await a.client.forgetRecordType('taste_profile');
    await a.client.syncNow();
    const newerTomb = api.state.tombstones.get(reg.accountId)?.get(recordId);
    assert(newerTomb && newerTomb.record_version > 1, 'peer delete after restore writes a newer tombstone');
    let newerDeleteConflict = false;
    try {
      await b.client.syncNow();
    } catch (e) {
      newerDeleteConflict = e && e.message === 'conflict';
    }
    assert(newerDeleteConflict, 'recreate intent does not restore a newer peer deletion');
    const liveAfterNewerDelete = [...(api.state.records.get(reg.accountId)?.values() || [])];
    assert(
      !liveAfterNewerDelete.some((row) => row.record_id === recordId),
      'newer peer deletion stays deleted'
    );
  }

  {
    // Restore race: during restore_deleted the peer already won. The loser must
    // adopt that payload into the local store, not only the merge base.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const recordId = (await client.downloadRecords())[0].record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    await client.syncNow();
    assert(api.state.tombstones.get(reg.accountId)?.has(recordId), 'restore-race tombstone exists');

    // Peer wins the restore first.
    const chromePeer = makeChromeMock();
    const peerState = structuredClone(chrome.storage.local._store.csi_sync_client_state);
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chromePeer.storage.local._store.csi_sync_client_state = peerState;
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'winner',
      updatedAt: 2,
      rev: 2
    };
    await peer.client.syncNow();
    assert(
      chromePeer.storage.local._store.csi_taste_profile.note === 'winner',
      'peer restore wins first'
    );

    // Loser still sees the pre-restore download (tombstone, no live row), then
    // its restore_deleted PUT races and must adopt the peer ciphertext.
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'loser',
      updatedAt: 2,
      rev: 2
    };
    const realFetch = api.fetchFn;
    let hideLiveRecord = true;
    client._testOnly.setFetch(async (url, init) => {
      const u = new URL(url);
      const method = init.method || 'GET';
      if (
        hideLiveRecord &&
        method === 'GET' &&
        u.pathname === '/api/sync/records' &&
        !u.searchParams.get('cursor')
      ) {
        hideLiveRecord = false;
        const tombs = [...(api.state.tombstones.get(reg.accountId)?.values() || [])];
        // After peer restore the tombstone map is empty; synthesize the view
        // the loser had when it started syncing.
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              records: [],
              next_cursor: null,
              tombstones: tombs.length
                ? tombs
                : [{ record_id: recordId, record_version: 1 }],
              tombstone_next_cursor: null
            });
          }
        };
      }
      return realFetch(url, init);
    });
    await client.syncNow();
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'winner',
      'losing restore adopts the winning payload locally'
    );
    const bases =
      chrome.storage.local._store.csi_sync_client_state.byAccount[reg.accountId].bases;
    assert(bases[recordId].note === 'winner', 'losing restore advances base to winner');
  }

  {
    // Stale deleteAttempt for account A must not short-circuit a live account B
    // wipe: probe success for A used to purge B locally while leaving B on the
    // server. After the fix, B's authenticated delete still runs.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const staleAccountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const subject = (await client._testOnly.loadMeta()).auth_subject;
    const proof = await client._testOnly.deriveProofB64(recovery.display);
    api.state.deletedSubjects.set(subject, {
      accountId: staleAccountId,
      proof: proof
    });
    await client._testOnly.saveDeleteAttempt(staleAccountId, subject);
    const wiped = await client.deleteSyncedData({ recoveryKey: recovery.display });
    assert(wiped.ok, 'delete finishes for the live account');
    assert(
      !api.state.subjects.has(subject),
      'stale deleteAttempt does not skip deleting the live server account'
    );
    assert((await client._testOnly.loadMeta()) == null, 'live account local meta cleared');
    assert(
      (await client._testOnly.loadDeleteAttempt()) == null,
      'deleteAttempt cleared after the live account wipe'
    );
    assert(reg.accountId !== staleAccountId, 'fixture uses a distinct stale account id');
  }

  {
    // Concurrent forgetPending writers must not drop each other's record ids.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { state: store } = loadClient(chrome, api.fetchFn);
    const accountId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await Promise.all([
      store.addForgetPendingRecord(accountId, '11111111-1111-4111-8111-111111111111'),
      store.addForgetPendingRecord(accountId, '22222222-2222-4222-8222-222222222222')
    ]);
    const pending = await store.loadForgetPending();
    assert(
      pending &&
        pending.record_ids.indexOf('11111111-1111-4111-8111-111111111111') !== -1 &&
        pending.record_ids.indexOf('22222222-2222-4222-8222-222222222222') !== -1,
      'concurrent forgetPending adds keep both record ids'
    );
    await Promise.all([
      store.removeForgetPendingRecord('11111111-1111-4111-8111-111111111111'),
      store.addForgetPendingRecord(accountId, '33333333-3333-4333-8333-333333333333')
    ]);
    const after = await store.loadForgetPending();
    assert(
      after &&
        after.record_ids.indexOf('11111111-1111-4111-8111-111111111111') === -1 &&
        after.record_ids.indexOf('22222222-2222-4222-8222-222222222222') !== -1 &&
        after.record_ids.indexOf('33333333-3333-4333-8333-333333333333') !== -1,
      'concurrent forgetPending remove+add keeps the live ids'
    );

    const staleAccount = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await store.saveForgetPending(staleAccount, [
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    ]);
    // Stale clear races with a live-account forget: only the stale marker clears.
    await Promise.all([
      store.clearForgetPendingIfAccount(staleAccount),
      store.addForgetPendingRecord(accountId, '44444444-4444-4444-8444-444444444444')
    ]);
    const live = await store.loadForgetPending();
    assert(
      live &&
        live.account_id === accountId &&
        live.record_ids.indexOf('44444444-4444-4444-8444-444444444444') !== -1,
      'stale forget clear does not drop a concurrent live-account marker'
    );
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, state: store } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    chrome.storage.local._store.csi_sync_client_meta = {
      account_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      auth_subject: 'a'.repeat(32)
    };
    chrome.storage.local._store.csi_sync_client_rotation_rollback = {
      rotationId: 'legacy-rot',
      phase: 'wraps_deleted',
      uploaded: [],
      records: []
    };
    const migrated = await store.loadState();
    assert(migrated && migrated.v === 1, 'legacy keys migrate into versioned state');
    assert(
      chrome.storage.local._store.csi_sync_client_rotation_rollback &&
        chrome.storage.local._store.csi_sync_client_rotation_rollback.phase === 'wraps_deleted',
      'migration keeps the legacy rotation rollback snapshot'
    );
    const loaded = await store.loadRotationRollback();
    assert(
      loaded && loaded.rotationId === 'legacy-rot',
      'journal load still reads the preserved rollback snapshot'
    );
  }

  {
    // Legacy migration shares updateState CAS so a concurrent write is not lost.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, state: store } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    chrome.storage.local._store.csi_sync_client_meta = {
      account_id: accountId,
      auth_subject: 'a'.repeat(32)
    };
    chrome.storage.local._store.csi_sync_client_versions = {
      [accountId]: { '11111111-1111-4111-8111-111111111111': 3 }
    };
    await Promise.all([
      store.loadState(),
      store.updateState((s) => {
        s.deletePending = { account_id: accountId, confirmed: true };
      })
    ]);
    const st = await store.loadState();
    assert(st && st.v === 1 && st.meta && st.meta.account_id === accountId, 'migration kept legacy meta');
    assert(
      st.byAccount &&
        st.byAccount[accountId] &&
        st.byAccount[accountId].versions['11111111-1111-4111-8111-111111111111'] === 3,
      'migration kept legacy versions'
    );
    assert(
      st.deletePending && st.deletePending.confirmed === true,
      'concurrent write survived legacy migration'
    );
    assert(
      chrome.storage.local._store.csi_sync_client_meta == null,
      'migration cleared the legacy meta key'
    );
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    api.state.tombstones.set(reg.accountId, new Map());
    for (let i = 0; i < 2081; i++) {
      const id = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
      api.state.tombstones.get(reg.accountId).set(id, { record_id: id, record_version: 1 });
    }
    const listed = await client._testOnly.downloadRecordsAndServerTombstones();
    assert(listed.tombstones.length === 2081, 'tombstone download pages past the old 64-page cap');
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'v1',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const live = [...(api.state.records.get(reg.accountId)?.values() || [])][0];
    assert(live && live.record_version === 1, 'profile exists before the interrupted delete');

    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    // A stale stored version must be replaced with the live row version before
    // the delete, because nonce match can still authorize that delete.
    const pendingState = chrome.storage.local._store.csi_sync_client_state;
    pendingState.forgetPending.versions[live.record_id] = 0;
    const realFetch = api.fetchFn;
    let deletedThenStopped = false;
    client._testOnly.setFetch(async (url, init) => {
      const res = await realFetch(url, init);
      if (
        !deletedThenStopped &&
        init &&
        init.method === 'DELETE' &&
        new URL(url).pathname === '/api/sync/records' &&
        res &&
        res.ok
      ) {
        deletedThenStopped = true;
        throw new Error('stop_after_delete');
      }
      return res;
    });
    let stopped = false;
    try {
      await client.syncNow();
    } catch (e) {
      stopped = e && e.message === 'stop_after_delete';
    }
    client._testOnly.setFetch(realFetch);
    assert(stopped && deletedThenStopped, 'sync stopped after the remote delete');
    const pending = chrome.storage.local._store.csi_sync_client_state.forgetPending;
    assert(
      pending && pending.versions && pending.versions[live.record_id] === 1,
      'interrupted delete stores the tombstone version before the request'
    );
    await client.syncNow();
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'recreated-after-interrupt',
      updatedAt: 3,
      rev: 3
    };
    const restored = await client.syncNow();
    assert(restored.ok, 'recreate succeeds after an interrupted delete');
    const remote = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(
      remote && remote.payload.note === 'recreated-after-interrupt',
      'recreate after interrupted delete restores the new profile'
    );
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const journal = new Map();
    globalThis.indexedDB = {
      open() {
        const req = {};
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => true },
            transaction() {
              const store = {
                get(key) {
                  const r = {};
                  queueMicrotask(() => {
                    r.result = journal.has(key) ? journal.get(key) : undefined;
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                },
                put(val, key) {
                  journal.set(key, structuredClone(val));
                  const r = {};
                  queueMicrotask(() => {
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                },
                delete(key) {
                  journal.delete(key);
                  const r = {};
                  queueMicrotask(() => {
                    if (r.onsuccess) r.onsuccess();
                  });
                  return r;
                }
              };
              const tx = { objectStore: () => store, oncomplete: null, onabort: null, onerror: null };
              queueMicrotask(() => {
                if (tx.oncomplete) tx.oncomplete();
              });
              return tx;
            },
            close() {}
          };
          if (req.onupgradeneeded) req.onupgradeneeded();
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      }
    };
    const { state: store } = loadClient(chrome, api.fetchFn);
    await store.saveRotationRollback({ rotationId: 'rot', phase: 'wraps_deleted', records: [] });
    chrome.storage.local._store.csi_sync_client_rotation_rollback = {
      rotationId: 'rot',
      phase: 'started',
      records: []
    };
    const loaded = await store.loadRotationRollback();
    assert(
      loaded && loaded.phase === 'wraps_deleted',
      'leftover local rollback does not replace a newer IndexedDB journal'
    );
    delete globalThis.indexedDB;
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'first',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const recordId = (await client.downloadRecords())[0].record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    await client.syncNow();
    const kept = chrome.storage.local._store.csi_sync_client_state.forgetPending;
    assert(
      kept && kept.versions && kept.versions[recordId] === 1,
      'synced delete keeps the observed tombstone version'
    );
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'second-draft',
      updatedAt: 2,
      rev: 2
    };
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const again = chrome.storage.local._store.csi_sync_client_state.forgetPending;
    assert(
      again && again.versions && again.versions[recordId] === 1,
      'repeated local delete keeps the observed tombstone version'
    );
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'second',
      updatedAt: 3,
      rev: 3
    };
    const restored = await client.syncNow();
    assert(restored.ok, 'recreate after a repeated local delete syncs');
  }

  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'account-a',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const recordId = (await client.downloadRecords())[0].record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    await client.syncNow();
    const state = chrome.storage.local._store.csi_sync_client_state;
    const accountA = state.meta.account_id;
    assert(
      state.forgetPending &&
        state.forgetPending.account_id === accountA &&
        state.forgetPending.versions[recordId] === 1,
      'account A keeps its observed tombstone version'
    );
    state.meta.account_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    state.versions = {};
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const pending = chrome.storage.local._store.csi_sync_client_state.forgetPending;
    assert(
      pending &&
        pending.account_id === 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' &&
        pending.versions[recordId] === 0,
      'a foreign account marker does not supply the tombstone version'
    );
  }

  {
    // A one-step peer edit is not a restore. An unsynced local delete must stay
    // deleted and surface conflict instead of adopting the edited live row.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'before-edit',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const recordId = (await client.downloadRecords())[0].record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');

    const chromePeer = makeChromeMock();
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await peer.client.syncNow();
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'peer-edit',
      updatedAt: 2,
      rev: 2
    };
    await peer.client.syncNow();
    const edited = (await peer.client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(edited && edited.record_version === 2, 'peer edit advances the live record by one');

    let editConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      editConflict = e && e.message === 'conflict';
    }
    assert(editConflict, 'unsynced local delete conflicts with a one-step peer edit');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'peer edit does not resurrect a locally deleted profile'
    );
    const tombsAfterEdit =
      chrome.storage.local._store.csi_sync_client_state.byAccount[reg.accountId].localTombstones;
    assert(
      tombsAfterEdit && tombsAfterEdit[recordId],
      'conflict keeps the local tombstone after a peer edit'
    );
  }

  {
    // A peer restore_deleted recreate at tombstone version + 1 conflicts on
    // reconnect. The client cannot tell that recreate from a one-step edit.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'before-delete',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const before = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    const recordId = before.record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    await client.syncNow();
    // Simulate a crash after the remote delete landed but before the local
    // tombstone was cleared.
    const state = chrome.storage.local._store.csi_sync_client_state;
    state.byAccount[reg.accountId].localTombstones[recordId] = {
      version: 1,
      nonce: before.nonce
    };
    delete state.byAccount[reg.accountId].bases[recordId];
    delete chrome.storage.local._store.csi_taste_profile;

    const chromePeer = makeChromeMock();
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    // Server tombstone already exists from the confirmed delete. The peer only
    // needs recreate intent to restore_deleted at tombstone version + 1.
    const peerState = structuredClone(chrome.storage.local._store.csi_sync_client_state);
    chromePeer.storage.local._store.csi_sync_client_state = peerState;
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'peer-restored',
      updatedAt: 2,
      rev: 2
    };
    await peer.client.syncNow();
    const peerRemote = (await peer.client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(
      peerRemote && peerRemote.record_version === 2 && peerRemote.payload.note === 'peer-restored',
      'peer restore_deleted recreates at tombstone version + 1'
    );

    let peerRestoreConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      peerRestoreConflict = e && e.message === 'conflict';
    }
    assert(peerRestoreConflict, 'reconnect conflicts with a peer restore instead of adopting it');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'reconnecting device does not adopt the peer recreate'
    );
    const tombsAfter =
      chrome.storage.local._store.csi_sync_client_state.byAccount[reg.accountId].localTombstones;
    assert(
      tombsAfter && tombsAfter[recordId],
      'conflict keeps the local tombstone after a peer restore'
    );
  }

  {
    // Interrupted local delete leaves a durable tombstone. After a peer restore
    // at version + 1, the next sync conflicts and leaves the profile deleted.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'interrupt-base',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const live = [...(api.state.records.get(reg.accountId)?.values() || [])][0];
    const recordId = live.record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const realFetch = api.fetchFn;
    let deletedThenStopped = false;
    client._testOnly.setFetch(async (url, init) => {
      const res = await realFetch(url, init);
      if (
        !deletedThenStopped &&
        init &&
        init.method === 'DELETE' &&
        new URL(url).pathname === '/api/sync/records' &&
        res &&
        res.ok
      ) {
        deletedThenStopped = true;
        throw new Error('stop_after_delete');
      }
      return res;
    });
    let stopped = false;
    try {
      await client.syncNow();
    } catch (e) {
      stopped = e && e.message === 'stop_after_delete';
    }
    client._testOnly.setFetch(realFetch);
    assert(stopped && deletedThenStopped, 'delete interrupt stops after the remote delete');
    const tombs =
      chrome.storage.local._store.csi_sync_client_state.byAccount[reg.accountId].localTombstones;
    assert(
      tombs && tombs[recordId] && tombs[recordId].version === 1,
      'interrupted delete leaves the local tombstone durable'
    );
    delete chrome.storage.local._store.csi_taste_profile;

    const chromePeer = makeChromeMock();
    const peerState = structuredClone(chrome.storage.local._store.csi_sync_client_state);
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    // Inherit the interrupted device's recreate intent / tombstone so the peer
    // can call restore_deleted against the live server tombstone.
    chromePeer.storage.local._store.csi_sync_client_state = peerState;
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'peer-after-interrupt',
      updatedAt: 3,
      rev: 3
    };
    await peer.client.syncNow();
    const peerRemote = (await peer.client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(
      peerRemote && peerRemote.record_version === 2 && peerRemote.payload.note === 'peer-after-interrupt',
      'peer restores the interrupted delete at version + 1'
    );

    let interruptConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      interruptConflict = e && e.message === 'conflict';
    }
    assert(interruptConflict, 'device with interrupted delete conflicts with the peer restore');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'interrupted-delete device does not adopt the recreated profile'
    );
  }

  {
    // DELETE never reached the server. A later peer edit must still conflict,
    // even though the local delete was attempted.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'before-failed-delete',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const recordId = (await client.downloadRecords())[0].record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const realFetch = api.fetchFn;
    client._testOnly.setFetch(async (url, init) => {
      if (init && init.method === 'DELETE' && new URL(url).pathname === '/api/sync/records') {
        throw new Error('delete_not_sent');
      }
      return realFetch(url, init);
    });
    let stopped = false;
    try {
      await client.syncNow();
    } catch (e) {
      stopped = e && e.message === 'delete_not_sent';
    }
    client._testOnly.setFetch(realFetch);
    assert(stopped, 'sync stops when the delete request never lands');
    const tombs =
      chrome.storage.local._store.csi_sync_client_state.byAccount[reg.accountId].localTombstones;
    assert(tombs && tombs[recordId], 'failed delete keeps the local tombstone');

    const chromePeer = makeChromeMock();
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await peer.client.syncNow();
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'peer-edit-after-failed-delete',
      updatedAt: 2,
      rev: 2
    };
    await peer.client.syncNow();

    let editConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      editConflict = e && e.message === 'conflict';
    }
    assert(editConflict, 'failed delete still conflicts with a later peer edit');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'failed delete does not adopt a peer edit'
    );
  }

  {
    // Version 0 means the deleted version was unknown. A live version-1 row
    // must not be treated as a restore_deleted recreate.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'live-v1',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const live = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    delete chrome.storage.local._store.csi_taste_profile;
    const state = chrome.storage.local._store.csi_sync_client_state;
    state.byAccount[reg.accountId].localTombstones[live.record_id] = {
      version: 0,
      nonce: live.nonce
    };
    delete state.byAccount[reg.accountId].bases[live.record_id];
    let unknownConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      unknownConflict = e && e.message === 'conflict';
    }
    // Matching nonce still authorizes completing the delete; the live row must
    // not be written back as a recreate, including when sync reports conflict.
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'unknown tombstone version does not resurrect the live version-1 record'
    );
    void unknownConflict;
  }

  {
    // Local delete followed by an offline recreate must not be overwritten when
    // a peer independently restores a different payload.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'original',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const recordId = (await client.downloadRecords())[0].record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'local-recreate',
      updatedAt: 2,
      rev: 2
    };

    const chromePeer = makeChromeMock();
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await peer.client.syncNow();
    delete chromePeer.storage.local._store.csi_taste_profile;
    await peer.client.forgetRecordType('taste_profile');
    await peer.client.syncNow();
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'peer-recreate',
      updatedAt: 3,
      rev: 3
    };
    await peer.client.syncNow();

    let recreateConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      recreateConflict = e && e.message === 'conflict';
    }
    assert(recreateConflict, 'unsynced local recreation conflicts with a peer restore');
    assert(
      chrome.storage.local._store.csi_taste_profile &&
        chrome.storage.local._store.csi_taste_profile.note === 'local-recreate',
      'peer restore does not overwrite an unsynced local recreation'
    );
    void recordId;
  }

  {
    // Recreating and deleting a replacement before the next sync must keep the
    // observed tombstone version, then conflict with a later peer restore.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'before-repeat-delete',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const before = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    const recordId = before.record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    await client.syncNow();
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'local-replacement',
      updatedAt: 2,
      rev: 2
    };
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const repeated =
      chrome.storage.local._store.csi_sync_client_state.byAccount[reg.accountId].localTombstones[
        recordId
      ];
    assert(
      repeated && repeated.version === 1,
      'repeated local delete keeps the observed tombstone version'
    );

    const chromePeer = makeChromeMock();
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const peerState = structuredClone(chrome.storage.local._store.csi_sync_client_state);
    peerState.byAccount[reg.accountId].localTombstones = {};
    chromePeer.storage.local._store.csi_sync_client_state = peerState;
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'peer-after-repeat-delete',
      updatedAt: 3,
      rev: 3
    };
    await peer.client.syncNow();
    let repeatConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      repeatConflict = e && e.message === 'conflict';
    }
    assert(repeatConflict, 'repeated local delete conflicts with a later peer restore');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'repeated local delete does not adopt the peer recreate'
    );
  }

  {
    // A restore can land even when its response is lost. Deleting that
    // replacement must stay deleted and conflict with the live restore.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'before-lost-restore',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    await client.syncNow();
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'replacement-before-lost-restore',
      updatedAt: 2,
      rev: 2
    };
    const realFetch = api.fetchFn;
    let restoredThenStopped = false;
    client._testOnly.setFetch(async (url, init) => {
      const res = await realFetch(url, init);
      if (
        !restoredThenStopped &&
        init &&
        init.method === 'PUT' &&
        new URL(url).pathname === '/api/sync/records' &&
        init.body &&
        String(init.body).includes('"restore_deleted":true') &&
        res &&
        res.ok
      ) {
        restoredThenStopped = true;
        throw new Error('stop_after_restore');
      }
      return res;
    });
    let stopped = false;
    try {
      await client.syncNow();
    } catch (e) {
      stopped = e && e.message === 'stop_after_restore';
    }
    client._testOnly.setFetch(realFetch);
    assert(stopped && restoredThenStopped, 'restore interrupt stops after the server accepts restore');
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const recordId = (await client.downloadRecords())[0].record_id;
    const tomb =
      chrome.storage.local._store.csi_sync_client_state.byAccount[
        chrome.storage.local._store.csi_sync_client_state.meta.account_id
      ].localTombstones[recordId];
    assert(tomb && tomb.version >= 1, 'delete after an unfinished local restore keeps a tombstone');
    let conflicted = false;
    try {
      await client.syncNow();
    } catch (e) {
      conflicted = e && e.message === 'conflict';
    }
    assert(conflicted, 'deleting an unfinished local restore conflicts instead of adopting it');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'unfinished local restore stays deleted after the later local delete'
    );
  }

  {
    // forgetRecordType must not write account A's tombstone into account B.
    const chrome = makeChromeMock();
    const api = makeMockApi();
    const { state: store } = loadClient(chrome, api.fetchFn);
    const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const accountB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const recordId = '11111111-1111-4111-8111-111111111111';
    await store.updateState((s) => {
      s.meta = {
        account_id: accountA,
        auth_subject: 'a'.repeat(32),
        record_ids: { taste_profile: recordId }
      };
      s.byAccount[accountA] = {
        versions: { [recordId]: 1 },
        bases: { [recordId]: { note: 'a' } },
        nonces: { [recordId]: 'aaa' },
        localTombstones: {}
      };
      s.byAccount[accountB] = {
        versions: {},
        bases: {},
        nonces: {},
        localTombstones: {}
      };
    });
    await store.forgetLocalRecord(accountA, recordId);
    await store.updateState((s) => {
      s.meta.account_id = accountB;
    });
    let switched = false;
    try {
      await store.forgetLocalRecord(accountA, recordId);
    } catch (e) {
      switched = e && e.message === 'not_configured';
    }
    const st = await store.loadState();
    assert(switched, 'forget aborts when the active account changed');
    assert(
      st.byAccount[accountA].localTombstones[recordId] &&
        st.byAccount[accountA].localTombstones[recordId].version === 1,
      'forget writes the tombstone on the account that started it'
    );
    assert(
      !st.byAccount[accountB].localTombstones[recordId],
      'forget does not write a tombstone into the newly active account'
    );
  }

  {
    // A local clear with no tombstone is not delete intent. A matching saved
    // base must not delete the remote row.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'cleared-without-tombstone',
      updatedAt: 1,
      rev: 1
    };
    chrome.storage.local._store.csi_compare = ['https://example.com/a'];
    await client.syncNow();
    const uploaded = await client.downloadAndDecryptRecords();
    const profileId = uploaded.find((row) => row.record_type === 'taste_profile').record_id;
    const compareId = uploaded.find((row) => row.record_type === 'compare').record_id;
    delete chrome.storage.local._store.csi_taste_profile;
    delete chrome.storage.local._store.csi_compare;
    let clearConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      clearConflict = e && e.message === 'conflict';
    }
    const remaining = await client.downloadRecords();
    assert(clearConflict, 'a local clear without a tombstone conflicts');
    assert(
      remaining.some((row) => row.record_id === profileId),
      'a matching saved base does not delete the remote profile'
    );
    assert(
      remaining.some((row) => row.record_id === compareId),
      'a matching saved base does not delete the remote compare list'
    );
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'a local clear without a tombstone does not resurrect the profile'
    );
  }

  {
    // A new device with an empty local store and no sync progress must not
    // delete remote rows. It downloads them instead.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'kept-for-new-device',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const recordId = (await client.downloadRecords())[0].record_id;

    const chromeFresh = makeChromeMock();
    const fresh = loadClient(chromeFresh, api.fetchFn);
    fresh.client._testOnly.setEnabled(true);
    fresh.vault._testOnly.setEnabled(true);
    await fresh.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const freshState = chromeFresh.storage.local._store.csi_sync_client_state;
    const freshBucket =
      freshState && freshState.byAccount && freshState.byAccount[reg.accountId];
    assert(
      !freshBucket ||
        ((!freshBucket.bases || !Object.keys(freshBucket.bases).length) &&
          (!freshBucket.versions || !Object.keys(freshBucket.versions).length) &&
          (!freshBucket.localTombstones || !Object.keys(freshBucket.localTombstones).length)),
      'new device starts with no sync progress for the account'
    );
    assert(
      chromeFresh.storage.local._store.csi_taste_profile == null,
      'new device starts with an empty local store'
    );
    await fresh.client.syncNow();
    const stillRemote = await fresh.client.downloadRecords();
    assert(
      stillRemote.some((row) => row.record_id === recordId),
      'new device with no sync progress does not delete remote rows'
    );
    assert(
      chromeFresh.storage.local._store.csi_taste_profile &&
        chromeFresh.storage.local._store.csi_taste_profile.note === 'kept-for-new-device',
      'new device downloads the remote profile instead of deleting it'
    );
  }

  {
    // A peer restore conflicts the deleted profile and does not resurrect it.
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay
    });
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'profile-before-peer-restore',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();

    const chromePeer = makeChromeMock();
    const peer = loadClient(chromePeer, api.fetchFn);
    peer.client._testOnly.setEnabled(true);
    peer.vault._testOnly.setEnabled(true);
    await peer.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: prepared.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await peer.client.syncNow();

    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    await client.syncNow();
    await peer.client.syncNow();
    chromePeer.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'peer-restored-profile',
      updatedAt: 2,
      rev: 2
    };
    await peer.client.syncNow();

    let profileConflict = false;
    try {
      await client.syncNow();
    } catch (e) {
      profileConflict = e && e.message === 'conflict';
    }
    assert(profileConflict, 'peer restore still conflicts the deleted profile');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'peer restore does not resurrect the deleted profile'
    );
  }

  {
    // A progress write must not drop a local delete that committed after the
    // sync snapshot was taken.
    const chrome = makeChromeMock();
    const api = makeMockApi();
    const { state: store } = loadClient(chrome, api.fetchFn);
    const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const recordId = '11111111-1111-4111-8111-111111111111';
    await store.updateState((s) => {
      s.meta = {
        account_id: accountId,
        auth_subject: 'a'.repeat(32),
        record_ids: { taste_profile: recordId }
      };
      s.byAccount[accountId] = {
        versions: { [recordId]: 1 },
        bases: { [recordId]: { note: 'synced' } },
        localTombstones: {},
        nonces: { [recordId]: 'nonce-1' }
      };
    });
    await store.forgetLocalRecord(accountId, recordId);
    await store.persistAccountProgress({
      accountId: accountId,
      versions: { [recordId]: 1 },
      bases: { [recordId]: { note: 'synced' } },
      localTombstones: {},
      tombstonesAtStart: {},
      nonces: { [recordId]: 'nonce-1' }
    });
    const after = await store.loadState();
    const bucket = after.byAccount[accountId];
    assert(
      bucket.localTombstones[recordId] && bucket.localTombstones[recordId].version === 1,
      'progress write keeps a local delete that landed after the sync snapshot'
    );
    assert(
      bucket.bases[recordId] == null,
      'progress write does not restore the merge base of a concurrent local delete'
    );

    await store.persistAccountProgress({
      accountId: accountId,
      versions: {},
      bases: {},
      localTombstones: {},
      tombstonesAtStart: { [recordId]: bucket.localTombstones[recordId] },
      nonces: {}
    });
    const cleared = await store.loadState();
    assert(
      cleared.byAccount[accountId].localTombstones[recordId] == null,
      'progress write still clears a tombstone the sync itself finished'
    );
  }

  console.log(`smoke-sync-client: OK (${checks} checks)`);
}

main().catch((err) => {
  console.error('smoke-sync-client FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
