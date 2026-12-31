/**
 * Offline MV3 sync vault lifecycle (local wraps + in-memory key ring).
 * Attaches CSI.syncVault. Requires CSI.syncCrypto. Makes no network calls.
 * Gated behind SYNC_VAULT_ENABLED (true in this release; sync still opt-in).
 */
(function (global) {
  'use strict';

  const CSI = (global.CSI = global.CSI || {});
  if (!CSI.syncCrypto) {
    throw new Error('CSI syncCrypto missing');
  }

  const sc = CSI.syncCrypto;

  // Off by default: zero visible UI or behavior change until explicitly enabled.
  const SYNC_VAULT_ENABLED = true;

  const STORAGE_KEY = 'csi_sync_vault';
  const SESSION_KEY = 'csi_sync_vault_session';
  const LOCK_GEN_KEY = 'csi_sync_vault_lock_gen';
  const DEFAULT_IDLE_LOCK_MS = sc.DEFAULT_IDLE_LOCK_MS;
  const FORMAT_VERSION = 1;

  const DEFAULT_SLOT_TO_RECORD_TYPE = {
    '0': 'taste_profile',
    '1': 'taste_map',
    '2': 'listing_filters',
    '3': 'compare',
    '4': 'saved_watch'
  };

  const HEX = '0123456789abcdef';

  let enabledOverride = null;
  let pendingSetup = null;
  let ring = null;
  let meta = null;
  let sessionKeysSupported = null;
  let lockedReason = 'never_configured';
  let sessionEpoch = 0;
  let lockEpoch = 0;
  let opQueue = Promise.resolve();
  let nowFn = function () {
    return Date.now();
  };

  function enqueueOp(fn) {
    const run = opQueue.then(fn, fn);
    opQueue = run.then(
      function () {},
      function () {}
    );
    return run;
  }

  function SyncVaultError(message) {
    const err = new Error(message || 'sync vault error');
    err.name = 'SyncVaultError';
    return err;
  }

  function isEnabled() {
    if (enabledOverride !== null) return !!enabledOverride;
    return SYNC_VAULT_ENABLED === true;
  }

  function assertEnabled() {
    if (!isEnabled()) throw SyncVaultError('disabled');
  }

  function getChrome() {
    return global.chrome;
  }

  function bytesToBase64Url(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = '';
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    const b64 =
      typeof global.btoa === 'function'
        ? global.btoa(bin)
        : Buffer.from(u8).toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlToBytes(str) {
    if (typeof str !== 'string' || !str) throw SyncVaultError();
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const padded = b64 + pad;
    let bin;
    if (typeof global.atob === 'function') {
      try {
        bin = global.atob(padded);
      } catch (e) {
        throw SyncVaultError();
      }
    } else {
      bin = Buffer.from(padded, 'base64').toString('binary');
    }
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function byteToHex(n) {
    return HEX[(n >>> 4) & 15] + HEX[n & 15];
  }

  function randomUuid() {
    const c = global.crypto;
    if (!c || typeof c.getRandomValues !== 'function') throw SyncVaultError();
    const b = new Uint8Array(16);
    c.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return (
      byteToHex(b[0]) +
      byteToHex(b[1]) +
      byteToHex(b[2]) +
      byteToHex(b[3]) +
      '-' +
      byteToHex(b[4]) +
      byteToHex(b[5]) +
      '-' +
      byteToHex(b[6]) +
      byteToHex(b[7]) +
      '-' +
      byteToHex(b[8]) +
      byteToHex(b[9]) +
      '-' +
      byteToHex(b[10]) +
      byteToHex(b[11]) +
      byteToHex(b[12]) +
      byteToHex(b[13]) +
      byteToHex(b[14]) +
      byteToHex(b[15])
    );
  }

  async function recoveryOpensStoredVault(stored, recoveryKey) {
    const recWraps = ((stored && stored.umk_wraps) || [])
      .map(deserializeUmkWrap)
      .filter(function (w) {
        return w.wrap_kind === 'recovery';
      });
    if (!recWraps.length || recoveryKey == null) return false;
    try {
      await sc.unwrapUmkWithRecovery(recWraps[0], recoveryKey);
      return true;
    } catch (e) {
      return false;
    }
  }

  function storageArea(name) {
    const chrome = getChrome();
    if (!chrome || !chrome.storage || !chrome.storage[name]) return null;
    return chrome.storage[name];
  }

  function storageGet(area, keys) {
    return new Promise(function (resolve, reject) {
      try {
        area.get(keys, function (result) {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncVaultError());
            return;
          }
          resolve(result || {});
        });
      } catch (e) {
        reject(SyncVaultError());
      }
    });
  }

  function storageSet(area, obj) {
    return new Promise(function (resolve, reject) {
      try {
        area.set(obj, function () {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncVaultError());
            return;
          }
          resolve();
        });
      } catch (e) {
        reject(SyncVaultError());
      }
    });
  }

  function storageRemove(area, keys) {
    return new Promise(function (resolve, reject) {
      try {
        area.remove(keys, function () {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncVaultError());
            return;
          }
          resolve();
        });
      } catch (e) {
        reject(SyncVaultError());
      }
    });
  }

  function serializeUmkWrap(wrap) {
    return {
      account_id: wrap.account_id,
      wrap_id: wrap.wrap_id,
      wrap_kind: wrap.wrap_kind,
      kdf_params: wrap.kdf_params,
      format_version: wrap.format_version,
      key_version: wrap.key_version,
      nonce: bytesToBase64Url(wrap.nonce),
      wrapped_umk: bytesToBase64Url(wrap.wrapped_umk)
    };
  }

  function serializeDekWrap(wrap) {
    return {
      account_id: wrap.account_id,
      dek_slot: wrap.dek_slot,
      umk_key_version: wrap.umk_key_version,
      dek_key_version: wrap.dek_key_version,
      format_version: wrap.format_version,
      kdf_params: wrap.kdf_params,
      nonce: bytesToBase64Url(wrap.nonce),
      wrapped_dek: bytesToBase64Url(wrap.wrapped_dek)
    };
  }

  function deserializeUmkWrap(row) {
    return {
      account_id: row.account_id,
      wrap_id: row.wrap_id,
      wrap_kind: row.wrap_kind,
      kdf_params: row.kdf_params,
      format_version: row.format_version,
      key_version: row.key_version,
      nonce: base64UrlToBytes(row.nonce),
      wrapped_umk: base64UrlToBytes(row.wrapped_umk)
    };
  }

  function deserializeDekWrap(row) {
    return {
      account_id: row.account_id,
      dek_slot: row.dek_slot,
      umk_key_version: row.umk_key_version,
      dek_key_version: row.dek_key_version,
      format_version: row.format_version,
      kdf_params: row.kdf_params,
      nonce: base64UrlToBytes(row.nonce),
      wrapped_dek: base64UrlToBytes(row.wrapped_dek)
    };
  }

  function assertNoPlaintextInValue(value, path) {
    if (value == null) return;
    if (typeof value === 'string') {
      if (
        path.indexOf('passphrase') !== -1 ||
        path.indexOf('recovery_key') !== -1 ||
        path.indexOf('umk_raw') !== -1 ||
        path.indexOf('dek_raw') !== -1
      ) {
        throw SyncVaultError();
      }
      return;
    }
    if (typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        assertNoPlaintextInValue(value[i], path + '[' + i + ']');
      }
      return;
    }
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (
        k === 'passphrase' ||
        k === 'recovery_key' ||
        k === 'recoveryKey' ||
        k === 'umk_raw' ||
        k === 'dek_raw' ||
        k === 'keyBytes' ||
        k === 'umk' ||
        k === 'deks'
      ) {
        throw SyncVaultError();
      }
      assertNoPlaintextInValue(value[k], path + '.' + k);
    }
  }

  async function loadStoredVault() {
    const local = storageArea('local');
    if (!local) throw SyncVaultError();
    const result = await storageGet(local, STORAGE_KEY);
    return result[STORAGE_KEY] || null;
  }

  async function saveStoredVault(record) {
    assertNoPlaintextInValue(record, STORAGE_KEY);
    const local = storageArea('local');
    if (!local) throw SyncVaultError();
    const sync = storageArea('sync');
    // Never write vault material to chrome.storage.sync.
    if (sync) {
      const syncHit = await storageGet(sync, STORAGE_KEY);
      if (syncHit && syncHit[STORAGE_KEY] != null) throw SyncVaultError();
    }
    const payload = {};
    payload[STORAGE_KEY] = record;
    await storageSet(local, payload);
  }

  async function clearStoredVault() {
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, STORAGE_KEY);
  }

  function isCryptoKey(k) {
    const Ctor = global.CryptoKey;
    if (typeof Ctor === 'function') {
      try {
        if (k instanceof Ctor) return true;
      } catch (e) {
        /* cross-realm */
      }
    }
    return !!(k && typeof k === 'object' && k.type && k.algorithm && k.algorithm.name);
  }

  async function probeSessionCryptoKeySupport() {
    if (sessionKeysSupported !== null) return sessionKeysSupported;
    const session = storageArea('session');
    if (!session) {
      sessionKeysSupported = false;
      return false;
    }
    const probeKey = '__csi_vault_ck_probe__';
    try {
      const dek = await sc.generateDek();
      const obj = {};
      obj[probeKey] = dek;
      await storageSet(session, obj);
      const got = await storageGet(session, probeKey);
      await storageRemove(session, probeKey);
      sessionKeysSupported = isCryptoKey(got[probeKey]);
    } catch (e) {
      sessionKeysSupported = false;
      try {
        await storageRemove(session, probeKey);
      } catch (e2) {
        /* ignore */
      }
    }
    return sessionKeysSupported;
  }

  async function readLockGen() {
    const local = storageArea('local');
    if (!local) throw SyncVaultError();
    const result = await storageGet(local, LOCK_GEN_KEY);
    const n = result[LOCK_GEN_KEY];
    if (n == null) return 0;
    if (!Number.isSafeInteger(n) || n < 0) throw SyncVaultError();
    return n;
  }

  async function bumpLockGen() {
    const next = (await readLockGen()) + 1;
    if (!Number.isSafeInteger(next) || next < 1) throw SyncVaultError();
    const local = storageArea('local');
    if (!local) throw SyncVaultError();
    const payload = {};
    payload[LOCK_GEN_KEY] = next;
    await storageSet(local, payload);
    return next;
  }

  async function sessionPayloadPresent() {
    const session = storageArea('session');
    if (!session) return false;
    const got = await storageGet(session, SESSION_KEY);
    const stored = got[SESSION_KEY];
    if (stored == null) return false;
    if (stored && typeof stored === 'object' && stored.locked === true && !stored.umk) {
      return false;
    }
    return true;
  }

  async function clearSessionKeys() {
    const session = storageArea('session');
    if (!session) return true;
    try {
      await storageRemove(session, SESSION_KEY);
    } catch (e) {
      try {
        const tomb = {};
        tomb[SESSION_KEY] = { locked: true };
        await storageSet(session, tomb);
      } catch (e2) {
        /* fall through to presence check */
      }
    }
    try {
      return !(await sessionPayloadPresent());
    } catch (e) {
      return false;
    }
  }

  async function persistSessionKeys(state) {
    try {
      const epoch = sessionEpoch;
      const ok = await probeSessionCryptoKeySupport();
      if (!ok) {
        await clearSessionKeys();
        return false;
      }
      if (epoch !== sessionEpoch || !ring || ring.isLocked()) {
        await clearSessionKeys();
        return false;
      }
      const session = storageArea('session');
      let lockGen;
      try {
        lockGen = await readLockGen();
      } catch (e) {
        // A lock-generation read failure is not a CryptoKey probe failure.
        // Skip this persist, but leave session support cached so a later
        // unlock can persist again once the generation is readable.
        await clearSessionKeys();
        return false;
      }
      const payload = {};
      payload[SESSION_KEY] = {
        account_id: state.accountId,
        umk: state.umk,
        deks: state.deks,
        umk_key_version: state.umkKeyVersion,
        dek_key_version: state.dekKeyVersion,
        idle_timeout_ms: state.idleTimeoutMs,
        last_touch: state.lastTouch != null ? state.lastTouch : nowFn(),
        lock_gen: lockGen
      };
      try {
        await storageSet(session, payload);
      } catch (e) {
        sessionKeysSupported = false;
        await clearSessionKeys();
        return false;
      }
      if (epoch !== sessionEpoch || !ring || ring.isLocked()) {
        await clearSessionKeys();
        return false;
      }
      return true;
    } catch (e) {
      try {
        await clearSessionKeys();
      } catch (e2) {
        /* ignore */
      }
      return false;
    }
  }

  function idleTimeoutOrDefault(value) {
    return value != null ? value : DEFAULT_IDLE_LOCK_MS;
  }

  async function tryRestoreFromSession() {
    if (ring && !ring.isLocked()) return true;
    const session = storageArea('session');
    if (!session) return false;
    let got;
    try {
      got = await storageGet(session, SESSION_KEY);
    } catch (e) {
      await clearSessionKeys();
      return false;
    }
    const stored = got[SESSION_KEY];
    if (!stored || typeof stored !== 'object') return false;
    if (!isCryptoKey(stored.umk)) {
      await clearSessionKeys();
      return false;
    }
    if (!meta || stored.account_id !== meta.account_id) {
      await clearSessionKeys();
      lockedReason = meta ? 'locked' : 'never_configured';
      return false;
    }
    let lockGen;
    try {
      lockGen = await readLockGen();
    } catch (e) {
      await clearSessionKeys();
      lockedReason = 'locked';
      return false;
    }
    if (
      !Number.isSafeInteger(stored.lock_gen) ||
      stored.lock_gen !== lockGen ||
      !Number.isSafeInteger(stored.umk_key_version) ||
      stored.umk_key_version !== meta.umk_key_version ||
      !Number.isSafeInteger(stored.dek_key_version) ||
      stored.dek_key_version !== meta.dek_key_version
    ) {
      await clearSessionKeys();
      lockedReason = 'locked';
      return false;
    }
    const idleMs =
      stored.idle_timeout_ms != null ? stored.idle_timeout_ms : DEFAULT_IDLE_LOCK_MS;
    const now = nowFn();
    if (
      typeof stored.last_touch !== 'number' ||
      !Number.isFinite(stored.last_touch) ||
      stored.last_touch > now ||
      now - stored.last_touch >= idleMs
    ) {
      await clearSessionKeys();
      lockedReason = 'idle';
      return false;
    }
    const deks = {};
    const incoming = stored.deks || {};
    const keys = Object.keys(incoming);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!isCryptoKey(incoming[k])) {
        await clearSessionKeys();
        return false;
      }
      deks[k] = incoming[k];
    }
    try {
      ring = sc.createKeyRing({ idleMs: idleMs, now: nowFn });
      ring.unlock({ umk: stored.umk, deks: deks, lastTouch: stored.last_touch });
      if (ring.isLocked()) {
        ring = null;
        await clearSessionKeys();
        lockedReason = 'idle';
        return false;
      }
      lockedReason = null;
      return true;
    } catch (e) {
      ring = null;
      await clearSessionKeys();
      lockedReason = 'locked';
      return false;
    }
  }

  async function dropRing(reason) {
    sessionEpoch += 1;
    lockEpoch += 1;
    if (ring) {
      try {
        ring.lock();
      } catch (e) {
        /* ignore */
      }
    }
    ring = null;
    lockedReason = reason || 'locked';
    // Bump the durable generation before clearing session keys so a failed
    // remove cannot restore leftover keys on the next status call.
    let bumped = false;
    try {
      await bumpLockGen();
      bumped = true;
    } catch (e) {
      /* clear is the remaining backstop */
    }
    const cleared = await clearSessionKeys();
    if (!bumped && !cleared) throw SyncVaultError();
  }

  function statusSnapshot() {
    const unlocked = !!(ring && !ring.isLocked());
    return {
      enabled: isEnabled(),
      configured: !!(meta && meta.account_id),
      unlocked: unlocked,
      lockedReason: unlocked ? null : lockedReason,
      idleTimeoutMs: idleTimeoutOrDefault(meta && meta.idle_timeout_ms),
      lockGeneration: lockEpoch,
      accountId: meta && meta.account_id ? meta.account_id : null
    };
  }

  async function requireUnlockedRing() {
    await ensureMetaLoaded();
    if (lockedReason !== 'manual' && lockedReason !== 'idle') {
      await tryRestoreFromSession();
    }
    if (!ring || ring.isLocked()) throw SyncVaultError('locked');
  }

  /**
   * Service-worker only. Returns live CryptoKeys for the unlocked vault.
   * Callers must not send these keys across chrome.runtime messaging.
   */
  function getUnlockedSyncKeys() {
    return enqueueOp(async function () {
      assertEnabled();
      await requireUnlockedRing();
      const slotMap =
        (meta && meta.slot_to_record_type) || DEFAULT_SLOT_TO_RECORD_TYPE;
      const deks = {};
      const slotKeys = Object.keys(slotMap);
      for (let i = 0; i < slotKeys.length; i++) {
        const slot = Number(slotKeys[i]);
        deks[slot] = ring.getDek(slot);
      }
      return {
        accountId: meta.account_id,
        deks: deks,
        slotToRecordType: slotMap,
        umkKeyVersion: meta.umk_key_version,
        dekKeyVersion: meta.dek_key_version,
        lockGeneration: lockEpoch
      };
    });
  }

  function touchUnlocked() {
    return enqueueOp(async function () {
      assertEnabled();
      await requireUnlockedRing();
      ring.touch();
      const slotMap =
        (meta && meta.slot_to_record_type) || DEFAULT_SLOT_TO_RECORD_TYPE;
      const deks = {};
      const slotKeys = Object.keys(slotMap);
      for (let i = 0; i < slotKeys.length; i++) {
        const slot = Number(slotKeys[i]);
        deks[slot] = ring.getDek(slot);
      }
      await persistSessionKeys({
        accountId: meta.account_id,
        umk: ring.getUmk(),
        deks: deks,
        umkKeyVersion: meta.umk_key_version,
        dekKeyVersion: meta.dek_key_version,
        idleTimeoutMs: idleTimeoutOrDefault(meta.idle_timeout_ms),
        lastTouch: nowFn()
      });
      return true;
    });
  }

  function asStoredUmkWrap(row) {
    if (!row) throw SyncVaultError();
    if (typeof row.nonce === 'string' && typeof row.wrapped_umk === 'string') {
      return {
        account_id: row.account_id,
        wrap_id: row.wrap_id,
        wrap_kind: row.wrap_kind,
        kdf_params: row.kdf_params,
        format_version: row.format_version,
        key_version: row.key_version,
        nonce: row.nonce,
        wrapped_umk: row.wrapped_umk
      };
    }
    return serializeUmkWrap(row);
  }

  function asStoredDekWrap(row) {
    if (!row) throw SyncVaultError();
    if (typeof row.nonce === 'string' && typeof row.wrapped_dek === 'string') {
      return {
        account_id: row.account_id,
        dek_slot: row.dek_slot,
        umk_key_version: row.umk_key_version,
        dek_key_version: row.dek_key_version,
        format_version: row.format_version,
        kdf_params: row.kdf_params,
        nonce: row.nonce,
        wrapped_dek: row.wrapped_dek
      };
    }
    return serializeDekWrap(row);
  }

  function generationIsComplete(generationDek, allDekWraps, preferred) {
    const needed = {};
    const source = preferred && typeof preferred === 'object' ? preferred : null;
    if (source) {
      const sourceKeys = Object.keys(source);
      for (let i = 0; i < sourceKeys.length; i++) needed[sourceKeys[i]] = 1;
    }
    for (let i = 0; i < allDekWraps.length; i++) {
      needed[String(allDekWraps[i].dek_slot)] = 1;
    }
    const have = {};
    for (let i = 0; i < generationDek.length; i++) {
      have[String(generationDek[i].dek_slot)] = 1;
    }
    const keys = Object.keys(needed);
    if (!keys.length) return false;
    for (let i = 0; i < keys.length; i++) {
      if (!have[keys[i]]) return false;
    }
    return true;
  }

  function slotMapForDekWraps(dekWraps, preferred) {
    const source = preferred && typeof preferred === 'object' ? preferred : DEFAULT_SLOT_TO_RECORD_TYPE;
    const map = {};
    for (let i = 0; i < dekWraps.length; i++) {
      const slot = String(dekWraps[i].dek_slot);
      if (source[slot]) map[slot] = source[slot];
      else if (DEFAULT_SLOT_TO_RECORD_TYPE[slot]) map[slot] = DEFAULT_SLOT_TO_RECORD_TYPE[slot];
    }
    if (!Object.keys(map).length) throw SyncVaultError();
    return map;
  }

  /**
   * Fresh-device restore: unlock a consistent wrap generation in memory, then
   * persist. Refuses to overwrite an existing vault. A failed unlock leaves
   * the device unconfigured so login can retry the download.
   */
  function restoreFromWraps(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      const existing = await ensureMetaLoaded();
      if (existing) throw SyncVaultError('already_configured');
      if (typeof opts.accountId !== 'string' || !opts.accountId) {
        throw SyncVaultError();
      }
      const startedLockEpoch = lockEpoch;
      const umkWraps = Array.isArray(opts.umkWraps) ? opts.umkWraps.map(asStoredUmkWrap) : [];
      const dekWraps = Array.isArray(opts.dekWraps) ? opts.dekWraps.map(asStoredDekWrap) : [];
      if (!umkWraps.length || !dekWraps.length) throw SyncVaultError();

      const versions = [];
      const seenVersion = {};
      for (let i = 0; i < umkWraps.length; i++) {
        const version = umkWraps[i].key_version;
        if (!seenVersion[version]) {
          seenVersion[version] = 1;
          versions.push(version);
        }
      }
      versions.sort(function (a, b) {
        return b - a;
      });

      let chosen = null;
      let lastError = null;
      for (let v = 0; v < versions.length; v++) {
        const umkVersion = versions[v];
        const generationUmk = umkWraps.filter(function (w) {
          return w.key_version === umkVersion;
        });
        const generationDek = dekWraps.filter(function (w) {
          return w.umk_key_version === umkVersion;
        });
        if (!generationUmk.length || !generationDek.length) continue;
        if (!generationIsComplete(generationDek, dekWraps, opts.slotToRecordType)) continue;
        if (opts.recoveryKey != null) {
          const recWraps = generationUmk
            .map(deserializeUmkWrap)
            .filter(function (w) {
              return w.wrap_kind === 'recovery';
            });
          if (!recWraps.length) continue;
          try {
            await sc.unwrapUmkWithRecovery(recWraps[0], opts.recoveryKey);
          } catch (e) {
            continue;
          }
        }
        try {
          let umk = null;
          if (opts.passphrase) {
            const wraps = generationUmk
              .map(deserializeUmkWrap)
              .filter(function (w) {
                return w.wrap_kind === 'passphrase';
              });
            if (!wraps.length) throw SyncVaultError();
            umk = await sc.unwrapUmkWithPassphrase(wraps[0], opts.passphrase);
          } else {
            if (opts.recoveryKey == null) throw SyncVaultError('recovery_required');
            const wraps = generationUmk
              .map(deserializeUmkWrap)
              .filter(function (w) {
                return w.wrap_kind === 'recovery';
              });
            if (!wraps.length) throw SyncVaultError();
            umk = await sc.unwrapUmkWithRecovery(wraps[0], opts.recoveryKey);
          }
          const opened = generationDek.map(deserializeDekWrap);
          for (let i = 0; i < opened.length; i++) {
            await sc.unwrapDek(opened[i], umk);
          }
          chosen = {
            umkWraps: generationUmk,
            dekWraps: generationDek,
            umk: umk
          };
          break;
        } catch (e) {
          lastError = e;
        }
      }
      if (!chosen) {
        if (lastError && lastError.name === 'SyncVaultError') throw lastError;
        throw SyncVaultError('recovery_mismatch');
      }
      if (startedLockEpoch !== lockEpoch) throw SyncVaultError('locked');

      const record = {
        format_version: FORMAT_VERSION,
        account_id: opts.accountId,
        umk_key_version: chosen.umkWraps[0].key_version,
        dek_key_version: chosen.dekWraps.reduce(function (m, w) {
          return w.dek_key_version > m ? w.dek_key_version : m;
        }, 0),
        idle_timeout_ms: DEFAULT_IDLE_LOCK_MS,
        slot_to_record_type: slotMapForDekWraps(chosen.dekWraps, opts.slotToRecordType),
        umk_wraps: chosen.umkWraps,
        dek_wraps: chosen.dekWraps
      };
      await saveStoredVault(record);
      if (startedLockEpoch !== lockEpoch) {
        await clearStoredVault();
        meta = null;
        lockedReason = 'never_configured';
        throw SyncVaultError('locked');
      }
      meta = record;
      lockedReason = 'locked';
      try {
        return await unlockWithUmk(chosen.umk, record, startedLockEpoch);
      } catch (e) {
        await clearStoredVault();
        meta = null;
        ring = null;
        lockedReason = 'never_configured';
        throw e;
      }
    });
  }

  /**
   * Replace an already configured vault with a newer complete remote generation.
   * Used when another device rotated wraps and this device still has the old set.
   */
  function adoptRemoteGeneration(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      const stored = await ensureMetaLoaded();
      if (!stored) throw SyncVaultError('not_configured');
      if (typeof opts.accountId !== 'string' || opts.accountId !== stored.account_id) {
        throw SyncVaultError();
      }
      await requireUnlockedRing();
      const startedLockEpoch = lockEpoch;
      const umkWraps = Array.isArray(opts.umkWraps) ? opts.umkWraps.map(asStoredUmkWrap) : [];
      const dekWraps = Array.isArray(opts.dekWraps) ? opts.dekWraps.map(asStoredDekWrap) : [];
      if (!umkWraps.length || !dekWraps.length) throw SyncVaultError();

      let remoteVersion = 0;
      for (let i = 0; i < umkWraps.length; i++) {
        if (umkWraps[i].key_version > remoteVersion) remoteVersion = umkWraps[i].key_version;
      }
      if (remoteVersion < stored.umk_key_version) return statusSnapshot();
      if (remoteVersion === stored.umk_key_version) {
        const localSlots = {};
        const localDeks = stored.dek_wraps || [];
        for (let i = 0; i < localDeks.length; i++) {
          localSlots[String(localDeks[i].dek_slot)] = 1;
        }
        let addsSlot = false;
        for (let i = 0; i < dekWraps.length; i++) {
          if (
            dekWraps[i].umk_key_version === remoteVersion &&
            !localSlots[String(dekWraps[i].dek_slot)]
          ) {
            addsSlot = true;
          }
        }
        if (!addsSlot) return statusSnapshot();
      }

      const generationUmk = umkWraps.filter(function (w) {
        return w.key_version === remoteVersion;
      });
      const generationDek = dekWraps.filter(function (w) {
        return w.umk_key_version === remoteVersion;
      });
      if (
        !generationUmk.length ||
        !generationIsComplete(generationDek, dekWraps, stored.slot_to_record_type)
      ) {
        if (opts.recoveryKey != null && (await recoveryOpensStoredVault(stored, opts.recoveryKey))) {
          return statusSnapshot();
        }
        throw SyncVaultError('recovery_mismatch');
      }

      let umk = null;
      let openedWithPassphrase = false;
      if (opts.passphrase) {
        const wraps = generationUmk
          .map(deserializeUmkWrap)
          .filter(function (w) {
            return w.wrap_kind === 'passphrase';
          });
        if (wraps.length) {
          try {
            umk = await sc.unwrapUmkWithPassphrase(wraps[0], opts.passphrase);
            openedWithPassphrase = true;
          } catch (e) {
            umk = null;
          }
        }
      }
      if (opts.recoveryKey != null) {
        const recWraps = generationUmk
          .map(deserializeUmkWrap)
          .filter(function (w) {
            return w.wrap_kind === 'recovery';
          });
        if (!recWraps.length) {
          if (await recoveryOpensStoredVault(stored, opts.recoveryKey)) return statusSnapshot();
          throw SyncVaultError('recovery_mismatch');
        }
        try {
          await sc.unwrapUmkWithRecovery(recWraps[0], opts.recoveryKey);
        } catch (e) {
          // A newer wrap can be staged before the server accepts the new
          // recovery proof. The still-valid old key must not fail login.
          if (await recoveryOpensStoredVault(stored, opts.recoveryKey)) return statusSnapshot();
          throw SyncVaultError('recovery_mismatch');
        }
      }
      if (!umk) {
        if (opts.recoveryKey == null) {
          throw SyncVaultError(openedWithPassphrase ? 'recovery_mismatch' : 'recovery_required');
        }
        const wraps = generationUmk
          .map(deserializeUmkWrap)
          .filter(function (w) {
            return w.wrap_kind === 'recovery';
          });
        if (!wraps.length) throw SyncVaultError();
        umk = await sc.unwrapUmkWithRecovery(wraps[0], opts.recoveryKey);
      }
      const opened = generationDek.map(deserializeDekWrap);
      for (let i = 0; i < opened.length; i++) {
        await sc.unwrapDek(opened[i], umk);
      }
      if (startedLockEpoch !== lockEpoch) throw SyncVaultError('locked');

      const previous = stored;
      const mergedDek = generationDek.slice();
      if (remoteVersion === stored.umk_key_version) {
        const have = {};
        for (let i = 0; i < mergedDek.length; i++) have[String(mergedDek[i].dek_slot)] = 1;
        const prior = stored.dek_wraps || [];
        for (let i = 0; i < prior.length; i++) {
          if (!have[String(prior[i].dek_slot)]) mergedDek.push(prior[i]);
        }
      }
      const record = {
        format_version: FORMAT_VERSION,
        account_id: stored.account_id,
        umk_key_version: remoteVersion,
        dek_key_version: mergedDek.reduce(function (m, w) {
          return w.dek_key_version > m ? w.dek_key_version : m;
        }, 0),
        idle_timeout_ms: idleTimeoutOrDefault(stored.idle_timeout_ms),
        slot_to_record_type: slotMapForDekWraps(mergedDek, stored.slot_to_record_type),
        umk_wraps: remoteVersion === stored.umk_key_version ? stored.umk_wraps : generationUmk,
        dek_wraps: mergedDek
      };
      await saveStoredVault(record);
      if (startedLockEpoch !== lockEpoch) {
        await saveStoredVault(previous);
        meta = previous;
        await dropRing('manual');
        throw SyncVaultError('locked');
      }
      meta = record;
      lockedReason = 'locked';
      return unlockWithUmk(umk, record, startedLockEpoch);
    });
  }

  function getStoredWraps() {
    return enqueueOp(async function () {
      assertEnabled();
      const stored = await ensureMetaLoaded();
      if (!stored) throw SyncVaultError('not_configured');
      return {
        accountId: stored.account_id,
        umkWraps: (stored.umk_wraps || []).slice(),
        dekWraps: (stored.dek_wraps || []).slice()
      };
    });
  }

  /**
   * Rewrap local UMK/DEK wraps so AAD uses the server-issued account id.
   * Requires the recovery key and passphrase; keys stay inside the vault.
   */
  function rebindAccountId(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      const stored = await ensureMetaLoaded();
      if (!stored) throw SyncVaultError('not_configured');
      if (typeof opts.accountId !== 'string' || !opts.accountId) {
        throw SyncVaultError();
      }
      if (stored.account_id === opts.accountId) return statusSnapshot();
      if (opts.recoveryKey == null || opts.passphrase == null) {
        throw SyncVaultError('recovery_required');
      }
      const pendingLocal = storageArea('local');
      if (pendingLocal) {
        const pendingGot = await storageGet(pendingLocal, 'csi_sync_vault_pending_rotation');
        if (pendingGot.csi_sync_vault_pending_rotation) {
          throw SyncVaultError('rotation_pending');
        }
      }
      await requireUnlockedRing();

      const recWraps = (stored.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'recovery';
        });
      const passWraps = (stored.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'passphrase';
        });
      if (!recWraps.length || !passWraps.length) throw SyncVaultError();

      let umkRaw = null;
      let recoveryBytes = null;
      const dekRaws = [];
      try {
        umkRaw = await sc.unwrapUmkRawWithRecovery(recWraps[0], opts.recoveryKey);
        const passCheck = await sc.unwrapUmkRawWithPassphrase(
          passWraps[0],
          opts.passphrase
        );
        passCheck.fill(0);
        if (typeof opts.recoveryKey === 'string') {
          recoveryBytes = await sc.decodeRecoveryKey(opts.recoveryKey);
        } else {
          recoveryBytes = new Uint8Array(opts.recoveryKey);
        }

        const umk = await global.crypto.subtle.importKey(
          'raw',
          umkRaw,
          'HKDF',
          false,
          ['deriveKey']
        );
        const passWrap = await sc.wrapUmkWithPassphrase({
          umkRaw: umkRaw,
          passphrase: opts.passphrase,
          accountId: opts.accountId,
          wrapId: passWraps[0].wrap_id,
          keyVersion: passWraps[0].key_version
        });
        const recWrap = await sc.wrapUmkWithRecovery({
          umkRaw: umkRaw,
          recoveryBytes: recoveryBytes,
          accountId: opts.accountId,
          wrapId: recWraps[0].wrap_id,
          keyVersion: recWraps[0].key_version
        });

        const dekWraps = [];
        const deks = {};
        const oldDekWraps = (stored.dek_wraps || []).map(deserializeDekWrap);
        for (let i = 0; i < oldDekWraps.length; i++) {
          const old = oldDekWraps[i];
          const dekRaw = await sc.unwrapDekRaw(old, umk);
          dekRaws.push(dekRaw);
          deks[old.dek_slot] = await global.crypto.subtle.importKey(
            'raw',
            dekRaw,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
          );
          dekWraps.push(
            await sc.wrapDek({
              dekRaw: dekRaw,
              umk: umk,
              accountId: opts.accountId,
              dekSlot: old.dek_slot,
              umkKeyVersion: old.umk_key_version,
              dekKeyVersion: old.dek_key_version
            })
          );
        }

        const record = {
          format_version: FORMAT_VERSION,
          account_id: opts.accountId,
          umk_key_version: stored.umk_key_version,
          dek_key_version: stored.dek_key_version,
          idle_timeout_ms: idleTimeoutOrDefault(stored.idle_timeout_ms),
          slot_to_record_type:
            stored.slot_to_record_type || DEFAULT_SLOT_TO_RECORD_TYPE,
          umk_wraps: [serializeUmkWrap(passWrap), serializeUmkWrap(recWrap)],
          dek_wraps: dekWraps.map(serializeDekWrap)
        };
        const startedLockEpoch = lockEpoch;
        await saveStoredVault(record);
        if (startedLockEpoch !== lockEpoch) {
          await dropRing('manual');
          throw SyncVaultError('locked');
        }
        meta = record;
        const lastTouch = nowFn();
        ring = sc.createKeyRing({
          idleMs: record.idle_timeout_ms,
          now: nowFn
        });
        ring.unlock({ umk: umk, deks: deks, lastTouch: lastTouch });
        lockedReason = null;
        await persistSessionKeys({
          accountId: record.account_id,
          umk: umk,
          deks: deks,
          umkKeyVersion: record.umk_key_version,
          dekKeyVersion: record.dek_key_version,
          idleTimeoutMs: record.idle_timeout_ms,
          lastTouch: lastTouch
        });
        return statusSnapshot();
      } finally {
        if (umkRaw && umkRaw.fill) umkRaw.fill(0);
        if (recoveryBytes && recoveryBytes.fill) recoveryBytes.fill(0);
        for (let i = 0; i < dekRaws.length; i++) dekRaws[i].fill(0);
      }
    });
  }

  function rotateRecoveryKey(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      const stored = await ensureMetaLoaded();
      if (!stored) throw SyncVaultError('not_configured');
      if (opts.currentRecoveryKey == null || opts.newRecoveryKey == null) {
        throw SyncVaultError('recovery_required');
      }
      if (opts.passphrase == null) throw SyncVaultError('recovery_required');
      await requireUnlockedRing();
      const localPending = storageArea('local');
      if (!localPending) throw SyncVaultError();
      const pendingGot = await storageGet(localPending, 'csi_sync_vault_pending_rotation');
      if (pendingGot.csi_sync_vault_pending_rotation) throw SyncVaultError('rotation_pending');
      const recWraps = (stored.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'recovery';
        });
      if (!recWraps.length) throw SyncVaultError();
      const passWraps = (stored.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'passphrase';
        });
      if (!passWraps.length) throw SyncVaultError();

      let newRecoveryBytes = null;
      try {
        await sc.unwrapUmkWithRecovery(recWraps[0], opts.currentRecoveryKey);
        await sc.unwrapUmkWithPassphrase(passWraps[0], opts.passphrase);
        if (typeof opts.newRecoveryKey === 'string') {
          newRecoveryBytes = await sc.decodeRecoveryKey(opts.newRecoveryKey);
        } else {
          newRecoveryBytes = new Uint8Array(opts.newRecoveryKey);
        }
        const slotMap = stored.slot_to_record_type || DEFAULT_SLOT_TO_RECORD_TYPE;
        const slots = [];
        const dekWraps = (stored.dek_wraps || []).map(deserializeDekWrap);
        for (let i = 0; i < dekWraps.length; i++) {
          const slot = dekWraps[i].dek_slot;
          const records = [];
          const incoming = Array.isArray(opts.records) ? opts.records : [];
          for (let j = 0; j < incoming.length; j++) {
            const row = incoming[j];
            if (row && row.dek_slot === slot) {
              records.push({ row: row, dek: ring.getDek(slot) });
            }
          }
          slots.push({ dekSlot: slot, records: records });
        }
        const rotated = await sc.compromiseRotate({
          accountId: stored.account_id,
          newUmkKeyVersion: stored.umk_key_version + 1,
          newDekKeyVersion: stored.dek_key_version + 1,
          umkWraps: [
            {
              wrapKind: 'passphrase',
              passphrase: opts.passphrase,
              wrapId: randomUuid()
            },
            {
              wrapKind: 'recovery',
              recoveryBytes: newRecoveryBytes,
              wrapId: randomUuid()
            }
          ],
          slots: slots,
          slotToRecordType: slotMap
        });
        const rotationId = randomUuid();
        const pending = {
          format_version: FORMAT_VERSION,
          account_id: stored.account_id,
          umk_key_version: rotated.umkKeyVersion,
          dek_key_version: rotated.dekKeyVersion,
          idle_timeout_ms: idleTimeoutOrDefault(stored.idle_timeout_ms),
          slot_to_record_type: slotMap,
          umk_wraps: rotated.umkWraps.map(serializeUmkWrap),
          dek_wraps: rotated.dekWraps.map(serializeDekWrap),
          rotation_id: rotationId,
          staged_lock_epoch: lockEpoch
        };
        const local = storageArea('local');
        if (!local) throw SyncVaultError();
        await storageSet(local, { csi_sync_vault_pending_rotation: pending });
        return {
          rotationId: rotationId,
          previous: recWraps.map(serializeUmkWrap),
          previousDekWraps: (stored.dek_wraps || []).slice(),
          current: pending.umk_wraps.filter(function (w) {
            return w.wrap_kind === 'recovery';
          })[0],
          umkWraps: pending.umk_wraps,
          dekWraps: pending.dek_wraps,
          records: rotated.records
        };
      } finally {
        if (newRecoveryBytes && newRecoveryBytes.fill) newRecoveryBytes.fill(0);
      }
    });
  }

  function commitRecoveryRotation(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      const local = storageArea('local');
      if (!local) throw SyncVaultError();
      const got = await storageGet(local, 'csi_sync_vault_pending_rotation');
      const pending = got.csi_sync_vault_pending_rotation;
      if (!pending || !pending.account_id) throw SyncVaultError('not_configured');
      const bound = await ensureMetaLoaded();
      if (!bound || bound.account_id !== pending.account_id) {
        throw SyncVaultError('conflict');
      }
      if (opts.rotationId && pending.rotation_id && opts.rotationId !== pending.rotation_id) {
        throw SyncVaultError('rotation_pending');
      }
      if (opts.passphrase == null) throw SyncVaultError('recovery_required');
      const passWraps = (pending.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'passphrase';
        });
      if (!passWraps.length) throw SyncVaultError();
      const stagedLockEpoch =
        typeof pending.staged_lock_epoch === 'number' ? pending.staged_lock_epoch : lockEpoch;
      const umk = await sc.unwrapUmkWithPassphrase(passWraps[0], opts.passphrase);
      const record = {
        format_version: pending.format_version,
        account_id: pending.account_id,
        umk_key_version: pending.umk_key_version,
        dek_key_version: pending.dek_key_version,
        idle_timeout_ms: pending.idle_timeout_ms,
        slot_to_record_type: pending.slot_to_record_type,
        umk_wraps: pending.umk_wraps,
        dek_wraps: pending.dek_wraps
      };
      await saveStoredVault(record);
      await storageRemove(local, 'csi_sync_vault_pending_rotation');
      meta = record;
      const stillUnlocked = !!(ring && !ring.isLocked() && stagedLockEpoch === lockEpoch);
      if (!stillUnlocked) {
        await dropRing(lockedReason === 'never_configured' ? 'locked' : lockedReason || 'locked');
        return statusSnapshot();
      }
      return unlockWithUmk(umk, record, lockEpoch);
    });
  }

  function rollbackRecoveryRotation(opts) {
    return enqueueOp(async function () {
      opts = opts || {};
      const local = storageArea('local');
      if (!local) return { ok: true };
      const got = await storageGet(local, 'csi_sync_vault_pending_rotation');
      const pending = got.csi_sync_vault_pending_rotation;
      if (
        opts.rotationId &&
        pending &&
        pending.rotation_id &&
        pending.rotation_id !== opts.rotationId
      ) {
        throw SyncVaultError('rotation_pending');
      }
      await storageRemove(local, 'csi_sync_vault_pending_rotation');
      return { ok: true };
    });
  }

  function pendingRotationInfo() {
    return enqueueOp(async function () {
      const local = storageArea('local');
      if (!local) return null;
      const got = await storageGet(local, 'csi_sync_vault_pending_rotation');
      const pending = got.csi_sync_vault_pending_rotation;
      if (!pending || !pending.account_id) return null;
      return {
        rotationId: pending.rotation_id || null,
        dekKeyVersion: pending.dek_key_version,
        umkKeyVersion: pending.umk_key_version,
        umkWraps: (pending.umk_wraps || []).map(function (wrap) {
          return { wrap_id: wrap.wrap_id, key_version: wrap.key_version, nonce: wrap.nonce };
        }),
        dekWraps: (pending.dek_wraps || []).map(function (wrap) {
          return {
            dek_slot: wrap.dek_slot,
            umk_key_version: wrap.umk_key_version,
            dek_key_version: wrap.dek_key_version,
            nonce: wrap.nonce
          };
        })
      };
    });
  }

  function pendingSyncKeys(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      await requireUnlockedRing();
      if (opts.passphrase == null) throw SyncVaultError('recovery_required');
      const local = storageArea('local');
      if (!local) throw SyncVaultError();
      const got = await storageGet(local, 'csi_sync_vault_pending_rotation');
      const pending = got.csi_sync_vault_pending_rotation;
      if (!pending || !pending.account_id) throw SyncVaultError('not_configured');
      const bound = await ensureMetaLoaded();
      if (!bound || bound.account_id !== pending.account_id) {
        throw SyncVaultError('conflict');
      }
      const passWraps = (pending.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'passphrase';
        });
      if (!passWraps.length) throw SyncVaultError();
      const umk = await sc.unwrapUmkWithPassphrase(passWraps[0], opts.passphrase);
      const dekWraps = (pending.dek_wraps || []).map(deserializeDekWrap);
      const deks = {};
      for (let i = 0; i < dekWraps.length; i++) {
        deks[dekWraps[i].dek_slot] = await sc.unwrapDek(dekWraps[i], umk);
      }
      return {
        accountId: pending.account_id,
        deks: deks,
        dekKeyVersion: pending.dek_key_version
      };
    });
  }

  function reencryptRecordsForPendingRotation(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      await requireUnlockedRing();
      const local = storageArea('local');
      if (!local) throw SyncVaultError();
      const got = await storageGet(local, 'csi_sync_vault_pending_rotation');
      const pending = got.csi_sync_vault_pending_rotation;
      if (!pending || !pending.account_id) throw SyncVaultError('not_configured');
      const bound = await ensureMetaLoaded();
      if (!bound || bound.account_id !== pending.account_id) {
        throw SyncVaultError('conflict');
      }
      if (opts.rotationId && pending.rotation_id && opts.rotationId !== pending.rotation_id) {
        throw SyncVaultError('rotation_pending');
      }
      if (opts.passphrase == null) throw SyncVaultError('recovery_required');
      const passWraps = (pending.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'passphrase';
        });
      if (!passWraps.length) throw SyncVaultError();
      const umk = await sc.unwrapUmkWithPassphrase(passWraps[0], opts.passphrase);
      const dekWraps = (pending.dek_wraps || []).map(deserializeDekWrap);
      const newDeks = {};
      for (let i = 0; i < dekWraps.length; i++) {
        newDeks[dekWraps[i].dek_slot] = await sc.unwrapDek(dekWraps[i], umk);
      }
      const slotMap = pending.slot_to_record_type || DEFAULT_SLOT_TO_RECORD_TYPE;
      const incoming = Array.isArray(opts.records) ? opts.records : [];
      const out = [];
      for (let i = 0; i < incoming.length; i++) {
        const row = incoming[i];
        if (!row || row.key_version >= pending.dek_key_version) continue;
        const oldDek = ring.getDek(row.dek_slot);
        const newDek = newDeks[row.dek_slot];
        if (!oldDek || !newDek) throw SyncVaultError();
        const plain = await sc.decryptRecord(row, oldDek, { slotToRecordType: slotMap });
        out.push(
          await sc.encryptRecord({
            dek: newDek,
            accountId: pending.account_id,
            recordId: row.record_id,
            dekSlot: row.dek_slot,
            keyVersion: pending.dek_key_version,
            recordVersion: row.record_version + 1,
            recordType: plain.record_type,
            schemaVersion: plain.schema_version,
            payload: plain.payload
          })
        );
      }
      return out;
    });
  }

  function pendingRotationMatchesRecovery(recoveryKey) {
    return enqueueOp(async function () {
      assertEnabled();
      const local = storageArea('local');
      if (!local) return false;
      const got = await storageGet(local, 'csi_sync_vault_pending_rotation');
      const pending = got.csi_sync_vault_pending_rotation;
      if (!pending || !pending.account_id || recoveryKey == null) return false;
      const wraps = (pending.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'recovery';
        });
      if (!wraps.length) return false;
      try {
        await sc.unwrapUmkWithRecovery(wraps[0], recoveryKey);
        return true;
      } catch (e) {
        return false;
      }
    });
  }

  function hasPendingRotation() {
    return enqueueOp(async function () {
      const local = storageArea('local');
      if (!local) return false;
      const got = await storageGet(local, 'csi_sync_vault_pending_rotation');
      const pending = got.csi_sync_vault_pending_rotation;
      return !!(pending && pending.account_id);
    });
  }

  async function ensureMetaLoaded() {
    if (meta) return meta;
    const stored = await loadStoredVault();
    if (stored) {
      meta = stored;
      if (!ring) lockedReason = 'locked';
    } else {
      lockedReason = 'never_configured';
    }
    return meta;
  }

  function prepareSetup(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      if (opts.now && typeof opts.now === 'function') nowFn = opts.now;
      const existing = await loadStoredVault();
      if (existing && existing.account_id) throw SyncVaultError('already_configured');

      if (pendingSetup && pendingSetup.recoveryBytes) {
        pendingSetup.recoveryBytes.fill(0);
      }
      // Drop pending immediately so a failed regenerate cannot leave a
      // recovery display paired with zeroed key bytes.
      pendingSetup = null;
      const recovery = await sc.generateRecoveryKey();
      const accountId = opts.accountId || randomUuid();
      pendingSetup = {
        accountId: accountId,
        recoveryBytes: recovery.keyBytes,
        recoveryDisplay: recovery.display,
        createdAt: nowFn()
      };
      return {
        accountId: accountId,
        recoveryDisplay: recovery.display
      };
    });
  }

  function completeSetup(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      if (!pendingSetup) throw SyncVaultError('no_pending_setup');
      const existing = await loadStoredVault();
      if (existing && existing.account_id) throw SyncVaultError('already_configured');
      if (opts.recoveryKeySavedConfirmed !== true) {
        throw SyncVaultError('recovery_save_unconfirmed');
      }
      if (
        typeof opts.recoveryConfirm !== 'string' ||
        opts.recoveryConfirm !== pendingSetup.recoveryDisplay
      ) {
        throw SyncVaultError('recovery_confirm_mismatch');
      }

      const passphrase = sc.assertPassphrase(opts.passphrase);
      const accountId = pendingSetup.accountId;
      const recoveryBytes = pendingSetup.recoveryBytes;
      const idleTimeoutMs =
        opts.idleTimeoutMs != null ? opts.idleTimeoutMs : DEFAULT_IDLE_LOCK_MS;
      if (typeof idleTimeoutMs !== 'number' || idleTimeoutMs < 0) throw SyncVaultError();

      const slotMap = opts.slotToRecordType || DEFAULT_SLOT_TO_RECORD_TYPE;
      const slotKeys = Object.keys(slotMap);
      if (!slotKeys.length) throw SyncVaultError();

      const umkRaw = global.crypto.getRandomValues(new Uint8Array(sc.KEY_BYTES));
      const dekRaws = [];
      try {
        const umk = await (async function () {
          // Import via wrap path helpers: generate non-extractable keys from raw.
          const subtle = global.crypto.subtle;
          return subtle.importKey('raw', umkRaw, 'HKDF', false, ['deriveKey']);
        })();

        const passWrap = await sc.wrapUmkWithPassphrase({
          umkRaw: umkRaw,
          passphrase: passphrase,
          accountId: accountId,
          wrapId: randomUuid(),
          keyVersion: 1
        });
        const recWrap = await sc.wrapUmkWithRecovery({
          umkRaw: umkRaw,
          recoveryBytes: recoveryBytes,
          accountId: accountId,
          wrapId: randomUuid(),
          keyVersion: 1
        });

        const dekWraps = [];
        const deks = {};
        const seenSlots = new Set();
        for (let i = 0; i < slotKeys.length; i++) {
          const key = slotKeys[i];
          // Canonical slot keys only: String(slot) === key. Reject '', ' ',
          // '0x1', '1e0', '01', and other non-decimal forms.
          if (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key)) {
            throw SyncVaultError();
          }
          const slot = Number(key);
          if (!Number.isSafeInteger(slot) || slot < 0) throw SyncVaultError();
          if (String(slot) !== key) throw SyncVaultError();
          if (seenSlots.has(slot)) throw SyncVaultError();
          seenSlots.add(slot);
          const dekRaw = global.crypto.getRandomValues(new Uint8Array(sc.KEY_BYTES));
          dekRaws.push(dekRaw);
          const dek = await global.crypto.subtle.importKey(
            'raw',
            dekRaw,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
          );
          deks[slot] = dek;
          dekWraps.push(
            await sc.wrapDek({
              dekRaw: dekRaw,
              umk: umk,
              accountId: accountId,
              dekSlot: slot,
              umkKeyVersion: 1,
              dekKeyVersion: 1
            })
          );
        }

        const record = {
          format_version: FORMAT_VERSION,
          account_id: accountId,
          umk_key_version: 1,
          dek_key_version: 1,
          idle_timeout_ms: idleTimeoutMs,
          slot_to_record_type: slotMap,
          umk_wraps: [serializeUmkWrap(passWrap), serializeUmkWrap(recWrap)],
          dek_wraps: dekWraps.map(serializeDekWrap)
        };

        const startedLockEpoch = lockEpoch;
        const lastTouch = nowFn();
        const nextRing = sc.createKeyRing({ idleMs: idleTimeoutMs, now: nowFn });
        nextRing.unlock({ umk: umk, deks: deks, lastTouch: lastTouch });
        await saveStoredVault(record);
        if (startedLockEpoch !== lockEpoch) {
          throw SyncVaultError('locked');
        }
        meta = record;
        ring = nextRing;
        lockedReason = null;
        if (pendingSetup && pendingSetup.recoveryBytes) pendingSetup.recoveryBytes.fill(0);
        pendingSetup = null;
        try {
          await persistSessionKeys({
            accountId: accountId,
            umk: umk,
            deks: deks,
            umkKeyVersion: 1,
            dekKeyVersion: 1,
            idleTimeoutMs: idleTimeoutMs,
            lastTouch: lastTouch
          });
        } catch (e) {
          await clearSessionKeys();
        }

        return statusSnapshot();
      } finally {
        umkRaw.fill(0);
        for (let i = 0; i < dekRaws.length; i++) dekRaws[i].fill(0);
      }
    });
  }

  function unlockWithPassphrase(passphrase) {
    return enqueueOp(async function () {
      assertEnabled();
      const stored = await ensureMetaLoaded();
      if (!stored) throw SyncVaultError('not_configured');
      const wraps = (stored.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'passphrase';
        });
      if (!wraps.length) throw SyncVaultError();
      const startedLockEpoch = lockEpoch;
      const umk = await sc.unwrapUmkWithPassphrase(wraps[0], passphrase);
      return unlockWithUmk(umk, stored, startedLockEpoch);
    });
  }

  function unlockWithRecovery(recoveryInput) {
    return enqueueOp(async function () {
      assertEnabled();
      const stored = await ensureMetaLoaded();
      if (!stored) throw SyncVaultError('not_configured');
      const wraps = (stored.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'recovery';
        });
      if (!wraps.length) throw SyncVaultError();
      const startedLockEpoch = lockEpoch;
      const umk = await sc.unwrapUmkWithRecovery(wraps[0], recoveryInput);
      return unlockWithUmk(umk, stored, startedLockEpoch);
    });
  }

  async function unlockWithUmk(umk, stored, startedLockEpoch) {
    const dekWraps = (stored.dek_wraps || []).map(deserializeDekWrap);
    const deks = {};
    for (let i = 0; i < dekWraps.length; i++) {
      const w = dekWraps[i];
      deks[w.dek_slot] = await sc.unwrapDek(w, umk);
    }
    if (startedLockEpoch !== lockEpoch) throw SyncVaultError('locked');
    const idleTimeoutMs = idleTimeoutOrDefault(stored.idle_timeout_ms);
    const lastTouch = nowFn();
    ring = sc.createKeyRing({ idleMs: idleTimeoutMs, now: nowFn });
    ring.unlock({ umk: umk, deks: deks, lastTouch: lastTouch });
    lockedReason = null;
    meta = stored;
    await persistSessionKeys({
      accountId: stored.account_id,
      umk: umk,
      deks: deks,
      umkKeyVersion: stored.umk_key_version,
      dekKeyVersion: stored.dek_key_version,
      idleTimeoutMs: idleTimeoutMs,
      lastTouch: lastTouch
    });
    return statusSnapshot();
  }

  function lock() {
    return enqueueOp(async function () {
      assertEnabled();
      await ensureMetaLoaded();
      if (pendingSetup && pendingSetup.recoveryBytes) {
        pendingSetup.recoveryBytes.fill(0);
      }
      pendingSetup = null;
      await dropRing('manual');
      return statusSnapshot();
    });
  }

  function changePassphrase(opts) {
    return enqueueOp(async function () {
      assertEnabled();
      opts = opts || {};
      const stored = await ensureMetaLoaded();
      if (!stored) throw SyncVaultError('not_configured');
      if (lockedReason !== 'manual' && lockedReason !== 'idle') {
        await tryRestoreFromSession();
      }
      if (!ring || ring.isLocked()) throw SyncVaultError('locked');
      const localPending = storageArea('local');
      if (localPending) {
        const pendingGot = await storageGet(localPending, 'csi_sync_vault_pending_rotation');
        if (pendingGot.csi_sync_vault_pending_rotation) {
          throw SyncVaultError('rotation_pending');
        }
      }
      const newPassphrase = sc.assertPassphrase(opts.newPassphrase);
      if (opts.recoveryKey == null) throw SyncVaultError('recovery_required');

      let recoveryBytes;
      if (typeof opts.recoveryKey === 'string') {
        recoveryBytes = await sc.decodeRecoveryKey(opts.recoveryKey);
      } else {
        recoveryBytes = new Uint8Array(opts.recoveryKey);
        if (recoveryBytes.length !== sc.KEY_BYTES) throw SyncVaultError();
      }

      const recWraps = (stored.umk_wraps || [])
        .map(deserializeUmkWrap)
        .filter(function (w) {
          return w.wrap_kind === 'recovery';
        });
      if (!recWraps.length) throw SyncVaultError();
      try {
        await sc.unwrapUmkWithRecovery(recWraps[0], recoveryBytes);
      } catch (e) {
        if (recoveryBytes && recoveryBytes.fill) recoveryBytes.fill(0);
        throw SyncVaultError('recovery_mismatch');
      }

      try {
        const startedLockEpoch = lockEpoch;
        const dekWraps = (stored.dek_wraps || []).map(deserializeDekWrap);
        const newKeyVersion = stored.umk_key_version + 1;
        const rotated = await sc.routineRotateUmk({
          accountId: stored.account_id,
          newKeyVersion: newKeyVersion,
          currentUmk: ring.getUmk(),
          umkWraps: [
            {
              wrapKind: 'passphrase',
              passphrase: newPassphrase,
              wrapId: randomUuid()
            },
            {
              wrapKind: 'recovery',
              recoveryBytes: recoveryBytes,
              wrapId: randomUuid()
            }
          ],
          dekWraps: dekWraps
        });

        const record = {
          format_version: FORMAT_VERSION,
          account_id: stored.account_id,
          umk_key_version: newKeyVersion,
          dek_key_version: stored.dek_key_version,
          idle_timeout_ms: idleTimeoutOrDefault(stored.idle_timeout_ms),
          slot_to_record_type: stored.slot_to_record_type || DEFAULT_SLOT_TO_RECORD_TYPE,
          umk_wraps: rotated.umkWraps.map(serializeUmkWrap),
          dek_wraps: rotated.dekWraps.map(serializeDekWrap)
        };
        await saveStoredVault(record);
        meta = record;

        const deks = {};
        for (let i = 0; i < rotated.dekWraps.length; i++) {
          const w = rotated.dekWraps[i];
          deks[w.dek_slot] = await sc.unwrapDek(w, rotated.umk);
        }
        ring = sc.createKeyRing({
          idleMs: record.idle_timeout_ms,
          now: nowFn
        });
        if (startedLockEpoch !== lockEpoch) {
          await dropRing('manual');
          throw SyncVaultError('locked');
        }
        const lastTouch = nowFn();
        ring.unlock({ umk: rotated.umk, deks: deks, lastTouch: lastTouch });
        lockedReason = null;
        await persistSessionKeys({
          accountId: record.account_id,
          umk: rotated.umk,
          deks: deks,
          umkKeyVersion: record.umk_key_version,
          dekKeyVersion: record.dek_key_version,
          idleTimeoutMs: record.idle_timeout_ms,
          lastTouch: lastTouch
        });
        return statusSnapshot();
      } finally {
        if (recoveryBytes && recoveryBytes.fill) recoveryBytes.fill(0);
      }
    });
  }

  function status() {
    return enqueueOp(async function () {
      // Status is readable even when disabled (reports enabled:false).
      if (!isEnabled()) {
        return {
          enabled: false,
          configured: false,
          unlocked: false,
          lockedReason: 'disabled',
          idleTimeoutMs: DEFAULT_IDLE_LOCK_MS
        };
      }
      await ensureMetaLoaded();
      if (!ring || (ring && ring.isLocked())) {
        if (ring && ring.isLocked()) {
          try {
            await dropRing('idle');
          } catch (e) {
            ring = null;
            lockedReason = 'idle';
          }
        } else if (lockedReason !== 'manual' && lockedReason !== 'idle') {
          // An explicit lock in this worker must not be undone by leftover
          // session keys if session removal failed.
          await tryRestoreFromSession();
        }
      }
      if (ring && ring.isLocked()) {
        try {
          await dropRing('idle');
        } catch (e) {
          ring = null;
          lockedReason = 'idle';
        }
      }
      return statusSnapshot();
    });
  }

  function isExtensionInternalSender(sender) {
    const chrome = getChrome();
    if (!chrome || !chrome.runtime) return false;
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (sender.tab) return false;
    return true;
  }

  async function handleRuntimeMessage(message, sender) {
    if (!message || message.type !== 'CSI_SYNC_VAULT') {
      return null;
    }
    if (!isExtensionInternalSender(sender)) {
      return { ok: false, error: 'unauthorized' };
    }
    if (!isEnabled()) {
      return { ok: false, error: 'disabled' };
    }

    const op = message.op;
    const payload = message.payload || {};
    try {
      if (op === 'status') return { ok: true, status: await status() };
      if (op === 'prepareSetup') {
        return { ok: true, setup: await prepareSetup(payload) };
      }
      if (op === 'completeSetup') {
        return { ok: true, status: await completeSetup(payload) };
      }
      if (op === 'unlockPassphrase') {
        return {
          ok: true,
          status: await unlockWithPassphrase(payload.passphrase)
        };
      }
      if (op === 'unlockRecovery') {
        return {
          ok: true,
          status: await unlockWithRecovery(payload.recoveryKey)
        };
      }
      if (op === 'lock') return { ok: true, status: await lock() };
      if (op === 'changePassphrase') {
        return { ok: true, status: await changePassphrase(payload) };
      }
      if (op === 'rebindAccountId') {
        return { ok: true, status: await rebindAccountId(payload) };
      }
      if (op === 'rotateRecoveryKey') {
        return { ok: true, result: await rotateRecoveryKey(payload) };
      }
      if (op === 'commitRecoveryRotation') {
        return { ok: true, status: await commitRecoveryRotation(payload) };
      }
      if (op === 'rollbackRecoveryRotation') {
        return { ok: true, result: await rollbackRecoveryRotation(payload) };
      }
      return { ok: false, error: 'unknown_op' };
    } catch (e) {
      const code =
        e && e.message && typeof e.message === 'string' ? e.message : 'error';
      // Never return key material; allow a small closed set of safe codes.
      const safe = {
        disabled: 1,
        already_configured: 1,
        no_pending_setup: 1,
        recovery_save_unconfirmed: 1,
        recovery_confirm_mismatch: 1,
        not_configured: 1,
        locked: 1,
        recovery_required: 1,
        recovery_mismatch: 1,
        unauthorized: 1,
        rotation_pending: 1,
        unknown_op: 1
      };
      return { ok: false, error: safe[code] ? code : 'error' };
    }
  }

  function clearSensitiveInputs(root, opts) {
    if (!root || !root.querySelectorAll) return;
    const nodes = root.querySelectorAll(
      'input[type="password"], input[data-csi-sensitive="1"]'
    );
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].value = '';
    }
    if (opts && opts.keepRecoveryDisplay) return;
    const displays = root.querySelectorAll
      ? root.querySelectorAll('#csi-vault-recovery-display, #csi-sync-generated-recovery')
      : [];
    for (let i = 0; i < displays.length; i++) {
      displays[i].textContent = '';
      if (displays[i].id === 'csi-sync-generated-recovery') displays[i].hidden = true;
    }
    if (root.id === 'csi-vault-recovery-display') root.textContent = '';
    if (root.id === 'csi-sync-generated-recovery') {
      root.textContent = '';
      root.hidden = true;
    }
  }

  /**
   * Optional popup mount. When disabled, performs no DOM changes.
   */
  function mountPopupUi(doc) {
    if (!isEnabled()) return false;
    if (!doc || !doc.body) return false;
    if (doc.getElementById('csi-sync-vault-section')) return true;

    const section = doc.createElement('section');
    section.id = 'csi-sync-vault-section';
    section.setAttribute('data-csi-sync-vault', '1');

    const h2 = doc.createElement('h2');
    h2.textContent = 'Local vault';
    section.appendChild(h2);

    const hint = doc.createElement('p');
    hint.className = 'hint';
    hint.textContent =
      'Offline encrypted vault for this device. If you lose both your passphrase and recovery key, data is unrecoverable by design.';
    section.appendChild(hint);

    const statusEl = doc.createElement('p');
    statusEl.id = 'csi-vault-status';
    statusEl.className = 'hint';
    statusEl.textContent = 'Vault: checking...';
    section.appendChild(statusEl);

    const passLabel = doc.createElement('label');
    passLabel.textContent = 'Passphrase';
    const passInput = doc.createElement('input');
    passInput.type = 'password';
    passInput.id = 'csi-vault-passphrase';
    passInput.setAttribute('autocomplete', 'off');
    passInput.setAttribute('data-csi-sensitive', '1');
    passLabel.appendChild(passInput);
    section.appendChild(passLabel);

    const unlockBtn = doc.createElement('button');
    unlockBtn.type = 'button';
    unlockBtn.id = 'csi-vault-unlock';
    unlockBtn.textContent = 'Unlock vault';
    section.appendChild(unlockBtn);

    const lockBtn = doc.createElement('button');
    lockBtn.type = 'button';
    lockBtn.id = 'csi-vault-lock';
    lockBtn.textContent = 'Lock vault';
    section.appendChild(lockBtn);

    const createBtn = doc.createElement('button');
    createBtn.type = 'button';
    createBtn.id = 'csi-vault-create';
    createBtn.textContent = 'Create vault';
    section.appendChild(createBtn);

    const recoveryDisplay = doc.createElement('p');
    recoveryDisplay.id = 'csi-vault-recovery-display';
    recoveryDisplay.className = 'hint';
    recoveryDisplay.textContent = '';
    section.appendChild(recoveryDisplay);

    const confirmLabel = doc.createElement('label');
    confirmLabel.textContent = 'Confirm recovery key';
    const confirmInput = doc.createElement('input');
    confirmInput.type = 'password';
    confirmInput.id = 'csi-vault-recovery-confirm';
    confirmInput.setAttribute('autocomplete', 'off');
    confirmInput.setAttribute('data-csi-sensitive', '1');
    confirmLabel.appendChild(confirmInput);
    section.appendChild(confirmLabel);

    const savedLabel = doc.createElement('label');
    const savedInput = doc.createElement('input');
    savedInput.type = 'checkbox';
    savedInput.id = 'csi-vault-recovery-saved';
    savedLabel.appendChild(savedInput);
    const savedText = doc.createElement('span');
    savedText.textContent = ' I saved the recovery key';
    savedLabel.appendChild(savedText);
    section.appendChild(savedLabel);

    const confirmBtn = doc.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.id = 'csi-vault-setup-confirm';
    confirmBtn.textContent = 'Confirm setup';
    section.appendChild(confirmBtn);

    const actions = doc.querySelector('.actions');
    if (actions && actions.parentNode) {
      actions.parentNode.insertBefore(section, actions);
    } else {
      doc.body.appendChild(section);
    }

    unlockBtn.addEventListener('click', function () {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      const passphrase = passInput.value;
      chrome.runtime.sendMessage(
        {
          type: 'CSI_SYNC_VAULT',
          op: 'unlockPassphrase',
          payload: { passphrase: passphrase }
        },
        function (resp) {
          void (chrome.runtime && chrome.runtime.lastError);
          const setupPending = !!recoveryDisplay.textContent;
          clearSensitiveInputs(section, { keepRecoveryDisplay: setupPending });
          if (!resp || resp.ok !== true) {
            statusEl.textContent =
              'Vault: unlock failed' +
              (resp && resp.error ? ' (' + String(resp.error) + ')' : '');
            return;
          }
          refreshPopupStatus(statusEl);
        }
      );
    });

    lockBtn.addEventListener('click', function () {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage(
        { type: 'CSI_SYNC_VAULT', op: 'lock' },
        function (resp) {
          void (chrome.runtime && chrome.runtime.lastError);
          clearSensitiveInputs(section);
          if (doc.querySelectorAll) {
            clearSensitiveInputs(doc);
          }
          if (!resp || resp.ok !== true) {
            const lockedNow =
              resp && resp.status && resp.status.unlocked === false;
            if (!lockedNow) {
              statusEl.textContent = 'Vault: lock failed';
              return;
            }
          }
          refreshPopupStatus(statusEl);
        }
      );
    });
    createBtn.addEventListener('click', function () {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage(
        { type: 'CSI_SYNC_VAULT', op: 'prepareSetup', payload: {} },
        function (resp) {
          void (chrome.runtime && chrome.runtime.lastError);
          if (!resp || resp.ok !== true || !resp.setup) {
            statusEl.textContent =
              'Vault: setup failed' +
              (resp && resp.error ? ' (' + String(resp.error) + ')' : '');
            return;
          }
          recoveryDisplay.textContent = 'Recovery key: ' + resp.setup.recoveryDisplay;
          statusEl.textContent = 'Vault: save the recovery key, then confirm it';
        }
      );
    });

    confirmBtn.addEventListener('click', function () {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      const passphrase = passInput.value;
      const recoveryConfirm = confirmInput.value;
      const saved = savedInput.checked === true;
      chrome.runtime.sendMessage(
        {
          type: 'CSI_SYNC_VAULT',
          op: 'completeSetup',
          payload: {
            passphrase: passphrase,
            recoveryConfirm: recoveryConfirm,
            recoveryKeySavedConfirmed: saved
          }
        },
        function (resp) {
          void (chrome.runtime && chrome.runtime.lastError);
          const failed = !resp || resp.ok !== true;
          clearSensitiveInputs(section, { keepRecoveryDisplay: failed });
          savedInput.checked = false;
          if (failed) {
            statusEl.textContent =
              'Vault: setup failed' +
              (resp && resp.error ? ' (' + String(resp.error) + ')' : '');
            return;
          }
          recoveryDisplay.textContent = '';
          refreshPopupStatus(statusEl);
        }
      );
    });
    refreshPopupStatus(statusEl);
    return true;
  }

  function refreshPopupStatus(statusEl) {
    if (!statusEl) return;
    const chrome = getChrome();
    if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
      statusEl.textContent = 'Vault: unavailable';
      return;
    }
    chrome.runtime.sendMessage(
      { type: 'CSI_SYNC_VAULT', op: 'status' },
      function (resp) {
        void (chrome.runtime && chrome.runtime.lastError);
        if (!resp || !resp.ok || !resp.status) {
          statusEl.textContent = 'Vault: unavailable';
          return;
        }
        const s = resp.status;
        if (!s.configured) statusEl.textContent = 'Vault: not configured';
        else if (s.unlocked) statusEl.textContent = 'Vault: unlocked';
        else statusEl.textContent = 'Vault: locked';
      }
    );
  }

  CSI.syncVault = {
    ENABLED: SYNC_VAULT_ENABLED,
    STORAGE_KEY: STORAGE_KEY,
    SESSION_KEY: SESSION_KEY,
    LOCK_GEN_KEY: LOCK_GEN_KEY,
    DEFAULT_IDLE_LOCK_MS: DEFAULT_IDLE_LOCK_MS,
    isEnabled: isEnabled,
    status: status,
    prepareSetup: prepareSetup,
    completeSetup: completeSetup,
    unlockWithPassphrase: unlockWithPassphrase,
    unlockWithRecovery: unlockWithRecovery,
    lock: lock,
    changePassphrase: changePassphrase,
    rebindAccountId: rebindAccountId,
    rotateRecoveryKey: rotateRecoveryKey,
    commitRecoveryRotation: commitRecoveryRotation,
    rollbackRecoveryRotation: rollbackRecoveryRotation,
    hasPendingRotation: hasPendingRotation,
    pendingRotationMatchesRecovery: pendingRotationMatchesRecovery,
    pendingRotationInfo: pendingRotationInfo,
    reencryptRecordsForPendingRotation: reencryptRecordsForPendingRotation,
    pendingSyncKeys: pendingSyncKeys,
    getUnlockedSyncKeys: getUnlockedSyncKeys,
    getStoredWraps: getStoredWraps,
    touchUnlocked: touchUnlocked,
    restoreFromWraps: restoreFromWraps,
    adoptRemoteGeneration: adoptRemoteGeneration,
    handleRuntimeMessage: handleRuntimeMessage,
    isExtensionInternalSender: isExtensionInternalSender,
    mountPopupUi: mountPopupUi,
    clearSensitiveInputs: clearSensitiveInputs,
    probeSessionCryptoKeySupport: probeSessionCryptoKeySupport
  };

  if (global.__CSI_SYNC_TEST_HOOKS__) {
    CSI.syncVault._testOnly = {
      setEnabled: function (v) {
        enabledOverride = v === null ? null : !!v;
      },
      setNow: function (fn) {
        nowFn = typeof fn === 'function' ? fn : function () {
          return Date.now();
        };
      },
      resetState: function () {
        pendingSetup = null;
        ring = null;
        meta = null;
        sessionKeysSupported = null;
        lockedReason = 'never_configured';
        enabledOverride = null;
        sessionEpoch = 0;
        lockEpoch = 0;
        opQueue = Promise.resolve();
        nowFn = function () {
          return Date.now();
        };
      },
      getRing: function () {
        return ring;
      },
      getMeta: function () {
        return meta;
      }
    };
  }

})(typeof globalThis !== 'undefined' ? globalThis : this);
