/**
 * Extension sync client: opt-in register/login, encrypt/upload, download/decrypt,
 * conflict merge, client-side export, delete-synced-data.
 * Gated behind CSI.syncVault.ENABLED / SYNC_VAULT_ENABLED.
 * Makes zero network calls when disabled or when the user has not opted in.
 */
(function (global) {
  'use strict';

  const CSI = (global.CSI = global.CSI || {});
  if (!CSI.syncCrypto) {
    throw new Error('CSI syncCrypto missing');
  }
  if (!CSI.syncVault) {
    throw new Error('CSI syncVault missing');
  }

  const sc = CSI.syncCrypto;
  const vault = CSI.syncVault;

  const DEFAULT_API_BASE = 'https://cannabissage.app';
  const META_KEY = 'csi_sync_client_meta';
  const BEARER_SESSION_KEY = 'csi_sync_client_bearer';
  const LOCAL_VERSIONS_KEY = 'csi_sync_client_versions';
  const LOCAL_BASES_KEY = 'csi_sync_client_bases';
  const LOCAL_BASES_PENDING_KEY = 'csi_sync_client_bases_pending';
  const LOCAL_TOMBSTONES_KEY = 'csi_sync_client_tombstones';
  const LOCAL_NONCES_KEY = 'csi_sync_client_nonces';
  const ROTATION_CLEANUP_KEY = 'csi_sync_client_rotation_cleanup';
  const ROTATION_ROLLBACK_KEY = 'csi_sync_client_rotation_rollback';
  const DELETE_PENDING_KEY = 'csi_sync_delete_pending';
  const DELETE_ATTEMPT_KEY = 'csi_sync_delete_attempt';
  const CONFLICT_KEY = 'csi_sync_conflict';
  const FORGET_PENDING_KEY = 'csi_sync_forget_pending';
  const LOGOUT_TIMEOUT_MS = 4000;
  const DEFAULT_REQUEST_TIMEOUT_MS = 20000;
  const DEFAULT_PAGE_LIMIT = 50;
  const RECORD_PAGE_LIMIT = 32;
  const MAX_CONFLICT_RETRIES = 3;
  const MAX_PAGE_ROUNDS = 64;
  const HEX = '0123456789abcdef';

  let apiBaseOverride = null;
  let fetchOverride = null;
  let enabledOverride = null;

  function SyncClientError(message) {
    const err = new Error(message || 'sync client error');
    err.name = 'SyncClientError';
    return err;
  }

  function isEnabled() {
    if (enabledOverride !== null) return !!enabledOverride;
    return vault.isEnabled() === true;
  }

  function assertEnabled() {
    if (!isEnabled()) throw SyncClientError('disabled');
  }

  function getChrome() {
    return global.chrome;
  }

  function getFetch() {
    if (typeof fetchOverride === 'function') return fetchOverride;
    if (typeof global.fetch === 'function') return global.fetch.bind(global);
    throw SyncClientError('fetch_unavailable');
  }

  async function apiBase() {
    if (apiBaseOverride) return apiBaseOverride.replace(/\/+$/, '');
    try {
      const local = storageArea('local');
      if (local) {
        const got = await storageGet(local, ['csi_api_base']);
        if (got && got.csi_api_base) {
          return String(got.csi_api_base).replace(/\/+$/, '');
        }
      }
    } catch (e) {
      /* fall through to default */
    }
    return DEFAULT_API_BASE;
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
    if (typeof str !== 'string' || !str) throw SyncClientError();
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const padded = b64 + pad;
    let bin;
    if (typeof global.atob === 'function') {
      try {
        bin = global.atob(padded);
      } catch (e) {
        throw SyncClientError();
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

  function randomAuthSubject() {
    const c = global.crypto;
    if (!c || typeof c.getRandomValues !== 'function') throw SyncClientError();
    const b = new Uint8Array(16);
    c.getRandomValues(b);
    let out = '';
    for (let i = 0; i < b.length; i++) out += byteToHex(b[i]);
    return out;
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
            reject(SyncClientError());
            return;
          }
          resolve(result || {});
        });
      } catch (e) {
        reject(SyncClientError());
      }
    });
  }

  function storageSet(area, obj) {
    return new Promise(function (resolve, reject) {
      try {
        area.set(obj, function () {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncClientError());
            return;
          }
          resolve();
        });
      } catch (e) {
        reject(SyncClientError());
      }
    });
  }

  function storageRemove(area, keys) {
    return new Promise(function (resolve, reject) {
      try {
        area.remove(keys, function () {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncClientError());
            return;
          }
          resolve();
        });
      } catch (e) {
        reject(SyncClientError());
      }
    });
  }

  async function loadMeta() {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [META_KEY]);
    const meta = got[META_KEY];
    if (!meta || typeof meta !== 'object') return null;
    return meta;
  }

  async function saveMeta(meta) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    await storageSet(local, { [META_KEY]: meta });
  }

  async function clearMeta() {
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, [
      META_KEY,
      LOCAL_VERSIONS_KEY,
      LOCAL_BASES_KEY,
      LOCAL_BASES_PENDING_KEY,
      LOCAL_TOMBSTONES_KEY,
      LOCAL_NONCES_KEY,
      ROTATION_CLEANUP_KEY
    ]);
  }

  async function currentAccountId() {
    const meta = await loadMeta();
    return meta && meta.account_id ? meta.account_id : null;
  }

  async function loadAccountMap(key) {
    const local = storageArea('local');
    if (!local) return {};
    const accountId = await currentAccountId();
    if (!accountId) return {};
    const got = await storageGet(local, [key]);
    const root = got[key];
    if (!root || typeof root !== 'object') return {};
    const scoped = root[accountId];
    return scoped && typeof scoped === 'object' ? scoped : {};
  }

  async function saveAccountMap(key, map, accountId) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    const scopedId = accountId || (await currentAccountId());
    if (!scopedId) throw SyncClientError('not_configured');
    const got = await storageGet(local, [key]);
    const root = got[key] && typeof got[key] === 'object' ? got[key] : {};
    root[scopedId] = map;
    await storageSet(local, { [key]: root });
  }

  async function loadVersions() {
    return loadAccountMap(LOCAL_VERSIONS_KEY);
  }

  async function saveVersions(map) {
    await saveAccountMap(LOCAL_VERSIONS_KEY, map);
  }

  function basesAad(accountId) {
    return 'cs-sync|local-bases|' + accountId;
  }

  async function sealBasesMap(accountId, map, keyOverride) {
    const keys = keyOverride || (await vault.getUnlockedSyncKeys());
    if (!keys || !keys.accountId || keys.accountId !== accountId) {
      throw SyncClientError('locked');
    }
    const dekSlots = Object.keys(keys.deks || {});
    if (!dekSlots.length) throw SyncClientError('missing_dek');
    const dekSlot = Number(dekSlots.sort(function (a, b) {
      return Number(a) - Number(b);
    })[0]);
    const dek = keys.deks[dekSlot];
    if (!dek) throw SyncClientError('missing_dek');
    const dekKeyVersion =
      typeof keys.dekKeyVersion === 'number' ? keys.dekKeyVersion : 1;
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(map || {}));
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: nonce,
          additionalData: new TextEncoder().encode(basesAad(accountId)),
          tagLength: 128
        },
        dek,
        plaintext
      )
    );
    return {
      enc: 1,
      v: 1,
      dek_slot: dekSlot,
      dek_key_version: dekKeyVersion,
      nonce: bytesToBase64Url(nonce),
      ciphertext: bytesToBase64Url(ciphertext)
    };
  }

  async function openBasesMap(accountId, sealed, keyOverride) {
    if (!sealed || typeof sealed !== 'object') return {};
    // Legacy plaintext map (pre-encryption). Treat as empty for merge safety;
    // the next successful sync rewrites an encrypted envelope.
    if (!sealed.enc) return {};
    const keys = keyOverride || (await vault.getUnlockedSyncKeys());
    if (!keys || !keys.accountId || keys.accountId !== accountId) {
      throw SyncClientError('locked');
    }
    const dekKeyVersion =
      typeof keys.dekKeyVersion === 'number' ? keys.dekKeyVersion : 1;
    if (
      typeof sealed.dek_key_version === 'number' &&
      sealed.dek_key_version !== dekKeyVersion
    ) {
      // Rotation replaced the DEK; old sealed bases are unreadable by design.
      return null;
    }
    const dek = keys.deks[sealed.dek_slot];
    if (!dek) return null;
    try {
      const nonce = base64UrlToBytes(sealed.nonce);
      const ciphertext = base64UrlToBytes(sealed.ciphertext);
      const plaintext = new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: nonce,
            additionalData: new TextEncoder().encode(basesAad(accountId)),
            tagLength: 128
          },
          dek,
          ciphertext
        )
      );
      const parsed = JSON.parse(new TextDecoder().decode(plaintext));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return null;
    }
  }

  async function loadBases(accountIdOverride) {
    const accountId = accountIdOverride || (await currentAccountId());
    if (!accountId) return {};
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    const got = await storageGet(local, [LOCAL_BASES_KEY]);
    const root = got[LOCAL_BASES_KEY];
    if (!root || typeof root !== 'object') return {};
    const sealed = root[accountId];
    if (sealed == null) return {};
    const opened = await openBasesMap(accountId, sealed);
    // An unreadable seal is not an empty base map. Callers must not rewrite
    // partial or empty bases over a seal that still needs rotation recovery.
    if (opened == null) throw SyncClientError('rotation_pending');
    return typeof opened === 'object' ? opened : {};
  }

  async function saveBases(map, accountIdOverride) {
    const accountId = accountIdOverride || (await currentAccountId());
    if (!accountId) throw SyncClientError('not_configured');
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    const sealed = await sealBasesMap(accountId, map || {});
    const got = await storageGet(local, [LOCAL_BASES_KEY]);
    const root = got[LOCAL_BASES_KEY] && typeof got[LOCAL_BASES_KEY] === 'object'
      ? got[LOCAL_BASES_KEY]
      : {};
    root[accountId] = sealed;
    await storageSet(local, { [LOCAL_BASES_KEY]: root });
  }

  async function loadTombstones() {
    return loadAccountMap(LOCAL_TOMBSTONES_KEY);
  }

  async function saveTombstones(map) {
    await saveAccountMap(LOCAL_TOMBSTONES_KEY, map);
  }

  async function loadNonces() {
    return loadAccountMap(LOCAL_NONCES_KEY);
  }

  async function saveNonces(map) {
    await saveAccountMap(LOCAL_NONCES_KEY, map);
  }

  function tombstoneVersion(entry) {
    if (entry && typeof entry === 'object') {
      return typeof entry.version === 'number' ? entry.version : null;
    }
    return typeof entry === 'number' ? entry : null;
  }

  function tombstoneNonce(entry) {
    if (entry && typeof entry === 'object' && typeof entry.nonce === 'string' && entry.nonce) {
      return entry.nonce;
    }
    return null;
  }

  function recordNonce(row) {
    if (!row || row.nonce == null) return '';
    return typeof row.nonce === 'string' ? row.nonce : bytesToBase64Url(row.nonce);
  }

  function remoteMatchesTombstone(entry, remoteRow) {
    // Nonce-less tombstones must not silently match a remote row by version
    // alone (recreated records can reuse version 1).
    const nonce = tombstoneNonce(entry);
    if (!nonce) return false;
    return recordNonce(remoteRow) === nonce;
  }

  function remoteRecreatedAfterDelete(entry, remoteRow) {
    const version = tombstoneVersion(entry);
    if (version == null || !remoteRow) return false;
    if (remoteRow.record_version < version) return true;
    if (remoteRow.record_version !== 1 || version !== 1) return false;
    const nonce = tombstoneNonce(entry);
    return !!(nonce && recordNonce(remoteRow) !== nonce);
  }

  function sameTombstone(left, right) {
    return (
      tombstoneVersion(left) === tombstoneVersion(right) &&
      tombstoneNonce(left) === tombstoneNonce(right)
    );
  }

  function assertSyncedPayload(recordType, payload) {
    if (recordType === 'taste_profile') {
      const bought = payload && payload.boughtBefore;
      if (bought && typeof bought === 'object' && Object.keys(bought).length > 200) {
        throw SyncClientError('conflict');
      }
      if (CSI.profile && typeof CSI.profile.normalize === 'function') {
        const normalized = CSI.profile.normalize(payload);
        if (!normalized || normalized.ok !== true) throw SyncClientError('conflict');
        return normalized.value;
      }
    }
    if (recordType === 'compare') {
      const max = CSI.MAX_COMPARE || 3;
      if (!Array.isArray(payload) || payload.length > max) throw SyncClientError('conflict');
    }
    return payload;
  }

  function payloadCanonical(value) {
    if (value === null) return 'null';
    const t = typeof value;
    if (t === 'boolean') return value ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(value);
    if (t === 'number') {
      if (!Number.isFinite(value)) throw SyncClientError('conflict');
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return '[' + value.map(payloadCanonical).join(',') + ']';
    }
    if (value && typeof value === 'object') {
      const keys = Object.keys(value).sort();
      return (
        '{' +
        keys
          .map(function (k) {
            return JSON.stringify(k) + ':' + payloadCanonical(value[k]);
          })
          .join(',') +
        '}'
      );
    }
    throw SyncClientError('conflict');
  }

  function payloadsEqual(a, b) {
    return payloadCanonical(a) === payloadCanonical(b);
  }

  function fieldPresent(obj, key) {
    return !!(obj && Object.prototype.hasOwnProperty.call(obj, key));
  }

  function fieldsEqual(left, leftKey, right, rightKey) {
    const leftHas = fieldPresent(left, leftKey);
    const rightHas = fieldPresent(right, rightKey);
    if (leftHas !== rightHas) return false;
    if (!leftHas) return true;
    return payloadsEqual(left[leftKey], right[rightKey]);
  }

  function isPlainPayload(value) {
    return !!(value && typeof value === 'object' && !Array.isArray(value));
  }

  function assignField(out, key, value) {
    Object.defineProperty(out, key, {
      value: value,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }

  /**
   * Three-way merge when a base snapshot exists. Without a base, differing
   * payloads surface a conflict instead of letting stale local fields win.
   */
  function mergePayloads(base, localPayload, remotePayload) {
    if (payloadsEqual(localPayload, remotePayload)) {
      return { payload: localPayload, merged: false };
    }
    if (base === undefined) throw SyncClientError('conflict');
    if (payloadsEqual(localPayload, base)) {
      return { payload: remotePayload, merged: true };
    }
    if (payloadsEqual(remotePayload, base)) {
      return { payload: localPayload, merged: true };
    }
    if (!isPlainPayload(base) || !isPlainPayload(localPayload) || !isPlainPayload(remotePayload)) {
      throw SyncClientError('conflict');
    }
    const keys = Object.create(null);
    Object.keys(base).forEach(function (k) {
      keys[k] = 1;
    });
    Object.keys(localPayload).forEach(function (k) {
      keys[k] = 1;
    });
    Object.keys(remotePayload).forEach(function (k) {
      keys[k] = 1;
    });
    const out = Object.create(null);
    const names = Object.keys(keys);
    for (let i = 0; i < names.length; i++) {
      const k = names[i];
      const localHas = fieldPresent(localPayload, k);
      const remoteHas = fieldPresent(remotePayload, k);
      if (!localHas && !remoteHas) continue;
      if (fieldsEqual(localPayload, k, remotePayload, k)) {
        if (localHas) assignField(out, k, localPayload[k]);
      } else if (fieldsEqual(localPayload, k, base, k)) {
        if (remoteHas) assignField(out, k, remotePayload[k]);
      } else if (fieldsEqual(remotePayload, k, base, k)) {
        if (localHas) assignField(out, k, localPayload[k]);
      } else if (
        (k === 'updatedAt' || k === 'rev') &&
        localHas &&
        remoteHas &&
        typeof localPayload[k] === 'number' &&
        typeof remotePayload[k] === 'number'
      ) {
        assignField(
          out,
          k,
          localPayload[k] > remotePayload[k] ? localPayload[k] : remotePayload[k]
        );
      } else if (
        localHas &&
        remoteHas &&
        isPlainPayload(localPayload[k]) &&
        isPlainPayload(remotePayload[k]) &&
        (!fieldPresent(base, k) || isPlainPayload(base[k]))
      ) {
        const childBase = fieldPresent(base, k) ? base[k] : {};
        assignField(out, k, mergePayloads(childBase, localPayload[k], remotePayload[k]).payload);
      } else {
        throw SyncClientError('conflict');
      }
    }
    if (out.rev != null || fieldPresent(localPayload, 'rev') || fieldPresent(remotePayload, 'rev')) {
      const localRev = typeof localPayload.rev === 'number' ? localPayload.rev : 0;
      const remoteRev = typeof remotePayload.rev === 'number' ? remotePayload.rev : 0;
      const baseRev = typeof base.rev === 'number' ? base.rev : 0;
      const floor = Math.max(localRev, remoteRev, baseRev);
      if (typeof out.rev !== 'number' || out.rev <= floor) out.rev = floor + 1;
    }
    return { payload: out, merged: true };
  }

  /**
   * Bearer token lives only in RAM / chrome.storage.session.
   * Never chrome.storage.local or chrome.storage.sync.
   */
  async function saveBearer(session) {
    const sess = storageArea('session');
    if (!sess) throw SyncClientError('session_unavailable');
    await storageSet(sess, { [BEARER_SESSION_KEY]: session });
  }

  function bearerExpired(row) {
    if (!row || row.expires_at == null || row.expires_at === '') return true;
    const t = Date.parse(row.expires_at);
    if (!Number.isFinite(t)) return true;
    return Date.now() >= t;
  }

  async function loadBearer() {
    const sess = storageArea('session');
    if (!sess) return null;
    const got = await storageGet(sess, [BEARER_SESSION_KEY]);
    const row = got[BEARER_SESSION_KEY];
    if (!row || typeof row !== 'object' || typeof row.token !== 'string') return null;
    if (bearerExpired(row)) {
      await clearBearer();
      return null;
    }
    return row;
  }

  async function clearBearer() {
    const sess = storageArea('session');
    if (!sess) return;
    await storageRemove(sess, [BEARER_SESSION_KEY]);
  }

  async function vaultLockGeneration() {
    try {
      const snap = await vault.status();
      return snap && typeof snap.lockGeneration === 'number' ? snap.lockGeneration : 0;
    } catch (e) {
      return -1;
    }
  }

  async function assertStillUnlocked(startedGen) {
    await requireVaultUnlocked();
    const gen = await vaultLockGeneration();
    if (startedGen != null && gen !== startedGen) {
      await clearBearer();
      throw SyncClientError('locked');
    }
  }

  async function deriveProofB64(recoveryInput) {
    let recoveryBytes;
    if (recoveryInput instanceof Uint8Array) {
      recoveryBytes = recoveryInput;
    } else if (typeof recoveryInput === 'string') {
      recoveryBytes = await sc.decodeRecoveryKey(recoveryInput);
    } else {
      throw SyncClientError();
    }
    try {
      const proof = await sc.deriveAuthProof(recoveryBytes);
      return bytesToBase64Url(proof);
    } finally {
      if (recoveryBytes && recoveryBytes.fill && recoveryInput !== recoveryBytes) {
        recoveryBytes.fill(0);
      }
    }
  }

  async function apiRequest(method, path, opts) {
    assertEnabled();
    opts = opts || {};
    const headers = Object.assign({}, opts.headers || {});
    headers.Accept = 'application/json';
    if (opts.body != null) {
      headers['Content-Type'] = 'application/json';
    }
    if (opts.bearer) {
      headers.Authorization = 'Bearer ' + opts.bearer;
    }
    const fetchFn = getFetch();
    const timeoutMs =
      typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
    let attempt = 0;
    while (attempt < 3) {
      attempt += 1;
      const controller =
        typeof AbortController === 'function' ? new AbortController() : null;
      let timer = null;
      if (controller) {
        timer = setTimeout(function () {
          controller.abort();
        }, timeoutMs);
      }
      let res;
      let text = '';
      try {
        const base = await apiBase();
        res = await fetchFn(base + path, {
          method: method,
          headers: headers,
          body: opts.body != null ? JSON.stringify(opts.body) : undefined,
          signal: controller ? controller.signal : undefined
        });
        text = await res.text();
      } catch (netErr) {
        if (timer) clearTimeout(timer);
        if (attempt >= 3) throw SyncClientError('upload_failed');
        const backoffMs = 250 * attempt * attempt;
        await new Promise(function (resolve) {
          setTimeout(resolve, backoffMs);
        });
        continue;
      } finally {
        if (timer) clearTimeout(timer);
      }
      let body = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch (e) {
          body = null;
        }
      }
      // Proof failures (auth_proof in body) are not session death. Only drop the
      // bearer when the caller opts in or the request was session-only.
      if (res.status === 401 && opts.bearer && opts.clearBearerOn401 !== false) {
        const bodyHasProof =
          opts.body &&
          typeof opts.body === 'object' &&
          typeof opts.body.auth_proof === 'string' &&
          opts.body.auth_proof;
        if (!bodyHasProof) {
          const current = await loadBearer();
          if (current && current.token === opts.bearer) await clearBearer();
        }
      }
      if (res.status !== 429 || attempt >= 3) {
        return { status: res.status, body: body, ok: res.ok };
      }
      const retryAfter = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
      const backoffMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 8000)
          : 400 * attempt * attempt;
      await new Promise(function (resolve) {
        setTimeout(resolve, backoffMs);
      });
    }
    return { status: 429, body: null, ok: false };
  }

  async function requireVaultUnlocked() {
    let snap;
    try {
      snap = await vault.status();
    } catch (e) {
      await clearBearer();
      throw SyncClientError('locked');
    }
    if (!snap || snap.unlocked !== true) {
      await clearSessionBearer();
      throw SyncClientError('locked');
    }
  }

  async function requireBearer() {
    // Locked vault (manual, idle, or failed restore) must not keep a live bearer.
    await requireVaultUnlocked();
    if (vault.touchUnlocked) {
      try {
        await vault.touchUnlocked();
      } catch (e) {
        // Idle refresh is best-effort; the unlock check already passed.
      }
    }
    const session = await loadBearer();
    if (!session || !session.token) throw SyncClientError('not_logged_in');
    const meta = await loadMeta();
    if (
      meta &&
      meta.account_id &&
      session.account_id &&
      session.account_id !== meta.account_id
    ) {
      await clearBearer();
      throw SyncClientError('not_logged_in');
    }
    return session;
  }

  async function resolveRecoveryBytes(recoveryInput) {
    if (recoveryInput instanceof Uint8Array) return recoveryInput;
    if (typeof recoveryInput === 'string') return sc.decodeRecoveryKey(recoveryInput);
    throw SyncClientError();
  }

  async function deriveSubjectFromRecovery(recoveryInput) {
    const recoveryBytes = await resolveRecoveryBytes(recoveryInput);
    try {
      return await sc.deriveAuthSubject(recoveryBytes);
    } finally {
      if (recoveryBytes && recoveryBytes.fill && recoveryInput !== recoveryBytes) {
        recoveryBytes.fill(0);
      }
    }
  }

  async function rebindVaultToAccount(accountId, opts) {
    const snap = await vault.status();
    if (snap && snap.accountId === accountId) return;
    if (!opts.passphrase) throw SyncClientError('passphrase_required');
    await vault.rebindAccountId({
      accountId: accountId,
      recoveryKey: opts.vaultRecoveryKey || opts.recoveryKey,
      passphrase: opts.passphrase
    });
  }

  async function assertLoginGeneration(startedGen, allowLocked) {
    const gen = await vaultLockGeneration();
    if (startedGen != null && gen !== startedGen) {
      throw SyncClientError('locked');
    }
    if (!allowLocked) await requireVaultUnlocked();
  }

  async function localUmkMatchesRemote(remoteWraps, opts) {
    const stored = await vault.getStoredWraps();
    function newestPassphraseWrap(wraps) {
      let best = null;
      const list = wraps || [];
      for (let i = 0; i < list.length; i++) {
        if (list[i].wrap_kind !== 'passphrase') continue;
        if (!best || list[i].key_version > best.key_version) best = list[i];
      }
      return best;
    }
    const localPass = newestPassphraseWrap(stored.umkWraps);
    const remotePass = newestPassphraseWrap(remoteWraps);
    if (!localPass || !remotePass || !opts.passphrase) return false;
    let localRaw = null;
    let remoteRaw = null;
    try {
      const localRow = Object.assign({}, localPass, {
        nonce: typeof localPass.nonce === 'string' ? base64UrlToBytes(localPass.nonce) : localPass.nonce,
        wrapped_umk:
          typeof localPass.wrapped_umk === 'string'
            ? base64UrlToBytes(localPass.wrapped_umk)
            : localPass.wrapped_umk
      });
      localRaw = await sc.unwrapUmkRawWithPassphrase(localRow, opts.passphrase);
      remoteRaw = await sc.unwrapUmkRawWithPassphrase(remotePass, opts.passphrase);
      if (!localRaw || !remoteRaw || localRaw.length !== remoteRaw.length) return false;
      let diff = 0;
      for (let i = 0; i < localRaw.length; i++) diff |= localRaw[i] ^ remoteRaw[i];
      return diff === 0;
    } catch (e) {
      return false;
    } finally {
      if (localRaw && localRaw.fill) localRaw.fill(0);
      if (remoteRaw && remoteRaw.fill) remoteRaw.fill(0);
    }
  }

  async function refreshVaultFromRemoteIfNewer(accountId, opts, bearer) {
    const stored = await vault.getStoredWraps();
    if (!stored || stored.accountId !== accountId) return;
    const remoteKeys = await downloadKeyWrapsWithBearer(bearer);
    let remoteVersion = 0;
    let localVersion = 0;
    for (let i = 0; i < remoteKeys.length; i++) {
      if (remoteKeys[i].key_version > remoteVersion) remoteVersion = remoteKeys[i].key_version;
    }
    for (let i = 0; i < (stored.umkWraps || []).length; i++) {
      if (stored.umkWraps[i].key_version > localVersion) {
        localVersion = stored.umkWraps[i].key_version;
      }
    }
    const remoteDeks = remoteVersion < localVersion ? [] : await downloadDekWrapsWithBearer(bearer);
    let missingSlot = false;
    if (remoteVersion === localVersion) {
      const localSlots = {};
      for (let i = 0; i < (stored.dekWraps || []).length; i++) {
        localSlots[String(stored.dekWraps[i].dek_slot)] = 1;
      }
      for (let i = 0; i < remoteDeks.length; i++) {
        if (
          remoteDeks[i].umk_key_version === remoteVersion &&
          !localSlots[String(remoteDeks[i].dek_slot)]
        ) {
          missingSlot = true;
        }
      }
    }
    if (remoteVersion < localVersion || (remoteVersion === localVersion && !missingSlot)) return;
    if (vault.hasPendingRotation && (await vault.hasPendingRotation())) return;
    if (!opts.passphrase && !(opts.vaultRecoveryKey || opts.recoveryKey)) {
      throw SyncClientError('recovery_required');
    }
    if (!vault.adoptRemoteGeneration) throw SyncClientError('conflict');
    // Open local merge bases with the current DEK before the vault adopts the
    // newer remote generation. After adoption the old seal cannot be read.
    let priorBases = null;
    let priorPending = null;
    let priorUnreadable = false;
    const lookupAccountId = (await currentAccountId()) || accountId;
    if (lookupAccountId) {
      try {
        priorBases = await loadBases(lookupAccountId);
      } catch (e) {
        priorUnreadable = !!(e && e.message === 'rotation_pending');
        if (!priorUnreadable) throw e;
      }
      // A leftover staged seal is still under the current DEK. Open it before
      // adoption, then reseal it with the live map so the old seal cannot trap
      // the next sync after this device takes the remote generation.
      if (await readAccountSeal(LOCAL_BASES_PENDING_KEY, lookupAccountId)) {
        priorPending = await loadPendingBases(lookupAccountId);
      }
    }
    await vault.adoptRemoteGeneration({
      accountId: accountId,
      umkWraps: remoteKeys,
      dekWraps: remoteDeks,
      passphrase: opts.passphrase,
      recoveryKey: opts.vaultRecoveryKey || opts.recoveryKey
    });
    if (priorBases && typeof priorBases === 'object') {
      await saveBases(priorBases, accountId);
    } else if (priorUnreadable) {
      await rebaseUnreadableBases(accountId);
    }
    if (priorPending && typeof priorPending === 'object') {
      await savePendingBases(priorPending, null, accountId);
    } else if (await readAccountSeal(LOCAL_BASES_PENDING_KEY, accountId)) {
      await clearPendingBases(accountId);
    }
  }

  async function rebaseUnreadableBases(accountIdOverride) {
    const accountId = accountIdOverride || (await currentAccountId());
    if (!accountId) return;
    const liveSeal = await readAccountSeal(LOCAL_BASES_KEY, accountId);
    if (!liveSeal) return;
    try {
      await loadBases(accountId);
      return;
    } catch (e) {
      if (!e || e.message !== 'rotation_pending') throw e;
    }
    // No local rotation can reopen this seal. Drop the unreadable ancestors and
    // require a conflict choice before any upload or remote restore.
    const meta = (await loadMeta()) || {};
    if (meta.account_id || accountId) {
      meta.account_id = meta.account_id || accountId;
      meta.reconcile_pending = true;
      await saveMeta(meta);
    }
    await saveBases({}, accountId);
  }

  async function ensureVaultMatchesAccount(accountId, opts, bearer) {
    const snap = await vault.status();
    if (snap && snap.accountId === accountId) return;
    if (!opts.passphrase) throw SyncClientError('passphrase_required');
    const remoteWraps = await downloadKeyWrapsWithBearer(bearer);
    if (remoteWraps.length && !(await localUmkMatchesRemote(remoteWraps, opts))) {
      throw SyncClientError('account_mismatch');
    }
    await rebindVaultToAccount(accountId, opts);
  }

  /**
   * Opt-in enable: register auth subject + proof, store metadata, login.
   * recoveryKey is required to derive auth_proof (never sent raw).
   */
  async function enableAndRegister(opts) {
    assertEnabled();
    await requireVaultUnlocked();
    const startedGen = await vaultLockGeneration();
    opts = opts || {};
    const recoveryKey = opts.recoveryKey;
    if (!recoveryKey) throw SyncClientError('recovery_required');
    // Delete-pending is not proof the server wiped the account unless it was
    // already confirmed. Finish an interrupted confirmed purge first; otherwise
    // clear a stale marker. deleteSyncedData re-confirms before any local purge.
    await settleInterruptedDeletePending();
    const existing = (await loadMeta()) || {};
    const authSubject =
      typeof opts.authSubject === 'string' && opts.authSubject.length === 32
        ? opts.authSubject
        : existing.pending_auth_subject ||
          existing.auth_subject ||
          (await deriveSubjectFromRecovery(recoveryKey));
    const authProof = await deriveProofB64(recoveryKey);

    // Keep the active subject until registration and login succeed. The retry
    // subject is stored separately so a rejected register cannot replace it.
    await saveMeta({
      account_id: existing.account_id || null,
      auth_subject: existing.auth_subject || null,
      pending_auth_subject: authSubject,
      enabled_at: existing.enabled_at || Date.now(),
      record_ids: existing.record_ids || null,
      reconcile_pending: !!existing.reconcile_pending,
      last_successful_sync_at: existing.last_successful_sync_at || null
    });

    const reg = await apiRequest('POST', '/api/sync/auth/register', {
      body: { auth_subject: authSubject, auth_proof: authProof }
    });
    let accountId = reg.body && reg.body.account_id ? reg.body.account_id : null;
    if (reg.status === 409) {
      accountId = existing.account_id || null;
    } else if (!reg.ok || !accountId) {
      throw SyncClientError(reg.status === 429 ? 'rate_limited' : 'register_failed');
    }

    const login = await apiRequest('POST', '/api/sync/auth/login', {
      body: { auth_subject: authSubject, auth_proof: authProof }
    });
    if (!login.ok || !login.body || !login.body.token) {
      throw SyncClientError('login_failed');
    }
    accountId = login.body.account_id || accountId;
    if (!accountId) {
      await revokeBearerToken(login.body.token);
      throw SyncClientError('login_failed');
    }

    try {
      await assertStillUnlocked(startedGen);
      await ensureVaultMatchesAccount(
        accountId,
        opts,
        { token: login.body.token, account_id: accountId }
      );
      await clearBearer();
      // A brand-new register may seed the first upload. Logging into an
      // existing account (HTTP 409) must reconcile before any silent upload.
      // Preserve an already-pending reconcile across a repeated enable attempt.
      await saveMeta({
        account_id: accountId,
        auth_subject: authSubject,
        enabled_at: existing.enabled_at || Date.now(),
        record_ids: existing.record_ids || null,
        reconcile_pending: reg.status === 409 || !!existing.reconcile_pending,
        last_successful_sync_at: existing.last_successful_sync_at || null
      });
      await rebindVaultToAccount(accountId, opts);
      await assertStillUnlocked(startedGen);
      await saveBearer({
        token: login.body.token,
        account_id: accountId,
        session_id: login.body.session_id || null,
        expires_at: login.body.expires_at || null
      });
      await clearConflictSnapshot();
      await assertStillUnlocked(startedGen);
    } catch (e) {
      await clearBearer();
      await revokeBearerToken(login.body.token);
      throw e;
    }
    return {
      accountId: accountId,
      authSubject: authSubject,
      sessionId: login.body.session_id || null
    };
  }

  async function revokeBearerToken(token) {
    if (!token) return;
    try {
      await apiRequest('POST', '/api/sync/auth/logout', {
        bearer: token,
        body: {},
        timeoutMs: LOGOUT_TIMEOUT_MS
      });
    } catch (e) {
      /* best-effort */
    }
  }

  async function login(opts) {
    return runExclusive(function () {
      return loginUnlocked(opts);
    });
  }

  async function loginUnlocked(opts) {
    assertEnabled();
    opts = opts || {};
    let vaultSnap = null;
    try {
      vaultSnap = await vault.status();
    } catch (e) {
      vaultSnap = null;
    }
    const bootstrapping = !vaultSnap || vaultSnap.configured !== true;
    if (!bootstrapping) await requireVaultUnlocked();
    const startedGen = await vaultLockGeneration();
    await settleInterruptedDeletePending();
    const meta = (await loadMeta()) || {};
    if (!opts.recoveryKey) throw SyncClientError('recovery_required');
    let authSubject =
      opts.authSubject ||
      meta.auth_subject ||
      meta.pending_auth_subject ||
      (await deriveSubjectFromRecovery(opts.recoveryKey));
    if (!authSubject) throw SyncClientError('auth_subject_required');
    const authProof = await deriveProofB64(opts.recoveryKey);

    let loginRes = await apiRequest('POST', '/api/sync/auth/login', {
      body: { auth_subject: authSubject, auth_proof: authProof }
    });
    if ((!loginRes.ok || !loginRes.body || !loginRes.body.token) && loginRes.status === 401) {
      const derived = await deriveSubjectFromRecovery(opts.recoveryKey);
      if (derived && derived !== authSubject) {
        const retry = await apiRequest('POST', '/api/sync/auth/login', {
          body: { auth_subject: derived, auth_proof: authProof }
        });
        if (retry.ok && retry.body && retry.body.token) {
          loginRes = retry;
          authSubject = derived;
        }
      }
    }
    if (!loginRes.ok || !loginRes.body || !loginRes.body.token) {
      throw SyncClientError(loginRes.status === 401 ? 'unauthorized' : 'login_failed');
    }
    const accountId = loginRes.body.account_id;
    await assertLoginGeneration(startedGen, bootstrapping);
    const pendingBearer = {
      token: loginRes.body.token,
      account_id: accountId,
      session_id: loginRes.body.session_id || null,
      expires_at: loginRes.body.expires_at || null
    };
    if (bootstrapping) {
      try {
        const umkWraps = await downloadKeyWrapsWithBearer(pendingBearer);
        const dekWraps = await downloadDekWrapsWithBearer(pendingBearer);
        await assertLoginGeneration(startedGen, true);
        await vault.restoreFromWraps({
          accountId: accountId,
          umkWraps: umkWraps,
          dekWraps: dekWraps,
          passphrase: opts.passphrase,
          recoveryKey: opts.vaultRecoveryKey || opts.recoveryKey
        });
        await assertLoginGeneration(startedGen, false);
      } catch (e) {
        try {
          await apiRequest('POST', '/api/sync/auth/logout', {
            bearer: pendingBearer.token,
            body: {},
            timeoutMs: LOGOUT_TIMEOUT_MS
          });
        } catch (revokeErr) {
          /* best-effort */
        }
        throw e && (e.name === 'SyncClientError' || e.name === 'SyncVaultError')
          ? SyncClientError(e.message === 'locked' ? 'locked' : 'login_failed')
          : SyncClientError('login_failed');
      }
    } else {
      try {
        await ensureVaultMatchesAccount(accountId, opts, pendingBearer);
        await refreshVaultFromRemoteIfNewer(accountId, opts, pendingBearer);
        await assertStillUnlocked(startedGen);
      } catch (e) {
        await revokeBearerToken(pendingBearer.token);
        throw e;
      }
    }
    try {
      await clearBearer();
      // After a history-free login (for example post-logout), download/reconcile
      // before any create-upload. Intact local sync history from a vault lock
      // or expired session must not be treated as a blank slate.
      const latestMeta = (await loadMeta()) || meta;
      const hasSyncHistory = !!(
        latestMeta.record_ids &&
        typeof latestMeta.record_ids === 'object' &&
        Object.keys(latestMeta.record_ids).length
      );
      await saveMeta({
        account_id: accountId,
        auth_subject: authSubject,
        enabled_at: latestMeta.enabled_at || meta.enabled_at || Date.now(),
        record_ids: latestMeta.record_ids || meta.record_ids || null,
        reconcile_pending: hasSyncHistory
          ? !!(latestMeta.reconcile_pending || meta.reconcile_pending)
          : true,
        last_successful_sync_at:
          latestMeta.last_successful_sync_at || meta.last_successful_sync_at || null
      });
      await saveBearer(pendingBearer);
      await clearConflictSnapshot();
      await assertStillUnlocked(startedGen);
    } catch (e) {
      await clearBearer();
      await revokeBearerToken(pendingBearer.token);
      throw e;
    }
    return {
      accountId: accountId,
      authSubject: authSubject,
      sessionId: loginRes.body.session_id || null
    };
  }

  function wrapSignature(wraps) {
    const rows = Array.isArray(wraps) ? wraps : [];
    return rows
      .map(function (wrap) {
        return String((wrap && (wrap.wrap_id || wrap.dek_slot)) || '') + ':' + String((wrap && wrap.key_version) || (wrap && wrap.dek_key_version) || '');
      })
      .sort()
      .join('|');
  }

  async function recoverCommittedRotation() {
    if (vault.hasPendingRotation && (await vault.hasPendingRotation())) return;
    const journal = await loadRotationRollback();
    if (!journal || typeof journal !== 'object') {
      // Without a journal, a live map that actually opens is the newer
      // authority. A matching key version is not enough: promote the staged
      // seal when the live ciphertext cannot be decrypted.
      const pendingSeal = await readAccountSeal(LOCAL_BASES_PENDING_KEY);
      if (pendingSeal) {
        const liveOpened = await openLiveBases();
        if (!liveOpened) {
          try {
            await restoreBasesAfterRotation();
          } catch (e) {
            // Later unlocked syncs can retry the staged seal.
          }
        }
      }
      return;
    }
    let stored = null;
    try {
      stored = vault.getStoredWraps ? await vault.getStoredWraps() : null;
    } catch (e) {
      stored = null;
    }
    const current = wrapSignature(stored && stored.umkWraps);
    const previous = wrapSignature(journal.previousUmkWraps);
    if (current && previous && current === previous) {
      await clearPendingBases();
      await clearRotationRollback();
      return;
    }
    let session = null;
    try {
      session = await requireBearer();
    } catch (e) {
      session = null;
    }
    if (session) {
      try {
        await resumeRotationCleanup(session);
      } catch (e) {
        // Cleanup can retry on the next unlocked sync.
      }
    }
    let restored = false;
    try {
      restored = await restoreBasesAfterRotation();
    } catch (e) {
      restored = false;
    }
    // Keep the journal until promotion succeeds so a transient lock or
    // storage failure can still recover the staged merge-base seal.
    if (restored) await clearRotationRollback();
  }

  async function readAccountSeal(storageKey, accountIdOverride) {
    const accountId = accountIdOverride || (await currentAccountId());
    if (!accountId) return null;
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [storageKey]);
    const root = got[storageKey];
    if (!root || typeof root !== 'object') return null;
    return root[accountId] == null ? null : root[accountId];
  }

  async function loadPendingBases(accountIdOverride) {
    const accountId = accountIdOverride || (await currentAccountId());
    if (!accountId) return null;
    const sealed = await readAccountSeal(LOCAL_BASES_PENDING_KEY, accountId);
    if (!sealed) return null;
    const keys = await vault.getUnlockedSyncKeys();
    const version = keys && typeof keys.dekKeyVersion === 'number' ? keys.dekKeyVersion : 1;
    if (
      sealed.enc &&
      typeof sealed.dek_key_version === 'number' &&
      sealed.dek_key_version !== version
    ) {
      return null;
    }
    const opened = await openBasesMap(accountId, sealed);
    // null means the seal could not be opened; do not treat that as empty.
    if (opened == null) return null;
    return typeof opened === 'object' ? opened : null;
  }

  async function savePendingBases(map, keys, accountIdOverride) {
    const accountId = accountIdOverride || (await currentAccountId());
    if (!accountId) throw SyncClientError('not_configured');
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    const sealed = await sealBasesMap(accountId, map || {}, keys);
    const got = await storageGet(local, [LOCAL_BASES_PENDING_KEY]);
    const root =
      got[LOCAL_BASES_PENDING_KEY] && typeof got[LOCAL_BASES_PENDING_KEY] === 'object'
        ? got[LOCAL_BASES_PENDING_KEY]
        : {};
    root[accountId] = sealed;
    await storageSet(local, { [LOCAL_BASES_PENDING_KEY]: root });
  }

  async function clearPendingBases(accountIdOverride) {
    const local = storageArea('local');
    if (!local) return;
    const accountId = accountIdOverride || (await currentAccountId());
    if (!accountId) {
      await storageRemove(local, [LOCAL_BASES_PENDING_KEY]);
      return;
    }
    const got = await storageGet(local, [LOCAL_BASES_PENDING_KEY]);
    const root =
      got[LOCAL_BASES_PENDING_KEY] && typeof got[LOCAL_BASES_PENDING_KEY] === 'object'
        ? got[LOCAL_BASES_PENDING_KEY]
        : null;
    if (!root || !Object.prototype.hasOwnProperty.call(root, accountId)) return;
    delete root[accountId];
    if (Object.keys(root).length === 0) {
      await storageRemove(local, [LOCAL_BASES_PENDING_KEY]);
      return;
    }
    await storageSet(local, { [LOCAL_BASES_PENDING_KEY]: root });
  }

  async function restoreBasesAfterRotation() {
    const pending = await loadPendingBases();
    if (pending) {
      const liveSeal = await readAccountSeal(LOCAL_BASES_KEY);
      const keys = await vault.getUnlockedSyncKeys();
      const version = keys && typeof keys.dekKeyVersion === 'number' ? keys.dekKeyVersion : 1;
      const liveReadable =
        liveSeal &&
        (!liveSeal.enc ||
          typeof liveSeal.dek_key_version !== 'number' ||
          liveSeal.dek_key_version === version);
      // A later Sync now may already have written newer live bases under the
      // current key. A current key version alone is not enough: a partial
      // rewrite can be readable while still missing staged stores.
      if (liveReadable) {
        const accountId = await currentAccountId();
        const liveOpened = accountId ? await openBasesMap(accountId, liveSeal) : null;
        const liveKeys =
          liveOpened && typeof liveOpened === 'object' ? Object.keys(liveOpened) : null;
        const pendingKeys = Object.keys(pending);
        const liveCoversPending =
          !!liveKeys &&
          pendingKeys.every(function (id) {
            return Object.prototype.hasOwnProperty.call(liveOpened, id);
          });
        if (liveCoversPending) {
          await clearPendingBases();
          return true;
        }
      }
      await saveBases(pending);
      await clearPendingBases();
      return true;
    }
    const sealed = await readAccountSeal(LOCAL_BASES_PENDING_KEY);
    if (sealed) {
      // Pending seal exists but could not be opened yet; keep retrying.
      return false;
    }
    const liveSeal = await readAccountSeal(LOCAL_BASES_KEY);
    if (!liveSeal) {
      await saveBases({});
      return true;
    }
    const accountId = await currentAccountId();
    const opened = await openBasesMap(accountId, liveSeal);
    const keys = await vault.getUnlockedSyncKeys();
    const version = keys && typeof keys.dekKeyVersion === 'number' ? keys.dekKeyVersion : 1;
    const readable =
      !liveSeal.enc ||
      typeof liveSeal.dek_key_version !== 'number' ||
      liveSeal.dek_key_version === version;
    // An unreadable seal from the previous key generation must stay in place
    // until a re-encrypted copy is available.
    if (!readable) return false;
    if (opened == null) return false;
    await saveBases(typeof opened === 'object' ? opened : {});
    return true;
  }

  async function basesForRotationStage() {
    const live = await loadBases();
    const pending = await loadPendingBases();
    if (!pending || typeof pending !== 'object') return live;
    const liveMap = live && typeof live === 'object' ? live : {};
    const covers = Object.keys(pending).every(function (id) {
      return Object.prototype.hasOwnProperty.call(liveMap, id);
    });
    if (covers) return liveMap;
    // Live bases can be readable and still miss staged ancestors. Keep those
    // ancestors, and let the live map win for ids both copies contain.
    return Object.assign({}, pending, liveMap);
  }

  async function openLiveBases() {
    const liveSeal = await readAccountSeal(LOCAL_BASES_KEY);
    if (!liveSeal) return null;
    const accountId = await currentAccountId();
    if (!accountId) return null;
    const opened = await openBasesMap(accountId, liveSeal);
    return opened && typeof opened === 'object' ? opened : null;
  }

  async function pendingBasesUnresolved() {
    const sealed = await readAccountSeal(LOCAL_BASES_PENDING_KEY);
    if (!sealed) return false;
    const journal = await loadRotationRollback();
    if (journal && typeof journal === 'object') return true;
    // A leftover staged seal with no rotation journal must not block sync when
    // the live bases can be opened. Keep the staged seal unless live bases
    // already cover every staged record id.
    const opened = await openLiveBases();
    if (opened) {
      const pending = await loadPendingBases();
      if (pending && typeof pending === 'object') {
        const covers = Object.keys(pending).every(function (id) {
          return Object.prototype.hasOwnProperty.call(opened, id);
        });
        if (covers) await clearPendingBases();
      }
      return false;
    }
    return true;
  }

  async function rotationUnresolved() {
    await recoverCommittedRotation();
    if (vault.hasPendingRotation && (await vault.hasPendingRotation())) return true;
    if (await pendingBasesUnresolved()) return true;
    const rollback = await loadRotationRollback();
    return !!(rollback && typeof rollback === 'object');
  }

  async function clearStuckRotationJournal() {
    if (vault.hasPendingRotation && (await vault.hasPendingRotation())) return false;
    const rollback = await loadRotationRollback();
    if (!rollback || typeof rollback !== 'object') return true;
    const pendingSeal = await readAccountSeal(LOCAL_BASES_PENDING_KEY);
    // Staged bases are gone and cannot be restored. Clear the journal so
    // sign-out and delete are not trapped forever.
    if (!pendingSeal) {
      await clearRotationRollback();
      return true;
    }
    return false;
  }

  async function logout() {
    return runExclusive(logoutUnlocked);
  }

  async function logoutUnlocked() {
    assertEnabled();
    // An unresolved rotation still needs the local journal and pending keys.
    // Clearing them on sign-out can leave server records unreadable.
    if (await rotationUnresolved()) {
      if (!(await clearStuckRotationJournal())) {
        throw SyncClientError('rotation_pending');
      }
      if (await rotationUnresolved()) throw SyncClientError('rotation_pending');
    }
    // Sign-out drops the session and the local sync copy (meta/bases/versions).
    // Working data (taste profile, compare, saved items) is left untouched.
    // A confirmed server wipe that still needs local cleanup must survive
    // sign-out so the next delete/login can finish the purge offline.
    const pendingDelete = await loadDeletePending();
    await clearSessionBearer();
    await purgeLocalSyncCopy();
    if (pendingDelete && pendingDelete.confirmed) {
      await saveDeletePending(pendingDelete.account_id, { confirmed: true });
    } else if (pendingDelete) {
      await clearDeletePending();
    }
    await clearDeleteAttempt();
    return { ok: true };
  }

  /** Drop the RAM/session bearer on Lock / Logout / Delete. */
  async function clearSessionBearer() {
    const session = await loadBearer();
    await clearBearer();
    const left = await loadBearer();
    if (left && left.token) throw SyncClientError('session_unavailable');
    if (session && session.token) {
      try {
        await apiRequest('POST', '/api/sync/auth/logout', {
          bearer: session.token,
          body: {},
          timeoutMs: LOGOUT_TIMEOUT_MS
        });
      } catch (e) {
        // Local bearer is already gone. Server revoke is best-effort.
      }
    }
    return { ok: true };
  }

  function openRollbackDb() {
    const idb = global.indexedDB;
    if (!idb || typeof idb.open !== 'function') return Promise.resolve(null);
    return new Promise(function (resolve, reject) {
      let req;
      try {
        req = idb.open('csi_sync_rotation_journal', 1);
      } catch (e) {
        resolve(null);
        return;
      }
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains('journal')) db.createObjectStore('journal');
      };
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(SyncClientError());
      };
    });
  }

  function idbRequest(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(SyncClientError());
      };
    });
  }

  function idbTransactionDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () {
        resolve();
      };
      tx.onabort = function () {
        reject(SyncClientError());
      };
      tx.onerror = function () {
        reject(SyncClientError());
      };
    });
  }

  async function loadRotationRollback() {
    const db = await openRollbackDb();
    if (db) {
      try {
        const tx = db.transaction('journal', 'readonly');
        const done = idbTransactionDone(tx);
        const row = await idbRequest(tx.objectStore('journal').get(ROTATION_ROLLBACK_KEY));
        await done;
        if (row && typeof row === 'object') return row;
      } finally {
        db.close();
      }
    }
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [ROTATION_ROLLBACK_KEY]);
    const row = got[ROTATION_ROLLBACK_KEY];
    return row && typeof row === 'object' ? row : null;
  }

  async function saveRotationRollback(snapshot) {
    const db = await openRollbackDb();
    if (db) {
      try {
        const tx = db.transaction('journal', 'readwrite');
        const done = idbTransactionDone(tx);
        tx.objectStore('journal').put(snapshot, ROTATION_ROLLBACK_KEY);
        await done;
      } finally {
        db.close();
      }
      const local = storageArea('local');
      if (local) await storageRemove(local, [ROTATION_ROLLBACK_KEY]);
      return;
    }
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    await storageSet(local, { [ROTATION_ROLLBACK_KEY]: snapshot });
  }

  async function clearRotationRollback() {
    const db = await openRollbackDb();
    if (db) {
      try {
        const tx = db.transaction('journal', 'readwrite');
        const done = idbTransactionDone(tx);
        tx.objectStore('journal').delete(ROTATION_ROLLBACK_KEY);
        await done;
      } finally {
        db.close();
      }
    }
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, [ROTATION_ROLLBACK_KEY]);
  }

  async function probeAuthProof(authSubject, proofB64) {
    let loginRes;
    try {
      loginRes = await apiRequest('POST', '/api/sync/auth/login', {
        body: { auth_subject: authSubject, auth_proof: proofB64 }
      });
    } catch (e) {
      return 'unknown';
    }
    if (loginRes.ok && loginRes.body && loginRes.body.token) {
      try {
        await apiRequest('POST', '/api/sync/auth/logout', {
          bearer: loginRes.body.token,
          body: {},
          timeoutMs: LOGOUT_TIMEOUT_MS
        });
      } catch (e) {
        /* probe session is best-effort */
      }
      const meta = await loadMeta();
      if (
        meta &&
        meta.account_id &&
        loginRes.body.account_id &&
        loginRes.body.account_id === meta.account_id
      ) {
        return 'ok';
      }
      return 'unauthorized';
    }
    if (loginRes.status === 401) return 'unauthorized';
    return 'unknown';
  }

  async function serverRotationState(authSubject, currentProof, newProof, nextSubject) {
    if (currentProof && newProof && currentProof === newProof) return 'unknown';
    const subjects = [authSubject];
    if (nextSubject && nextSubject !== authSubject) subjects.push(nextSubject);
    let sawUnknown = false;
    for (let i = 0; i < subjects.length; i++) {
      const next = await probeAuthProof(subjects[i], newProof);
      if (next === 'ok') return 'rotated';
      if (next !== 'unauthorized') sawUnknown = true;
    }
    if (sawUnknown) return 'unknown';
    const prev = await probeAuthProof(authSubject, currentProof);
    if (prev === 'ok') return 'unchanged';
    return 'unknown';
  }

  function wrapNonce(wrap) {
    if (!wrap) return '';
    return typeof wrap.nonce === 'string' ? wrap.nonce : bytesToBase64Url(wrap.nonce);
  }

  async function reconcileUploadedRotationWraps(session, snapshot) {
    const remoteKeys = await downloadKeyWraps();
    const remoteDeks = await downloadDekWraps();
    snapshot.uploadedUmkWraps = [];
    snapshot.uploadedDekWraps = [];
    const intendedKeys = snapshot.newUmkWraps || [];
    for (let i = 0; i < intendedKeys.length; i++) {
      const intended = intendedKeys[i];
      const hit = remoteKeys.filter(function (row) {
        return row.wrap_id === intended.wrap_id && row.key_version === intended.key_version;
      })[0];
      if (hit && (!intended.nonce || wrapNonce(hit) === intended.nonce)) {
        snapshot.uploadedUmkWraps.push(intended);
      }
    }
    const intendedDeks = snapshot.newDekWraps || [];
    for (let i = 0; i < intendedDeks.length; i++) {
      const intended = intendedDeks[i];
      const hit = remoteDeks.filter(function (row) {
        return (
          row.dek_slot === intended.dek_slot &&
          row.umk_key_version === intended.umk_key_version &&
          row.dek_key_version === intended.dek_key_version
        );
      })[0];
      if (hit && intended.nonce && wrapNonce(hit) === intended.nonce) {
        snapshot.uploadedDekWraps.push(intended);
      }
    }
  }

  async function deleteUploadedRotationWraps(session, snapshot) {
    await reconcileUploadedRotationWraps(session, snapshot);
    const umkWraps =
      snapshot && Array.isArray(snapshot.uploadedUmkWraps) ? snapshot.uploadedUmkWraps : [];
    for (let i = 0; i < umkWraps.length; i++) {
      await deleteRemoteKeyWrap(session, umkWraps[i]);
    }
    const dekWraps =
      snapshot && Array.isArray(snapshot.uploadedDekWraps) ? snapshot.uploadedDekWraps : [];
    for (let i = 0; i < dekWraps.length; i++) {
      await deleteRemoteDekWrap(session, dekWraps[i]);
    }
  }

  async function restorePreRotationRecords(session, snapshot) {
    const uploaded = snapshot && Array.isArray(snapshot.uploaded) ? snapshot.uploaded : [];
    const records = snapshot && Array.isArray(snapshot.records) ? snapshot.records : [];
    if (!uploaded.length) return;
    const keys = await vault.getUnlockedSyncKeys();
    for (let i = 0; i < uploaded.length; i++) {
      const newer = uploaded[i];
      const olderWire = records.filter(function (row) {
        return row.record_id === newer.record_id;
      })[0];
      if (!olderWire) continue;
      const older = normalizeRecordRow(olderWire);
      const remote = await findRemoteRecord(session, newer.record_id);
      if (!remote) continue;
      if (remote.record_version === older.record_version) continue;
      if (remote.record_version > newer.record_version) {
        const dek = keys.deks[remote.dek_slot];
        if (!dek) throw SyncClientError('missing_dek');
        try {
          await sc.decryptRecord(normalizeRecordRow(remote), dek, {
            slotToRecordType: keys.slotToRecordType
          });
          continue;
        } catch (e) {
          throw SyncClientError('rotate_failed');
        }
      }
      if (remote.record_version !== newer.record_version) {
        throw SyncClientError('rotate_failed');
      }
      if (!newer.nonce || wrapNonce(remote) !== newer.nonce) {
        // A competing edit can land at the version this rotation intended.
        // Leave that record when the pre-rotation key can still open it.
        const dek = keys.deks[remote.dek_slot];
        if (!dek) throw SyncClientError('missing_dek');
        try {
          await sc.decryptRecord(normalizeRecordRow(remote), dek, {
            slotToRecordType: keys.slotToRecordType
          });
          continue;
        } catch (e) {
          throw SyncClientError('rotate_failed');
        }
      }
      const dek = keys.deks[older.dek_slot];
      if (!dek) throw SyncClientError('missing_dek');
      const plain = await sc.decryptRecord(older, dek, {
        slotToRecordType: keys.slotToRecordType
      });
      const restored = await sc.encryptRecord({
        dek: dek,
        accountId: keys.accountId,
        recordId: older.record_id,
        dekSlot: older.dek_slot,
        keyVersion: older.key_version,
        recordVersion: newer.record_version + 1,
        recordType: plain.record_type,
        schemaVersion: plain.schema_version,
        payload: plain.payload
      });
      const put = await putRecordOnce(session, {
        record_id: restored.record_id,
        dek_slot: restored.dek_slot,
        key_version: restored.key_version,
        format_version: restored.format_version,
        record_version: restored.record_version,
        expected_record_version: newer.record_version,
        nonce: restored.nonce,
        ciphertext: restored.ciphertext
      });
      if (!put.ok) {
        const again = await findRemoteRecord(session, newer.record_id);
        if (again && again.record_version > newer.record_version) {
          try {
            await sc.decryptRecord(normalizeRecordRow(again), dek, {
              slotToRecordType: keys.slotToRecordType
            });
            continue;
          } catch (e) {
            throw SyncClientError('rotate_failed');
          }
        }
        throw SyncClientError('rotate_failed');
      }
    }
  }

  async function rollbackFailedRotation(session, snapshot) {
    if (!snapshot) {
      const info = vault.pendingRotationInfo ? await vault.pendingRotationInfo() : null;
      if (info && info.dekKeyVersion != null) {
        const rows = await downloadRecords();
        for (let i = 0; i < rows.length; i++) {
          if (rows[i].key_version >= info.dekKeyVersion) {
            throw SyncClientError('rotate_failed');
          }
        }
        const remoteKeys = await downloadKeyWraps();
        const remoteDeks = await downloadDekWraps();
        const umkWraps = Array.isArray(info.umkWraps) ? info.umkWraps : [];
        for (let i = 0; i < umkWraps.length; i++) {
          const intended = umkWraps[i];
          const hit = remoteKeys.filter(function (row) {
            return row.wrap_id === intended.wrap_id && row.key_version === intended.key_version;
          })[0];
          if (!hit) continue;
          if (!intended.nonce || wrapNonce(hit) !== intended.nonce) continue;
          await deleteRemoteKeyWrap(session, intended);
        }
        const dekWraps = Array.isArray(info.dekWraps) ? info.dekWraps : [];
        for (let i = 0; i < dekWraps.length; i++) {
          const intended = dekWraps[i];
          const hit = remoteDeks.filter(function (row) {
            return (
              row.dek_slot === intended.dek_slot &&
              row.umk_key_version === intended.umk_key_version &&
              row.dek_key_version === intended.dek_key_version
            );
          })[0];
          if (!hit) continue;
          if (!intended.nonce || wrapNonce(hit) !== intended.nonce) continue;
          await deleteRemoteDekWrap(session, intended);
        }
      }
      await vault.rollbackRecoveryRotation({
        rotationId: info && info.rotationId
      });
      await clearPendingBases();
      await clearRotationRollback();
      return;
    }
    // New DEK wraps make the server reject writes at the previous key version.
    // Remove this rotation's wraps before restoring the old-key records.
    await deleteUploadedRotationWraps(session, snapshot);
    await restorePreRotationRecords(session, snapshot);
    await vault.rollbackRecoveryRotation({
      rotationId: snapshot.rotationId
    });
    await clearPendingBases();
    await clearRotationRollback();
  }

  async function migrateRecordsOntoPendingRotation(session, passphrase, snapshot) {
    if (!vault.pendingRotationInfo || !vault.reencryptRecordsForPendingRotation) return;
    const info = await vault.pendingRotationInfo();
    if (!info) return;
    const rows = await downloadRecords();
    const stale = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].key_version < info.dekKeyVersion) stale.push(normalizeRecordRow(rows[i]));
    }
    if (!stale.length) return;
    const encrypted = await vault.reencryptRecordsForPendingRotation({
      passphrase: passphrase,
      rotationId: snapshot && snapshot.rotationId,
      records: stale
    });
    for (let i = 0; i < encrypted.length; i++) {
      const row = encrypted[i];
      const put = await putRecordOnce(session, {
        record_id: row.record_id,
        dek_slot: row.dek_slot,
        key_version: row.key_version,
        format_version: row.format_version,
        record_version: row.record_version,
        expected_record_version: row.record_version - 1,
        nonce: row.nonce,
        ciphertext: row.ciphertext
      });
      if (!put.ok) throw SyncClientError('rotate_failed');
    }
  }

  async function saveRotationCleanup(snapshot) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    await storageSet(local, { [ROTATION_CLEANUP_KEY]: snapshot });
  }

  async function loadRotationCleanup() {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [ROTATION_CLEANUP_KEY]);
    const row = got[ROTATION_CLEANUP_KEY];
    return row && typeof row === 'object' ? row : null;
  }

  async function clearRotationCleanup() {
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, [ROTATION_CLEANUP_KEY]);
  }

  async function resumeRotationCleanup(session) {
    if (vault.hasPendingRotation && (await vault.hasPendingRotation())) return;
    const cleanup = await loadRotationCleanup();
    if (!cleanup) return;
    const meta = await loadMeta();
    if (cleanup.account_id && (!meta || meta.account_id !== cleanup.account_id)) return;
    // Confirm the sync API is reachable before treating a wrap DELETE 404 as
    // success. A disabled API also returns 404 and must not clear this marker.
    await downloadKeyWrapsWithBearer(session);
    await downloadDekWrapsWithBearer(session);
    const previous = Array.isArray(cleanup.previousUmkWraps) ? cleanup.previousUmkWraps : [];
    for (let i = 0; i < previous.length; i++) {
      await deleteRemoteKeyWrap(session, previous[i]);
    }
    const previousDeks = Array.isArray(cleanup.previousDekWraps) ? cleanup.previousDekWraps : [];
    for (let i = 0; i < previousDeks.length; i++) {
      await deleteRemoteDekWrap(session, previousDeks[i]);
    }
    await clearRotationCleanup();
  }

  async function finishCommittedRotation(session, passphrase, snapshot) {
    if (!snapshot) {
      const info = vault.pendingRotationInfo ? await vault.pendingRotationInfo() : null;
      const stored = await vault.getStoredWraps();
      snapshot = {
        rotationId: info && info.rotationId,
        previousUmkWraps: (stored.umkWraps || []).map(function (wrap) {
          return { wrap_id: wrap.wrap_id, key_version: wrap.key_version };
        }),
        previousDekWraps: (stored.dekWraps || []).map(function (wrap) {
          return {
            dek_slot: wrap.dek_slot,
            umk_key_version: wrap.umk_key_version,
            dek_key_version: wrap.dek_key_version
          };
        })
      };
    }
    await migrateRecordsOntoPendingRotation(session, passphrase, snapshot);
    const cleanupMeta = await loadMeta();
    await saveRotationCleanup({
      account_id: (cleanupMeta && cleanupMeta.account_id) || snapshot.account_id || null,
      previousUmkWraps: snapshot.previousUmkWraps || [],
      previousDekWraps: snapshot.previousDekWraps || []
    });
    let basesSnapshot = null;
    let basesLoadFailed = false;
    try {
      basesSnapshot = await loadBases();
    } catch (e) {
      basesLoadFailed = true;
      basesSnapshot = await loadPendingBases();
    }
    const pendingAlready = await readAccountSeal(LOCAL_BASES_PENDING_KEY);
    if (
      basesSnapshot &&
      typeof basesSnapshot === 'object' &&
      vault.pendingSyncKeys &&
      !pendingAlready
    ) {
      const pendingKeys = await vault.pendingSyncKeys({ passphrase: passphrase });
      await savePendingBases(basesSnapshot, pendingKeys);
    }
    await vault.commitRecoveryRotation({
      passphrase: passphrase,
      rotationId: snapshot && snapshot.rotationId
    });
    let basesRestored = true;
    if (
      (basesSnapshot && typeof basesSnapshot === 'object') ||
      pendingAlready ||
      (await readAccountSeal(LOCAL_BASES_PENDING_KEY))
    ) {
      basesRestored = await restoreBasesAfterRotation();
    } else if (basesLoadFailed) {
      basesRestored = false;
    }
    await resumeRotationCleanup(session);
    // Keep the journal until merge-base promotion succeeds so recovery can retry.
    if (basesRestored) await clearRotationRollback();
  }

  /**
   * Compromise rotation: new recovery key => new auth_proof; revoke other sessions.
   */
  let rotationBusy = false;
  let syncBusy = false;
  let exclusiveTail = Promise.resolve();

  function runExclusive(task) {
    const run = exclusiveTail.then(task, task);
    exclusiveTail = run.then(
      function () {},
      function () {}
    );
    return run;
  }

  async function rotateAuthProof(opts) {
    assertEnabled();
    if (rotationBusy) throw SyncClientError('rotate_failed');
    rotationBusy = true;
    try {
      return await rotateAuthProofLocked(opts);
    } finally {
      rotationBusy = false;
    }
  }

  async function rotateAuthProofLocked(opts) {
    opts = opts || {};
    await requireVaultUnlocked();
    const session = await requireBearer();
    await recoverCommittedRotation();
    await resumeRotationCleanup(session);
    const meta = await loadMeta();
    if (!meta || !meta.auth_subject) throw SyncClientError('not_configured');
    if (!opts.currentRecoveryKey || !opts.newRecoveryKey) {
      throw SyncClientError('recovery_required');
    }
    if (!opts.passphrase) throw SyncClientError('passphrase_required');
    const vaultRecovery = opts.vaultRecoveryKey || opts.currentRecoveryKey;
    const currentProof = await deriveProofB64(opts.currentRecoveryKey);
    const newProof = await deriveProofB64(opts.newRecoveryKey);
    const nextSubject = await deriveSubjectFromRecovery(opts.newRecoveryKey);
    if (currentProof === newProof) throw SyncClientError('rotate_failed');

    const pendingRotation = vault.hasPendingRotation && (await vault.hasPendingRotation());
    if (!pendingRotation) {
      const currentProofState = await probeAuthProof(meta.auth_subject, currentProof);
      if (currentProofState !== 'ok') {
        throw SyncClientError(currentProofState === 'unauthorized' ? 'unauthorized' : 'rotate_failed');
      }
    }

    if (pendingRotation) {
      if (vault.pendingRotationMatchesRecovery) {
        const matches = await vault.pendingRotationMatchesRecovery(opts.newRecoveryKey);
        if (!matches) throw SyncClientError('rotate_failed');
      }
      const pendingState = await serverRotationState(
        meta.auth_subject,
        currentProof,
        newProof,
        nextSubject
      );
      const pendingSnap = await loadRotationRollback();
      if (pendingState === 'rotated') {
        if (pendingSnap && !pendingSnap.rotationId && vault.pendingRotationInfo) {
          const info = await vault.pendingRotationInfo();
          if (info && info.rotationId) pendingSnap.rotationId = info.rotationId;
        }
        await saveMeta(Object.assign({}, meta, { auth_subject: nextSubject }));
        await finishCommittedRotation(session, opts.passphrase, pendingSnap);
        return { ok: true, authSubject: nextSubject };
      }
      if (pendingState === 'unchanged') {
        await rollbackFailedRotation(session, pendingSnap);
      } else {
        throw SyncClientError('rotate_failed');
      }
    }

    const remoteRows = await downloadRecords();
    const plainRows = [];
    for (let i = 0; i < remoteRows.length; i++) {
      plainRows.push(normalizeRecordRow(remoteRows[i]));
    }
    const rotated = await vault.rotateRecoveryKey({
      currentRecoveryKey: vaultRecovery,
      newRecoveryKey: opts.newRecoveryKey,
      passphrase: opts.passphrase,
      records: plainRows
    });
    const snapshot = {
      rotationId: rotated.rotationId || null,
      account_id: meta.account_id || null,
      records: remoteRows,
      uploaded: [],
      newUmkWraps: (rotated.umkWraps || []).map(function (wrap) {
        return {
          wrap_id: wrap.wrap_id,
          key_version: wrap.key_version,
          nonce: wrapNonce(wrap)
        };
      }),
      newDekWraps: (rotated.dekWraps || []).map(function (wrap) {
        return {
          dek_slot: wrap.dek_slot,
          umk_key_version: wrap.umk_key_version,
          dek_key_version: wrap.dek_key_version,
          nonce: wrapNonce(wrap)
        };
      }),
      uploadedUmkWraps: [],
      uploadedDekWraps: [],
      previousUmkWraps: (rotated.previous || []).map(function (wrap) {
        return { wrap_id: wrap.wrap_id, key_version: wrap.key_version };
      }),
      previousDekWraps: (rotated.previousDekWraps || []).map(function (wrap) {
        return {
          dek_slot: wrap.dek_slot,
          umk_key_version: wrap.umk_key_version,
          dek_key_version: wrap.dek_key_version
        };
      })
    };
    await saveRotationRollback(snapshot);
    // Reserve the re-encrypted merge-base copy before the server accepts the
    // new recovery key, so a near-quota device cannot rotate remote auth and
    // then fail to stage the only readable bases seal.
    try {
      const basesSnapshot = await basesForRotationStage();
      if (basesSnapshot && typeof basesSnapshot === 'object' && vault.pendingSyncKeys) {
        const pendingKeys = await vault.pendingSyncKeys({ passphrase: opts.passphrase });
        await savePendingBases(basesSnapshot, pendingKeys);
      }
    } catch (e) {
      await rollbackFailedRotation(session, snapshot);
      throw SyncClientError('rotate_failed');
    }
    let serverRotated = false;
    let resolvedState = null;
    try {
      await uploadKeyWraps(rotated.umkWraps || [rotated.current]);
      await uploadDekWraps(rotated.dekWraps || []);
      const newRecords = rotated.records || [];
      for (let i = 0; i < newRecords.length; i++) {
        const row = newRecords[i];
        snapshot.uploaded.push({
          record_id: row.record_id,
          record_version: row.record_version,
          nonce: wrapNonce(row)
        });
        await saveRotationRollback(snapshot);
        const put = await putRecordOnce(session, {
          record_id: row.record_id,
          dek_slot: row.dek_slot,
          key_version: row.key_version,
          format_version: row.format_version,
          record_version: row.record_version,
          expected_record_version: row.record_version - 1,
          nonce: row.nonce,
          ciphertext: row.ciphertext
        });
        if (!put.ok) throw SyncClientError('rotate_failed');
      }
      let res;
      try {
        res = await apiRequest('POST', '/api/sync/auth/rotate', {
          bearer: session.token,
          body: {
            auth_subject: meta.auth_subject,
            auth_proof: currentProof,
            new_auth_proof: newProof,
            new_auth_subject: nextSubject
          }
        });
      } catch (netErr) {
        res = null;
      }
      if (res && res.ok) {
        serverRotated = true;
      } else {
        resolvedState = await serverRotationState(
          meta.auth_subject,
          currentProof,
          newProof,
          nextSubject
        );
        if (resolvedState === 'rotated') serverRotated = true;
        else if (resolvedState === 'unchanged') {
          const rejected = SyncClientError(res && res.status === 401 ? 'unauthorized' : 'rotate_failed');
          rejected.rotationState = resolvedState;
          throw rejected;
        } else {
          throw SyncClientError('rotate_failed');
        }
      }
    } catch (e) {
      if (!serverRotated) {
        const state =
          resolvedState ||
          (e && e.rotationState) ||
          (await serverRotationState(meta.auth_subject, currentProof, newProof, nextSubject));
        if (state === 'rotated') {
          serverRotated = true;
        } else if (state === 'unchanged') {
          await rollbackFailedRotation(session, snapshot);
          throw e;
        } else {
          throw e;
        }
      }
    }
    if (!serverRotated) throw SyncClientError('rotate_failed');
    // Persist the new subject before wrap cleanup so a failed cleanup cannot
    // leave the local subject pointing at the old recovery-derived identity.
    const rotatedMeta = (await loadMeta()) || meta;
    await saveMeta(Object.assign({}, rotatedMeta, { auth_subject: nextSubject }));
    await finishCommittedRotation(session, opts.passphrase, snapshot);
    return { ok: true, authSubject: nextSubject };
  }

  async function deleteRemoteKeyWrap(session, wrap) {
    const res = await apiRequest('DELETE', '/api/sync/key-wraps', {
      bearer: session.token,
      body: { wrap_id: wrap.wrap_id, key_version: wrap.key_version }
    });
    if (!res.ok && res.status !== 404) {
      throw SyncClientError('upload_failed');
    }
  }

  async function deleteRemoteRecord(session, recordId, expectedRecordVersion) {
    const res = await apiRequest('DELETE', '/api/sync/records', {
      bearer: session.token,
      body: { record_id: recordId, expected_record_version: expectedRecordVersion }
    });
    if (!res.ok && res.status !== 404) {
      throw SyncClientError(res.status === 409 ? 'conflict' : 'upload_failed');
    }
  }

  async function deleteRemoteDekWrap(session, wrap) {
    const res = await apiRequest('DELETE', '/api/sync/dek-wraps', {
      bearer: session.token,
      body: {
        dek_slot: wrap.dek_slot,
        umk_key_version: wrap.umk_key_version,
        dek_key_version: wrap.dek_key_version
      }
    });
    if (!res.ok && res.status !== 404) {
      throw SyncClientError('upload_failed');
    }
  }

  /**
   * Upload the vault's current wraps and delete remote wraps that are no longer
   * current, including wraps superseded by a passphrase change.
   */
  async function syncLocalWraps() {
    const session = await requireBearer();
    const stored = await vault.getStoredWraps();
    const meta = await loadMeta();
    if (!meta || stored.accountId !== meta.account_id) {
      throw SyncClientError('not_configured');
    }
    const remoteKeysBefore = await downloadKeyWraps();
    let localUmkVersion = 0;
    for (let i = 0; i < stored.umkWraps.length; i++) {
      if (stored.umkWraps[i].key_version > localUmkVersion) {
        localUmkVersion = stored.umkWraps[i].key_version;
      }
    }
    const localWrapIds = {};
    for (let i = 0; i < stored.umkWraps.length; i++) {
      localWrapIds[stored.umkWraps[i].wrap_id] = 1;
    }
    for (let i = 0; i < remoteKeysBefore.length; i++) {
      const remote = remoteKeysBefore[i];
      if (remote.key_version > localUmkVersion) {
        throw SyncClientError('wrap_conflict');
      }
      if (remote.key_version === localUmkVersion && !localWrapIds[remote.wrap_id]) {
        throw SyncClientError('wrap_conflict');
      }
    }
    await uploadKeyWraps(stored.umkWraps);
    await uploadDekWraps(stored.dekWraps);
    const remoteKeys = await downloadKeyWraps();
    for (let i = 0; i < remoteKeys.length; i++) {
      const row = remoteKeys[i];
      // Only retire wraps from an older generation. A newer remote wrap stays.
      if (row.key_version < localUmkVersion) {
        await deleteRemoteKeyWrap(session, row);
      }
    }
    const localDekBySlot = {};
    for (let i = 0; i < stored.dekWraps.length; i++) {
      const w = stored.dekWraps[i];
      localDekBySlot[String(w.dek_slot)] = w;
    }
    const remoteDeks = await downloadDekWraps();
    for (let i = 0; i < remoteDeks.length; i++) {
      const row = remoteDeks[i];
      const local = localDekBySlot[String(row.dek_slot)];
      if (!local) continue;
      const older =
        row.umk_key_version < local.umk_key_version ||
        (row.umk_key_version === local.umk_key_version &&
          row.dek_key_version < local.dek_key_version);
      if (older) await deleteRemoteDekWrap(session, row);
    }
    return { ok: true };
  }

  function encodeWrapForWire(wrap) {
    return {
      wrap_id: wrap.wrap_id,
      wrap_kind: wrap.wrap_kind,
      key_version: wrap.key_version,
      format_version: wrap.format_version,
      kdf_params: wrap.kdf_params,
      nonce:
        typeof wrap.nonce === 'string'
          ? wrap.nonce
          : bytesToBase64Url(wrap.nonce),
      wrapped_umk:
        typeof wrap.wrapped_umk === 'string'
          ? wrap.wrapped_umk
          : bytesToBase64Url(wrap.wrapped_umk)
    };
  }

  function encodeDekWrapForWire(wrap) {
    return {
      dek_slot: wrap.dek_slot,
      umk_key_version: wrap.umk_key_version,
      dek_key_version: wrap.dek_key_version,
      format_version: wrap.format_version,
      kdf_params: wrap.kdf_params,
      nonce:
        typeof wrap.nonce === 'string'
          ? wrap.nonce
          : bytesToBase64Url(wrap.nonce),
      wrapped_dek:
        typeof wrap.wrapped_dek === 'string'
          ? wrap.wrapped_dek
          : bytesToBase64Url(wrap.wrapped_dek)
    };
  }

  async function uploadKeyWraps(wraps) {
    const session = await requireBearer();
    const list = Array.isArray(wraps) ? wraps : [];
    for (let i = 0; i < list.length; i++) {
      const res = await apiRequest('PUT', '/api/sync/key-wraps', {
        bearer: session.token,
        body: encodeWrapForWire(list[i])
      });
      if (!res.ok) {
        throw SyncClientError(res.status === 409 ? 'conflict' : 'upload_failed');
      }
    }
    return { ok: true, count: list.length };
  }

  async function uploadDekWraps(wraps) {
    const session = await requireBearer();
    const list = Array.isArray(wraps) ? wraps : [];
    for (let i = 0; i < list.length; i++) {
      const res = await apiRequest('PUT', '/api/sync/dek-wraps', {
        bearer: session.token,
        body: encodeDekWrapForWire(list[i])
      });
      if (!res.ok) {
        throw SyncClientError(res.status === 409 ? 'conflict' : 'upload_failed');
      }
    }
    return { ok: true, count: list.length };
  }

  async function putRecordOnce(session, row) {
    return apiRequest('PUT', '/api/sync/records', {
      bearer: session.token,
      body: {
        record_id: row.record_id,
        dek_slot: row.dek_slot,
        key_version: row.key_version,
        format_version: row.format_version,
        record_version: row.record_version,
        expected_record_version: row.expected_record_version,
        nonce: typeof row.nonce === 'string' ? row.nonce : bytesToBase64Url(row.nonce),
        ciphertext:
          typeof row.ciphertext === 'string'
            ? row.ciphertext
            : bytesToBase64Url(row.ciphertext)
      }
    });
  }

  /**
   * Conflict merge: on 409, re-fetch remote page(s), decrypt remote, prefer the
   * higher record_version payload (remote wins ties), re-encrypt with
   * expected_record_version = remote.record_version, retry up to bound.
   */
  async function uploadRecordWithConflictMerge(opts) {
    assertEnabled();
    opts = opts || {};
    const session = await requireBearer();
    let dek = opts.dek;
    let slotToRecordType = opts.slotToRecordType || {};
    let accountId = opts.accountId;
    if (!dek || !accountId) {
      const keys = await vault.getUnlockedSyncKeys();
      const meta = await loadMeta();
      accountId = accountId || (meta && meta.account_id) || keys.accountId;
      if (accountId !== keys.accountId) throw SyncClientError('not_configured');
      dek = dek || keys.deks[opts.dekSlot];
      if (!opts.slotToRecordType) slotToRecordType = keys.slotToRecordType;
      if (opts.keyVersion == null) opts.keyVersion = keys.dekKeyVersion;
    }
    const dekSlotFixed = opts.dekSlot;
    if (!dek || !accountId || !opts.recordId) throw SyncClientError();

    const versions = await loadVersions();
    let expected =
      opts.expectedRecordVersion != null
        ? opts.expectedRecordVersion
        : versions[opts.recordId] || 0;
    let payload = opts.payload;
    const localPayload = opts.localPayload !== undefined ? opts.localPayload : opts.payload;
    let recordType = opts.recordType;
    let schemaVersion = opts.schemaVersion != null ? opts.schemaVersion : 1;
    let keyVersion = opts.keyVersion != null ? opts.keyVersion : 1;
    let dekSlot = dekSlotFixed;
    let attempt = 0;
    let merged = false;

    while (attempt < MAX_CONFLICT_RETRIES) {
      attempt += 1;
      const recordVersion = expected === 0 ? 1 : expected + 1;
      const encrypted = await sc.encryptRecord({
        dek: dek,
        accountId: accountId,
        recordId: opts.recordId,
        dekSlot: dekSlot,
        keyVersion: keyVersion,
        recordVersion: recordVersion,
        recordType: recordType,
        schemaVersion: schemaVersion,
        payload: payload
      });
      encrypted.expected_record_version = expected;
      const res = await putRecordOnce(session, encrypted);
      if (res.ok) {
        const saved = await loadVersions();
        saved[opts.recordId] = recordVersion;
        await saveVersions(saved);
        const nonces = await loadNonces();
        nonces[opts.recordId] = recordNonce(encrypted);
        await saveNonces(nonces);
        if (opts.persistBase !== false) {
          const bases = await loadBases();
          bases[opts.recordId] = payload;
          await saveBases(bases);
        }
        return {
          ok: true,
          record: res.body && res.body.record,
          recordVersion: recordVersion,
          merged: merged,
          payload: payload
        };
      }
      if (res.status !== 409) {
        throw SyncClientError('upload_failed');
      }
      const remote = await findRemoteRecord(session, opts.recordId);
      if (!remote) {
        if (expected !== 0) throw SyncClientError('deleted_conflict');
        continue;
      }
      const decrypted = await sc.decryptRecord(normalizeRecordRow(remote), dek, {
        slotToRecordType: slotToRecordType
      });
      const remotePayload = decrypted.payload;
      const bases = await loadBases();
      const decision = mergePayloads(bases[opts.recordId], localPayload, remotePayload);
      payload = decision.payload;
      merged = decision.merged;
      recordType = opts.recordType || decrypted.record_type;
      schemaVersion =
        opts.schemaVersion != null ? opts.schemaVersion : decrypted.schema_version;
      keyVersion = remote.key_version;
      dekSlot = remote.dek_slot;
      expected = remote.record_version;
    }
    throw SyncClientError('conflict_retries_exhausted');
  }

  function normalizeRecordRow(row) {
    return {
      account_id: row.account_id,
      record_id: row.record_id,
      dek_slot: row.dek_slot,
      key_version: row.key_version,
      record_version: row.record_version,
      format_version: row.format_version,
      nonce:
        typeof row.nonce === 'string' ? base64UrlToBytes(row.nonce) : row.nonce,
      ciphertext:
        typeof row.ciphertext === 'string'
          ? base64UrlToBytes(row.ciphertext)
          : row.ciphertext
    };
  }

  async function findRemoteRecord(session, recordId) {
    let cursor = null;
    let rounds = 0;
    const seenCursors = Object.create(null);
    for (;;) {
      if (rounds >= MAX_PAGE_ROUNDS) throw SyncClientError('download_failed');
      rounds += 1;
      const q =
        '/api/sync/records?limit=' +
        RECORD_PAGE_LIMIT +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const res = await apiRequest('GET', q, { bearer: session.token });
      if (!res.ok || !res.body || !Array.isArray(res.body.records)) {
        throw SyncClientError('download_failed');
      }
      for (let i = 0; i < res.body.records.length; i++) {
        if (res.body.records[i].record_id === recordId) return res.body.records[i];
      }
      if (!res.body.next_cursor) return null;
      if (seenCursors[res.body.next_cursor]) throw SyncClientError('download_failed');
      seenCursors[res.body.next_cursor] = 1;
      cursor = res.body.next_cursor;
    }
  }

  function decodeWireBytes(value) {
    if (typeof value === 'string') return base64UrlToBytes(value);
    return value;
  }

  function normalizeKeyWrapRow(row) {
    return {
      account_id: row.account_id,
      wrap_id: row.wrap_id,
      wrap_kind: row.wrap_kind,
      key_version: row.key_version,
      format_version: row.format_version,
      kdf_params: row.kdf_params,
      nonce: decodeWireBytes(row.nonce),
      wrapped_umk: decodeWireBytes(row.wrapped_umk)
    };
  }

  function normalizeDekWrapRow(row) {
    return {
      account_id: row.account_id,
      dek_slot: row.dek_slot,
      umk_key_version: row.umk_key_version,
      dek_key_version: row.dek_key_version,
      format_version: row.format_version,
      kdf_params: row.kdf_params,
      nonce: decodeWireBytes(row.nonce),
      wrapped_dek: decodeWireBytes(row.wrapped_dek)
    };
  }

  async function listAllPages(path, collectionKey, pageLimit, sessionOverride) {
    const session = sessionOverride || (await requireBearer());
    const out = [];
    let cursor = null;
    let rounds = 0;
    const seenCursors = Object.create(null);
    const limit = pageLimit || DEFAULT_PAGE_LIMIT;
    for (;;) {
      if (rounds >= MAX_PAGE_ROUNDS) throw SyncClientError('download_failed');
      rounds += 1;
      const q =
        path +
        '?limit=' +
        limit +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const res = await apiRequest('GET', q, { bearer: session.token });
      if (!res.ok || !res.body || !Array.isArray(res.body[collectionKey])) {
        throw SyncClientError('download_failed');
      }
      for (let i = 0; i < res.body[collectionKey].length; i++) {
        out.push(res.body[collectionKey][i]);
      }
      if (!res.body.next_cursor) break;
      if (seenCursors[res.body.next_cursor]) throw SyncClientError('download_failed');
      seenCursors[res.body.next_cursor] = 1;
      cursor = res.body.next_cursor;
    }
    return out;
  }

  async function downloadKeyWraps() {
    const rows = await listAllPages('/api/sync/key-wraps', 'wraps');
    return rows.map(normalizeKeyWrapRow);
  }

  async function downloadDekWraps() {
    const rows = await listAllPages('/api/sync/dek-wraps', 'wraps');
    return rows.map(normalizeDekWrapRow);
  }

  async function downloadKeyWrapsWithBearer(session) {
    if (!session || !session.token) throw SyncClientError('not_logged_in');
    const rows = await listAllPages('/api/sync/key-wraps', 'wraps', DEFAULT_PAGE_LIMIT, session);
    return rows.map(normalizeKeyWrapRow);
  }

  async function downloadDekWrapsWithBearer(session) {
    if (!session || !session.token) throw SyncClientError('not_logged_in');
    const rows = await listAllPages('/api/sync/dek-wraps', 'wraps', DEFAULT_PAGE_LIMIT, session);
    return rows.map(normalizeDekWrapRow);
  }

  async function downloadRecords() {
    return listAllPages('/api/sync/records', 'records', RECORD_PAGE_LIMIT);
  }

  async function downloadAndDecryptRecords(opts) {
    assertEnabled();
    opts = opts || {};
    const startedGen = await vaultLockGeneration();
    await requireVaultUnlocked();
    let deks = opts.deks || {};
    let slotToRecordType = opts.slotToRecordType || {};
    if (!opts.deks) {
      const keys = await vault.getUnlockedSyncKeys();
      deks = keys.deks;
      if (!opts.slotToRecordType) slotToRecordType = keys.slotToRecordType;
    }
    const rows = await downloadRecords();
    await assertStillUnlocked(startedGen);
    const versions = await loadVersions();
    const bases = await loadBases();
    const nonces = await loadNonces();
    const decrypted = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const dek = deks[row.dek_slot];
      if (!dek) throw SyncClientError('missing_dek');
      const envelope = await sc.decryptRecord(normalizeRecordRow(row), dek, {
        slotToRecordType: slotToRecordType
      });
      decrypted.push({
        record_id: row.record_id,
        dek_slot: row.dek_slot,
        key_version: row.key_version,
        record_version: row.record_version,
        record_type: envelope.record_type,
        schema_version: envelope.schema_version,
        payload: envelope.payload,
        nonce: recordNonce(row)
      });
      const store = SYNC_STORES.filter(function (item) {
        return item.recordType === envelope.record_type;
      })[0];
      const localValue = store ? await readLocalStore(store.key) : null;
      if (localValue != null && payloadsEqual(localValue, envelope.payload)) {
        versions[row.record_id] = row.record_version;
        bases[row.record_id] = envelope.payload;
        nonces[row.record_id] = recordNonce(row);
      }
    }
    await assertStillUnlocked(startedGen);
    if (opts.persistVersions !== false) {
      await saveVersions(versions);
      await saveBases(bases);
      await saveNonces(nonces);
    }
    await assertStillUnlocked(startedGen);
    return decrypted;
  }

  const SYNC_STORES = [
    { recordType: 'taste_profile', slot: 0, key: 'csi_taste_profile' },
    { recordType: 'taste_map', slot: 1, key: 'csi_taste_map' },
    { recordType: 'listing_filters', slot: 2, key: 'csi_listing_filters' },
    { recordType: 'compare', slot: 3, key: 'csi_compare' },
    { recordType: 'saved_watch', slot: 4, key: 'csi_saved_watch' }
  ];

  const STORE_LABELS = {
    taste_profile: 'taste profile',
    taste_map: 'taste map',
    listing_filters: 'listing filters',
    compare: 'compare selections',
    saved_watch: 'saved products'
  };

  function storeLabelForType(recordType) {
    return STORE_LABELS[recordType] || String(recordType || 'store');
  }

  async function syncStores() {
    const keys = await vault.getUnlockedSyncKeys();
    const slotMap = keys.slotToRecordType || {};
    const slotByType = {};
    const slots = Object.keys(slotMap);
    for (let i = 0; i < slots.length; i++) {
      slotByType[slotMap[slots[i]]] = Number(slots[i]);
    }
    const stores = [];
    for (let i = 0; i < SYNC_STORES.length; i++) {
      const store = SYNC_STORES[i];
      if (slotByType[store.recordType] == null) continue;
      stores.push({
        recordType: store.recordType,
        slot: slotByType[store.recordType],
        key: store.key
      });
    }
    return stores;
  }

  async function readLocalStore(key) {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [key]);
    return Object.prototype.hasOwnProperty.call(got, key) ? got[key] : null;
  }

  async function writeLocalStore(key, value) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    const payload = {};
    payload[key] = value;
    await storageSet(local, payload);
  }

  async function recordIdForStore(accountId, recordType) {
    const subtle = global.crypto && global.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function') return randomRecordId();
    const input = new TextEncoder().encode(String(accountId) + ':' + String(recordType));
    const digest = new Uint8Array(await subtle.digest('SHA-256', input));
    digest[6] = (digest[6] & 0x0f) | 0x40;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    let out = '';
    for (let i = 0; i < 16; i++) {
      out += byteToHex(digest[i]);
      if (i === 3 || i === 5 || i === 7 || i === 9) out += '-';
    }
    return out;
  }

  async function clearLocalStore(key) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    await storageRemove(local, [key]);
  }

  async function commitLocalStore(key, expected, nextValue) {
    const storage = CSI.storage;
    if (storage && typeof storage.commitSyncedStore === 'function') {
      const result = await storage.commitSyncedStore(key, expected, nextValue);
      if (!result || result.ok !== true) throw SyncClientError('conflict');
      return;
    }
    const current = await readLocalStore(key);
    const unchanged =
      expected == null ? current == null : current != null && payloadsEqual(current, expected);
    if (!unchanged) throw SyncClientError('conflict');
    if (nextValue == null) await clearLocalStore(key);
    else await writeLocalStore(key, nextValue);
  }

  async function loadForgetPending() {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [FORGET_PENDING_KEY]);
    const row = got[FORGET_PENDING_KEY];
    if (!row || typeof row !== 'object' || !row.account_id) return null;
    const recordIds = Array.isArray(row.record_ids) ? row.record_ids.filter(Boolean) : [];
    if (!recordIds.length) return null;
    return { account_id: row.account_id, record_ids: recordIds };
  }

  async function saveForgetPending(accountId, recordId) {
    const local = storageArea('local');
    if (!local || !accountId || !recordId) throw SyncClientError();
    const current = await loadForgetPending();
    const recordIds =
      current && current.account_id === accountId ? current.record_ids.slice() : [];
    if (recordIds.indexOf(recordId) === -1) recordIds.push(recordId);
    await storageSet(local, {
      [FORGET_PENDING_KEY]: { account_id: accountId, record_ids: recordIds }
    });
  }

  async function clearForgetPending() {
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, [FORGET_PENDING_KEY]);
  }

  async function dropBaseRecord(recordId) {
    const bases = await loadBases();
    if (Object.prototype.hasOwnProperty.call(bases, recordId)) {
      delete bases[recordId];
      await saveBases(bases);
    }
  }

  async function applyForgetPending() {
    const pending = await loadForgetPending();
    if (!pending) return;
    const meta = await loadMeta();
    if (!meta || meta.account_id !== pending.account_id) {
      await clearForgetPending();
      return;
    }
    for (let i = 0; i < pending.record_ids.length; i++) {
      await dropBaseRecord(pending.record_ids[i]);
    }
    await clearForgetPending();
  }

  async function forgetRecordType(recordType) {
    const meta = await loadMeta();
    if (!meta || !meta.record_ids || !meta.record_ids[recordType]) return { ok: true };
    const recordId = meta.record_ids[recordType];
    const versions = await loadVersions();
    const nonces = await loadNonces();
    const tombstones = await loadTombstones();
    tombstones[recordId] = {
      version: versions[recordId] != null ? versions[recordId] : 0,
      nonce: nonces[recordId] || null
    };
    await saveTombstones(tombstones);
    try {
      await applyForgetPending();
      await dropBaseRecord(recordId);
    } catch (e) {
      if (e && e.message === 'locked') {
        await saveForgetPending(meta.account_id, recordId);
      }
      throw e;
    }
    return { ok: true };
  }

  function randomRecordId() {
    const c = global.crypto;
    if (!c || typeof c.getRandomValues !== 'function') throw SyncClientError();
    const b = new Uint8Array(16);
    c.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let out = '';
    for (let i = 0; i < b.length; i++) {
      out += byteToHex(b[i]);
      if (i === 3 || i === 5 || i === 7 || i === 9) out += '-';
    }
    return out;
  }

  /**
   * Upload local stores, apply remote records, and only then advance versions.
   */
  async function syncNow() {
    return runExclusive(async function () {
      syncBusy = true;
      try {
        return await syncNowUnlocked();
      } catch (syncErr) {
        if (syncErr && syncErr.message === 'conflict') {
          try {
            await rememberConflictSnapshot();
          } catch (snapErr) {
            // The conflict still stands if the snapshot cannot be saved.
          }
        }
        throw syncErr;
      } finally {
        syncBusy = false;
      }
    });
  }

  async function syncNowUnlocked() {
    assertEnabled();
    const startedGen = await vaultLockGeneration();
    await syncLocalWraps();
    await assertStillUnlocked(startedGen);
    await recoverCommittedRotation();
    if (await pendingBasesUnresolved()) throw SyncClientError('rotation_pending');
    await rebaseUnreadableBases();
    await applyForgetPending();
    await resumeRotationCleanup(await requireBearer());
    const meta = (await loadMeta()) || {};
    const accountId = meta.account_id;
    const recordIds = meta.record_ids && typeof meta.record_ids === 'object' ? meta.record_ids : {};
    const remote = await downloadAndDecryptRecords({ persistVersions: false });
    await assertStillUnlocked(startedGen);
    const remoteByType = {};
    for (let i = 0; i < remote.length; i++) {
      remoteByType[remote[i].record_type] = remote[i];
      recordIds[remote[i].record_type] = remote[i].record_id;
    }
    const versions = await loadVersions();
    const bases = await loadBases();
    const tombstones = await loadTombstones();
    const tombstonesAtStart = {};
    const startTombstoneIds = Object.keys(tombstones);
    for (let s = 0; s < startTombstoneIds.length; s++) {
      tombstonesAtStart[startTombstoneIds[s]] = tombstones[startTombstoneIds[s]];
    }
    const nonces = await loadNonces();
    const session = await requireBearer();
    async function persistStoreProgress() {
      const latest = await loadMeta();
      if (!latest || !accountId || latest.account_id !== accountId) {
        throw SyncClientError('not_configured');
      }
      const liveTombstones = await loadTombstones();
      const liveIds = Object.keys(liveTombstones);
      for (let t = 0; t < liveIds.length; t++) {
        const id = liveIds[t];
        if (tombstones[id] != null) continue;
        const started = tombstonesAtStart[id];
        if (started != null && sameTombstone(started, liveTombstones[id])) continue;
        tombstones[id] = liveTombstones[id];
        delete bases[id];
      }
      await saveAccountMap(LOCAL_VERSIONS_KEY, versions, accountId);
      await saveBases(bases);
      await saveAccountMap(LOCAL_TOMBSTONES_KEY, tombstones, accountId);
      await saveAccountMap(LOCAL_NONCES_KEY, nonces, accountId);
      latest.record_ids = recordIds;
      await saveMeta(latest);
    }
    const stores = await syncStores();
    // Establish bases for already-matching stores first. A later one-sided
    // conflict must not leave identical stores without a server base, or the
    // next sync after resolve can recreate a remote deletion.
    for (let p = 0; p < stores.length; p++) {
      await assertStillUnlocked(startedGen);
      const store = stores[p];
      const localValue = await readLocalStore(store.key);
      const remoteRow = remoteByType[store.recordType];
      if (!remoteRow || localValue == null) continue;
      if (!payloadsEqual(localValue, remoteRow.payload)) continue;
      versions[remoteRow.record_id] = remoteRow.record_version;
      bases[remoteRow.record_id] = remoteRow.payload;
      nonces[remoteRow.record_id] = remoteRow.nonce;
      recordIds[store.recordType] = remoteRow.record_id;
      delete tombstones[remoteRow.record_id];
      await persistStoreProgress();
    }
    for (let i = 0; i < stores.length; i++) {
      await assertStillUnlocked(startedGen);
      const store = stores[i];
      const localValue = await readLocalStore(store.key);
      const remoteRow = remoteByType[store.recordType];
      const knownId = recordIds[store.recordType];
      const previouslySynced = !!(
        knownId &&
        (versions[knownId] != null || bases[knownId] != null || tombstones[knownId] != null)
      );
      if (!remoteRow && localValue == null) {
        if (knownId) {
          delete versions[knownId];
          delete bases[knownId];
          delete tombstones[knownId];
          await persistStoreProgress();
        }
        continue;
      }
      if (!remoteRow && localValue != null) {
        if (previouslySynced) {
          const base = knownId ? bases[knownId] : undefined;
          if (base === undefined || !payloadsEqual(localValue, base)) {
            throw SyncClientError('conflict');
          }
          await commitLocalStore(store.key, localValue, null);
          delete versions[knownId];
          delete bases[knownId];
          delete tombstones[knownId];
          delete nonces[knownId];
          await persistStoreProgress();
          continue;
        }
        // Post-login reconcile: local data with no server base must not
        // recreate a deleted remote row via deterministic record ids.
        if (meta.reconcile_pending) throw SyncClientError('conflict');
        const recordId =
          recordIds[store.recordType] ||
          (accountId ? await recordIdForStore(accountId, store.recordType) : randomRecordId());
        recordIds[store.recordType] = recordId;
        const uploaded = await uploadRecordWithConflictMerge({
          recordId: recordId,
          dekSlot: store.slot,
          recordType: store.recordType,
          schemaVersion: 1,
          payload: localValue,
          expectedRecordVersion: 0
        });
        await assertStillUnlocked(startedGen);
        versions[recordId] = uploaded.recordVersion;
        bases[recordId] = uploaded.payload !== undefined ? uploaded.payload : localValue;
        delete tombstones[recordId];
        nonces[recordId] = recordNonce(uploaded.record) || nonces[recordId];
        await persistStoreProgress();
        continue;
      }
      if (remoteRow && localValue == null) {
        const tombstoned = tombstones[remoteRow.record_id] != null;
        if (tombstoned && remoteRecreatedAfterDelete(tombstones[remoteRow.record_id], remoteRow)) {
          const restored = assertSyncedPayload(store.recordType, remoteRow.payload);
          await commitLocalStore(store.key, null, restored);
          versions[remoteRow.record_id] = remoteRow.record_version;
          bases[remoteRow.record_id] = restored;
          nonces[remoteRow.record_id] = remoteRow.nonce;
          delete tombstones[remoteRow.record_id];
          await persistStoreProgress();
          continue;
        }
        if (tombstoned && !remoteMatchesTombstone(tombstones[remoteRow.record_id], remoteRow)) {
          throw SyncClientError('conflict');
        }
        if (previouslySynced || bases[remoteRow.record_id] != null || tombstoned) {
          const base = bases[remoteRow.record_id];
          const remoteUnchanged =
            (base !== undefined && payloadsEqual(remoteRow.payload, base)) ||
            (tombstoned && remoteMatchesTombstone(tombstones[remoteRow.record_id], remoteRow));
          if (!remoteUnchanged) throw SyncClientError('conflict');
          await deleteRemoteRecord(session, remoteRow.record_id, remoteRow.record_version);
          delete versions[remoteRow.record_id];
          delete bases[remoteRow.record_id];
          delete tombstones[remoteRow.record_id];
          delete nonces[remoteRow.record_id];
          await persistStoreProgress();
          continue;
        }
        // Post-login reconcile: a local clear made while signed out must not
        // silently restore the remote row.
        if (meta.reconcile_pending) throw SyncClientError('conflict');
        await assertStillUnlocked(startedGen);
        await commitLocalStore(
          store.key,
          null,
          assertSyncedPayload(store.recordType, remoteRow.payload)
        );
        versions[remoteRow.record_id] = remoteRow.record_version;
        bases[remoteRow.record_id] = remoteRow.payload;
        nonces[remoteRow.record_id] = remoteRow.nonce;
        delete tombstones[remoteRow.record_id];
        await persistStoreProgress();
        continue;
      }
      if (payloadsEqual(localValue, remoteRow.payload)) {
        versions[remoteRow.record_id] = remoteRow.record_version;
        bases[remoteRow.record_id] = remoteRow.payload;
        nonces[remoteRow.record_id] = remoteRow.nonce;
        delete tombstones[remoteRow.record_id];
        await persistStoreProgress();
        continue;
      }
      const tombstoned = tombstones[remoteRow.record_id] != null;
      let nextPayload;
      if (tombstoned && bases[remoteRow.record_id] === undefined) {
        if (!remoteMatchesTombstone(tombstones[remoteRow.record_id], remoteRow)) {
          throw SyncClientError('conflict');
        }
        nextPayload = localValue;
      } else {
        const base = bases[remoteRow.record_id];
        try {
          nextPayload = mergePayloads(base, localValue, remoteRow.payload).payload;
        } catch (e) {
          throw SyncClientError('conflict');
        }
        nextPayload = assertSyncedPayload(store.recordType, nextPayload);
      }
      const uploaded = await uploadRecordWithConflictMerge({
        recordId: remoteRow.record_id,
        dekSlot: store.slot,
        recordType: store.recordType,
        schemaVersion: remoteRow.schema_version || 1,
        payload: nextPayload,
        localPayload: tombstoned ? nextPayload : localValue,
        expectedRecordVersion: remoteRow.record_version,
        persistBase: false
      });
      let uploadedPayload = uploaded.payload !== undefined ? uploaded.payload : nextPayload;
      let uploadedVersion = uploaded.recordVersion;
      let uploadedNonce = recordNonce(uploaded.record) || remoteRow.nonce;
      await assertStillUnlocked(startedGen);
      const currentAfterUpload = await readLocalStore(store.key);
      let expectedLocal = localValue;
      if (currentAfterUpload == null || !payloadsEqual(currentAfterUpload, localValue)) {
        if (currentAfterUpload == null) throw SyncClientError('conflict');
        let mergedAgain;
        try {
          mergedAgain = mergePayloads(localValue, currentAfterUpload, uploadedPayload).payload;
        } catch (e) {
          throw SyncClientError('conflict');
        }
        mergedAgain = assertSyncedPayload(store.recordType, mergedAgain);
        const rewritten = await uploadRecordWithConflictMerge({
          recordId: remoteRow.record_id,
          dekSlot: store.slot,
          recordType: store.recordType,
          schemaVersion: remoteRow.schema_version || 1,
          payload: mergedAgain,
          localPayload: currentAfterUpload,
          expectedRecordVersion: uploadedVersion,
          persistBase: false
        });
        uploadedPayload = rewritten.payload !== undefined ? rewritten.payload : mergedAgain;
        uploadedVersion = rewritten.recordVersion;
        uploadedNonce = recordNonce(rewritten.record) || uploadedNonce;
        expectedLocal = currentAfterUpload;
      }
      await commitLocalStore(store.key, expectedLocal, uploadedPayload);
      versions[remoteRow.record_id] = uploadedVersion;
      bases[remoteRow.record_id] = uploadedPayload;
      nonces[remoteRow.record_id] = uploadedNonce;
      delete tombstones[remoteRow.record_id];
      await persistStoreProgress();
    }
    await assertStillUnlocked(startedGen);
    await persistStoreProgress();
    const done = await loadMeta();
    if (!done || done.account_id !== accountId) throw SyncClientError('not_configured');
    done.reconcile_pending = false;
    done.last_successful_sync_at = Date.now();
    await saveMeta(done);
    await clearConflictSnapshot();
    return { ok: true, records: remote.length };
  }

  /**
   * Client-side plaintext export while unlocked. Never touches the server.
   */
  async function collectLocalExportRecords() {
    const meta = await loadMeta();
    const recordIds = meta && meta.record_ids && typeof meta.record_ids === 'object' ? meta.record_ids : {};
    const stores = await syncStores();
    const records = [];
    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      const payload = await readLocalStore(store.key);
      if (payload == null) continue;
      records.push({
        record_id: recordIds[store.recordType] || store.recordType,
        record_type: store.recordType,
        schema_version:
          payload && typeof payload.schemaVersion === 'number' ? payload.schemaVersion : 1,
        payload: payload
      });
    }
    return records;
  }

  async function exportPlaintextBundle(opts) {
    assertEnabled();
    await requireVaultUnlocked();
    opts = opts || {};
    const meta = await loadMeta();
    const records = Array.isArray(opts.records) ? opts.records : await collectLocalExportRecords();
    return {
      format: 'cannabissage-sync-export',
      format_version: 1,
      exported_at: new Date().toISOString(),
      account_id: opts.accountId || (meta && meta.account_id) || null,
      records: records.map(function (r) {
        return {
          record_id: r.record_id,
          record_type: r.record_type,
          schema_version: r.schema_version,
          payload: r.payload
        };
      })
    };
  }

  /**
   * Clear local sync copy and related sync-only state. Idempotent.
   * Does not touch taste profile, compare, saved items, or other working data.
   * Runs even when clearing the session bearer fails.
   */
  async function purgeLocalSyncCopy() {
    const errors = [];
    try {
      await clearMeta();
    } catch (e) {
      errors.push('meta');
    }
    try {
      await clearRotationRollback();
    } catch (e) {
      errors.push('rollback');
    }
    try {
      const local = storageArea('local');
      if (local) await storageRemove(local, [CONFLICT_KEY, DELETE_ATTEMPT_KEY, FORGET_PENDING_KEY]);
    } catch (e) {
      errors.push('sync_markers');
    }
    try {
      if (vault.rollbackRecoveryRotation) {
        await vault.rollbackRecoveryRotation({});
      }
    } catch (e) {
      errors.push('pending_rotation');
    }
    try {
      await clearBearer();
    } catch (e) {
      errors.push('bearer');
    }
    if (errors.length) throw SyncClientError('delete_failed');
  }

  async function loadDeletePending() {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [DELETE_PENDING_KEY]);
    const row = got[DELETE_PENDING_KEY];
    if (row === true) return { account_id: null, confirmed: false };
    if (row && typeof row === 'object') {
      return {
        account_id: row.account_id || null,
        confirmed: row.confirmed === true
      };
    }
    return null;
  }

  async function saveDeletePending(accountId, opts) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    const confirmed = !!(opts && opts.confirmed);
    await storageSet(local, {
      [DELETE_PENDING_KEY]: {
        account_id: accountId || null,
        confirmed: confirmed
      }
    });
  }

  async function clearDeletePending() {
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, [DELETE_PENDING_KEY]);
  }

  async function finishConfirmedLocalPurge(note, accountId) {
    await saveDeletePending(accountId, { confirmed: true });
    await purgeLocalSyncCopy();
    await clearDeletePending();
    await clearDeleteAttempt();
    return { ok: true, note: note };
  }

  async function pendingDeleteApplies(pending) {
    if (!pending) return false;
    const meta = await loadMeta();
    const current = meta && meta.account_id ? meta.account_id : null;
    if (!current || !pending.account_id) return !current;
    return current === pending.account_id;
  }

  /**
   * Finish a confirmed local purge that was interrupted after the server wipe,
   * or clear an unconfirmed leftover marker before login/enable.
   */
  async function settleInterruptedDeletePending() {
    const pending = await loadDeletePending();
    if (!pending) return;
    if (pending.confirmed && (await pendingDeleteApplies(pending))) {
      // Finish even when meta is still present (for example clearMeta failed
      // after the server wipe was confirmed).
      await finishConfirmedLocalPurge(
        'Local sync copy cleared. Server account was already gone.',
        pending.account_id
      );
      return;
    }
    await clearDeletePending();
  }

  async function loadDeleteAttempt() {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [DELETE_ATTEMPT_KEY]);
    const row = got[DELETE_ATTEMPT_KEY];
    if (!row || typeof row !== 'object') return null;
    return { account_id: row.account_id || null, auth_subject: row.auth_subject || null };
  }

  async function saveDeleteAttempt(accountId, authSubject) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    await storageSet(local, {
      [DELETE_ATTEMPT_KEY]: {
        account_id: accountId || null,
        auth_subject: authSubject || null
      }
    });
  }

  async function clearDeleteAttempt() {
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, [DELETE_ATTEMPT_KEY]);
  }

  async function confirmDeletedAccount(authSubject, authProof, storedSubject, accountId) {
    if (!authSubject || !authProof || !storedSubject || authSubject !== storedSubject || !accountId) {
      return false;
    }
    const probe = await apiRequest('DELETE', '/api/sync/account', {
      body: {
        account_id: accountId,
        auth_subject: authSubject,
        auth_proof: authProof
      },
      clearBearerOn401: false
    });
    return accountConfirmedGone(probe);
  }

  function accountConfirmedGone(res) {
    return !!(
      res &&
      res.status === 404 &&
      res.body &&
      res.body.error === 'not_found'
    );
  }

  /**
   * Delete synced data: bearer + auth_proof confirmation.
   * Local sync copy is cleared only after the server confirms deletion or
   * reports the account missing. A 401, missing session, or wrong recovery key
   * leaves the local sync identity in place. If a confirmed deletion already
   * happened, a retry finishes the local purge even when the session is gone.
   * UI copy must NOT claim server backups/PITR are erased.
   */
  async function deleteSyncedData(opts) {
    assertEnabled();
    opts = opts || {};
    if (!opts.recoveryKey) throw SyncClientError('recovery_required');
    const pendingDelete = await loadDeletePending();
    if (pendingDelete) {
      if (await pendingDeleteApplies(pendingDelete)) {
        const pendingMeta = await loadMeta();
        // finishConfirmedLocalPurge writes a confirmed marker before clearing
        // meta. If a later step failed, meta may already be gone; finish the
        // purge without probing when the marker is already confirmed.
        if (!pendingMeta || !pendingMeta.account_id) {
          if (pendingDelete.confirmed) {
            return finishConfirmedLocalPurge(
              'Local sync copy cleared. Server backups and point-in-time recovery history are not claimed erased.',
              pendingDelete.account_id
            );
          }
        } else if (pendingDelete.confirmed) {
          return finishConfirmedLocalPurge(
            'Local sync copy cleared. Server backups and point-in-time recovery history are not claimed erased.',
            pendingDelete.account_id
          );
        } else {
          // A leftover unconfirmed marker alone is not proof the server wiped
          // the account; re-confirm with subject+proof first.
          const pendingSubject = pendingMeta.auth_subject || null;
          const pendingProof = await deriveProofB64(opts.recoveryKey);
          if (
            await confirmDeletedAccount(
              pendingSubject,
              pendingProof,
              pendingSubject,
              pendingMeta.account_id
            )
          ) {
            return finishConfirmedLocalPurge(
              'Local sync copy cleared. Server account was already gone.',
              pendingDelete.account_id
            );
          }
        }
      }
      await clearDeletePending();
    }
    if (await rotationUnresolved()) {
      if (!(await clearStuckRotationJournal())) {
        throw SyncClientError('rotation_pending');
      }
      if (await rotationUnresolved()) throw SyncClientError('rotation_pending');
    }

    let session = null;
    try {
      session = await requireBearer();
    } catch (e) {
      session = null;
    }
    const authProof = await deriveProofB64(opts.recoveryKey);
    let meta = await loadMeta();
    let authSubject =
      meta && meta.auth_subject
        ? meta.auth_subject
        : await deriveSubjectFromRecovery(opts.recoveryKey);
    const attempt = await loadDeleteAttempt();
    if (!session || !session.token) {
      try {
        await login({
          recoveryKey: opts.recoveryKey,
          authSubject: authSubject || undefined,
          passphrase: opts.passphrase
        });
        session = await requireBearer();
        meta = await loadMeta();
        if (meta && meta.auth_subject) authSubject = meta.auth_subject;
      } catch (loginErr) {
        const storedSubject = meta && meta.auth_subject ? meta.auth_subject : null;
        if (
          attempt &&
          meta &&
          meta.account_id &&
          attempt.account_id === meta.account_id &&
          (await confirmDeletedAccount(
            attempt.auth_subject || storedSubject,
            authProof,
            storedSubject,
            meta.account_id
          ))
        ) {
          return finishConfirmedLocalPurge(
            'Local sync copy cleared. Server account was already gone.',
            meta.account_id
          );
        }
        throw loginErr;
      }
    }
    await saveDeleteAttempt(meta && meta.account_id, authSubject);
    const storedSubject = meta && meta.auth_subject ? meta.auth_subject : null;
    let res = await apiRequest('DELETE', '/api/sync/account', {
      bearer: session.token,
      body: {
        account_id: meta && meta.account_id ? meta.account_id : null,
        auth_subject: authSubject,
        auth_proof: authProof
      },
      clearBearerOn401: false
    });
    if (!res.ok && res.status === 401) {
      const derived = await deriveSubjectFromRecovery(opts.recoveryKey);
      if (derived && derived !== authSubject) {
        const retry = await apiRequest('DELETE', '/api/sync/account', {
          bearer: session.token,
          body: {
            account_id: meta && meta.account_id ? meta.account_id : null,
            auth_subject: derived,
            auth_proof: authProof
          },
          clearBearerOn401: false
        });
        res = retry;
        if (retry.ok || accountConfirmedGone(retry)) authSubject = derived;
      }
    }
    const subjectMatchesAccount = !!(storedSubject && authSubject === storedSubject);
    if (res && (res.ok || (accountConfirmedGone(res) && subjectMatchesAccount))) {
      const deletedAccountId = (meta && meta.account_id) || null;
      return finishConfirmedLocalPurge(
        res.ok
          ? 'Live synced ciphertext for this account was deleted. Server backups and point-in-time recovery history are not claimed erased.'
          : 'Local sync copy cleared. Server account was already gone.',
        deletedAccountId
      );
    }
    if (res && res.status === 429) throw SyncClientError('rate_limited');
    if (res && res.status === 401) {
      if (await confirmDeletedAccount(authSubject, authProof, storedSubject, meta && meta.account_id)) {
        return finishConfirmedLocalPurge(
          'Local sync copy cleared. Server account was already gone.',
          (meta && meta.account_id) || null
        );
      }
      throw SyncClientError('unauthorized');
    }
    // Do not treat 5xx or transport failures as a confirmed server delete. A
    // marker here would purge the local sync copy while the account may still
    // exist. Retry deleteSyncedData after a confirmed 200/404 instead.
    throw SyncClientError('delete_failed');
  }

  function storeNeedsChoice(
    store,
    localValue,
    remoteRow,
    recordIds,
    versions,
    bases,
    tombstones,
    reconcilePending
  ) {
    const knownId = recordIds[store.recordType];
    const previouslySynced = !!(
      knownId &&
      (versions[knownId] != null || bases[knownId] != null || tombstones[knownId] != null)
    );
    if (!remoteRow && localValue == null) return false;
    if (!remoteRow && localValue != null) {
      if (!previouslySynced) return !!reconcilePending;
      const base = knownId ? bases[knownId] : undefined;
      return base === undefined || !payloadsEqual(localValue, base);
    }
    if (remoteRow && localValue == null) {
      const tombstoned = tombstones[remoteRow.record_id] != null;
      if (tombstoned && remoteRecreatedAfterDelete(tombstones[remoteRow.record_id], remoteRow)) {
        return false;
      }
      if (tombstoned && !remoteMatchesTombstone(tombstones[remoteRow.record_id], remoteRow)) {
        return true;
      }
      if (previouslySynced || bases[remoteRow.record_id] != null || tombstoned) {
        const base = bases[remoteRow.record_id];
        const remoteUnchanged =
          (base !== undefined && payloadsEqual(remoteRow.payload, base)) ||
          (tombstoned && remoteMatchesTombstone(tombstones[remoteRow.record_id], remoteRow));
        return !remoteUnchanged;
      }
      return !!reconcilePending;
    }
    if (payloadsEqual(localValue, remoteRow.payload)) return false;
    const tombstoned = tombstones[remoteRow.record_id] != null;
    if (tombstoned && bases[remoteRow.record_id] === undefined) {
      return !remoteMatchesTombstone(tombstones[remoteRow.record_id], remoteRow);
    }
    try {
      const merged = mergePayloads(bases[remoteRow.record_id], localValue, remoteRow.payload);
      assertSyncedPayload(store.recordType, merged.payload);
      return false;
    } catch (e) {
      return true;
    }
  }

  async function loadConflictSnapshot() {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [CONFLICT_KEY]);
    const row = got[CONFLICT_KEY];
    return row && typeof row === 'object' ? row : null;
  }

  async function saveConflictSnapshot(snapshot) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    await storageSet(local, { [CONFLICT_KEY]: snapshot });
  }

  async function clearConflictSnapshot() {
    const local = storageArea('local');
    if (!local) return;
    await storageRemove(local, [CONFLICT_KEY]);
  }

  async function rememberConflictSnapshot() {
    const meta = (await loadMeta()) || {};
    const accountId = meta.account_id;
    if (!accountId) return;
    const recordIds = meta.record_ids && typeof meta.record_ids === 'object' ? meta.record_ids : {};
    const remote = await downloadAndDecryptRecords({ persistVersions: false });
    const remoteByType = {};
    for (let i = 0; i < remote.length; i++) remoteByType[remote[i].record_type] = remote[i];
    const versions = await loadVersions();
    const bases = await loadBases();
    const tombstones = await loadTombstones();
    const stores = await syncStores();
    const reconcilePending = !!meta.reconcile_pending;
    const conflicted = {};
    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      const localValue = await readLocalStore(store.key);
      const remoteRow = remoteByType[store.recordType];
      if (
        !storeNeedsChoice(
          store,
          localValue,
          remoteRow,
          recordIds,
          versions,
          bases,
          tombstones,
          reconcilePending
        )
      ) {
        continue;
      }
      conflicted[store.recordType] = {
        record_id: remoteRow ? remoteRow.record_id : null,
        record_version: remoteRow ? remoteRow.record_version : null,
        nonce: remoteRow ? recordNonce(remoteRow) || null : null
      };
      // Post-login reconcile can produce opposite one-sided conflicts at once
      // (local-only vs remote-only). Snapshot one store per round so Keep local
      // / Keep remote cannot erase the other side in a single choice.
      if (reconcilePending) break;
    }
    await saveConflictSnapshot({ account_id: accountId, versions: conflicted });
  }

  function snapshotEntryMatches(entry, remoteRow) {
    if (!entry || typeof entry !== 'object') return false;
    const recordId = remoteRow ? remoteRow.record_id : null;
    const version = remoteRow ? remoteRow.record_version : null;
    const nonce = remoteRow ? recordNonce(remoteRow) || null : null;
    return (
      entry.record_id === recordId &&
      entry.record_version === version &&
      entry.nonce === nonce
    );
  }

  /**
   * Resolve a sync conflict by keeping the local stores or the remote records.
   */
  function copyConflictVersions(versions) {
    if (!versions || typeof versions !== 'object') return null;
    const out = {};
    const keys = Object.keys(versions);
    if (!keys.length) return null;
    for (let i = 0; i < keys.length; i++) {
      const entry = versions[keys[i]];
      if (!entry || typeof entry !== 'object') return null;
      out[keys[i]] = {
        record_id: entry.record_id == null ? null : entry.record_id,
        record_version: entry.record_version == null ? null : entry.record_version,
        nonce: entry.nonce == null ? null : entry.nonce
      };
    }
    return out;
  }

  function conflictVersionsMatch(expected, actual) {
    if (!expected || !actual) return false;
    const left = Object.keys(expected).sort();
    const right = Object.keys(actual).sort();
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return false;
      const a = expected[left[i]];
      const b = actual[left[i]];
      if (!a || !b) return false;
      if (a.record_id !== b.record_id) return false;
      if (a.record_version !== b.record_version) return false;
      if (a.nonce !== b.nonce) return false;
    }
    return true;
  }

  async function resolveSyncConflict(opts) {
    opts = opts || {};
    // Capture the snapshot before waiting for the exclusive lock. A Sync now
    // already in flight can replace the conflict the user chose against.
    let expected = copyConflictVersions(opts.conflictVersions);
    if (!expected) {
      const snapshot = await loadConflictSnapshot();
      expected = snapshot ? copyConflictVersions(snapshot.versions) : null;
    }
    return runExclusive(function () {
      return resolveSyncConflictUnlocked(opts, expected);
    });
  }

  async function resolveSyncConflictUnlocked(opts, expectedVersions) {
    assertEnabled();
    opts = opts || {};
    const choice = opts.choice;
    if (choice !== 'local' && choice !== 'remote') throw SyncClientError('conflict');
    const startedGen = await vaultLockGeneration();
    await requireVaultUnlocked();
    const session = await requireBearer();
    await syncLocalWraps();
    const meta = (await loadMeta()) || {};
    const accountId = meta.account_id;
    if (!accountId) throw SyncClientError('not_configured');
    const recordIds = meta.record_ids && typeof meta.record_ids === 'object' ? meta.record_ids : {};
    const remote = await downloadAndDecryptRecords({ persistVersions: false });
    const remoteByType = {};
    for (let i = 0; i < remote.length; i++) {
      remoteByType[remote[i].record_type] = remote[i];
    }
    const versions = await loadVersions();
    const bases = await loadBases();
    const tombstones = await loadTombstones();
    const tombstonesAtStart = {};
    const startTombstoneIds = Object.keys(tombstones);
    for (let s = 0; s < startTombstoneIds.length; s++) {
      tombstonesAtStart[startTombstoneIds[s]] = tombstones[startTombstoneIds[s]];
    }
    const nonces = await loadNonces();
    const stores = await syncStores();
    let snapshot = await loadConflictSnapshot();
    if (snapshot && snapshot.account_id && snapshot.account_id !== accountId) {
      await clearConflictSnapshot();
      snapshot = null;
    }
    const snapshotVersions =
      snapshot && snapshot.versions && typeof snapshot.versions === 'object' ? snapshot.versions : null;
    if (!snapshotVersions) {
      await rememberConflictSnapshot();
      throw SyncClientError('conflict');
    }
    if (!conflictVersionsMatch(expectedVersions, snapshotVersions)) {
      throw SyncClientError('conflict');
    }
    const reconcilePending = !!meta.reconcile_pending;
    const types = Object.keys(snapshotVersions);
    for (let t = 0; t < types.length; t++) {
      const recordType = types[t];
      const remoteRow = remoteByType[recordType];
      if (!snapshotEntryMatches(snapshotVersions[recordType], remoteRow)) {
        await rememberConflictSnapshot();
        throw SyncClientError('conflict');
      }
    }
    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      if (Object.prototype.hasOwnProperty.call(snapshotVersions, store.recordType)) continue;
      const localValue = await readLocalStore(store.key);
      const remoteRow = remoteByType[store.recordType];
      if (
        storeNeedsChoice(
          store,
          localValue,
          remoteRow,
          recordIds,
          versions,
          bases,
          tombstones,
          reconcilePending
        )
      ) {
        // During post-login reconcile, other one-sided stores are resolved in
        // later rounds. Outside that mode, a new conflict invalidates this snapshot.
        if (reconcilePending) continue;
        await rememberConflictSnapshot();
        throw SyncClientError('conflict');
      }
    }
    for (let i = 0; i < stores.length; i++) {
      await assertStillUnlocked(startedGen);
      const store = stores[i];
      const localValue = await readLocalStore(store.key);
      const remoteRow = remoteByType[store.recordType];
      const inSnapshot = Object.prototype.hasOwnProperty.call(snapshotVersions, store.recordType);
      if (!inSnapshot) continue;
      if (localValue != null && remoteRow && payloadsEqual(localValue, remoteRow.payload)) {
        versions[remoteRow.record_id] = remoteRow.record_version;
        bases[remoteRow.record_id] = remoteRow.payload;
        nonces[remoteRow.record_id] = remoteRow.nonce;
        recordIds[store.recordType] = remoteRow.record_id;
        delete tombstones[remoteRow.record_id];
        continue;
      }
      if (choice === 'remote') {
        if (!remoteRow) {
          const knownId = recordIds[store.recordType];
          // Keep remote accepts the deletion: clear local for snapshotted
          // stores, including post-login orphans with no prior sync base.
          if (localValue != null) {
            await commitLocalStore(store.key, localValue, null);
          }
          if (knownId) {
            delete versions[knownId];
            delete bases[knownId];
            delete tombstones[knownId];
            delete nonces[knownId];
            delete recordIds[store.recordType];
          }
          continue;
        }
        const restored = assertSyncedPayload(store.recordType, remoteRow.payload);
        await commitLocalStore(store.key, localValue, restored);
        versions[remoteRow.record_id] = remoteRow.record_version;
        bases[remoteRow.record_id] = restored;
        nonces[remoteRow.record_id] = remoteRow.nonce;
        recordIds[store.recordType] = remoteRow.record_id;
        delete tombstones[remoteRow.record_id];
        continue;
      }
      if (localValue == null) {
        if (remoteRow) {
          await deleteRemoteRecord(session, remoteRow.record_id, remoteRow.record_version);
          delete versions[remoteRow.record_id];
          delete bases[remoteRow.record_id];
          delete tombstones[remoteRow.record_id];
          delete nonces[remoteRow.record_id];
        }
        continue;
      }
      const recordId =
        (remoteRow && remoteRow.record_id) ||
        recordIds[store.recordType] ||
        (await recordIdForStore(accountId, store.recordType));
      const uploaded = await uploadRecordWithConflictMerge({
        recordId: recordId,
        dekSlot: store.slot,
        recordType: store.recordType,
        schemaVersion: 1,
        payload: localValue,
        expectedRecordVersion: remoteRow ? remoteRow.record_version : 0,
        persistBase: false
      });
      const uploadedPayload = uploaded.payload !== undefined ? uploaded.payload : localValue;
      await assertStillUnlocked(startedGen);
      const currentAfterUpload = await readLocalStore(store.key);
      if (currentAfterUpload == null || !payloadsEqual(currentAfterUpload, localValue)) {
        throw SyncClientError('conflict');
      }
      await commitLocalStore(
        store.key,
        localValue,
        assertSyncedPayload(store.recordType, uploadedPayload)
      );
      versions[recordId] = uploaded.recordVersion;
      bases[recordId] = uploadedPayload;
      nonces[recordId] = recordNonce(uploaded.record) || nonces[recordId];
      recordIds[store.recordType] = recordId;
      delete tombstones[recordId];
    }
    const latest = await loadMeta();
    if (!latest || latest.account_id !== accountId) throw SyncClientError('not_configured');
    const liveTombstones = await loadTombstones();
    const liveBases = await loadBases();
    const liveIds = Object.keys(liveTombstones);
    for (let t = 0; t < liveIds.length; t++) {
      const id = liveIds[t];
      if (tombstones[id] != null) continue;
      const started = tombstonesAtStart[id];
      if (started != null && sameTombstone(started, liveTombstones[id])) continue;
      tombstones[id] = liveTombstones[id];
    }
    // A concurrent forgetRecordType may have dropped a base while this resolve
    // held a stale in-memory map. Do not write that base back.
    const baseIds = Object.keys(bases);
    for (let b = 0; b < baseIds.length; b++) {
      const id = baseIds[b];
      if (tombstones[id] != null && liveBases[id] === undefined) {
        delete bases[id];
      }
    }
    await saveAccountMap(LOCAL_VERSIONS_KEY, versions, accountId);
    await saveBases(bases);
    await saveAccountMap(LOCAL_TOMBSTONES_KEY, tombstones, accountId);
    await saveAccountMap(LOCAL_NONCES_KEY, nonces, accountId);
    latest.record_ids = recordIds;
    // Keep reconcile_pending set until a full Sync now succeeds. Resolve only
    // handles the current snapshot; other stores may still lack bases, and a
    // concurrent local clear during resolve must stay conflict-checked.
    // Do not stamp last_successful_sync_at here.
    await saveMeta(latest);
    await clearConflictSnapshot();
    return { ok: true, choice: choice };
  }

  async function hasUnsyncedLocalChanges(meta) {
    if (!meta || !meta.account_id) return false;
    const recordIds =
      meta.record_ids && typeof meta.record_ids === 'object' ? meta.record_ids : {};
    const versions = await loadVersions();
    const bases = await loadBases();
    const tombstones = await loadTombstones();
    const stores = await syncStores();
    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      const localValue = await readLocalStore(store.key);
      const knownId = recordIds[store.recordType];
      if (knownId && tombstones[knownId] != null) return true;
      if (localValue == null) {
        if (knownId && (versions[knownId] != null || bases[knownId] != null)) return true;
        continue;
      }
      if (!knownId || bases[knownId] === undefined) return true;
      if (!payloadsEqual(localValue, bases[knownId])) return true;
    }
    return false;
  }

  async function status() {
    if (!isEnabled()) {
      return {
        enabled: false,
        configured: false,
        loggedIn: false,
        lastSuccessfulSyncAt: null,
        hasUnsyncedLocalChanges: false
      };
    }
    const meta = await loadMeta();
    let unlocked = false;
    try {
      const snap = await vault.status();
      unlocked = !!(snap && snap.unlocked);
    } catch (e) {
      unlocked = false;
    }
    if (!unlocked) {
      await clearSessionBearer();
    } else if (meta && meta.account_id && !syncBusy) {
      try {
        await runExclusive(async function () {
          if (syncBusy) return;
          await recoverCommittedRotation();
          await applyForgetPending();
        });
      } catch (e) {
        // Status still reports the vault state if cleanup cannot finish.
      }
    }
    const bearer = unlocked ? await loadBearer() : null;
    const accountMatch =
      !bearer ||
      !meta ||
      !meta.account_id ||
      !bearer.account_id ||
      bearer.account_id === meta.account_id;
    if (bearer && !accountMatch) await clearBearer();
    const loggedIn = !!(bearer && bearer.token && accountMatch);
    let unsynced = false;
    if (loggedIn && unlocked && meta && meta.account_id) {
      try {
        unsynced = await hasUnsyncedLocalChanges(meta);
      } catch (e) {
        // Do not report a clean "no local changes" state when the check fails.
        unsynced = null;
      }
    }
    let conflictStoreTypes = [];
    let conflictStoreLabels = [];
    let conflictVersions = null;
    if (loggedIn && unlocked && meta && meta.account_id) {
      try {
        const snapshot = await loadConflictSnapshot();
        if (
          snapshot &&
          snapshot.account_id === meta.account_id &&
          snapshot.versions &&
          typeof snapshot.versions === 'object'
        ) {
          conflictStoreTypes = Object.keys(snapshot.versions);
          conflictStoreLabels = conflictStoreTypes.map(storeLabelForType);
          conflictVersions = copyConflictVersions(snapshot.versions);
        }
      } catch (e) {
        conflictStoreTypes = [];
        conflictStoreLabels = [];
        conflictVersions = null;
      }
    }
    return {
      enabled: true,
      configured: !!(meta && meta.auth_subject && meta.account_id),
      loggedIn: loggedIn,
      accountId: meta && meta.account_id ? meta.account_id : null,
      authSubject: meta && meta.auth_subject ? meta.auth_subject : null,
      lastSuccessfulSyncAt:
        meta && meta.last_successful_sync_at ? meta.last_successful_sync_at : null,
      hasUnsyncedLocalChanges: unsynced,
      reconcilePending: !!(meta && meta.reconcile_pending),
      conflictStoreTypes: conflictStoreTypes,
      conflictStoreLabels: conflictStoreLabels,
      conflictVersions: conflictVersions
    };
  }

  function isExtensionInternalSender(sender) {
    return vault.isExtensionInternalSender(sender);
  }

  async function handleRuntimeMessage(message, sender) {
    if (!message || message.type !== 'CSI_SYNC_CLIENT') return null;
    if (!isExtensionInternalSender(sender)) {
      return { ok: false, error: 'unauthorized' };
    }
    if (!isEnabled()) return { ok: false, error: 'disabled' };

    const op = message.op;
    const payload = message.payload || {};
    try {
      if (op === 'status') return { ok: true, status: await status() };
      if (op === 'enableAndRegister') {
        return { ok: true, result: await enableAndRegister(payload) };
      }
      if (op === 'login') return { ok: true, result: await login(payload) };
      if (op === 'logout') return { ok: true, result: await logout() };
      if (op === 'rotateAuthProof') {
        return { ok: true, result: await rotateAuthProof(payload) };
      }
      if (op === 'syncLocalWraps') {
        return { ok: true, result: await syncLocalWraps() };
      }
      if (op === 'syncNow') {
        return { ok: true, result: await syncNow() };
      }
      if (op === 'resolveSyncConflict') {
        return { ok: true, result: await resolveSyncConflict(payload) };
      }
      if (op === 'forgetRecordType') {
        return { ok: true, result: await forgetRecordType(payload.recordType) };
      }
      if (op === 'uploadRecord') {
        const safe = Object.assign({}, payload);
        delete safe.dek;
        delete safe.deks;
        return { ok: true, result: await uploadRecordWithConflictMerge(safe) };
      }
      if (op === 'exportPlaintextBundle') {
        return { ok: true, bundle: await exportPlaintextBundle(payload) };
      }
      if (op === 'deleteSyncedData') {
        return { ok: true, result: await deleteSyncedData(payload) };
      }
      return { ok: false, error: 'unknown_op' };
    } catch (e) {
      const code =
        e && e.message && typeof e.message === 'string' ? e.message : 'error';
      const safe = {
        disabled: 1,
        unauthorized: 1,
        not_logged_in: 1,
        not_configured: 1,
        recovery_required: 1,
        auth_subject_required: 1,
        already_registered: 1,
        register_failed: 1,
        login_failed: 1,
        rotate_failed: 1,
        upload_failed: 1,
        download_failed: 1,
        delete_failed: 1,
        conflict: 1,
        wrap_conflict: 1,
        conflict_retries_exhausted: 1,
        rate_limited: 1,
        missing_dek: 1,
        passphrase_required: 1,
        deleted_conflict: 1,
        locked: 1,
        account_mismatch: 1,
        unknown_op: 1,
        session_unavailable: 1,
        fetch_unavailable: 1,
        rotation_pending: 1
      };
      return { ok: false, error: safe[code] ? code : 'error' };
    }
  }

  /**
   * Optional popup sync section. When vault/sync disabled, no DOM changes and
   * no network. Copy never claims backups/PITR are erased on delete.
   */
  function mountPopupUi(doc) {
    if (!isEnabled()) return false;
    if (!doc || !doc.body) return false;
    if (doc.getElementById('csi-sync-client-section')) return true;

    const section = doc.createElement('section');
    section.id = 'csi-sync-client-section';
    section.setAttribute('data-csi-sync-client', '1');

    const h2 = doc.createElement('h2');
    h2.textContent = 'Sync (opt-in)';
    section.appendChild(h2);

    const hint = doc.createElement('p');
    hint.className = 'hint';
    hint.textContent =
      'Optional encrypted sync stays off until you enable it here. One sync runs when you enable sync or sign in; later changes upload when you choose Sync now. Sync is not continuous automatic backup. Delete removes live server ciphertext for this account; it does not claim backups or point-in-time recovery history are erased.';
    section.appendChild(hint);

    let shownConflictVersions = null;

    const statusEl = doc.createElement('p');
    statusEl.id = 'csi-sync-client-status';
    statusEl.className = 'hint';
    statusEl.textContent = 'Sync: checking...';
    section.appendChild(statusEl);

    const subjectLabel = doc.createElement('label');
    subjectLabel.textContent = 'Auth subject';
    const subjectInput = doc.createElement('input');
    subjectInput.type = 'text';
    subjectInput.id = 'csi-sync-auth-subject';
    subjectInput.setAttribute('autocomplete', 'off');
    subjectLabel.appendChild(subjectInput);
    section.appendChild(subjectLabel);

    const recoveryLabel = doc.createElement('label');
    recoveryLabel.textContent = 'Recovery key';
    const recoveryInput = doc.createElement('input');
    recoveryInput.type = 'password';
    recoveryInput.id = 'csi-sync-recovery-key';
    recoveryInput.setAttribute('autocomplete', 'off');
    recoveryInput.setAttribute('data-csi-sensitive', '1');
    recoveryLabel.appendChild(recoveryInput);
    section.appendChild(recoveryLabel);

    const registerBtn = doc.createElement('button');
    registerBtn.type = 'button';
    registerBtn.id = 'csi-sync-register';
    registerBtn.textContent = 'Enable sync';
    section.appendChild(registerBtn);

    const loginBtn = doc.createElement('button');
    loginBtn.type = 'button';
    loginBtn.id = 'csi-sync-login';
    loginBtn.textContent = 'Sync login';
    section.appendChild(loginBtn);

    const syncBtn = doc.createElement('button');
    syncBtn.type = 'button';
    syncBtn.id = 'csi-sync-now';
    syncBtn.textContent = 'Sync now';
    section.appendChild(syncBtn);

    const logoutBtn = doc.createElement('button');
    logoutBtn.type = 'button';
    logoutBtn.id = 'csi-sync-logout';
    logoutBtn.textContent = 'Sync logout';
    section.appendChild(logoutBtn);

    const exportBtn = doc.createElement('button');
    exportBtn.type = 'button';
    exportBtn.id = 'csi-sync-export';
    exportBtn.textContent = 'Export local sync copy';
    section.appendChild(exportBtn);

    const rotateBtn = doc.createElement('button');
    rotateBtn.type = 'button';
    rotateBtn.id = 'csi-sync-rotate';
    rotateBtn.textContent = 'Rotate recovery key';
    section.appendChild(rotateBtn);

    const newRecoveryLabel = doc.createElement('label');
    newRecoveryLabel.textContent = 'New recovery key (for rotate)';
    const newRecoveryInput = doc.createElement('input');
    newRecoveryInput.type = 'password';
    newRecoveryInput.id = 'csi-sync-new-recovery-key';
    newRecoveryInput.setAttribute('autocomplete', 'off');
    newRecoveryInput.setAttribute('data-csi-sensitive', '1');
    newRecoveryLabel.appendChild(newRecoveryInput);
    section.appendChild(newRecoveryLabel);

    const generateRecoveryBtn = doc.createElement('button');
    generateRecoveryBtn.type = 'button';
    generateRecoveryBtn.id = 'csi-sync-generate-recovery';
    generateRecoveryBtn.textContent = 'Generate new recovery key';
    section.appendChild(generateRecoveryBtn);

    const generatedRecoveryOut = doc.createElement('p');
    generatedRecoveryOut.id = 'csi-sync-generated-recovery';
    generatedRecoveryOut.className = 'hint';
    generatedRecoveryOut.hidden = true;
    section.appendChild(generatedRecoveryOut);

    const conflictHint = doc.createElement('p');
    conflictHint.id = 'csi-sync-conflict-hint';
    conflictHint.className = 'hint';
    conflictHint.textContent =
      'If Sync now reports a conflict, choose Keep local or Keep remote for the listed store. After each choice, choose Sync now again until every store is settled.';
    section.appendChild(conflictHint);

    const keepLocalBtn = doc.createElement('button');
    keepLocalBtn.type = 'button';
    keepLocalBtn.id = 'csi-sync-keep-local';
    keepLocalBtn.textContent = 'Keep local';
    keepLocalBtn.hidden = true;
    section.appendChild(keepLocalBtn);

    const keepRemoteBtn = doc.createElement('button');
    keepRemoteBtn.type = 'button';
    keepRemoteBtn.id = 'csi-sync-keep-remote';
    keepRemoteBtn.textContent = 'Keep remote';
    keepRemoteBtn.hidden = true;
    section.appendChild(keepRemoteBtn);

    const deleteBtn = doc.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.id = 'csi-sync-delete';
    deleteBtn.textContent = 'Delete synced data';
    section.appendChild(deleteBtn);

    const vaultSection = doc.getElementById('csi-sync-vault-section');
    if (vaultSection && vaultSection.parentNode) {
      vaultSection.parentNode.insertBefore(section, vaultSection.nextSibling);
    } else {
      doc.body.appendChild(section);
    }

    function refresh(after) {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
        statusEl.textContent = 'Sync: unavailable';
        if (after) after();
        return;
      }
      chrome.runtime.sendMessage(
        { type: 'CSI_SYNC_CLIENT', op: 'status' },
        function (resp) {
          void (chrome.runtime && chrome.runtime.lastError);
          if (!resp || !resp.ok || !resp.status) {
            statusEl.textContent = 'Sync: unavailable';
            if (after) after();
            return;
          }
          const s = resp.status;
          if (s.authSubject && !subjectInput.value) subjectInput.value = s.authSubject;
          if (!s.configured) {
            shownConflictVersions = null;
            statusEl.textContent = 'Sync: not configured';
          } else if (!s.loggedIn) {
            shownConflictVersions = null;
            statusEl.textContent = 'Sync: logged out';
          } else {
            let line = 'Sync: logged in';
            if (s.lastSuccessfulSyncAt) {
              try {
                line +=
                  '. Last successful sync: ' +
                  new Date(s.lastSuccessfulSyncAt).toLocaleString();
              } catch (e) {
                line += '. Last successful sync: recorded';
              }
            } else {
              line += '. No successful sync yet';
            }
            if (s.hasUnsyncedLocalChanges === true) {
              line += '. Local changes not yet synced; choose Sync now to upload.';
            } else if (s.hasUnsyncedLocalChanges === false) {
              line += '. No local changes waiting to sync.';
            } else {
              line += '. Could not check whether local changes are waiting to sync.';
            }
            if (
              Array.isArray(s.conflictStoreLabels) &&
              s.conflictStoreLabels.length
            ) {
              line +=
                '. Conflict waiting for choice on: ' +
                s.conflictStoreLabels.join(', ') +
                '.';
              showConflictActions(true);
              shownConflictVersions = s.conflictVersions || null;
            } else {
              shownConflictVersions = null;
            }
            statusEl.textContent = line;
          }
          if (after) after();
        }
      );
    }

    function showConflictActions(show) {
      keepLocalBtn.hidden = !show;
      keepRemoteBtn.hidden = !show;
    }

    function clearSensitive() {
      if (vault.clearSensitiveInputs) vault.clearSensitiveInputs(section);
      else recoveryInput.value = '';
      generatedRecoveryOut.textContent = '';
      generatedRecoveryOut.hidden = true;
    }

    function showFailure(resp, fallback) {
      const err =
        resp && resp.error ? String(resp.error) : fallback || 'request failed';
      statusEl.textContent = 'Sync: ' + err;
    }

    function vaultPassphrase() {
      const pass = doc.getElementById('csi-vault-passphrase');
      return pass && pass.value ? pass.value : '';
    }

    function sendOp(op, payload, onOk) {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage(
        { type: 'CSI_SYNC_CLIENT', op: op, payload: payload || {} },
        function (resp) {
          void (chrome.runtime && chrome.runtime.lastError);
          clearSensitive();
          if (!resp || resp.ok !== true) {
            if (resp && resp.error === 'conflict') {
              showFailure(resp, 'conflict');
              showConflictActions(true);
              refresh(function () {
                if (String(statusEl.textContent || '').indexOf('Conflict waiting') === -1) {
                  showFailure(resp, 'conflict');
                }
                showConflictActions(true);
              });
              return;
            }
            showFailure(resp, op + ' failed');
            showConflictActions(false);
            return;
          }
          showConflictActions(false);
          refresh(function () {
            if (onOk) onOk(resp);
          });
        }
      );
    }

    registerBtn.addEventListener('click', function () {
      const recoveryKey = recoveryInput.value;
      const passphrase = vaultPassphrase();
      clearSensitive();
      sendOp('enableAndRegister', {
        recoveryKey: recoveryKey,
        passphrase: passphrase,
        authSubject: subjectInput.value || undefined
      }, function (resp) {
        if (resp.result && resp.result.authSubject) {
          subjectInput.value = resp.result.authSubject;
        }
        sendOp('syncNow', {}, function () {
          statusEl.textContent =
            'Sync: enabled and synced once. Later changes upload when you choose Sync now.';
        });
      });
    });

    loginBtn.addEventListener('click', function () {
      const recoveryKey = recoveryInput.value;
      const passphrase = vaultPassphrase();
      const authSubject = subjectInput.value;
      clearSensitive();
      sendOp('login', {
        authSubject: authSubject || undefined,
        recoveryKey: recoveryKey,
        passphrase: passphrase
      }, function () {
        sendOp('syncNow', {}, function () {
          statusEl.textContent =
            'Sync: signed in and synced once. Later changes upload when you choose Sync now.';
        });
      });
    });

    syncBtn.addEventListener('click', function () {
      sendOp('syncNow', {}, function () {
        statusEl.textContent =
          'Sync: complete. Later changes upload when you choose Sync now.';
      });
    });

    keepLocalBtn.addEventListener('click', function () {
      sendOp('resolveSyncConflict', { choice: 'local', conflictVersions: shownConflictVersions }, function () {
        statusEl.textContent =
          'Sync: kept local data for this store. Choose Sync now to continue.';
      });
    });

    keepRemoteBtn.addEventListener('click', function () {
      sendOp('resolveSyncConflict', { choice: 'remote', conflictVersions: shownConflictVersions }, function () {
        statusEl.textContent =
          'Sync: kept remote data for this store. Choose Sync now to continue.';
      });
    });

    generateRecoveryBtn.addEventListener('click', function () {
      const run = sc.generateRecoveryKey();
      Promise.resolve(run).then(function (generated) {
        if (!generated || !generated.display) {
          statusEl.textContent = 'Sync: could not generate a recovery key';
          return;
        }
        newRecoveryInput.value = generated.display;
        generatedRecoveryOut.hidden = false;
        generatedRecoveryOut.textContent =
          'Save this recovery key now. It is shown once: ' + generated.display;
        statusEl.textContent = 'Sync: new recovery key generated';
      }).catch(function () {
        statusEl.textContent = 'Sync: could not generate a recovery key';
      });
    });

    logoutBtn.addEventListener('click', function () {
      sendOp('logout');
    });

    exportBtn.addEventListener('click', function () {
      sendOp('exportPlaintextBundle', {}, function (resp) {
        if (!resp || !resp.bundle) {
          showFailure(resp, 'export failed');
          return;
        }
        const count = resp.bundle && Array.isArray(resp.bundle.records) ? resp.bundle.records.length : 0;
        statusEl.textContent = 'Sync: export ready (' + count + ' records)';
        try {
          const blob = new Blob([JSON.stringify(resp.bundle, null, 2)], {
            type: 'application/json'
          });
          const url = URL.createObjectURL(blob);
          const a = doc.createElement('a');
          a.href = url;
          a.download = 'cannabissage-sync-export.json';
          a.click();
          setTimeout(function () {
            URL.revokeObjectURL(url);
          }, 1000);
        } catch (e) {
          statusEl.textContent = 'Sync: export ready (download unavailable)';
        }
      });
    });

    rotateBtn.addEventListener('click', function () {
      const recoveryKey = recoveryInput.value;
      const newRecoveryKey = newRecoveryInput.value;
      const passphrase = vaultPassphrase();
      clearSensitive();
      newRecoveryInput.value = '';
      sendOp('rotateAuthProof', {
        currentRecoveryKey: recoveryKey,
        newRecoveryKey: newRecoveryKey,
        passphrase: passphrase
      }, function (resp) {
        if (resp && resp.result && resp.result.authSubject) {
          subjectInput.value = resp.result.authSubject;
        }
        statusEl.textContent = 'Sync: recovery key rotated';
      });
    });

    deleteBtn.addEventListener('click', function () {
      const recoveryKey = recoveryInput.value;
      const confirmed =
        typeof global.confirm === 'function'
          ? global.confirm(
              'Delete live synced ciphertext for this account on the server and clear the local sync copy? Working taste profile, compare, and saved items on this device are not deleted. Server backups are not claimed erased.'
            )
          : true;
      if (!confirmed) return;
      const passphrase = vaultPassphrase();
      clearSensitive();
      sendOp('deleteSyncedData', { recoveryKey: recoveryKey, passphrase: passphrase });
    });

    const chromeApi = getChrome();
    if (
      chromeApi &&
      chromeApi.storage &&
      chromeApi.storage.onChanged &&
      typeof chromeApi.storage.onChanged.addListener === 'function'
    ) {
      chromeApi.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || !changes) return;
        if (
          changes.csi_taste_profile ||
          changes.csi_taste_map ||
          changes.csi_listing_filters ||
          changes.csi_compare ||
          changes.csi_saved_watch ||
          changes.csi_sync_client_meta ||
          changes.csi_sync_client_bases ||
          changes.csi_sync_client_versions ||
          changes.csi_sync_client_tombstones ||
          changes.csi_sync_conflict
        ) {
          refresh();
        }
      });
    }

    refresh();
    return true;
  }

  CSI.syncClient = {
    META_KEY: META_KEY,
    BEARER_SESSION_KEY: BEARER_SESSION_KEY,
    LOCAL_VERSIONS_KEY: LOCAL_VERSIONS_KEY,
    DEFAULT_API_BASE: DEFAULT_API_BASE,
    DEFAULT_PAGE_LIMIT: DEFAULT_PAGE_LIMIT,
    MAX_CONFLICT_RETRIES: MAX_CONFLICT_RETRIES,
    isEnabled: isEnabled,
    status: status,
    enableAndRegister: enableAndRegister,
    login: login,
    logout: logout,
    clearSessionBearer: clearSessionBearer,
    rotateAuthProof: rotateAuthProof,
    uploadKeyWraps: uploadKeyWraps,
    uploadDekWraps: uploadDekWraps,
    syncLocalWraps: syncLocalWraps,
    syncNow: syncNow,
    resolveSyncConflict: resolveSyncConflict,
    forgetRecordType: forgetRecordType,
    uploadRecordWithConflictMerge: uploadRecordWithConflictMerge,
    downloadKeyWraps: downloadKeyWraps,
    downloadDekWraps: downloadDekWraps,
    downloadRecords: downloadRecords,
    downloadAndDecryptRecords: downloadAndDecryptRecords,
    exportPlaintextBundle: exportPlaintextBundle,
    deleteSyncedData: deleteSyncedData,
    handleRuntimeMessage: handleRuntimeMessage,
    mountPopupUi: mountPopupUi
  };

  // Test hooks are attached only when the harness opts in before load.
  if (global.__CSI_SYNC_TEST_HOOKS__) {
    CSI.syncClient._testOnly = {
      setEnabled: function (v) {
        enabledOverride = v === null ? null : !!v;
      },
      setApiBase: function (v) {
        apiBaseOverride = v || null;
      },
      setFetch: function (fn) {
        fetchOverride = typeof fn === 'function' ? fn : null;
      },
      resetState: function () {
        enabledOverride = null;
        apiBaseOverride = null;
        fetchOverride = null;
      },
      loadBearer: loadBearer,
      loadMeta: loadMeta,
      loadBases: loadBases,
      saveBases: saveBases,
      loadPendingBases: loadPendingBases,
      savePendingBases: savePendingBases,
      clearPendingBases: clearPendingBases,
      restoreBasesAfterRotation: restoreBasesAfterRotation,
      loadDeletePending: loadDeletePending,
      saveDeletePending: saveDeletePending,
      mergePayloads: mergePayloads,
      clearBearer: clearBearer,
      clearMeta: clearMeta,
      purgeLocalSyncCopy: purgeLocalSyncCopy,
      recoverCommittedRotation: recoverCommittedRotation,
      deriveProofB64: deriveProofB64,
      bytesToBase64Url: bytesToBase64Url
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
