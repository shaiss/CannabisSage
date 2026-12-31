#!/usr/bin/env node
globalThis.__CSI_SYNC_TEST_HOOKS__ = true;
/**
 * Headless checks for extension/lib/csi-sync-vault.js (offline MV3 vault lifecycle).
 * Run: node scripts/smoke-sync-vault.mjs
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

const PASSPHRASE = 'correct horse battery staple!!';
const RUNTIME_ID = 'csi-extension-id';

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

async function assertRejects(fn, msg) {
  let threw = false;
  let err = null;
  try {
    await fn();
  } catch (e) {
    threw = true;
    err = e;
  }
  assert(threw, msg || 'expected throw');
  return err;
}

function assertNoRawKeyMaterial(value, label) {
  if (value == null) return;
  if (value instanceof Uint8Array) {
    assert(false, label + ' contains raw key bytes');
  }
  if (Array.isArray(value)) {
    assert(value.length !== 32, label + ' contains raw key bytes');
    for (let i = 0; i < value.length; i++) {
      assertNoRawKeyMaterial(value[i], label + '[' + i + ']');
    }
    return;
  }
  if (typeof value !== 'object') return;
  assert(!('umk' in value) && !('deks' in value), label + ' has no raw key fields');
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    assertNoRawKeyMaterial(value[keys[i]], label + '.' + keys[i]);
  }
}

function assertWrapsHaveNoRawKeys(record, label) {
  const wraps = []
    .concat(record && record.umk_wraps ? record.umk_wraps : [])
    .concat(record && record.dek_wraps ? record.dek_wraps : []);
  for (let i = 0; i < wraps.length; i++) {
    assertNoRawKeyMaterial(wraps[i] || {}, label + ' wrap');
  }
}

function assertAscii(filePath) {
  const buf = fs.readFileSync(filePath);
  for (let i = 0; i < buf.length; i++) {
    assert(buf[i] < 128, path.basename(filePath) + ' must be 100% ASCII at offset ' + i);
  }
}

function deepHasForbiddenPlaintext(value, forbidden, pathSoFar) {
  if (value == null) return null;
  if (typeof value === 'string') {
    for (let i = 0; i < forbidden.length; i++) {
      if (forbidden[i] && value.indexOf(forbidden[i]) !== -1) {
        return pathSoFar + ' contains forbidden plaintext';
      }
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = deepHasForbiddenPlaintext(value[i], forbidden, pathSoFar + '[' + i + ']');
      if (hit) return hit;
    }
    return null;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (
      k === 'passphrase' ||
      k === 'recovery_key' ||
      k === 'recoveryKey' ||
      k === 'keyBytes' ||
      k === 'umk_raw' ||
      k === 'dek_raw'
    ) {
      return pathSoFar + '.' + k + ' forbidden key';
    }
    const hit = deepHasForbiddenPlaintext(value[k], forbidden, pathSoFar + '.' + k);
    if (hit) return hit;
  }
  return null;
}

function makeChromeMock(opts) {
  opts = opts || {};
  const localStore = opts.localStore || {};
  const sessionStore = opts.sessionStore || {};
  const syncStore = opts.syncStore || {};
  const sessionMode = opts.sessionMode || 'support'; // support | fail-set | drop-key | drop-payload | fail-remove
  const localMode = opts.localMode || 'support'; // support | fail-lock-gen-set

  function areaGet(store) {
    return function (keys, cb) {
      const out = {};
      if (keys == null) {
        Object.assign(out, store);
      } else {
        const list = Array.isArray(keys)
          ? keys
          : typeof keys === 'string'
            ? [keys]
            : Object.keys(keys);
        for (let i = 0; i < list.length; i++) {
          const k = list[i];
          if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
        }
      }
      cb(out);
    };
  }

  function areaSet(store, name) {
    return function (obj, cb) {
      if (name === 'session' && sessionMode === 'fail-set') {
        throw new Error('session set failed');
      }
      if (
        name === 'session' &&
        sessionMode === 'fail-after-probe' &&
        Object.prototype.hasOwnProperty.call(obj, 'csi_sync_vault_session')
      ) {
        throw new Error('session set failed after probe');
      }
      if (
        name === 'session' &&
        sessionMode === 'fail-remove' &&
        Object.prototype.hasOwnProperty.call(obj, 'csi_sync_vault_session') &&
        store.csi_sync_vault_session &&
        store.csi_sync_vault_session.umk
      ) {
        throw new Error('session overwrite failed');
      }
      if (
        name === 'local' &&
        localMode === 'fail-lock-gen-set' &&
        Object.prototype.hasOwnProperty.call(obj, 'csi_sync_vault_lock_gen')
      ) {
        throw new Error('lock gen set failed');
      }
      if (name === 'session' && sessionMode === 'drop-payload') {
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const v = obj[k];
          if (k === 'csi_sync_vault_session' && v && typeof v === 'object' && v.umk) {
            store[k] = { dropped: true };
          } else {
            store[k] = v;
          }
        }
        cb && cb();
        return;
      }
      if (name === 'session' && sessionMode === 'drop-key') {
        const keys = Object.keys(obj);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const v = obj[k];
          if (v && typeof v === 'object' && v.umk) {
            // Simulate structured-clone failure: store a plain marker instead of CryptoKey.
            store[k] = { dropped: true };
          } else if (isProbablyCryptoKey(v)) {
            store[k] = { dropped: true };
          } else {
            store[k] = v;
          }
        }
        cb && cb();
        return;
      }
      Object.assign(store, obj);
      cb && cb();
    };
  }

  function areaRemove(store, name) {
    return function (keys, cb) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (name === 'session' && sessionMode === 'fail-remove') {
        for (let i = 0; i < list.length; i++) {
          if (list[i] === 'csi_sync_vault_session') {
            throw new Error('session remove failed');
          }
        }
      }
      list.forEach(function (k) {
        delete store[k];
      });
      cb && cb();
    };
  }

  function isProbablyCryptoKey(v) {
    return !!(v && typeof v === 'object' && v.type && v.algorithm && v.algorithm.name);
  }

  const chrome = {
    runtime: {
      id: RUNTIME_ID,
      lastError: null,
      sendMessage: function () {}
    },
    storage: {
      local: {
        get: areaGet(localStore),
        set: areaSet(localStore, 'local'),
        remove: areaRemove(localStore, 'local'),
        _store: localStore
      },
      session: {
        get: areaGet(sessionStore),
        set: areaSet(sessionStore, 'session'),
        remove: areaRemove(sessionStore, 'session'),
        _store: sessionStore
      },
      sync: {
        get: areaGet(syncStore),
        set: areaSet(syncStore, 'sync'),
        remove: areaRemove(syncStore, 'sync'),
        _store: syncStore
      }
    }
  };
  return chrome;
}

function loadVault(chrome, clock) {
  const sandbox = {
    console,
    crypto: webcrypto,
    CryptoKey: webcrypto.CryptoKey,
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    Buffer,
    Date,
    chrome,
    __CSI_SYNC_TEST_HOOKS__: true,
    globalThis: null
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(cryptoPath, 'utf8'), ctx, {
    filename: 'csi-sync-crypto.js'
  });
  vm.runInContext(fs.readFileSync(vaultPath, 'utf8'), ctx, {
    filename: 'csi-sync-vault.js'
  });
  assert(sandbox.CSI.syncCrypto, 'syncCrypto loaded');
  assert(sandbox.CSI.syncVault, 'syncVault loaded');
  if (clock) sandbox.CSI.syncVault._testOnly.setNow(clock);
  // Smoke-only: allow stubbing generateRecoveryKey for prepareSetup failure paths.
  sandbox.CSI.syncVault._testOnly.__sc = sandbox.CSI.syncCrypto;
  return sandbox.CSI.syncVault;
}

async function setupUnlocked(vault) {
  vault._testOnly.setEnabled(true);
  const prepared = await vault.prepareSetup();
  assert(prepared.recoveryDisplay, 'recovery display returned');
  const status = await vault.completeSetup({
    passphrase: PASSPHRASE,
    recoveryKeySavedConfirmed: true,
    recoveryConfirm: prepared.recoveryDisplay
  });
  assert(status.configured && status.unlocked, 'setup unlocks');
  return prepared;
}

async function main() {
  // -----------------------------------------------------------------------
  // Static source checks
  // -----------------------------------------------------------------------
  {
    assertAscii(vaultPath);
    assertAscii(path.join(root, 'scripts/smoke-sync-vault.mjs'));
    const src = fs.readFileSync(vaultPath, 'utf8');
    assert(!src.includes('fetch('), 'vault must not fetch');
    assert(!/\beval\b/.test(src), 'vault must not eval');
    assert(!/\bMath\b/.test(src), 'vault must not reference Math');
    assert(!src.includes('XMLHttpRequest'), 'vault must not XHR');

    const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
    assert(manifest.version === '1.3.35', 'manifest version unchanged');
    const manifestSrc = fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8');
    assert(!manifestSrc.includes('csi-sync-vault'), 'manifest does not list vault');
    assert(!manifestSrc.includes('csi-sync-crypto'), 'manifest does not list crypto');

    const background = fs.readFileSync(path.join(ext, 'background.js'), 'utf8');
    assert(background.includes('csi-sync-crypto.js'), 'background loads crypto');
    assert(background.includes('csi-sync-vault.js'), 'background loads vault');
    assert(background.includes('csi-sync-client.js'), 'background loads sync client');
    assert(background.includes('CSI_SYNC_VAULT'), 'background handles vault messages');
    assert(background.includes('CSI_SYNC_CLIENT'), 'background handles sync client messages');
    assert(
      background.includes('unlocked === false') &&
        background.includes('clearSessionBearer'),
      'background clears bearer when vault reports locked'
    );

    const popupHtml = fs.readFileSync(path.join(ext, 'popup/popup.html'), 'utf8');
    assert(popupHtml.includes('csi-sync-crypto.js'), 'popup loads crypto');
    assert(popupHtml.includes('csi-sync-vault.js'), 'popup loads vault');
    assert(popupHtml.includes('csi-sync-client.js'), 'popup loads sync client');
  }

  // -----------------------------------------------------------------------
  // Feature flag on; users still opt in via setup. Tests can force disable.
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    assert(vault.ENABLED === true, 'ENABLED constant true in release build');
    assert(vault.isEnabled() === true, 'isEnabled true when flag on');
    const st = await vault.status();
    assert(st.enabled === true, 'status.enabled true');
    assert(st.unlocked === false, 'status.unlocked false before setup');
    assert(st.lockedReason === 'never_configured', 'lockedReason never_configured');

    const resp = await vault.handleRuntimeMessage(
      { type: 'CSI_SYNC_VAULT', op: 'status' },
      { id: RUNTIME_ID }
    );
    assert(resp && resp.ok === true && resp.status && resp.status.enabled === true, 'handler enabled');

    vault._testOnly.setEnabled(false);
    assert(vault.isEnabled() === false, 'setEnabled(false) disables');
    const disabled = await vault.status();
    assert(disabled.enabled === false, 'status.enabled false when forced off');
    assert(disabled.lockedReason === 'disabled', 'lockedReason disabled when forced off');

    await assertRejects(async () => {
      await vault.prepareSetup();
    }, 'prepareSetup rejected while disabled');

    const fakeDoc = {
      body: { appendChild: function () { throw new Error('should not append'); } },
      getElementById: function () { return null; },
      createElement: function () { throw new Error('should not create'); },
      querySelector: function () { return null; }
    };
    assert(vault.mountPopupUi(fakeDoc) === false, 'mountPopupUi no-op when disabled');
  }

  // -----------------------------------------------------------------------
  // Sender authorization
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    vault._testOnly.setEnabled(true);

    const foreign = await vault.handleRuntimeMessage(
      { type: 'CSI_SYNC_VAULT', op: 'status' },
      { id: 'other-extension' }
    );
    assert(foreign.ok === false && foreign.error === 'unauthorized', 'foreign id rejected');

    const content = await vault.handleRuntimeMessage(
      { type: 'CSI_SYNC_VAULT', op: 'status' },
      { id: RUNTIME_ID, tab: { id: 1, url: 'https://example.com/' } }
    );
    assert(content.ok === false && content.error === 'unauthorized', 'content-script tab rejected');

    const ok = await vault.handleRuntimeMessage(
      { type: 'CSI_SYNC_VAULT', op: 'status' },
      { id: RUNTIME_ID }
    );
    assert(ok.ok === true && ok.status && ok.status.enabled === true, 'popup sender allowed');
  }

  // -----------------------------------------------------------------------
  // Setup rejected without recovery-key save confirmation
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();

    const err1 = await assertRejects(async () => {
      await vault.completeSetup({
        passphrase: PASSPHRASE,
        recoveryConfirm: prepared.recoveryDisplay
      });
    }, 'missing confirmation flag');
    assert(
      err1 && err1.message === 'recovery_save_unconfirmed',
      'unconfirmed code'
    );

    const err2 = await assertRejects(async () => {
      await vault.completeSetup({
        passphrase: PASSPHRASE,
        recoveryKeySavedConfirmed: false,
        recoveryConfirm: prepared.recoveryDisplay
      });
    }, 'false confirmation flag');
    assert(err2.message === 'recovery_save_unconfirmed', 'false confirm rejected');

    const err3 = await assertRejects(async () => {
      await vault.completeSetup({
        passphrase: PASSPHRASE,
        recoveryKeySavedConfirmed: true,
        recoveryConfirm: 'WRONG-KEY'
      });
    }, 'mismatched recovery confirm');
    assert(err3.message === 'recovery_confirm_mismatch', 'mismatch code');

    assert(!chrome.storage.local._store.csi_sync_vault, 'no vault persisted without confirm');
  }

  // -----------------------------------------------------------------------
  // Setup + unlock passphrase + unlock recovery + lock + idle auto-lock
  // -----------------------------------------------------------------------
  {
    let t = 1_000_000;
    const chrome = makeChromeMock();
    const vault = loadVault(chrome, function () {
      return t;
    });
    const prepared = await setupUnlocked(vault);
    const recoveryDisplay = prepared.recoveryDisplay;

    // Storage must not contain passphrase / recovery plaintext
    const stored = chrome.storage.local._store.csi_sync_vault;
    assert(stored && stored.umk_wraps && stored.dek_wraps, 'wraps stored');
    const hit = deepHasForbiddenPlaintext(
      chrome.storage.local._store,
      [PASSPHRASE, recoveryDisplay, recoveryDisplay.replace(/-/g, '')],
      'local'
    );
    assert(!hit, 'local storage plaintext check: ' + (hit || ''));
    const vaultKeys = Object.keys(stored).sort().join(',');
    assert(
      vaultKeys ===
        'account_id,dek_key_version,dek_wraps,format_version,idle_timeout_ms,slot_to_record_type,umk_key_version,umk_wraps',
      'vault record has only wrap metadata keys'
    );
    assert(!('umk' in stored) && !('deks' in stored), 'vault record has no raw key fields');
    assertWrapsHaveNoRawKeys(stored, 'setup vault');
    assert(
      !Object.keys(chrome.storage.sync._store).length,
      'sync storage unused'
    );

    await vault.lock();
    let st = await vault.status();
    assert(st.unlocked === false && st.lockedReason === 'manual', 'manual lock');

    st = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(st.unlocked === true, 'unlock passphrase');

    await vault.lock();
    st = await vault.unlockWithRecovery(recoveryDisplay);
    assert(st.unlocked === true, 'unlock recovery');

    // Idle auto-lock via injected clock (default 15 minutes)
    t += vault.DEFAULT_IDLE_LOCK_MS - 1;
    st = await vault.status();
    assert(st.unlocked === true, 'still unlocked before idle');
    t += 2;
    st = await vault.status();
    assert(st.unlocked === false, 'idle auto-lock');
    assert(st.lockedReason === 'idle', 'idle reason');

    // Change passphrase requires recovery key and leaves vault unlocked
    st = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(st.unlocked === true, 're-unlock before passphrase change');
    const NEW_PASS = 'new correct horse battery!!';
    st = await vault.changePassphrase({
      newPassphrase: NEW_PASS,
      recoveryKey: recoveryDisplay
    });
    assert(st.unlocked === true, 'passphrase change keeps unlocked');
    await vault.lock();
    await assertRejects(async () => {
      await vault.unlockWithPassphrase(PASSPHRASE);
    }, 'old passphrase rejected');
    st = await vault.unlockWithPassphrase(NEW_PASS);
    assert(st.unlocked === true, 'new passphrase works');
    assertWrapsHaveNoRawKeys(chrome.storage.local._store.csi_sync_vault, 'rotated vault');
    await vault.lock();
    st = await vault.unlockWithRecovery(recoveryDisplay);
    assert(st.unlocked === true, 'recovery still works after passphrase change');

    const hit2 = deepHasForbiddenPlaintext(
      Object.assign({}, chrome.storage.local._store, chrome.storage.sync._store),
      [PASSPHRASE, NEW_PASS, recoveryDisplay, recoveryDisplay.replace(/-/g, '')],
      'stores'
    );
    assert(!hit2, 'stores still free of plaintext: ' + (hit2 || ''));
  }

  // -----------------------------------------------------------------------
  // Passphrase change rejects a recovery key that does not unwrap the vault
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    const prepared = await setupUnlocked(vault);
    const other = await (async function () {
      // Load crypto from the same sandbox is not exported; generate via unwrap path.
      // Use a second display with valid checksum by preparing a throwaway vault.
      const chrome2 = makeChromeMock();
      const vault2 = loadVault(chrome2);
      vault2._testOnly.setEnabled(true);
      return (await vault2.prepareSetup()).recoveryDisplay;
    })();
    await assertRejects(async () => {
      await vault.changePassphrase({
        newPassphrase: 'another correct horse battery!!',
        recoveryKey: other
      });
    }, 'wrong recovery rejected on passphrase change');
    await vault.lock();
    const st = await vault.unlockWithRecovery(prepared.recoveryDisplay);
    assert(st.unlocked === true, 'original recovery still works after rejected change');
  }

  // -----------------------------------------------------------------------
  // Lock after simulated worker restart still reports configured
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    const restarted = loadVault(chrome);
    restarted._testOnly.setEnabled(true);
    const locked = await restarted.lock();
    assert(locked.configured === true, 'lock after restart reports configured');
    assert(locked.unlocked === false, 'lock after restart is locked');
  }

  // -----------------------------------------------------------------------
  // Session restore across worker restart when CryptoKeys survive
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({ sessionMode: 'support' });
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    assert(chrome.storage.session._store[vault.SESSION_KEY], 'session present before restart');
    const restarted = loadVault(chrome);
    restarted._testOnly.setEnabled(true);
    const st = await restarted.status();
    assert(st.unlocked === true, 'session restore unlocks after restart');
  }

  // -----------------------------------------------------------------------
  // Session restore requires matching key versions and lock generation
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({ sessionMode: 'support' });
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    const session = chrome.storage.session._store[vault.SESSION_KEY];
    assert(session && session.umk_key_version === 1, 'session stores umk version');
    session.umk_key_version = 99;
    const restarted = loadVault(chrome);
    restarted._testOnly.setEnabled(true);
    const st = await restarted.status();
    assert(st.unlocked === false, 'mismatched key version does not restore');
  }

  // -----------------------------------------------------------------------
  // Passphrase change after worker restart restores the session first
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({ sessionMode: 'support' });
    const vault = loadVault(chrome);
    const prepared = await setupUnlocked(vault);
    const restarted = loadVault(chrome);
    restarted._testOnly.setEnabled(true);
    const NEW_PASS = 'restart change horse battery!!';
    const st = await restarted.changePassphrase({
      newPassphrase: NEW_PASS,
      recoveryKey: prepared.recoveryDisplay
    });
    assert(st.unlocked === true, 'passphrase change restores session after restart');
    await restarted.lock();
    const unlocked = await restarted.unlockWithPassphrase(NEW_PASS);
    assert(unlocked.unlocked === true, 'new passphrase works after restart change');
  }

  // -----------------------------------------------------------------------
  // Session restore preserves the original idle deadline
  // -----------------------------------------------------------------------
  {
    let t = 8_000_000;
    const chrome = makeChromeMock({ sessionMode: 'support' });
    const vault = loadVault(chrome, function () {
      return t;
    });
    await setupUnlocked(vault);
    t += vault.DEFAULT_IDLE_LOCK_MS - 50;
    const restarted = loadVault(chrome, function () {
      return t;
    });
    restarted._testOnly.setEnabled(true);
    let st = await restarted.status();
    assert(st.unlocked === true, 'restore near idle deadline stays unlocked');
    t += 51;
    st = await restarted.status();
    assert(st.unlocked === false, 'restored session expires at original idle deadline');
    assert(st.lockedReason === 'idle', 'restored idle reason');
  }

  // -----------------------------------------------------------------------
  // Failed session clear cannot undo a manual lock
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({ sessionMode: 'fail-remove' });
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    assert(chrome.storage.session._store[vault.SESSION_KEY], 'session present before lock');
    await vault.lock();
    let st = await vault.status();
    assert(st.unlocked === false, 'lock stays locked if session remove fails');
    assert(st.lockedReason === 'manual', 'manual reason after failed session clear');
    const restarted = loadVault(chrome);
    restarted._testOnly.setEnabled(true);
    st = await restarted.status();
    assert(st.unlocked === false, 'restart does not restore after failed session clear');
  }

  // -----------------------------------------------------------------------
  // Failed session clone clears leftover keys and stays locked after restart
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({ sessionMode: 'drop-payload' });
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    assert(
      chrome.storage.session._store[vault.SESSION_KEY] &&
        chrome.storage.session._store[vault.SESSION_KEY].dropped === true,
      'clone failure stores a non-CryptoKey session payload'
    );
    const restarted = loadVault(chrome);
    restarted._testOnly.setEnabled(true);
    const st = await restarted.status();
    assert(st.unlocked === false, 'dropped session keys do not restore');
    assert(
      chrome.storage.session._store[vault.SESSION_KEY] == null,
      'unusable session payload removed after restart'
    );
  }

  // -----------------------------------------------------------------------
  // Lock-generation read failure keeps unlock and rotation successful
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    const prepared = await setupUnlocked(vault);
    await vault.lock();
    chrome.storage.local._store.csi_sync_vault_lock_gen = 'bad';
    const unlocked = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked.unlocked === true, 'unlock succeeds if lock generation read fails');
    const NEW_PASS = 'lockgen fallback horse battery!!';
    const rotated = await vault.changePassphrase({
      newPassphrase: NEW_PASS,
      recoveryKey: prepared.recoveryDisplay
    });
    assert(rotated.unlocked === true, 'passphrase change succeeds if lock generation read fails');
    await vault.lock();
    chrome.storage.local._store.csi_sync_vault_lock_gen = 0;
    const again = await vault.unlockWithPassphrase(NEW_PASS);
    assert(again.unlocked === true, 'rotated passphrase works after lock generation fallback');
    assert(
      chrome.storage.session._store[vault.SESSION_KEY] &&
        chrome.storage.session._store[vault.SESSION_KEY].umk,
      'session persistence resumes after lock generation is readable'
    );
    const restarted = loadVault(chrome);
    restarted._testOnly.setEnabled(true);
    const restored = await restarted.status();
    assert(restored.unlocked === true, 'session restore works after lock generation recovers');
  }

  // -----------------------------------------------------------------------
  // Passphrase change does not restore a session after a failed durable lock
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({
      sessionMode: 'fail-remove',
      localMode: 'fail-lock-gen-set'
    });
    const vault = loadVault(chrome);
    const prepared = await setupUnlocked(vault);
    await assertRejects(async () => {
      await vault.lock();
    }, 'lock fails if generation bump and session clear both fail');
    let st = await vault.status();
    assert(st.unlocked === false, 'status stays locked after failed durable lock');
    await assertRejects(async () => {
      await vault.changePassphrase({
        newPassphrase: 'should not restore horse battery!!',
        recoveryKey: prepared.recoveryDisplay
      });
    }, 'passphrase change does not restore leftover session after lock');
    st = await vault.status();
    assert(st.unlocked === false, 'vault remains locked after rejected passphrase change');
  }

  // -----------------------------------------------------------------------
  // Overlapping setup is serialized; completeSetup rejects already configured
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    vault._testOnly.setEnabled(true);
    const p1 = vault.prepareSetup();
    const p2 = vault.prepareSetup();
    const first = await p1;
    const second = await p2;
    assert(first.recoveryDisplay !== second.recoveryDisplay, 'serialized prepare replaces pending');
    const done = await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: second.recoveryDisplay
    });
    assert(done.configured && done.unlocked, 'latest pending setup commits');
    await assertRejects(async () => {
      await vault.completeSetup({
        passphrase: PASSPHRASE,
        recoveryKeySavedConfirmed: true,
        recoveryConfirm: second.recoveryDisplay
      });
    }, 'completeSetup rejects already configured vault');
  }

  // -----------------------------------------------------------------------
  // Failed prepareSetup regenerate cannot leave stale recovery display
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    vault._testOnly.setEnabled(true);
    const first = await vault.prepareSetup();
    const origGenerate = vault._testOnly.__sc.generateRecoveryKey;
    vault._testOnly.__sc.generateRecoveryKey = async function () {
      throw new Error('forced prepare failure');
    };
    await assertRejects(async () => {
      await vault.prepareSetup();
    }, 'second prepareSetup can fail during regenerate');
    vault._testOnly.__sc.generateRecoveryKey = origGenerate;
    const err = await assertRejects(async () => {
      await vault.completeSetup({
        passphrase: PASSPHRASE,
        recoveryKeySavedConfirmed: true,
        recoveryConfirm: first.recoveryDisplay
      });
    }, 'stale recovery display cannot complete after failed prepare');
    assert(err && err.message === 'no_pending_setup', 'pending setup cleared on failed regenerate');
    const retry = await vault.prepareSetup();
    const st = await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: retry.recoveryDisplay
    });
    assert(st.configured && st.unlocked, 'fresh prepareSetup after failure still works');
  }

  // -----------------------------------------------------------------------
  // completeSetup rejects duplicate / non-canonical slot keys
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    await assertRejects(async () => {
      await vault.completeSetup({
        passphrase: PASSPHRASE,
        recoveryKeySavedConfirmed: true,
        recoveryConfirm: prepared.recoveryDisplay,
        slotToRecordType: { '0': 'taste_profile', '00': 'other_type' }
      });
    }, 'duplicate normalized slots rejected at setup');

    for (const bad of ['', ' ', '0x1', '1e0', '01']) {
      const prep = await vault.prepareSetup();
      const map = { '0': 'taste_profile' };
      map[bad] = 'bad_type';
      await assertRejects(async () => {
        await vault.completeSetup({
          passphrase: PASSPHRASE,
          recoveryKeySavedConfirmed: true,
          recoveryConfirm: prep.recoveryDisplay,
          slotToRecordType: map
        });
      }, 'non-canonical slot key rejected: ' + JSON.stringify(bad));
    }

    const ok = await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: (await vault.prepareSetup()).recoveryDisplay
    });
    assert(ok.configured && ok.unlocked, 'default slots still complete after duplicate reject');
  }

  // -----------------------------------------------------------------------
  // Restored DEKs after unlock (passphrase) remain usable
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    await vault.lock();
    const unlocked = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked.unlocked === true, 'unlock restores vault');
    const ring = vault._testOnly.getRing();
    assert(ring && !ring.isLocked(), 'ring unlocked after restore');
    const dek0 = ring.getDek(0);
    assert(dek0 && dek0.type === 'secret', 'restored DEK slot 0 is CryptoKey');
    const dek1 = ring.getDek(1);
    assert(dek1 && dek1.type === 'secret', 'restored DEK slot 1 is CryptoKey');
    await assertRejects(async () => {
      await globalThis.crypto.subtle.exportKey('raw', dek0);
    }, 'restored DEK remains non-extractable');
  }

  // -----------------------------------------------------------------------
  // Zero idle timeout is preserved across unlock
  // -----------------------------------------------------------------------
  {
    let t = 5_000_000;
    const chrome = makeChromeMock();
    const vault = loadVault(chrome, function () {
      return t;
    });
    vault._testOnly.setEnabled(true);
    const prepared = await vault.prepareSetup();
    const st = await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prepared.recoveryDisplay,
      idleTimeoutMs: 0
    });
    assert(st.idleTimeoutMs === 0, 'setup reports zero idle timeout');
    await vault.lock();
    const unlocked = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked.idleTimeoutMs === 0, 'unlock preserves zero idle timeout');
  }

  // -----------------------------------------------------------------------
  // Session structured-clone support path
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({ sessionMode: 'support' });
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    const supported = await vault.probeSessionCryptoKeySupport();
    assert(supported === true, 'session CryptoKey support detected');
    assert(
      chrome.storage.session._store[vault.SESSION_KEY] != null,
      'session keys persisted when supported'
    );
    await vault.lock();
    assert(
      chrome.storage.session._store[vault.SESSION_KEY] == null,
      'session cleared on lock'
    );
  }

  // -----------------------------------------------------------------------
  // Session structured-clone failure fallback (memory-only)
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock({ sessionMode: 'fail-after-probe' });
    const vault = loadVault(chrome);
    const prepared = await setupUnlocked(vault);
    const st = await vault.status();
    assert(st.unlocked === true, 'setup stays unlocked if session write fails after probe');
    assert(chrome.storage.local._store.csi_sync_vault, 'vault record committed despite session write failure');
    await vault.lock();
    const unlocked = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked.unlocked === true, 'unlock stays memory-only after session write failure');
    void prepared;
  }

  {
    const chrome = makeChromeMock({ sessionMode: 'fail-set' });
    const vault = loadVault(chrome);
    await setupUnlocked(vault);
    // Probe should report false; vault still works unlocked in memory.
    const supported = await vault.probeSessionCryptoKeySupport();
    assert(supported === false, 'session support false on set failure');
    let st = await vault.status();
    assert(st.unlocked === true, 'memory-only unlock still works');
    await vault.lock();
    st = await vault.status();
    assert(st.unlocked === false, 'manual lock works without session');
  }

  {
    const chrome = makeChromeMock({ sessionMode: 'drop-key' });
    const vault = loadVault(chrome);
    // Reset probe cache via new load; drop-key makes stored value non-CryptoKey.
    await setupUnlocked(vault);
    const supported = await vault.probeSessionCryptoKeySupport();
    assert(supported === false, 'session support false when key dropped');
  }

  // -----------------------------------------------------------------------
  // Status shape never leaks key material
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    const prepared = await setupUnlocked(vault);
    const st = await vault.status();
    const keys = Object.keys(st).sort();
    assert(
      JSON.stringify(keys) ===
        JSON.stringify([
          'accountId',
          'configured',
          'enabled',
          'idleTimeoutMs',
          'lockGeneration',
          'lockedReason',
          'unlocked'
        ]),
      'status keys exact'
    );
    assert(st.lockedReason === null, 'unlocked lockedReason null');
    const blob = JSON.stringify(st);
    assert(blob.indexOf(prepared.recoveryDisplay) === -1, 'status has no recovery');
    assert(blob.indexOf(PASSPHRASE) === -1, 'status has no passphrase');
    assert(blob.indexOf('wrapped_') === -1, 'status has no wraps');
  }

  // -----------------------------------------------------------------------
  // Message handler happy path when enabled
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    vault._testOnly.setEnabled(true);
    const sender = { id: RUNTIME_ID };
    const prep = await vault.handleRuntimeMessage(
      { type: 'CSI_SYNC_VAULT', op: 'prepareSetup', payload: {} },
      sender
    );
    assert(prep.ok && prep.setup.recoveryDisplay, 'prepare via message');
    const done = await vault.handleRuntimeMessage(
      {
        type: 'CSI_SYNC_VAULT',
        op: 'completeSetup',
        payload: {
          passphrase: PASSPHRASE,
          recoveryKeySavedConfirmed: true,
          recoveryConfirm: prep.setup.recoveryDisplay
        }
      },
      sender
    );
    assert(done.ok && done.status.unlocked, 'complete via message');
    const locked = await vault.handleRuntimeMessage(
      { type: 'CSI_SYNC_VAULT', op: 'lock' },
      sender
    );
    assert(locked.ok && locked.status.unlocked === false, 'lock via message');
    const unlocked = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked.unlocked, 'unlock before rollback message');
    const staged = await vault.rotateRecoveryKey({
      currentRecoveryKey: prep.setup.recoveryDisplay,
      newRecoveryKey: (await vault._testOnly.__sc.generateRecoveryKey()).display,
      passphrase: PASSPHRASE,
      records: []
    });
    const mismatched = await vault.handleRuntimeMessage(
      {
        type: 'CSI_SYNC_VAULT',
        op: 'rollbackRecoveryRotation',
        payload: { rotationId: '00000000-0000-4000-8000-000000000000' }
      },
      sender
    );
    assert(mismatched.ok === false, 'rollback message rejects a mismatched rotation id');
    assert(await vault.hasPendingRotation(), 'mismatched rollback leaves the pending rotation');
    const rolled = await vault.handleRuntimeMessage(
      {
        type: 'CSI_SYNC_VAULT',
        op: 'rollbackRecoveryRotation',
        payload: { rotationId: staged.rotationId }
      },
      sender
    );
    assert(rolled.ok === true, 'rollback message accepts the staged rotation id');
    assert(!(await vault.hasPendingRotation()), 'matching rollback clears the pending rotation');
    const stagedAgain = await vault.rotateRecoveryKey({
      currentRecoveryKey: prep.setup.recoveryDisplay,
      newRecoveryKey: (await vault._testOnly.__sc.generateRecoveryKey()).display,
      passphrase: PASSPHRASE,
      records: []
    });
    assert(stagedAgain.rotationId, 'second rotation stages after rollback');
    await assertRejects(async () => {
      await vault.changePassphrase({
        newPassphrase: 'another correct horse battery!!',
        recoveryKey: prep.setup.recoveryDisplay
      });
    }, 'passphrase change is blocked while a recovery rotation is pending');
    await vault.rollbackRecoveryRotation({ rotationId: stagedAgain.rotationId });
  }

  // -----------------------------------------------------------------------
  // Recovery rotation verifies the current passphrase before staging wraps
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    vault._testOnly.setEnabled(true);
    const prep = await vault.prepareSetup();
    await vault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: prep.recoveryDisplay
    });
    const next = await vault._testOnly.__sc.generateRecoveryKey();
    await assertRejects(async () => {
      await vault.rotateRecoveryKey({
        currentRecoveryKey: prep.recoveryDisplay,
        newRecoveryKey: next.display,
        passphrase: 'wrong horse battery staple!!',
        records: []
      });
    }, 'rotateRecoveryKey rejects a mistyped passphrase');
    assert(!(await vault.hasPendingRotation()), 'failed passphrase check stages no rotation');
    const unlocked = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlocked.unlocked, 'original passphrase still unlocks');
  }

  // -----------------------------------------------------------------------
  // Incomplete generations, overlapping rotation, and lock during commit
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    const prep = await setupUnlocked(vault);
    const stored = await vault.getStoredWraps();
    const partialDeks = stored.dekWraps.slice(0, 1);
    const chromeB = makeChromeMock();
    const vaultB = loadVault(chromeB);
    vaultB._testOnly.setEnabled(true);
    const nextGen = await vault._testOnly.__sc.generateRecoveryKey();
    const stagedPreview = await vault.rotateRecoveryKey({
      currentRecoveryKey: prep.recoveryDisplay,
      newRecoveryKey: nextGen.display,
      passphrase: PASSPHRASE,
      records: []
    });
    await vault.rollbackRecoveryRotation({ rotationId: stagedPreview.rotationId });
    await assertRejects(async () => {
      await vaultB.restoreFromWraps({
        accountId: stored.accountId,
        umkWraps: stored.umkWraps.concat(stagedPreview.umkWraps),
        dekWraps: stored.dekWraps.concat(stagedPreview.dekWraps.slice(0, 1)),
        passphrase: PASSPHRASE,
        recoveryKey: nextGen.display
      });
    }, 'restore rejects an incomplete DEK generation');
    const stB = await vaultB.status();
    assert(stB.configured !== true, 'incomplete restore leaves the device unconfigured');
    const subsetChrome = makeChromeMock();
    const subsetVault = loadVault(subsetChrome);
    subsetVault._testOnly.setEnabled(true);
    const subsetPrep = await subsetVault.prepareSetup();
    await subsetVault.completeSetup({
      passphrase: PASSPHRASE,
      recoveryKeySavedConfirmed: true,
      recoveryConfirm: subsetPrep.recoveryDisplay,
      slotToRecordType: { '0': 'taste_profile', '1': 'taste_map' }
    });
    const subsetWraps = await subsetVault.getStoredWraps();
    const subsetChromeB = makeChromeMock();
    const subsetVaultB = loadVault(subsetChromeB);
    subsetVaultB._testOnly.setEnabled(true);
    const subsetRestored = await subsetVaultB.restoreFromWraps({
      accountId: subsetWraps.accountId,
      umkWraps: subsetWraps.umkWraps,
      dekWraps: subsetWraps.dekWraps,
      passphrase: PASSPHRASE,
      recoveryKey: subsetPrep.recoveryDisplay
    });
    assert(subsetRestored.unlocked, 'restore accepts a vault configured with a subset of slots');

    const next = await vault._testOnly.__sc.generateRecoveryKey();
    const staged = await vault.rotateRecoveryKey({
      currentRecoveryKey: prep.recoveryDisplay,
      newRecoveryKey: next.display,
      passphrase: PASSPHRASE,
      records: []
    });
    const next2 = await vault._testOnly.__sc.generateRecoveryKey();
    await assertRejects(async () => {
      await vault.rotateRecoveryKey({
        currentRecoveryKey: prep.recoveryDisplay,
        newRecoveryKey: next2.display,
        passphrase: PASSPHRASE,
        records: []
      });
    }, 'second rotation cannot replace a pending rotation');
    await vault.lock();
    const committed = await vault.commitRecoveryRotation({
      passphrase: PASSPHRASE,
      rotationId: staged.rotationId
    });
    assert(committed.unlocked === false, 'commit after lock leaves the vault locked');
    const reopened = await vault.unlockWithRecovery(next.display);
    assert(reopened.unlocked, 'committed wraps unlock with the new recovery key');
  }

  // -----------------------------------------------------------------------
  // Commit after lock and unlock drops the old key ring
  // -----------------------------------------------------------------------
  {
    const chrome = makeChromeMock();
    const vault = loadVault(chrome);
    const prep = await setupUnlocked(vault);
    const next = await vault._testOnly.__sc.generateRecoveryKey();
    const staged = await vault.rotateRecoveryKey({
      currentRecoveryKey: prep.recoveryDisplay,
      newRecoveryKey: next.display,
      passphrase: PASSPHRASE,
      records: []
    });
    await vault.lock();
    const unlockedOld = await vault.unlockWithPassphrase(PASSPHRASE);
    assert(unlockedOld.unlocked, 'old vault unlocks before commit');
    const committed = await vault.commitRecoveryRotation({
      passphrase: PASSPHRASE,
      rotationId: staged.rotationId
    });
    assert(committed.unlocked === false, 'commit after lock and unlock drops the old ring');
    const reopened = await vault.unlockWithRecovery(next.display);
    assert(reopened.unlocked, 'new recovery key unlocks after the dropped commit');
  }

  console.log('smoke-sync-vault: OK');
}

main().catch((err) => {
  console.error('smoke-sync-vault FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
