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
        if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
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
      row.proof = body.new_auth_proof;
      return json(200, { ok: true });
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
      const items = [...(state.keyWraps.get(accountId)?.values() || [])];
      return json(200, { wraps: items, next_cursor: null });
    }
    if (path === '/api/sync/dek-wraps' && method === 'PUT') {
      if (!state.dekWraps.has(accountId)) state.dekWraps.set(accountId, new Map());
      const key = `${body.dek_slot}:${body.umk_key_version}:${body.dek_key_version}`;
      state.dekWraps.get(accountId).set(key, body);
      return json(200, { wrap: Object.assign({ account_id: accountId }, body) });
    }
    if (path === '/api/sync/dek-wraps' && method === 'GET') {
      const items = [...(state.dekWraps.get(accountId)?.values() || [])];
      return json(200, { wraps: items, next_cursor: null });
    }
    if (path === '/api/sync/records' && method === 'PUT') {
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
      if (!row || row.accountId !== accountId || row.proof !== body.auth_proof) {
        return json(401, { error: 'unauthorized' });
      }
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
    await unlockVault(vault);

    const recovery = await sc.generateRecoveryKey();
    const enabled = await client.enableAndRegister({
      recoveryKey: recovery.display,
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
      recoveryKey: recovery.display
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
      authSubject: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    });

    const meta = vault._testOnly.getMeta();
    const slotMap = meta.slot_to_record_type;
    await client.uploadKeyWraps(meta.umk_wraps);
    await client.uploadDekWraps(meta.dek_wraps);
    assert(api.state.keyWraps.get(reg.accountId).size >= 1, 'key wraps uploaded');
    assert(api.state.dekWraps.get(reg.accountId).size >= 1, 'dek wraps uploaded');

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

    const conflicted = await client.uploadRecordWithConflictMerge({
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
    assert(conflicted.ok, 'conflict merge retries succeed');
    assert(conflicted.recordVersion === 3, 'conflict merge bumps past remote');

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
    await unlockVault(vault);
    const rec = await sc.generateRecoveryKey();
    await client.enableAndRegister({
      recoveryKey: rec.display,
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

  console.log(`smoke-sync-client: OK (${checks} checks)`);
}

main().catch((err) => {
  console.error('smoke-sync-client FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
