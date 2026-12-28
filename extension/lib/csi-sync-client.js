/**
 * Extension sync client: opt-in register/login, encrypt/upload, download/decrypt,
 * conflict merge, client-side export, delete-synced-data.
 * Gated behind CSI.syncVault.ENABLED / SYNC_VAULT_ENABLED (default false).
 * Makes zero network calls when disabled.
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
  const DEFAULT_PAGE_LIMIT = 50;
  const MAX_CONFLICT_RETRIES = 3;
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

  function apiBase() {
    if (apiBaseOverride) return apiBaseOverride.replace(/\/+$/, '');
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
    await storageRemove(local, [META_KEY, LOCAL_VERSIONS_KEY]);
  }

  async function loadVersions() {
    const local = storageArea('local');
    if (!local) return {};
    const got = await storageGet(local, [LOCAL_VERSIONS_KEY]);
    const v = got[LOCAL_VERSIONS_KEY];
    return v && typeof v === 'object' ? v : {};
  }

  async function saveVersions(map) {
    const local = storageArea('local');
    if (!local) throw SyncClientError();
    await storageSet(local, { [LOCAL_VERSIONS_KEY]: map });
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

  async function loadBearer() {
    const sess = storageArea('session');
    if (!sess) return null;
    const got = await storageGet(sess, [BEARER_SESSION_KEY]);
    const row = got[BEARER_SESSION_KEY];
    if (!row || typeof row !== 'object' || typeof row.token !== 'string') return null;
    return row;
  }

  async function clearBearer() {
    const sess = storageArea('session');
    if (!sess) return;
    await storageRemove(sess, [BEARER_SESSION_KEY]);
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
    const res = await fetchFn(apiBase() + path, {
      method: method,
      headers: headers,
      body: opts.body != null ? JSON.stringify(opts.body) : undefined
    });
    let body = null;
    const text = await res.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch (e) {
        body = null;
      }
    }
    return { status: res.status, body: body, ok: res.ok };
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
      await clearBearer();
      throw SyncClientError('locked');
    }
  }

  async function requireBearer() {
    // Locked vault (manual, idle, or failed restore) must not keep a live bearer.
    await requireVaultUnlocked();
    const session = await loadBearer();
    if (!session || !session.token) throw SyncClientError('not_logged_in');
    return session;
  }

  /**
   * Opt-in enable: register auth subject + proof, store metadata, login.
   * recoveryKey is required to derive auth_proof (never sent raw).
   */
  async function enableAndRegister(opts) {
    assertEnabled();
    await requireVaultUnlocked();
    opts = opts || {};
    const recoveryKey = opts.recoveryKey;
    if (!recoveryKey) throw SyncClientError('recovery_required');
    const authSubject =
      typeof opts.authSubject === 'string' && opts.authSubject.length === 32
        ? opts.authSubject
        : randomAuthSubject();
    const authProof = await deriveProofB64(recoveryKey);

    const reg = await apiRequest('POST', '/api/sync/auth/register', {
      body: { auth_subject: authSubject, auth_proof: authProof }
    });
    if (reg.status === 409) throw SyncClientError('already_registered');
    if (!reg.ok || !reg.body || !reg.body.account_id) {
      throw SyncClientError(reg.status === 429 ? 'rate_limited' : 'register_failed');
    }

    const accountId = reg.body.account_id;
    await saveMeta({
      account_id: accountId,
      auth_subject: authSubject,
      enabled_at: Date.now()
    });

    const login = await apiRequest('POST', '/api/sync/auth/login', {
      body: { auth_subject: authSubject, auth_proof: authProof }
    });
    if (!login.ok || !login.body || !login.body.token) {
      throw SyncClientError('login_failed');
    }
    await saveBearer({
      token: login.body.token,
      account_id: login.body.account_id || accountId,
      session_id: login.body.session_id || null,
      expires_at: login.body.expires_at || null
    });
    return {
      accountId: accountId,
      authSubject: authSubject,
      sessionId: login.body.session_id || null
    };
  }

  async function login(opts) {
    assertEnabled();
    await requireVaultUnlocked();
    opts = opts || {};
    const meta = (await loadMeta()) || {};
    const authSubject = opts.authSubject || meta.auth_subject;
    if (!authSubject) throw SyncClientError('auth_subject_required');
    if (!opts.recoveryKey) throw SyncClientError('recovery_required');
    const authProof = await deriveProofB64(opts.recoveryKey);

    const loginRes = await apiRequest('POST', '/api/sync/auth/login', {
      body: { auth_subject: authSubject, auth_proof: authProof }
    });
    if (!loginRes.ok || !loginRes.body || !loginRes.body.token) {
      throw SyncClientError(loginRes.status === 401 ? 'unauthorized' : 'login_failed');
    }
    const accountId = loginRes.body.account_id;
    await saveMeta({
      account_id: accountId,
      auth_subject: authSubject,
      enabled_at: meta.enabled_at || Date.now()
    });
    await saveBearer({
      token: loginRes.body.token,
      account_id: accountId,
      session_id: loginRes.body.session_id || null,
      expires_at: loginRes.body.expires_at || null
    });
    return {
      accountId: accountId,
      authSubject: authSubject,
      sessionId: loginRes.body.session_id || null
    };
  }

  async function logout() {
    assertEnabled();
    const session = await loadBearer();
    if (session && session.token) {
      try {
        await apiRequest('POST', '/api/sync/auth/logout', {
          bearer: session.token,
          body: {}
        });
      } catch (e) {
        // Best-effort server revoke; always clear local bearer.
      }
    }
    await clearBearer();
    return { ok: true };
  }

  /** Drop the RAM/session bearer on Lock / Logout / Delete. Never touches local. */
  async function clearSessionBearer() {
    await clearBearer();
    return { ok: true };
  }

  /**
   * Compromise rotation: new recovery key => new auth_proof; revoke other sessions.
   */
  async function rotateAuthProof(opts) {
    assertEnabled();
    opts = opts || {};
    const session = await requireBearer();
    const meta = await loadMeta();
    if (!meta || !meta.auth_subject) throw SyncClientError('not_configured');
    if (!opts.currentRecoveryKey || !opts.newRecoveryKey) {
      throw SyncClientError('recovery_required');
    }
    const currentProof = await deriveProofB64(opts.currentRecoveryKey);
    const newProof = await deriveProofB64(opts.newRecoveryKey);
    const res = await apiRequest('POST', '/api/sync/auth/rotate', {
      bearer: session.token,
      body: {
        auth_subject: meta.auth_subject,
        auth_proof: currentProof,
        new_auth_proof: newProof
      }
    });
    if (!res.ok) throw SyncClientError(res.status === 401 ? 'unauthorized' : 'rotate_failed');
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
    const dek = opts.dek;
    const slotToRecordType = opts.slotToRecordType || {};
    if (!dek || !opts.accountId || !opts.recordId) throw SyncClientError();

    let expected = opts.expectedRecordVersion != null ? opts.expectedRecordVersion : 0;
    let payload = opts.payload;
    let recordType = opts.recordType;
    let schemaVersion = opts.schemaVersion != null ? opts.schemaVersion : 1;
    let keyVersion = opts.keyVersion != null ? opts.keyVersion : 1;
    let dekSlot = opts.dekSlot;
    let attempt = 0;

    while (attempt < MAX_CONFLICT_RETRIES) {
      attempt += 1;
      const recordVersion = expected === 0 ? 1 : expected + 1;
      const encrypted = await sc.encryptRecord({
        dek: dek,
        accountId: opts.accountId,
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
        const versions = await loadVersions();
        versions[opts.recordId] = recordVersion;
        await saveVersions(versions);
        return { ok: true, record: res.body && res.body.record, recordVersion: recordVersion };
      }
      if (res.status !== 409) {
        throw SyncClientError('upload_failed');
      }
      const remote = await findRemoteRecord(session, opts.recordId);
      if (!remote) {
        expected = 0;
        continue;
      }
      const decrypted = await sc.decryptRecord(normalizeRecordRow(remote), dek, {
        slotToRecordType: slotToRecordType
      });
      // Clear strategy: remote wins on conflict; keep remote envelope fields.
      payload = decrypted.payload;
      recordType = decrypted.record_type;
      schemaVersion = decrypted.schema_version;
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
    for (;;) {
      const q =
        '/api/sync/records?limit=' +
        DEFAULT_PAGE_LIMIT +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const res = await apiRequest('GET', q, { bearer: session.token });
      if (!res.ok || !res.body || !Array.isArray(res.body.records)) {
        throw SyncClientError('download_failed');
      }
      for (let i = 0; i < res.body.records.length; i++) {
        if (res.body.records[i].record_id === recordId) return res.body.records[i];
      }
      if (!res.body.next_cursor) return null;
      cursor = res.body.next_cursor;
    }
  }

  async function listAllPages(path, collectionKey) {
    const session = await requireBearer();
    const out = [];
    let cursor = null;
    for (;;) {
      const q =
        path +
        '?limit=' +
        DEFAULT_PAGE_LIMIT +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const res = await apiRequest('GET', q, { bearer: session.token });
      if (!res.ok || !res.body || !Array.isArray(res.body[collectionKey])) {
        throw SyncClientError('download_failed');
      }
      for (let i = 0; i < res.body[collectionKey].length; i++) {
        out.push(res.body[collectionKey][i]);
      }
      if (!res.body.next_cursor) break;
      cursor = res.body.next_cursor;
    }
    return out;
  }

  async function downloadKeyWraps() {
    return listAllPages('/api/sync/key-wraps', 'wraps');
  }

  async function downloadDekWraps() {
    return listAllPages('/api/sync/dek-wraps', 'wraps');
  }

  async function downloadRecords() {
    return listAllPages('/api/sync/records', 'records');
  }

  async function downloadAndDecryptRecords(opts) {
    assertEnabled();
    opts = opts || {};
    const deks = opts.deks || {};
    const slotToRecordType = opts.slotToRecordType || {};
    const rows = await downloadRecords();
    const versions = await loadVersions();
    const decrypted = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const dek = deks[row.dek_slot];
      if (!dek) throw SyncClientError('missing_dek');
      const envelope = await sc.decryptRecord(normalizeRecordRow(row), dek, {
        slotToRecordType: slotToRecordType
      });
      versions[row.record_id] = row.record_version;
      decrypted.push({
        record_id: row.record_id,
        dek_slot: row.dek_slot,
        key_version: row.key_version,
        record_version: row.record_version,
        record_type: envelope.record_type,
        schema_version: envelope.schema_version,
        payload: envelope.payload
      });
    }
    await saveVersions(versions);
    return decrypted;
  }

  /**
   * Client-side plaintext export while unlocked. Never touches the server.
   */
  async function exportPlaintextBundle(opts) {
    assertEnabled();
    await requireVaultUnlocked();
    opts = opts || {};
    const records = Array.isArray(opts.records) ? opts.records : [];
    return {
      format: 'cannabissage-sync-export',
      format_version: 1,
      exported_at: new Date().toISOString(),
      account_id: opts.accountId || null,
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
   * Delete synced data: bearer + auth_proof confirmation.
   * UI copy must NOT claim server backups/PITR are erased.
   */
  async function deleteSyncedData(opts) {
    assertEnabled();
    opts = opts || {};
    if (!opts.recoveryKey) throw SyncClientError('recovery_required');
    const session = await requireBearer();
    const meta = await loadMeta();
    if (!meta || !meta.auth_subject) throw SyncClientError('not_configured');
    const authProof = await deriveProofB64(opts.recoveryKey);
    const res = await apiRequest('DELETE', '/api/sync/account', {
      bearer: session.token,
      body: {
        auth_subject: meta.auth_subject,
        auth_proof: authProof
      }
    });
    if (!res.ok) {
      throw SyncClientError(res.status === 401 ? 'unauthorized' : 'delete_failed');
    }
    await clearBearer();
    await clearMeta();
    return {
      ok: true,
      note: 'Live synced ciphertext for this account was deleted. Server backups and point-in-time recovery history are not claimed erased.'
    };
  }

  async function status() {
    if (!isEnabled()) {
      return {
        enabled: false,
        configured: false,
        loggedIn: false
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
      await clearBearer();
    }
    const bearer = unlocked ? await loadBearer() : null;
    return {
      enabled: true,
      configured: !!(meta && meta.auth_subject && meta.account_id),
      loggedIn: !!(bearer && bearer.token),
      accountId: meta && meta.account_id ? meta.account_id : null,
      authSubject: meta && meta.auth_subject ? meta.auth_subject : null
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
      if (op === 'uploadKeyWraps') {
        return { ok: true, result: await uploadKeyWraps(payload.wraps) };
      }
      if (op === 'uploadDekWraps') {
        return { ok: true, result: await uploadDekWraps(payload.wraps) };
      }
      if (op === 'uploadRecord') {
        return { ok: true, result: await uploadRecordWithConflictMerge(payload) };
      }
      if (op === 'downloadKeyWraps') {
        return { ok: true, wraps: await downloadKeyWraps() };
      }
      if (op === 'downloadDekWraps') {
        return { ok: true, wraps: await downloadDekWraps() };
      }
      if (op === 'downloadAndDecryptRecords') {
        return {
          ok: true,
          records: await downloadAndDecryptRecords(payload)
        };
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
        conflict_retries_exhausted: 1,
        rate_limited: 1,
        missing_dek: 1,
        unknown_op: 1,
        session_unavailable: 1,
        fetch_unavailable: 1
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
      'Encrypted sync is experimental and off unless explicitly enabled in this build. Delete removes live server ciphertext for this account; it does not claim backups or point-in-time recovery history are erased.';
    section.appendChild(hint);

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

    const loginBtn = doc.createElement('button');
    loginBtn.type = 'button';
    loginBtn.id = 'csi-sync-login';
    loginBtn.textContent = 'Sync login';
    section.appendChild(loginBtn);

    const logoutBtn = doc.createElement('button');
    logoutBtn.type = 'button';
    logoutBtn.id = 'csi-sync-logout';
    logoutBtn.textContent = 'Sync logout';
    section.appendChild(logoutBtn);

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

    function refresh() {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
        statusEl.textContent = 'Sync: unavailable';
        return;
      }
      chrome.runtime.sendMessage(
        { type: 'CSI_SYNC_CLIENT', op: 'status' },
        function (resp) {
          void (chrome.runtime && chrome.runtime.lastError);
          if (!resp || !resp.ok || !resp.status) {
            statusEl.textContent = 'Sync: unavailable';
            return;
          }
          const s = resp.status;
          if (!s.configured) statusEl.textContent = 'Sync: not configured';
          else if (s.loggedIn) statusEl.textContent = 'Sync: logged in';
          else statusEl.textContent = 'Sync: logged out';
        }
      );
    }

    function clearSensitive() {
      if (vault.clearSensitiveInputs) vault.clearSensitiveInputs(section);
      else recoveryInput.value = '';
    }

    loginBtn.addEventListener('click', function () {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage(
        {
          type: 'CSI_SYNC_CLIENT',
          op: 'login',
          payload: {
            authSubject: subjectInput.value,
            recoveryKey: recoveryInput.value
          }
        },
        function () {
          void (chrome.runtime && chrome.runtime.lastError);
          clearSensitive();
          refresh();
        }
      );
    });

    logoutBtn.addEventListener('click', function () {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage(
        { type: 'CSI_SYNC_CLIENT', op: 'logout' },
        function () {
          void (chrome.runtime && chrome.runtime.lastError);
          clearSensitive();
          refresh();
        }
      );
    });

    deleteBtn.addEventListener('click', function () {
      const chrome = getChrome();
      if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
      chrome.runtime.sendMessage(
        {
          type: 'CSI_SYNC_CLIENT',
          op: 'deleteSyncedData',
          payload: { recoveryKey: recoveryInput.value }
        },
        function () {
          void (chrome.runtime && chrome.runtime.lastError);
          clearSensitive();
          refresh();
        }
      );
    });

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
    uploadRecordWithConflictMerge: uploadRecordWithConflictMerge,
    downloadKeyWraps: downloadKeyWraps,
    downloadDekWraps: downloadDekWraps,
    downloadRecords: downloadRecords,
    downloadAndDecryptRecords: downloadAndDecryptRecords,
    exportPlaintextBundle: exportPlaintextBundle,
    deleteSyncedData: deleteSyncedData,
    handleRuntimeMessage: handleRuntimeMessage,
    mountPopupUi: mountPopupUi,
    _testOnly: {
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
      clearBearer: clearBearer,
      clearMeta: clearMeta,
      deriveProofB64: deriveProofB64,
      bytesToBase64Url: bytesToBase64Url
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
