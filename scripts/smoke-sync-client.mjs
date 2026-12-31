#!/usr/bin/env node
globalThis.__CSI_SYNC_TEST_HOOKS__ = true;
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
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    fetch: fetchFn,
    __CSI_SYNC_TEST_HOOKS__: true,
    globalThis: null
  };
  sandbox.globalThis = sandbox;
  sandbox.CSI = {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(cryptoPath, 'utf8'), sandbox, { filename: 'csi-sync-crypto.js' });
  vm.runInContext(fs.readFileSync(vaultPath, 'utf8'), sandbox, { filename: 'csi-sync-vault.js' });
  vm.runInContext(fs.readFileSync(clientPath, 'utf8'), sandbox, { filename: 'csi-sync-client.js' });
  return {
    client: sandbox.CSI.syncClient,
    vault: sandbox.CSI.syncVault,
    crypto: sandbox.CSI.syncCrypto,
    chrome
  };
}

function makeMockApi() {
  const state = {
    subjects: new Map(),
    sessions: new Map(),
    keyWraps: new Map(),
    dekWraps: new Map(),
    records: new Map(),
    deletedSubjects: new Map(),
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

    const sess = token ? state.sessions.get(token) : null;
    if (path === '/api/sync/account' && method === 'DELETE' && !sess) {
      const subject = body && body.auth_subject;
      const proof = body && body.auth_proof;
      const row = subject ? state.subjects.get(subject) : null;
      if (row && proof && row.proof === proof) {
        if (body.account_id && body.account_id !== row.accountId) {
          return json(401, { error: 'unauthorized' });
        }
        return json(401, { error: 'unauthorized' });
      }
      const deleted = subject ? state.deletedSubjects.get(subject) : null;
      if (!deleted || !proof || deleted.proof !== proof) {
        return json(401, { error: 'unauthorized' });
      }
      if (body.account_id && body.account_id !== deleted.accountId) {
        return json(401, { error: 'unauthorized' });
      }
      return json(404, { error: 'not_found' });
    }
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
      if (m) m.delete(body.record_id);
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
      const m = state.records.get(accountId);
      const existing = m.get(body.record_id);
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
      let items = [...(state.records.get(accountId)?.values() || [])].sort((a, b) =>
        a.record_id < b.record_id ? -1 : 1
      );
      if (cursor) items = items.filter((r) => r.record_id > cursor);
      const page = items.slice(0, limit);
      const next = items.length > limit ? page[page.length - 1].record_id : null;
      return json(200, { records: page, next_cursor: next });
    }
    if (path === '/api/sync/account' && method === 'DELETE') {
      const row = state.subjects.get(body.auth_subject);
      if (!row) return json(401, { error: 'unauthorized' });
      if (!accountId || row.accountId !== accountId || row.proof !== body.auth_proof) {
        return json(401, { error: 'unauthorized' });
      }
      state.deletedSubjects.set(body.auth_subject, {
        accountId: row.accountId,
        proof: row.proof
      });
      state.keyWraps.delete(accountId);
      state.dekWraps.delete(accountId);
      state.records.delete(accountId);
      state.subjects.delete(body.auth_subject);
      state.sessions.delete(token);
      return json(200, { ok: true });
    }
    return json(404, { error: 'not_found' });
  }

  return { fetchFn, state };
}

async function main() {
  assertAscii(clientPath);
  assertAscii(path.join(root, 'scripts/smoke-sync-client.mjs'));

  const src = fs.readFileSync(clientPath, 'utf8');
  assert(!/\beval\b/.test(src), 'client must not eval');
  assert(!src.includes('Math.random'), 'client must not Math.random');
  assert(
    /resp\.error === 'conflict'[\s\S]{0,220}showFailure\(resp, 'conflict'\)[\s\S]{0,220}showConflictActions\(true\)[\s\S]{0,120}refresh\(/.test(
      src
    ),
    'conflict responses keep the conflict error and resolution actions visible'
  );
  assert(
    src.includes('changes.csi_sync_conflict'),
    'popup refreshes when the conflict snapshot is saved'
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  assert(manifest.version === '1.3.35', 'manifest version unchanged');
  const manifestSrc = fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8');
  assert(!manifestSrc.includes('csi-sync-client'), 'manifest does not list client');

  // -----------------------------------------------------------------------
  // Feature on, not yet opted in: zero network until register/login
  // -----------------------------------------------------------------------
  {
    let fetchCalls = 0;
    const { client, vault, chrome } = loadClient(makeChromeMock(), async () => {
      fetchCalls += 1;
      throw new Error('network should not run');
    });
    assert(client.isEnabled() === true, 'client feature flag on in release');
    const st = await client.status();
    assert(st.enabled === true, 'status.enabled true');
    assert(st.configured === false, 'not configured until opt-in');
    assert(st.loggedIn === false, 'not logged in until opt-in');
    assert(fetchCalls === 0, 'zero network before opt-in');

    client._testOnly.setEnabled(false);
    vault._testOnly.setEnabled(false);
    assert(client.isEnabled() === false, 'setEnabled(false) disables client');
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
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'local-export',
      updatedAt: 1,
      rev: 1
    };
    const localBundle = await client.exportPlaintextBundle({});
    assert(
      localBundle.records.some((row) => row.record_type === 'taste_profile' && row.payload && row.payload.note === 'local-export'),
      'export without caller records includes local synced stores'
    );
    assert(api.state.calls.length === beforeCalls, 'local export never hits network');

    const otherRec = await sc.generateRecoveryKey();
    let wrongDeleteFailed = false;
    try {
      await client.deleteSyncedData({ recoveryKey: otherRec.display });
    } catch (e) {
      wrongDeleteFailed = true;
    }
    assert(wrongDeleteFailed, 'wrong recovery key does not delete synced data');
    assert(await client._testOnly.loadMeta(), 'wrong recovery key keeps local sync meta');
    await client._testOnly.clearBearer();
    let sessionlessWrongFailed = false;
    try {
      await client.deleteSyncedData({ recoveryKey: otherRec.display });
    } catch (e) {
      sessionlessWrongFailed = true;
    }
    assert(sessionlessWrongFailed, 'wrong recovery key without a session does not delete synced data');
    assert(await client._testOnly.loadMeta(), 'wrong recovery key without a session keeps local sync meta');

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

    // Low-level download/decrypt stays in-process (not a popup runtime op).
    const downloaded = await client.downloadAndDecryptRecords({});
    assert(downloaded && downloaded.length >= 1, 'in-process decrypt uses vault DEKs');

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
    chromeStale.storage.local._store.csi_sync_client_meta = {
      account_id: reg.accountId,
      auth_subject: staleSubject,
      enabled_at: Date.now()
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
    chromeStale.storage.local._store.csi_sync_client_meta.auth_subject = staleSubject;
    const staleDelete = await stale.client.deleteSyncedData({ recoveryKey: newRecovery.display });
    assert(staleDelete.ok, 'delete retries the derived subject after a stale subject');
    const derivedSubject = await sc.deriveAuthSubject(
      await sc.decodeRecoveryKey(newRecovery.display)
    );
    assert(!api.state.subjects.has(derivedSubject), 'stale-subject delete removes the current subject');
    assert(
      !api.state.records.has(reg.accountId) || api.state.records.get(reg.accountId).size === 0,
      'stale-subject delete removes the account records'
    );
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

    assert(
      Object.prototype.hasOwnProperty.call(await client._testOnly.loadBases(), recordId),
      'profile base exists before delete'
    );
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    assert(
      !Object.prototype.hasOwnProperty.call(await client._testOnly.loadBases(), recordId),
      'deleted profile is cleared from merge bases'
    );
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
    const tombstonesAfterDelete = chrome.storage.local._store.csi_sync_client_tombstones || {};
    assert(
      !Object.prototype.hasOwnProperty.call(tombstonesAfterDelete, recordId),
      'sync clears a tombstone after the remote delete finishes'
    );

    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 2,
      rev: 2
    };
    await client.syncNow();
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

    const versionsBeforePeek = JSON.stringify(chrome.storage.local._store.csi_sync_client_versions || {});
    delete chrome.storage.local._store.csi_taste_profile;
    await client.downloadAndDecryptRecords();
    assert(
      JSON.stringify(chrome.storage.local._store.csi_sync_client_versions || {}) === versionsBeforePeek,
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

    const basesNow = await client._testOnly.loadBases();
    const baseProfile = basesNow[remoteRecreated.record_id];
    assert(baseProfile, 'deletion conflict leaves the synced profile base');
    assert(typeof baseProfile.note === 'string', 'synced profile base has a note to search for');
    const sealedRoot = chrome.storage.local._store.csi_sync_client_bases || {};
    const sealed = sealedRoot[reg.accountId];
    assert(sealed && sealed.enc === 1, 'merge bases are stored encrypted');
    assert(
      JSON.stringify(sealed).indexOf(baseProfile.note) === -1,
      'encrypted bases do not contain plaintext profile fields'
    );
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
    const limitResolved = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      { id: RUNTIME_ID }
    );
    assert(limitResolved && limitResolved.ok === true, 'keep local settles the oversized merged profile');
    await client.syncNow();
    assert(
      Object.keys(chrome.storage.local._store.csi_taste_profile.boughtBefore).length === 200,
      'settled oversized profile stays in sync'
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

  // Keep remote must not drop a local store that was never uploaded.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'synced-profile',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const uploaded = (await client.downloadRecords()).find((row) => row.dek_slot === 0);
    assert(uploaded, 'keep-remote fixture uploads the profile');
    const bearer = await client._testOnly.loadBearer();
    const watchKeys = await vault.getUnlockedSyncKeys();
    const remoteWatch = await sc.encryptRecord({
      dek: watchKeys.deks[4],
      accountId: (await client._testOnly.loadMeta()).account_id,
      recordId: webcrypto.randomUUID(),
      dekSlot: 4,
      keyVersion: watchKeys.dekKeyVersion,
      recordVersion: 1,
      recordType: 'saved_watch',
      schemaVersion: 1,
      payload: { items: ['remote-only'] }
    });
    const watchPut = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: remoteWatch.record_id,
        dek_slot: remoteWatch.dek_slot,
        key_version: remoteWatch.key_version,
        format_version: remoteWatch.format_version,
        record_version: remoteWatch.record_version,
        expected_record_version: 0,
        nonce: b64url(remoteWatch.nonce),
        ciphertext: b64url(remoteWatch.ciphertext)
      })
    });
    assert(watchPut.ok, 'keep-remote fixture stores a remote-only saved watch');
    const deletedRemote = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: uploaded.record_id,
        expected_record_version: uploaded.record_version
      })
    });
    assert(deletedRemote.ok, 'keep-remote fixture deletes the remote profile');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'edited-profile',
      updatedAt: 2,
      rev: 2
    };
    chrome.storage.local._store.csi_compare = {
      items: [{ id: 'never-uploaded' }],
      updatedAt: 3
    };
    const sender = { id: RUNTIME_ID };
    const conflicted = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(conflicted && conflicted.ok !== true && conflicted.error === 'conflict', 'edited profile conflicts with the remote deletion');
    const resolved = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'remote' } },
      sender
    );
    assert(resolved && resolved.ok === true, 'keep remote resolves the deletion conflict');
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'keep remote clears a previously synced store after a remote deletion'
    );
    assert(
      chrome.storage.local._store.csi_compare &&
        chrome.storage.local._store.csi_compare.items[0].id === 'never-uploaded',
      'keep remote leaves a local store that was never uploaded'
    );
    assert(
      chrome.storage.local._store.csi_saved_watch == null,
      'keep remote leaves an unrelated remote-only store for the next sync'
    );
    const remoteAfterResolve = await client.downloadRecords();
    assert(
      remoteAfterResolve.some((row) => row.record_id === remoteWatch.record_id),
      'keep remote does not delete an unrelated remote-only record'
    );
  }

  // A newer remote revision must be shown again before Keep local overwrites it.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const uploaded = (await client.downloadRecords())[0];
    const keys = await vault.getUnlockedSyncKeys();
    const bearer = await client._testOnly.loadBearer();
    async function putProfile(note, version, expected) {
      const encrypted = await sc.encryptRecord({
        dek: keys.deks[0],
        accountId: reg.accountId,
        recordId: uploaded.record_id,
        dekSlot: 0,
        keyVersion: keys.dekKeyVersion,
        recordVersion: version,
        recordType: 'taste_profile',
        schemaVersion: 1,
        payload: { goals: ['calm'], note: note, updatedAt: version, rev: version }
      });
      return api.fetchFn('https://cannabissage.app/api/sync/records', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + bearer.token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          record_id: encrypted.record_id,
          dek_slot: encrypted.dek_slot,
          key_version: encrypted.key_version,
          format_version: encrypted.format_version,
          record_version: encrypted.record_version,
          expected_record_version: expected,
          nonce: b64url(encrypted.nonce),
          ciphertext: b64url(encrypted.ciphertext)
        })
      });
    }
    const firstRemote = await putProfile('remote-one', uploaded.record_version + 1, uploaded.record_version);
    assert(firstRemote.ok, 'revision fixture stores the first remote edit');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'local-edit',
      updatedAt: 2,
      rev: 2
    };
    const sender = { id: RUNTIME_ID };
    const conflicted = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(conflicted && conflicted.error === 'conflict', 'divergent profile edits conflict');
    const secondRemote = await putProfile(
      'remote-two',
      uploaded.record_version + 2,
      uploaded.record_version + 1
    );
    assert(secondRemote.ok, 'revision fixture stores a newer remote edit');
    const stale = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      sender
    );
    assert(stale && stale.ok !== true && stale.error === 'conflict', 'keep local asks again after a newer remote revision');
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'local-edit',
      'stale keep local leaves the local edit in place'
    );
  }

  // A leftover delete marker for another account must not skip server delete.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_sync_delete_pending = {
      account_id: 'previous-account'
    };
    const deleted = await client.deleteSyncedData({ recoveryKey: recovery.display });
    const accountDeletes = api.state.calls.filter(function (call) {
      return String(call.url).indexOf('/api/sync/account') !== -1 && call.method === 'DELETE';
    }).length;
    assert(deleted.ok, 'delete continues when the leftover marker belongs to another account');
    assert(accountDeletes === 1, 'stale delete marker does not skip the server delete');
    assert(
      chrome.storage.local._store.csi_sync_delete_pending == null,
      'delete clears the stale marker'
    );
    assert(reg.accountId, 'stale-marker fixture registered an account');
  }

  // A rotated-away subject must not be treated as a deleted account.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const meta = await client._testOnly.loadMeta();
    const oldSubject = meta.auth_subject;
    const row = api.state.subjects.get(oldSubject);
    api.state.subjects.delete(oldSubject);
    api.state.subjects.set('ffffffffffffffffffffffffffffffff', row);
    api.state.sessions.clear();
    await client._testOnly.clearBearer();
    let rotatedDeleteFailed = false;
    try {
      await client.deleteSyncedData({ recoveryKey: recovery.display });
    } catch (e) {
      rotatedDeleteFailed = true;
    }
    assert(rotatedDeleteFailed, 'delete with a rotated-away subject does not report success');
    assert(await client._testOnly.loadMeta(), 'rotated-away subject keeps local sync meta');
    assert(reg.accountId, 'rotated-subject fixture registered an account');
  }

  // A conflict snapshot from another account must not block resolution.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    chrome.storage.local._store.csi_sync_conflict = {
      account_id: 'other-account',
      versions: { taste_profile: 1 }
    };
    const staleChoice = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      { id: RUNTIME_ID }
    );
    assert(
      staleChoice && staleChoice.ok !== true && staleChoice.error === 'conflict',
      'stale conflict snapshot asks for a new choice'
    );
    assert(
      chrome.storage.local._store.csi_sync_conflict &&
        chrome.storage.local._store.csi_sync_conflict.account_id !== 'other-account',
      'stale conflict snapshot is replaced for the current account'
    );
  }

  // A locked vault must not report profile sync cleanup as finished.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const uploaded = (await client.downloadRecords())[0];
    delete chrome.storage.local._store.csi_taste_profile;
    await vault.lock();
    let lockedForget = false;
    try {
      await client.forgetRecordType('taste_profile');
    } catch (e) {
      lockedForget = !!(e && e.message === 'locked');
    }
    assert(lockedForget, 'locked vault refuses to finish profile sync cleanup');
    const unlocked = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked && unlocked.unlocked, 'vault unlocks after locked profile cleanup');
    await client.status();
    assert(
      !Object.prototype.hasOwnProperty.call(await client._testOnly.loadBases(), uploaded.record_id),
      'unlock finishes clearing the deleted profile merge base'
    );
  }

  // A newer remote key wrap is a wrap conflict, not a record choice.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await client.syncLocalWraps();
    const wraps = api.state.keyWraps.get(reg.accountId);
    const first = wraps && wraps.values().next().value;
    assert(first, 'wrap conflict fixture has a remote wrap');
    wraps.set(first.wrap_id, Object.assign({}, first, { key_version: first.key_version + 1 }));
    const sender = { id: RUNTIME_ID };
    const conflicted = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(conflicted && conflicted.error === 'wrap_conflict', 'newer remote wrap reports wrap_conflict');
    const resolved = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      sender
    );
    assert(
      resolved && resolved.ok !== true && resolved.error === 'wrap_conflict',
      'keep local does not succeed while a key-wrap conflict remains'
    );
  }

  // An unavailable sync API must not be treated as a confirmed deletion.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const fetchFn = async function (url, init) {
      if (String(url).indexOf('/api/sync/account') !== -1 && init && init.method === 'DELETE') {
        return {
          ok: false,
          status: 404,
          headers: { get: function () { return null; } },
          text: async function () {
            return JSON.stringify({ error: 'unavailable' });
          }
        };
      }
      return api.fetchFn(url, init);
    };
    const { client, vault, crypto: sc } = loadClient(chrome, fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    let unavailableDeleteFailed = false;
    try {
      await client.deleteSyncedData({ recoveryKey: recovery.display });
    } catch (e) {
      unavailableDeleteFailed = true;
    }
    assert(unavailableDeleteFailed, 'unavailable delete does not report success');
    assert(await client._testOnly.loadMeta(), 'unavailable delete keeps local sync meta');
  }

  // A 5xx before the server deletes must not purge local sync state.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    let deleteCalls = 0;
    const fetchFn = async function (url, init) {
      if (String(url).indexOf('/api/sync/account') !== -1 && init && init.method === 'DELETE') {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          // Fail before the mock applies the delete.
          return {
            ok: false,
            status: 500,
            headers: { get: function () { return null; } },
            text: async function () {
              return JSON.stringify({ error: 'server' });
            }
          };
        }
      }
      return api.fetchFn(url, init);
    };
    const { client, vault, crypto: sc } = loadClient(chrome, fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    let firstFailed = false;
    try {
      await client.deleteSyncedData({
        recoveryKey: recovery.display,
        vaultRecoveryKey: setup.recoveryDisplay,
        passphrase: PASSPHRASE
      });
    } catch (e) {
      firstFailed = true;
    }
    const attempt = chrome.storage.local._store.csi_sync_delete_attempt;
    assert(firstFailed, '5xx delete does not report success');
    assert(attempt && attempt.account_id === reg.accountId, '5xx delete records the account id');
    assert(await client._testOnly.loadMeta(), '5xx delete keeps local sync meta');
    assert(
      chrome.storage.local._store.csi_sync_delete_pending == null,
      '5xx delete does not mark the account as confirmed deleted'
    );
    assert(
      [...api.state.subjects.values()].some(function (row) {
        return row.accountId === reg.accountId;
      }),
      '5xx delete leaves the server account'
    );
    const retry = await client.deleteSyncedData({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    assert(retry && retry.ok, 'retry deletes after a prior 5xx');
    assert(!(await client._testOnly.loadMeta()), 'successful retry clears local sync meta');
    assert(
      ![...api.state.subjects.values()].some(function (row) {
        return row.accountId === reg.accountId;
      }),
      'successful retry removes the server account'
    );
  }

  // Keep local must drop the tombstone it just consumed.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const uploaded = (await client.downloadRecords())[0];
    delete chrome.storage.local._store.csi_taste_profile;
    await client.forgetRecordType('taste_profile');
    const keys = await vault.getUnlockedSyncKeys();
    const encrypted = await sc.encryptRecord({
      dek: keys.deks[0],
      accountId: reg.accountId,
      recordId: uploaded.record_id,
      dekSlot: 0,
      keyVersion: keys.dekKeyVersion,
      recordVersion: uploaded.record_version + 1,
      recordType: 'taste_profile',
      schemaVersion: 1,
      payload: { goals: ['calm'], note: 'remote-edit', updatedAt: 2, rev: 2 }
    });
    const bearer = await client._testOnly.loadBearer();
    const remoteEdit = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: encrypted.record_id,
        dek_slot: encrypted.dek_slot,
        key_version: encrypted.key_version,
        format_version: encrypted.format_version,
        record_version: encrypted.record_version,
        expected_record_version: uploaded.record_version,
        nonce: b64url(encrypted.nonce),
        ciphertext: b64url(encrypted.ciphertext)
      })
    });
    assert(remoteEdit.ok, 'tombstone fixture stores a remote edit');
    await assertRejects(() => client.syncNow(), 'local delete against a remote edit conflicts');
    const kept = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      { id: RUNTIME_ID }
    );
    assert(kept && kept.ok === true, 'keep local finishes the local profile delete');
    const tombRoot = chrome.storage.local._store.csi_sync_client_tombstones || {};
    const tombstones = tombRoot[reg.accountId] || {};
    assert(tombstones[uploaded.record_id] == null, 'keep local drops the consumed tombstone');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'new-profile',
      updatedAt: 3,
      rev: 3
    };
    await client.syncNow();
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'new-profile',
      'a new profile after keep local uploads without another conflict'
    );
  }

  // Recovery must not replace an unreadable merge-base seal with an empty map.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'kept-base',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const sealedRoot = chrome.storage.local._store.csi_sync_client_bases;
    const sealed = sealedRoot[reg.accountId];
    const before = sealed.ciphertext;
    sealed.dek_key_version = (sealed.dek_key_version || 1) + 1;
    chrome.storage.local._store.csi_sync_client_rotation_rollback = {
      previousUmkWraps: [{ wrap_id: 'stale-wrap', key_version: 1 }]
    };
    await client._testOnly.recoverCommittedRotation();
    const after = chrome.storage.local._store.csi_sync_client_bases[reg.accountId];
    assert(after && after.ciphertext === before, 'rotation recovery keeps the previous merge-base seal');
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'kept-base',
      'rotation recovery leaves the local profile in place'
    );
  }

  // A choice applies only to the conflicts captured for that choice.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base',
      updatedAt: 1,
      rev: 1
    };
    chrome.storage.local._store.csi_compare = ['base-item'];
    await client.syncNow();
    const records = await client.downloadAndDecryptRecords();
    const profileRow = records.find((row) => row.record_type === 'taste_profile');
    const compareRow = records.find((row) => row.record_type === 'compare');
    const keys = await vault.getUnlockedSyncKeys();
    const bearer = await client._testOnly.loadBearer();
    async function putRemote(row, recordType, payload) {
      const encrypted = await sc.encryptRecord({
        dek: keys.deks[row.dek_slot],
        accountId: reg.accountId,
        recordId: row.record_id,
        dekSlot: row.dek_slot,
        keyVersion: keys.dekKeyVersion,
        recordVersion: row.record_version + 1,
        recordType: recordType,
        schemaVersion: 1,
        payload: payload
      });
      return api.fetchFn('https://cannabissage.app/api/sync/records', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + bearer.token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          record_id: encrypted.record_id,
          dek_slot: encrypted.dek_slot,
          key_version: encrypted.key_version,
          format_version: encrypted.format_version,
          record_version: encrypted.record_version,
          expected_record_version: row.record_version,
          nonce: b64url(encrypted.nonce),
          ciphertext: b64url(encrypted.ciphertext)
        })
      });
    }
    const remoteProfile = await putRemote(profileRow, 'taste_profile', {
      goals: ['calm'],
      note: 'remote-profile',
      updatedAt: 2,
      rev: 2
    });
    assert(remoteProfile.ok, 'choice fixture stores the remote profile edit');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'local-profile',
      updatedAt: 2,
      rev: 2
    };
    const sender = { id: RUNTIME_ID };
    const firstConflict = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(firstConflict && firstConflict.error === 'conflict', 'profile edit conflicts before the later compare edit');
    const remoteCompare = await putRemote(compareRow, 'compare', ['remote-item']);
    assert(remoteCompare.ok, 'choice fixture stores the later remote compare edit');
    chrome.storage.local._store.csi_compare = ['local-item'];
    const lateChoice = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'remote' } },
      sender
    );
    assert(lateChoice && lateChoice.error === 'conflict', 'keep remote asks again after a new compare conflict');
    assert(
      chrome.storage.local._store.csi_compare[0] === 'local-item',
      'keep remote leaves the later local compare edit in place'
    );
  }

  // A recreated remote record invalidates a version-1 conflict choice.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'local-one',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const uploaded = (await client.downloadRecords())[0];
    const keys = await vault.getUnlockedSyncKeys();
    const bearer = await client._testOnly.loadBearer();
    const remoteOne = await sc.encryptRecord({
      dek: keys.deks[0],
      accountId: reg.accountId,
      recordId: uploaded.record_id,
      dekSlot: 0,
      keyVersion: keys.dekKeyVersion,
      recordVersion: 2,
      recordType: 'taste_profile',
      schemaVersion: 1,
      payload: { goals: ['calm'], note: 'remote-one', updatedAt: 2, rev: 2 }
    });
    const firstPut = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: remoteOne.record_id,
        dek_slot: remoteOne.dek_slot,
        key_version: remoteOne.key_version,
        format_version: remoteOne.format_version,
        record_version: remoteOne.record_version,
        expected_record_version: 1,
        nonce: b64url(remoteOne.nonce),
        ciphertext: b64url(remoteOne.ciphertext)
      })
    });
    assert(firstPut.ok, 'recreate fixture stores the first remote edit');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'local-two',
      updatedAt: 3,
      rev: 3
    };
    const sender = { id: RUNTIME_ID };
    const conflicted = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(conflicted && conflicted.error === 'conflict', 'recreate fixture starts from a profile conflict');
    const deleted = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: uploaded.record_id,
        expected_record_version: 2
      })
    });
    assert(deleted.ok, 'recreate fixture deletes the conflicted remote record');
    const recreated = await sc.encryptRecord({
      dek: keys.deks[0],
      accountId: reg.accountId,
      recordId: uploaded.record_id,
      dekSlot: 0,
      keyVersion: keys.dekKeyVersion,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 1,
      payload: { goals: ['calm'], note: 'remote-recreated', updatedAt: 4, rev: 4 }
    });
    const recreatePut = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: recreated.record_id,
        dek_slot: recreated.dek_slot,
        key_version: recreated.key_version,
        format_version: recreated.format_version,
        record_version: 1,
        expected_record_version: 0,
        nonce: b64url(recreated.nonce),
        ciphertext: b64url(recreated.ciphertext)
      })
    });
    assert(recreatePut.ok, 'recreate fixture stores a new version-1 record');
    const stale = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      sender
    );
    assert(stale && stale.error === 'conflict', 'keep local asks again after the remote record is recreated');
    const remoteAfter = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_id === uploaded.record_id
    );
    assert(
      remoteAfter && remoteAfter.payload.note === 'remote-recreated',
      'stale keep local does not overwrite the recreated record'
    );
  }

  // Deterministic record ids + expected_version 0 would recreate a deleted
  // remote row after logout clears local sync meta. Post-login reconcile must
  // surface that as a conflict instead of a silent upload.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'pre-logout',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const tasteRow = (await client.downloadRecords()).find((row) => row.record_id);
    assert(tasteRow && tasteRow.record_id, 'profile uploaded before logout');
    const recordId = tasteRow.record_id;
    const bearer = await client._testOnly.loadBearer();
    const deleted = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: recordId,
        expected_record_version: tasteRow.record_version
      })
    });
    assert(deleted.ok, 'remote profile deleted while this device still has a session');
    // Prove create rules: expected_version 0 inserts when that deterministic id is free.
    const resurrectProbe = await api.fetchFn('https://cannabissage.app/api/sync/records', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + bearer.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        record_id: recordId,
        dek_slot: tasteRow.dek_slot,
        key_version: tasteRow.key_version,
        format_version: tasteRow.format_version || 1,
        record_version: 1,
        expected_record_version: 0,
        nonce: tasteRow.nonce,
        ciphertext: tasteRow.ciphertext
      })
    });
    assert(resurrectProbe.ok, 'expected_version 0 recreates the same record id after delete');
    api.state.records.get(reg.accountId).delete(recordId);
    assert(
      !api.state.records.get(reg.accountId).has(recordId),
      'remote profile deleted again before logout'
    );
    await client.logout();
    assert(
      chrome.storage.local._store.csi_taste_profile.note === 'pre-logout',
      'logout keeps the local taste profile'
    );
    assert(!(await client._testOnly.loadMeta()), 'logout clears local sync meta');
    await client.login({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const metaAfterLogin = await client._testOnly.loadMeta();
    assert(metaAfterLogin && metaAfterLogin.reconcile_pending, 'login marks reconcile pending');
    const sender = { id: RUNTIME_ID };
    const conflicted = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(
      conflicted && conflicted.error === 'conflict',
      'post-logout local profile does not silently recreate a deleted remote'
    );
    assert(
      !api.state.records.get(reg.accountId).has(recordId),
      'conflict leaves the remote deletion in place'
    );
    const keptLocal = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      sender
    );
    assert(keptLocal && keptLocal.ok === true, 'keep local resolves the resurrection conflict');
    const metaAfterResolve = await client._testOnly.loadMeta();
    assert(
      metaAfterResolve && metaAfterResolve.reconcile_pending,
      'resolve leaves reconcile pending until a full Sync now'
    );
    const restored = (await client.downloadAndDecryptRecords()).find(
      (row) => row.record_type === 'taste_profile'
    );
    assert(
      restored && restored.payload.note === 'pre-logout',
      'keep local uploads the local profile after reconcile'
    );
    await client.syncNow();
    const metaAfterSync = await client._testOnly.loadMeta();
    assert(
      metaAfterSync && !metaAfterSync.reconcile_pending,
      'successful Sync now clears reconcile pending'
    );
    const st = await client.status();
    assert(st.lastSuccessfulSyncAt, 'status reports last successful sync after Sync now');
    assert(st.hasUnsyncedLocalChanges === false, 'status reports no pending local changes');
  }

  // Opposite one-sided post-login conflicts must be resolved one store at a time.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_compare = [{ id: 'remote-compare', name: 'Remote' }];
    await client.syncNow();
    await client.logout();
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['local-only'],
      note: 'post-logout-local',
      updatedAt: 2,
      rev: 2
    };
    delete chrome.storage.local._store.csi_compare;
    await client.login({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const sender = { id: RUNTIME_ID };
    const firstConflict = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(
      firstConflict && firstConflict.error === 'conflict',
      'post-login opposite stores conflict instead of silent upload or restore'
    );
    const snap1 = chrome.storage.local._store.csi_sync_conflict;
    assert(
      snap1 && snap1.versions && Object.keys(snap1.versions).length === 1,
      'reconcile snapshots one store per round'
    );
    assert(
      Object.prototype.hasOwnProperty.call(snap1.versions, 'taste_profile'),
      'first round conflicts on the earlier local-only profile store'
    );
    const keptLocal = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'local' } },
      sender
    );
    assert(keptLocal && keptLocal.ok === true, 'first-round keep local succeeds');
    assert(
      chrome.storage.local._store.csi_taste_profile &&
        chrome.storage.local._store.csi_taste_profile.note === 'post-logout-local',
      'keep local preserves the local-only profile'
    );
    assert(
      chrome.storage.local._store.csi_compare == null,
      'keep local does not restore remote compare in the same round'
    );
    const afterKeepLocal = await client.downloadAndDecryptRecords();
    assert(
      afterKeepLocal.some((row) => row.record_type === 'taste_profile'),
      'keep local uploads the local-only profile'
    );
    assert(
      afterKeepLocal.some((row) => row.record_type === 'compare'),
      'keep local does not delete the remote-only compare'
    );
    const secondConflict = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(
      secondConflict && secondConflict.error === 'conflict',
      'remaining opposite store still conflicts on the next Sync now'
    );
    const snap2 = chrome.storage.local._store.csi_sync_conflict;
    assert(
      snap2 &&
        snap2.versions &&
        Object.keys(snap2.versions).length === 1 &&
        Object.prototype.hasOwnProperty.call(snap2.versions, 'compare'),
      'second round conflicts on the remote-only compare store'
    );
    const keptRemote = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'remote' } },
      sender
    );
    assert(keptRemote && keptRemote.ok === true, 'second-round keep remote succeeds');
    await client.syncNow();
    assert(
      chrome.storage.local._store.csi_taste_profile &&
        chrome.storage.local._store.csi_taste_profile.note === 'post-logout-local',
      'final state keeps the local profile after both rounds'
    );
    assert(
      Array.isArray(chrome.storage.local._store.csi_compare) &&
        chrome.storage.local._store.csi_compare[0].id === 'remote-compare',
      'final state restores remote compare after keep remote'
    );
    void reg;
  }

  // Local deletion while signed out must not silently restore remote on login.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['focus'],
      note: 'signed-out-delete',
      updatedAt: 2,
      rev: 2
    };
    await client.syncNow();
    await client.logout();
    delete chrome.storage.local._store.csi_taste_profile;
    await client.login({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const sender = { id: RUNTIME_ID };
    const conflicted = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'syncNow', payload: {} },
      sender
    );
    assert(
      conflicted && conflicted.error === 'conflict',
      'local delete while signed out conflicts with remote on login'
    );
    assert(
      chrome.storage.local._store.csi_taste_profile == null,
      'conflict keeps the local profile cleared'
    );
    const keptRemote = await client.handleRuntimeMessage(
      { type: 'CSI_SYNC_CLIENT', op: 'resolveSyncConflict', payload: { choice: 'remote' } },
      sender
    );
    assert(keptRemote && keptRemote.ok === true, 'keep remote resolves the signed-out delete conflict');
    assert(
      chrome.storage.local._store.csi_taste_profile &&
        chrome.storage.local._store.csi_taste_profile.note === 'signed-out-delete',
      'keep remote restores the remote profile'
    );
  }

  // Confirmed delete pending survives logout and finishes without a live subject.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'pre-delete',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const deleted = await client.deleteSyncedData({ recoveryKey: recovery.display });
    assert(deleted && deleted.ok, 'delete synced data succeeds');
    const probe = await api.fetchFn('https://cannabissage.app/api/sync/account', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account_id: reg.accountId,
        auth_subject: reg.authSubject,
        auth_proof: await client._testOnly.deriveProofB64(recovery.display)
      })
    });
    assert(probe.status === 404, 'sessionless delete confirms a wiped account with subject+proof');
    await client._testOnly.saveDeletePending(reg.accountId, { confirmed: true });
    await client.logout();
    const pendingAfterLogout = await client._testOnly.loadDeletePending();
    assert(
      pendingAfterLogout &&
        pendingAfterLogout.confirmed === true &&
        pendingAfterLogout.account_id === reg.accountId,
      'confirmed delete pending survives logout'
    );
    const finished = await client.deleteSyncedData({ recoveryKey: recovery.display });
    assert(finished && finished.ok, 'confirmed pending finishes offline after logout');
    assert(
      chrome.storage.local._store.csi_sync_delete_pending == null,
      'finished purge clears the confirmed marker'
    );
  }

  // Confirmed pending with leftover meta is finished on the next login settle.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_sync_client_bases = {
      [reg.accountId]: { leftover: true }
    };
    chrome.storage.local._store.csi_sync_delete_pending = {
      account_id: reg.accountId,
      confirmed: true
    };
    assert(await client._testOnly.loadMeta(), 'confirmed-pending fixture keeps meta');
    await client.login({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    assert(
      chrome.storage.local._store.csi_sync_delete_pending == null,
      'login clears the confirmed marker after finishing the purge'
    );
    assert(
      chrome.storage.local._store.csi_sync_client_bases == null ||
        !Object.prototype.hasOwnProperty.call(
          chrome.storage.local._store.csi_sync_client_bases || {},
          reg.accountId
        ),
      'login settle clears leftover sync bases from the confirmed purge'
    );
    assert(await client._testOnly.loadMeta(), 'login recreates meta after settling the purge');
  }

  // A successful Sync now must clear a leftover conflict snapshot.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'synced',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    chrome.storage.local._store.csi_sync_conflict = {
      account_id: reg.accountId,
      versions: {
        taste_profile: { record_id: 'stale', record_version: 1, nonce: null }
      }
    };
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'synced',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    assert(
      chrome.storage.local._store.csi_sync_conflict == null,
      'successful Sync now clears a leftover conflict snapshot'
    );
    const st = await client.status();
    assert(
      !st.conflictStoreTypes || st.conflictStoreTypes.length === 0,
      'status does not expose a cleared conflict snapshot'
    );
  }

  // Staged merge bases must not overwrite newer live bases under the current key.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['live'],
      note: 'live-base',
      updatedAt: 2,
      rev: 2
    };
    await client.syncNow();
    const liveBefore = JSON.stringify(chrome.storage.local._store.csi_sync_client_bases[reg.accountId]);
    const liveBases = await client._testOnly.loadBases();
    const staleBases = {};
    Object.keys(liveBases).forEach(function (id) {
      staleBases[id] = { goals: ['stale'], note: 'staged-older', updatedAt: 1, rev: 1 };
    });
    await client._testOnly.savePendingBases(staleBases);
    const restored = await client._testOnly.restoreBasesAfterRotation();
    assert(restored === true, 'restore skips when live bases are already current');
    const liveAfter = JSON.stringify(chrome.storage.local._store.csi_sync_client_bases[reg.accountId]);
    assert(liveAfter === liveBefore, 'restore does not overwrite newer live bases');
    assert(
      chrome.storage.local._store.csi_sync_client_bases_pending == null ||
        !Object.prototype.hasOwnProperty.call(
          chrome.storage.local._store.csi_sync_client_bases_pending || {},
          reg.accountId
        ),
      'restore clears staged pending bases after skipping'
    );
  }

  // A readable but partial live seal must not discard the complete staged bases.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'full-bases',
      updatedAt: 1,
      rev: 1
    };
    chrome.storage.local._store.csi_compare = ['sku-a'];
    await client.syncNow();
    const fullBases = await client._testOnly.loadBases();
    assert(Object.keys(fullBases).length >= 2, 'sync stored bases for more than one store');
    await client._testOnly.savePendingBases(fullBases);
    const firstId = Object.keys(fullBases)[0];
    const partial = {};
    partial[firstId] = fullBases[firstId];
    await client._testOnly.saveBases(partial);
    const restored = await client._testOnly.restoreBasesAfterRotation();
    assert(restored === true, 'restore promotes staged bases over a partial live seal');
    const after = await client._testOnly.loadBases();
    assert(
      Object.keys(after).length === Object.keys(fullBases).length,
      'partial live seal does not drop staged merge bases'
    );
    assert(
      chrome.storage.local._store.csi_sync_client_bases_pending == null ||
        !Object.prototype.hasOwnProperty.call(
          chrome.storage.local._store.csi_sync_client_bases_pending || {},
          reg.accountId
        ),
      'restore clears staged pending bases after promotion'
    );
  }

  // An unreadable live seal must not be treated as an empty base map.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'sealed-bases',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const sealed = chrome.storage.local._store.csi_sync_client_bases[reg.accountId];
    sealed.dek_key_version = (sealed.dek_key_version || 1) + 1;
    await assertRejects(
      () => client._testOnly.loadBases(),
      'unreadable merge bases are not loaded as an empty map'
    );
  }

  // Equal live and staged key counts must still promote when a staged id is missing.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'equal-count',
      updatedAt: 1,
      rev: 1
    };
    chrome.storage.local._store.csi_compare = ['sku-a'];
    await client.syncNow();
    const fullBases = await client._testOnly.loadBases();
    const ids = Object.keys(fullBases);
    assert(ids.length >= 2, 'sync stored bases for the equal-count restore case');
    await client._testOnly.savePendingBases(fullBases);
    const swapped = {};
    swapped[ids[0]] = fullBases[ids[0]];
    swapped['missing-staged-id'] = { goals: ['other'], note: 'not-staged', updatedAt: 1, rev: 1 };
    await client._testOnly.saveBases(swapped);
    const restored = await client._testOnly.restoreBasesAfterRotation();
    assert(restored === true, 'restore promotes staged bases when live keys differ');
    const after = await client._testOnly.loadBases();
    assert(
      Object.prototype.hasOwnProperty.call(after, ids[1]),
      'equal key counts do not drop a staged record id'
    );
  }

  // A leftover pending seal with readable live bases must not trap Sync now.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'leftover-pending',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const liveBases = await client._testOnly.loadBases();
    await client._testOnly.savePendingBases(liveBases);
    delete chrome.storage.local._store.csi_sync_client_rotation_rollback;
    const synced = await client.syncNow();
    assert(synced && synced.ok === true, 'Sync now proceeds after an abandoned pending seal');
    assert(
      chrome.storage.local._store.csi_sync_client_bases_pending == null ||
        !Object.prototype.hasOwnProperty.call(
          chrome.storage.local._store.csi_sync_client_bases_pending || {},
          reg.accountId
        ),
      'Sync now clears an abandoned pending seal'
    );
  }

  // Queued profile cleanup must wait until staged bases are promoted.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'queued-forget',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const remote = await client.downloadRecords();
    const recordId = remote[0].record_id;
    const liveBases = await client._testOnly.loadBases();
    await client._testOnly.savePendingBases(liveBases);
    const sealed = chrome.storage.local._store.csi_sync_client_bases[reg.accountId];
    sealed.dek_key_version = (sealed.dek_key_version || 1) + 1;
    chrome.storage.local._store.csi_sync_client_rotation_rollback = {
      previousUmkWraps: [{ wrap_id: 'stale-wrap', key_version: 1 }]
    };
    chrome.storage.local._store.csi_sync_forget_pending = {
      account_id: reg.accountId,
      record_ids: [recordId]
    };
    const synced = await client.syncNow();
    assert(synced && synced.ok === true, 'Sync now recovers staged bases before queued profile cleanup');
    assert(
      chrome.storage.local._store.csi_sync_forget_pending == null,
      'queued profile cleanup finishes after staged bases are restored'
    );
    assert(
      Object.prototype.hasOwnProperty.call(await client._testOnly.loadBases(), recordId),
      'Sync now can rewrite merge bases after queued cleanup'
    );
  }

  // Login after another device rotates keys must re-encrypt local merge bases.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'pre-remote-rotate',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const staleStore = structuredClone(chrome.storage.local._store);
    const newRecovery = await sc.generateRecoveryKey();
    const rotated = await client.rotateAuthProof({
      currentRecoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      newRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(rotated && rotated.ok, 'remote device rotation succeeds');

    const chromeStale = makeChromeMock();
    Object.keys(staleStore).forEach(function (key) {
      chromeStale.storage.local._store[key] = staleStore[key];
    });
    const stale = loadClient(chromeStale, api.fetchFn);
    stale.client._testOnly.setEnabled(true);
    stale.vault._testOnly.setEnabled(true);
    const unlocked = await stale.vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked && unlocked.unlocked, 'stale device unlocks with the previous vault keys');
    await stale.client.login({
      recoveryKey: newRecovery.display,
      vaultRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    const staleMeta = stale.vault._testOnly.getMeta();
    assert(
      staleMeta && staleMeta.umk_key_version > 1,
      'login adopts the remote vault generation ' + (staleMeta && staleMeta.umk_key_version)
    );
    const rebased = await stale.client._testOnly.loadBases();
    assert(Object.keys(rebased).length >= 1, 'login re-encrypts merge bases after a remote rotation');
    const synced = await stale.client.syncNow();
    assert(synced && synced.ok === true, 'Sync now works after adopting a remote key rotation');
    assert(reg.accountId, 'remote rotation fixture keeps the account id');
  }

  // Login must keep reconcile_pending when remote adoption cannot read old bases.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'rebase-login',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const staleStore = structuredClone(chrome.storage.local._store);
    const newRecovery = await sc.generateRecoveryKey();
    const rotated = await client.rotateAuthProof({
      currentRecoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      newRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(rotated && rotated.ok, 'remote rotation for rebase-login fixture succeeds');

    const chromeStale = makeChromeMock();
    Object.keys(staleStore).forEach(function (key) {
      chromeStale.storage.local._store[key] = staleStore[key];
    });
    const staleSeal = chromeStale.storage.local._store.csi_sync_client_bases[reg.accountId];
    staleSeal.dek_key_version = (staleSeal.dek_key_version || 1) + 7;
    const stale = loadClient(chromeStale, api.fetchFn);
    stale.client._testOnly.setEnabled(true);
    stale.vault._testOnly.setEnabled(true);
    await stale.vault.unlockWithPassphrase(PASSPHRASE);
    await stale.client.login({
      recoveryKey: newRecovery.display,
      vaultRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    const metaAfter = await stale.client._testOnly.loadMeta();
    assert(
      metaAfter && metaAfter.reconcile_pending,
      'login keeps reconcile pending after unreadable bases are rebased'
    );
    assert(
      metaAfter.record_ids && Object.keys(metaAfter.record_ids).length >= 1,
      'rebase-login fixture still has record ids'
    );
  }

  // Sign-in after logout must adopt a newer remote generation without an account id.
  {
    const api = makeMockApi();
    const chromeA = makeChromeMock();
    const deviceA = loadClient(chromeA, api.fetchFn);
    deviceA.client._testOnly.setEnabled(true);
    deviceA.vault._testOnly.setEnabled(true);
    const setupA = await unlockVault(deviceA.vault);
    const recovery = await deviceA.crypto.generateRecoveryKey();
    const reg = await deviceA.client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setupA.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chromeA.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'device-a',
      updatedAt: 1,
      rev: 1
    };
    await deviceA.client.syncNow();

    const chromeB = makeChromeMock();
    const deviceB = loadClient(chromeB, api.fetchFn);
    deviceB.client._testOnly.setEnabled(true);
    deviceB.vault._testOnly.setEnabled(true);
    await deviceB.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: setupA.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await deviceB.client.logout();
    assert(!(await deviceB.client._testOnly.loadMeta()), 'logout clears device B sync meta');

    const newRecovery = await deviceA.crypto.generateRecoveryKey();
    const rotated = await deviceA.client.rotateAuthProof({
      currentRecoveryKey: recovery.display,
      vaultRecoveryKey: setupA.recoveryDisplay,
      newRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(rotated && rotated.ok, 'device A rotates keys while device B is signed out');

    await deviceB.client.login({
      recoveryKey: newRecovery.display,
      vaultRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    const metaB = await deviceB.client._testOnly.loadMeta();
    assert(metaB && metaB.account_id === reg.accountId, 'post-logout login stores the account id');
    const vaultB = deviceB.vault._testOnly.getMeta();
    assert(
      vaultB && vaultB.umk_key_version > 1,
      'post-logout login adopts the remote vault generation'
    );
  }

  // A leftover staged seal must not replace live bases that dropped a staged id.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'stale-pending',
      updatedAt: 1,
      rev: 1
    };
    chrome.storage.local._store.csi_compare = ['sku-a'];
    await client.syncNow();
    const fullBases = await client._testOnly.loadBases();
    const ids = Object.keys(fullBases);
    assert(ids.length >= 2, 'stale pending fixture has two merge bases');
    await client._testOnly.savePendingBases(fullBases);
    const newerLive = {};
    newerLive[ids[0]] = fullBases[ids[0]];
    await client._testOnly.saveBases(newerLive);
    delete chrome.storage.local._store.csi_sync_client_rotation_rollback;
    await client._testOnly.recoverCommittedRotation();
    const after = await client._testOnly.loadBases();
    assert(
      !Object.prototype.hasOwnProperty.call(after, ids[1]),
      'recovery does not restore a staged id that live bases already dropped'
    );
    assert(
      Object.prototype.hasOwnProperty.call(
        chrome.storage.local._store.csi_sync_client_bases_pending || {},
        reg.accountId
      ),
      'staged bases stay until live bases cover them'
    );
    const synced = await client.syncNow();
    assert(synced && synced.ok === true, 'Sync now proceeds with readable live bases');
  }

  // Disabled wrap routes must not clear a leftover rotation cleanup marker.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    let apiDisabled = false;
    const fetchFn = async function (url, init) {
      const path = new URL(url).pathname;
      if (
        apiDisabled &&
        (path === '/api/sync/key-wraps' || path === '/api/sync/dek-wraps')
      ) {
        return {
          ok: false,
          status: 404,
          async text() {
            return JSON.stringify({ error: 'not_found' });
          }
        };
      }
      return api.fetchFn(url, init);
    };
    const { client, vault, crypto: sc } = loadClient(chrome, fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await client.syncNow();
    chrome.storage.local._store.csi_sync_client_rotation_cleanup = {
      account_id: reg.accountId,
      previousUmkWraps: [{ wrap_id: 'old-wrap', key_version: 1 }],
      previousDekWraps: []
    };
    chrome.storage.local._store.csi_sync_client_rotation_rollback = {
      previousUmkWraps: [{ wrap_id: 'old-wrap', key_version: 1 }]
    };
    apiDisabled = true;
    await client.status();
    assert(
      chrome.storage.local._store.csi_sync_client_rotation_cleanup &&
        chrome.storage.local._store.csi_sync_client_rotation_cleanup.account_id === reg.accountId,
      'status does not clear rotation cleanup when wrap routes return 404'
    );
  }

  // Readable live bases must not be blocked by an unreadable leftover staged seal.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'unreadable-pending',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const liveBases = await client._testOnly.loadBases();
    await client._testOnly.savePendingBases(liveBases);
    const pendingSeal = chrome.storage.local._store.csi_sync_client_bases_pending[reg.accountId];
    pendingSeal.dek_key_version = (pendingSeal.dek_key_version || 1) + 3;
    delete chrome.storage.local._store.csi_sync_client_rotation_rollback;
    const synced = await client.syncNow();
    assert(synced && synced.ok === true, 'Sync now proceeds when a leftover staged seal cannot be opened');
    const loggedOut = await client.logout();
    assert(loggedOut && loggedOut.ok === true, 'sign-out proceeds when a leftover staged seal cannot be opened');
  }

  // A live seal with the current key version still needs a staged restore if it cannot decrypt.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'corrupt-live',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    const liveBases = await client._testOnly.loadBases();
    const ids = Object.keys(liveBases);
    assert(ids.length >= 1, 'corrupt live fixture stored a merge base');
    await client._testOnly.savePendingBases(liveBases);
    const liveSeal = chrome.storage.local._store.csi_sync_client_bases[reg.accountId];
    liveSeal.ciphertext = 'AAAA';
    delete chrome.storage.local._store.csi_sync_client_rotation_rollback;
    await client._testOnly.recoverCommittedRotation();
    const restored = await client._testOnly.loadBases();
    assert(
      Object.prototype.hasOwnProperty.call(restored, ids[0]),
      'recovery restores staged bases when the live seal cannot be decrypted'
    );
    const synced = await client.syncNow();
    assert(synced && synced.ok === true, 'Sync now proceeds after restoring staged bases over an unreadable live seal');
  }

  // Sign-out waits for a login that was queued behind Sync now.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    let release;
    let holdRecords = false;
    let entered;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const recordsHeld = new Promise((resolve) => {
      entered = resolve;
    });
    const { client, vault, crypto: sc } = loadClient(chrome, async (url, init) => {
      if (holdRecords && String(url).includes('/api/sync/records')) {
        entered();
        await gate;
      }
      return api.fetchFn(url, init);
    });
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    const reg = await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'logout-queue',
      updatedAt: 1,
      rev: 1
    };
    await client.syncNow();
    holdRecords = true;
    const syncing = client.syncNow();
    await recordsHeld;
    const loggingIn = client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    const loggingOut = client.logout();
    release();
    await syncing;
    await loggingIn;
    await loggingOut;
    assert((await client._testOnly.loadBearer()) == null, 'sign-out after a queued login leaves no session');
    assert(!(await client._testOnly.loadMeta()), 'sign-out after a queued login clears the local sync copy');
  }

  // A queued conflict choice must not apply after Sync now replaces the snapshot.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    let release;
    let holdRecords = false;
    let entered;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const recordsHeld = new Promise((resolve) => {
      entered = resolve;
    });
    const { client, vault, crypto: sc } = loadClient(chrome, async (url, init) => {
      if (holdRecords && String(url).includes('/api/sync/records') && (init.method || 'GET') === 'GET') {
        entered();
        await gate;
      }
      return api.fetchFn(url, init);
    });
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'base-profile',
      updatedAt: 1,
      rev: 1
    };
    chrome.storage.local._store.csi_compare = ['base-item'];
    await client.syncNow();
    const bearer = await client._testOnly.loadBearer();
    const rows = await client.downloadAndDecryptRecords();
    const profileRow = rows.find((row) => row.record_type === 'taste_profile');
    const compareRow = rows.find((row) => row.record_type === 'compare');
    assert(profileRow && compareRow, 'queued choice fixture has both remote stores');
    async function putRemote(row, recordType, payload) {
      const keys = await vault.getUnlockedSyncKeys();
      const encrypted = await sc.encryptRecord({
        dek: keys.deks[row.dek_slot],
        accountId: (await client._testOnly.loadMeta()).account_id,
        recordId: row.record_id,
        dekSlot: row.dek_slot,
        keyVersion: keys.dekKeyVersion,
        recordVersion: row.record_version + 1,
        recordType: recordType,
        schemaVersion: 1,
        payload: payload
      });
      return api.fetchFn('https://cannabissage.app/api/sync/records', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + bearer.token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          record_id: encrypted.record_id,
          dek_slot: encrypted.dek_slot,
          key_version: encrypted.key_version,
          format_version: encrypted.format_version,
          record_version: encrypted.record_version,
          expected_record_version: row.record_version,
          nonce: b64url(encrypted.nonce),
          ciphertext: b64url(encrypted.ciphertext)
        })
      });
    }
    const remoteProfile = await putRemote(profileRow, 'taste_profile', {
      goals: ['calm'],
      note: 'remote-profile',
      updatedAt: 2,
      rev: 2
    });
    assert(remoteProfile.ok, 'queued choice fixture stores the remote profile edit');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['fresh'],
      note: 'local-profile',
      updatedAt: 2,
      rev: 2
    };
    await assertRejects(() => client.syncNow(), 'profile edit conflicts before the queued choice');
    const shown = await client.status();
    assert(shown.conflictVersions && shown.conflictVersions.taste_profile, 'status names the profile conflict the user saw');
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'remote-profile',
      updatedAt: 2,
      rev: 2
    };
    const remoteCompare = await putRemote(compareRow, 'compare', ['remote-item']);
    assert(remoteCompare.ok, 'queued choice fixture stores the later remote compare edit');
    chrome.storage.local._store.csi_compare = ['local-item'];
    holdRecords = true;
    const syncing = client.syncNow();
    await recordsHeld;
    const resolving = client.resolveSyncConflict({
      choice: 'remote',
      conflictVersions: shown.conflictVersions
    });
    release();
    await assertRejects(() => syncing, 'Sync now replaces the profile conflict with a compare conflict');
    await assertRejects(() => resolving, 'queued keep remote does not apply to the replacement conflict');
    assert(
      chrome.storage.local._store.csi_compare[0] === 'local-item',
      'queued keep remote leaves the local compare list the user did not choose'
    );
  }

  // Rotation must keep staged ancestors when the live map is readable but partial.
  {
    const api = makeMockApi();
    const chrome = makeChromeMock();
    const { client, vault, crypto: sc } = loadClient(chrome, api.fetchFn);
    client._testOnly.setEnabled(true);
    vault._testOnly.setEnabled(true);
    const setup = await unlockVault(vault);
    const recovery = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chrome.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'rotate-partial',
      updatedAt: 1,
      rev: 1
    };
    chrome.storage.local._store.csi_compare = ['sku-a'];
    await client.syncNow();
    const fullBases = await client._testOnly.loadBases();
    const ids = Object.keys(fullBases);
    assert(ids.length >= 2, 'rotation fixture stored bases for more than one store');
    await client._testOnly.savePendingBases(fullBases);
    const partial = {};
    partial[ids[0]] = fullBases[ids[0]];
    await client._testOnly.saveBases(partial);
    delete chrome.storage.local._store.csi_sync_client_rotation_rollback;
    const nextRecovery = await sc.generateRecoveryKey();
    const rotated = await client.rotateAuthProof({
      currentRecoveryKey: recovery.display,
      vaultRecoveryKey: setup.recoveryDisplay,
      newRecoveryKey: nextRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(rotated && rotated.ok, 'rotation succeeds while a complete staged map is still pending');
    const after = await client._testOnly.loadBases();
    assert(
      ids.every((id) => Object.prototype.hasOwnProperty.call(after, id)),
      'rotation keeps staged ancestors that the partial live map did not cover'
    );
  }

  // Login that adopts a newer remote generation reseals a leftover staged map.
  {
    const api = makeMockApi();
    const chromeA = makeChromeMock();
    const deviceA = loadClient(chromeA, api.fetchFn);
    deviceA.client._testOnly.setEnabled(true);
    deviceA.vault._testOnly.setEnabled(true);
    const setupA = await unlockVault(deviceA.vault);
    const recovery = await deviceA.crypto.generateRecoveryKey();
    const reg = await deviceA.client.enableAndRegister({
      recoveryKey: recovery.display,
      vaultRecoveryKey: setupA.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    chromeA.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'device-a-pending',
      updatedAt: 1,
      rev: 1
    };
    chromeA.storage.local._store.csi_compare = ['sku-a'];
    await deviceA.client.syncNow();

    const chromeB = makeChromeMock();
    chromeB.storage.local._store.csi_taste_profile = {
      goals: ['calm'],
      note: 'device-a-pending',
      updatedAt: 1,
      rev: 1
    };
    chromeB.storage.local._store.csi_compare = ['sku-a'];
    const deviceB = loadClient(chromeB, api.fetchFn);
    deviceB.client._testOnly.setEnabled(true);
    deviceB.vault._testOnly.setEnabled(true);
    await deviceB.client.login({
      authSubject: reg.authSubject,
      recoveryKey: recovery.display,
      vaultRecoveryKey: setupA.recoveryDisplay,
      passphrase: PASSPHRASE
    });
    await deviceB.client.syncNow();
    const fullB = await deviceB.client._testOnly.loadBases();
    const idsB = Object.keys(fullB);
    assert(idsB.length >= 2, 'device B stored bases for more than one store');
    await deviceB.client._testOnly.savePendingBases(fullB);
    const partialB = {};
    partialB[idsB[0]] = fullB[idsB[0]];
    await deviceB.client._testOnly.saveBases(partialB);
    delete chromeB.storage.local._store.csi_sync_client_rotation_rollback;
    await deviceB.client._testOnly.clearBearer();
    deviceB.vault.lock && (await deviceB.vault.lock());
    await deviceB.vault.unlockWithPassphrase(PASSPHRASE);

    const newRecovery = await deviceA.crypto.generateRecoveryKey();
    const rotated = await deviceA.client.rotateAuthProof({
      currentRecoveryKey: recovery.display,
      vaultRecoveryKey: setupA.recoveryDisplay,
      newRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    assert(rotated && rotated.ok, 'device A rotates while device B still holds a staged map');
    await deviceB.client.login({
      recoveryKey: newRecovery.display,
      vaultRecoveryKey: newRecovery.display,
      passphrase: PASSPHRASE
    });
    const pendingSeal = chromeB.storage.local._store.csi_sync_client_bases_pending[reg.accountId];
    const vaultB = deviceB.vault._testOnly.getMeta();
    assert(
      pendingSeal && pendingSeal.dek_key_version === vaultB.dek_key_version,
      'login reseals the leftover staged map under the adopted key generation'
    );
    const openedPending = await deviceB.client._testOnly.loadPendingBases(reg.accountId);
    assert(
      openedPending && idsB.every((id) => Object.prototype.hasOwnProperty.call(openedPending, id)),
      'resealed staged map still contains the ancestors the partial live map missed'
    );
    let syncError = null;
    try {
      await deviceB.client.syncNow();
    } catch (e) {
      syncError = e && e.message ? e.message : 'error';
    }
    assert(syncError !== 'rotation_pending', 'Sync now is not blocked after login reseals the leftover staged map');
  }

  console.log(`smoke-sync-client: OK (${checks} checks)`);
}

main().catch((err) => {
  console.error('smoke-sync-client FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
