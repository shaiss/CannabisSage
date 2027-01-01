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
  if (!CSI.syncClientState) {
    throw new Error('CSI syncClientState missing');
  }
  if (!CSI.syncClientMerge) {
    throw new Error('CSI syncClientMerge missing');
  }

  const sc = CSI.syncCrypto;
  const vault = CSI.syncVault;
  const stateStore = CSI.syncClientState;
  const merge = CSI.syncClientMerge;

  const DEFAULT_API_BASE = 'https://cannabissage.app';
  const META_KEY = stateStore.LEGACY_META_KEY;
  const STATE_KEY = stateStore.STATE_KEY;
  const BEARER_SESSION_KEY = stateStore.BEARER_SESSION_KEY;
  const LOCAL_VERSIONS_KEY = stateStore.LEGACY_VERSIONS_KEY;
  const LOCAL_BASES_KEY = stateStore.LEGACY_BASES_KEY;
  const LOCAL_TOMBSTONES_KEY = stateStore.LEGACY_TOMBSTONES_KEY;
  const LOCAL_NONCES_KEY = stateStore.LEGACY_NONCES_KEY;
  const ROTATION_CLEANUP_KEY = 'csi_sync_client_rotation_cleanup';
  const ROTATION_ROLLBACK_KEY = stateStore.ROTATION_ROLLBACK_KEY;
  const LOGOUT_TIMEOUT_MS = 4000;
  const DEFAULT_PAGE_LIMIT = 50;
  const RECORD_PAGE_LIMIT = 32;
  const MAX_CONFLICT_RETRIES = 3;
  // List paging continues until the server omits next_cursor. A repeated cursor
  // is treated as a failed download so a buggy page cannot loop forever.
  function assertCursorAdvanced(previous, next) {
    if (next && previous && next === previous) throw SyncClientError('download_failed');
  }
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
    return stateStore.storageArea(name);
  }

  function storageGet(area, keys) {
    return stateStore.storageGet(area, keys);
  }

  function storageSet(area, obj) {
    return stateStore.storageSet(area, obj);
  }

  function storageRemove(area, keys) {
    return stateStore.storageRemove(area, keys);
  }

  async function loadMeta() {
    return stateStore.loadMeta();
  }

  async function saveMeta(meta) {
    await stateStore.saveMeta(meta);
  }

  async function clearMeta() {
    await stateStore.clearSyncState({ keepDeletePending: true, keepDeleteAttempt: true });
  }

  async function currentAccountId() {
    const meta = await loadMeta();
    return meta && meta.account_id ? meta.account_id : null;
  }

  async function loadVersions() {
    return stateStore.loadVersions();
  }

  async function saveVersions(map) {
    await stateStore.saveVersions(map);
  }

  async function loadBases() {
    return stateStore.loadBases();
  }

  async function saveBases(map) {
    await stateStore.saveBases(map);
  }

  async function loadTombstones(accountId) {
    return stateStore.loadLocalTombstones(accountId);
  }

  async function saveTombstones(map) {
    await stateStore.saveLocalTombstones(map);
  }

  async function loadNonces() {
    return stateStore.loadNonces();
  }

  async function saveNonces(map) {
    await stateStore.saveNonces(map);
  }

  async function saveAccountMap(key, map, accountId) {
    if (key === LOCAL_VERSIONS_KEY) return stateStore.saveVersions(map, accountId);
    if (key === LOCAL_BASES_KEY) return stateStore.saveBases(map, accountId);
    if (key === LOCAL_TOMBSTONES_KEY) return stateStore.saveLocalTombstones(map, accountId);
    if (key === LOCAL_NONCES_KEY) return stateStore.saveNonces(map, accountId);
    throw SyncClientError();
  }
  function tombstoneVersion(entry) {
    return merge.tombstoneVersion(entry);
  }

  function tombstoneNonce(entry) {
    return merge.tombstoneNonce(entry);
  }

  function recordNonce(row) {
    return merge.recordNonce(row, bytesToBase64Url);
  }

  function remoteMatchesTombstone(entry, remoteRow) {
    return merge.remoteMatchesTombstone(entry, remoteRow, bytesToBase64Url);
  }

  function remoteRecreatedAfterDelete(entry, remoteRow) {
    return merge.remoteRecreatedAfterDelete(entry, remoteRow, bytesToBase64Url);
  }

  function tombstoneRemoteDeleted(entry) {
    return merge.tombstoneRemoteDeleted(entry);
  }

  function markTombstoneRemoteDeleted(tombstones, recordId) {
    const entry = tombstones[recordId];
    if (entry == null) return false;
    if (typeof entry === 'object') {
      if (entry.remoteDeleted === true) return false;
      entry.remoteDeleted = true;
      return true;
    }
    tombstones[recordId] = { version: entry, nonce: null, remoteDeleted: true };
    return true;
  }

  function snapshotTombstone(entry) {
    if (entry && typeof entry === 'object') {
      return {
        version: entry.version,
        nonce: entry.nonce || null,
        remoteDeleted: entry.remoteDeleted === true
      };
    }
    return entry;
  }

  async function persistRemoteDeletedEvidence(accountId, recordId, expectedVersion, tombstones, tombstonesAtStart) {
    if (tombstones && tombstones[recordId] != null) {
      markTombstoneRemoteDeleted(tombstones, recordId);
    }
    // Keep the start snapshot aligned so clearing this tombstone later is not
    // treated as a concurrent forget just because remoteDeleted changed.
    if (tombstonesAtStart && tombstones && tombstones[recordId] != null) {
      tombstonesAtStart[recordId] = snapshotTombstone(tombstones[recordId]);
    } else if (tombstonesAtStart && tombstonesAtStart[recordId] != null) {
      const started = snapshotTombstone(tombstonesAtStart[recordId]);
      if (started && typeof started === 'object') started.remoteDeleted = true;
      tombstonesAtStart[recordId] = started;
    }
    await stateStore.markLocalTombstoneRemoteDeleted(recordId, expectedVersion, accountId);
  }

  const DELETE_CONFIRM_TIMEOUT_MS = 8000;

  async function serverTombstoneConfirmsDelete(session, recordId, expectedVersion) {
    // Page tombstones only, and stop as soon as this record is confirmed.
    // Each GET has a deadline so a stalled confirmation cannot hide the DELETE error.
    let tombstoneCursor = null;
    let firstPage = true;
    while (true) {
      const params = ['limit=' + RECORD_PAGE_LIMIT];
      if (!firstPage && tombstoneCursor) {
        params.push('tombstone_cursor=' + encodeURIComponent(tombstoneCursor));
      }
      const res = await apiRequest('GET', '/api/sync/records?' + params.join('&'), {
        bearer: session.token,
        timeoutMs: DELETE_CONFIRM_TIMEOUT_MS
      });
      if (!res.ok || !res.body) throw SyncClientError('download_failed');
      const page = Array.isArray(res.body.tombstones) ? res.body.tombstones : [];
      for (let i = 0; i < page.length; i++) {
        const row = page[i];
        if (row && row.record_id === recordId && row.record_version === expectedVersion) return true;
      }
      if (!res.body.tombstone_next_cursor) return false;
      assertCursorAdvanced(tombstoneCursor, res.body.tombstone_next_cursor);
      tombstoneCursor = res.body.tombstone_next_cursor;
      firstPage = false;
    }
  }

  function sameTombstone(left, right) {
    return merge.sameTombstone(left, right);
  }

  function assertSyncedPayload(recordType, payload) {
    return merge.assertSyncedPayload(recordType, payload);
  }

  function payloadCanonical(value) {
    return merge.payloadCanonical(value);
  }

  function payloadsEqual(a, b) {
    return merge.payloadsEqual(a, b);
  }

  function mergePayloads(base, localPayload, remotePayload) {
    return merge.mergePayloads(base, localPayload, remotePayload);
  }

  async function saveBearer(session) {
    await stateStore.saveBearer(session);
  }

  function bearerExpired(row) {
    if (!row || row.expires_at == null || row.expires_at === '') return true;
    const t = Date.parse(row.expires_at);
    if (!Number.isFinite(t)) return true;
    return Date.now() >= t;
  }

  async function loadBearer() {
    const row = await stateStore.loadBearer();
    if (!row || typeof row !== 'object' || typeof row.token !== 'string') return null;
    if (bearerExpired(row)) {
      await clearBearer();
      return null;
    }
    return row;
  }

  async function clearBearer() {
    await stateStore.clearBearer();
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
    let attempt = 0;
    while (attempt < 3) {
      attempt += 1;
      const controller =
        opts.timeoutMs && typeof AbortController === 'function' ? new AbortController() : null;
      let timer = null;
      if (controller) {
        timer = setTimeout(function () {
          controller.abort();
        }, opts.timeoutMs);
      }
      let res;
      let text = '';
      try {
        res = await fetchFn(apiBase() + path, {
          method: method,
          headers: headers,
          body: opts.body != null ? JSON.stringify(opts.body) : undefined,
          signal: controller ? controller.signal : undefined
        });
        text = await res.text();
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
      if (res.status === 401 && opts.bearer) {
        const current = await loadBearer();
        if (current && current.token === opts.bearer) await clearBearer();
      }
      if (res.status !== 429 || attempt >= 3) {
        return { status: res.status, body: body, ok: res.ok };
      }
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
    await vault.adoptRemoteGeneration({
      accountId: accountId,
      umkWraps: remoteKeys,
      dekWraps: remoteDeks,
      passphrase: opts.passphrase,
      recoveryKey: opts.vaultRecoveryKey || opts.recoveryKey
    });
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
    await settleInterruptedDeletePending();
    await requireVaultUnlocked();
    const startedGen = await vaultLockGeneration();
    opts = opts || {};
    const recoveryKey = opts.recoveryKey;
    if (!recoveryKey) throw SyncClientError('recovery_required');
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
      record_ids: existing.record_ids || null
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
      await saveMeta({
        account_id: accountId,
        auth_subject: authSubject,
        enabled_at: existing.enabled_at || Date.now(),
        record_ids: existing.record_ids || null
      });
      await rebindVaultToAccount(accountId, opts);
      await assertStillUnlocked(startedGen);
      await saveBearer({
        token: login.body.token,
        account_id: accountId,
        session_id: login.body.session_id || null,
        expires_at: login.body.expires_at || null
      });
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
    assertEnabled();
    opts = opts || {};
    await settleInterruptedDeletePending();
    let vaultSnap = null;
    try {
      vaultSnap = await vault.status();
    } catch (e) {
      vaultSnap = null;
    }
    const bootstrapping = !vaultSnap || vaultSnap.configured !== true;
    if (!bootstrapping) await requireVaultUnlocked();
    const startedGen = await vaultLockGeneration();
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
      await saveMeta({
        account_id: accountId,
        auth_subject: authSubject,
        enabled_at: meta.enabled_at || Date.now(),
        record_ids: meta.record_ids || null
      });
      await saveBearer(pendingBearer);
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

  async function logout() {
    assertEnabled();
    return clearSessionBearer();
  }

  /** Drop the RAM/session bearer on Lock / Logout / Delete. Never touches local. */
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

  async function loadRotationRollback() {
    return stateStore.loadRotationRollback();
  }

  async function saveRotationRollback(snapshot) {
    await stateStore.saveRotationRollback(snapshot);
  }

  async function clearRotationRollback() {
    await stateStore.clearRotationRollback();
  }

  async function patchRotationRollback(patch) {
    return stateStore.patchRotationRollback(patch);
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
      await clearRotationRollback();
      return;
    }
    // New DEK wraps make the server reject writes at the previous key version.
    // Remove this rotation's wraps before restoring the old-key records.
    // Persist a wraps_deleted phase so a crash between those steps leaves a
    // resumable rollback marker; retry finishes restore idempotently.
    if (snapshot.phase !== 'wraps_deleted' && snapshot.phase !== 'records_restored') {
      await deleteUploadedRotationWraps(session, snapshot);
      snapshot.phase = 'wraps_deleted';
      await saveRotationRollback(snapshot);
    }
    if (snapshot.phase !== 'records_restored') {
      await restorePreRotationRecords(session, snapshot);
      snapshot.phase = 'records_restored';
      await saveRotationRollback(snapshot);
    }
    await vault.rollbackRecoveryRotation({
      rotationId: snapshot.rotationId
    });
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
    await stateStore.saveRotationCleanup(snapshot);
  }

  async function loadRotationCleanup() {
    return stateStore.loadRotationCleanup();
  }

  async function clearRotationCleanup() {
    await stateStore.clearRotationCleanup();
  }

  async function resumeRotationCleanup(session) {
    if (vault.hasPendingRotation && (await vault.hasPendingRotation())) return;
    const cleanup = await loadRotationCleanup();
    if (!cleanup) return;
    const meta = await loadMeta();
    if (cleanup.account_id && (!meta || meta.account_id !== cleanup.account_id)) return;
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
    await vault.commitRecoveryRotation({
      passphrase: passphrase,
      rotationId: snapshot && snapshot.rotationId
    });
    await resumeRotationCleanup(session);
    await clearRotationRollback();
  }

  /**
   * Compromise rotation: new recovery key => new auth_proof; revoke other sessions.
   */
  let rotationBusy = false;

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
        await finishCommittedRotation(session, opts.passphrase, pendingSnap);
        await saveMeta(Object.assign({}, meta, { auth_subject: nextSubject }));
        return { ok: true, authSubject: nextSubject };
      }
      if (pendingState === 'unchanged') {
        await rollbackFailedRotation(session, pendingSnap);
      } else {
        throw SyncClientError('rotate_failed');
      }
    }

    // Open the journal before the vault stages a pending rotation, so an
    // IndexedDB failure cannot leave keys pending with nothing uploaded.
    await loadRotationRollback();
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
    await finishCommittedRotation(session, opts.passphrase, snapshot);
    const rotatedMeta = (await loadMeta()) || meta;
    await saveMeta(Object.assign({}, rotatedMeta, { auth_subject: nextSubject }));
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
        throw SyncClientError('conflict');
      }
      if (remote.key_version === localUmkVersion && !localWrapIds[remote.wrap_id]) {
        throw SyncClientError('conflict');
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
    const body = {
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
    };
    if (row.restore_deleted === true) body.restore_deleted = true;
    return apiRequest('PUT', '/api/sync/records', {
      bearer: session.token,
      body: body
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
    // When persistBase is false, the caller applies the local store then writes
    // versions/bases/nonces together. Do not advance durable sync metadata here
    // or an interrupted restore can leave versions ahead of bases/tombstones.
    async function persistUploadMetadata(recordId, nextVersion, nextNonce, nextBase) {
      if (opts.persistBase === false) return;
      const saved = await loadVersions();
      saved[recordId] = nextVersion;
      await saveVersions(saved);
      if (nextNonce != null) {
        const nonces = await loadNonces();
        nonces[recordId] = nextNonce;
        await saveNonces(nonces);
      }
      if (nextBase !== undefined) {
        const bases = await loadBases();
        bases[recordId] = nextBase;
        await saveBases(bases);
      }
    }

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
      if (opts.restoreDeleted === true) encrypted.restore_deleted = true;
      const res = await putRecordOnce(session, encrypted);
      if (res.ok) {
        const returned = res.body && res.body.record;
        // Idempotent restore can return an already-committed peer row at the
        // same version. Adopt that ciphertext instead of keeping our payload.
        if (
          opts.restoreDeleted === true &&
          returned &&
          returned.record_version === recordVersion
        ) {
          const wantNonce =
            typeof encrypted.nonce === 'string'
              ? encrypted.nonce
              : bytesToBase64Url(encrypted.nonce);
          const gotNonce =
            typeof returned.nonce === 'string'
              ? returned.nonce
              : bytesToBase64Url(returned.nonce);
          if (wantNonce !== gotNonce) {
            const decrypted = await sc.decryptRecord(normalizeRecordRow(returned), dek, {
              slotToRecordType: slotToRecordType
            });
            const remotePayload = assertSyncedPayload(
              opts.recordType || decrypted.record_type,
              decrypted.payload
            );
            await persistUploadMetadata(
              opts.recordId,
              returned.record_version,
              gotNonce,
              remotePayload
            );
            return {
              ok: true,
              record: returned,
              recordVersion: returned.record_version,
              merged: true,
              payload: remotePayload
            };
          }
        }
        await persistUploadMetadata(
          opts.recordId,
          recordVersion,
          recordNonce(encrypted),
          payload
        );
        return {
          ok: true,
          record: returned,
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
        if (opts.restoreDeleted === true) throw SyncClientError('deleted_conflict');
        if (expected !== 0) throw SyncClientError('deleted_conflict');
        continue;
      }
      if (opts.restoreDeleted === true) {
        if (remote.record_version === recordVersion) {
          const wantNonce =
            typeof encrypted.nonce === 'string'
              ? encrypted.nonce
              : bytesToBase64Url(encrypted.nonce);
          const gotNonce =
            typeof remote.nonce === 'string' ? remote.nonce : bytesToBase64Url(remote.nonce);
          if (wantNonce === gotNonce) {
            await persistUploadMetadata(opts.recordId, recordVersion, gotNonce, payload);
            return {
              ok: true,
              record: remote,
              recordVersion: recordVersion,
              merged: false,
              payload: payload
            };
          }
          // Another device restored a different payload at the same version.
          // Adopt the remote ciphertext; never keep the local payload as base.
          const decrypted = await sc.decryptRecord(normalizeRecordRow(remote), dek, {
            slotToRecordType: slotToRecordType
          });
          const remotePayload = assertSyncedPayload(
            opts.recordType || decrypted.record_type,
            decrypted.payload
          );
          await persistUploadMetadata(
            opts.recordId,
            remote.record_version,
            gotNonce,
            remotePayload
          );
          return {
            ok: true,
            record: remote,
            recordVersion: remote.record_version,
            merged: true,
            payload: remotePayload
          };
        }
        throw SyncClientError('conflict');
      }
      const decrypted = await sc.decryptRecord(normalizeRecordRow(remote), dek, {
        slotToRecordType: slotToRecordType
      });
      const remotePayload = decrypted.payload;
      // Restore rewrite uploads run before the accepted restore payload is
      // written as the durable merge base. Callers pass that payload here so a
      // 409 still three-way merges instead of treating a missing base as conflict.
      let mergeBase = opts.mergeBase;
      if (!Object.prototype.hasOwnProperty.call(opts, 'mergeBase')) {
        const bases = await loadBases();
        mergeBase = bases[opts.recordId];
      }
      const decision = mergePayloads(mergeBase, localPayload, remotePayload);
      payload = assertSyncedPayload(opts.recordType || decrypted.record_type, decision.payload);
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
    for (;;) {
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
    const limit = pageLimit || DEFAULT_PAGE_LIMIT;
    for (;;) {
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
      assertCursorAdvanced(cursor, res.body.next_cursor);
      cursor = res.body.next_cursor;
    }
    return out;
  }

  /**
   * Page live records and server tombstones independently.
   * Continuing only one list must not restart the other.
   */
  async function listRecordsAndTombstones(sessionOverride) {
    const session = sessionOverride || (await requireBearer());
    const records = [];
    const tombstones = [];
    let recordCursor = null;
    let tombstoneCursor = null;
    let needRecords = true;
    let needTombstones = true;
    while (needRecords || needTombstones) {
      const params = ['limit=' + RECORD_PAGE_LIMIT];
      if (needRecords && recordCursor) {
        params.push('cursor=' + encodeURIComponent(recordCursor));
      }
      if (needTombstones && tombstoneCursor) {
        params.push('tombstone_cursor=' + encodeURIComponent(tombstoneCursor));
      }
      const res = await apiRequest('GET', '/api/sync/records?' + params.join('&'), {
        bearer: session.token
      });
      if (!res.ok || !res.body) throw SyncClientError('download_failed');
      if (needRecords) {
        if (!Array.isArray(res.body.records)) throw SyncClientError('download_failed');
        for (let i = 0; i < res.body.records.length; i++) records.push(res.body.records[i]);
        if (res.body.next_cursor) {
          assertCursorAdvanced(recordCursor, res.body.next_cursor);
          recordCursor = res.body.next_cursor;
        } else needRecords = false;
      }
      if (needTombstones) {
        const page = Array.isArray(res.body.tombstones) ? res.body.tombstones : [];
        for (let i = 0; i < page.length; i++) tombstones.push(page[i]);
        if (res.body.tombstone_next_cursor) {
          assertCursorAdvanced(tombstoneCursor, res.body.tombstone_next_cursor);
          tombstoneCursor = res.body.tombstone_next_cursor;
        } else needTombstones = false;
      }
    }
    return { records: records, tombstones: tombstones };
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
    const page = await listRecordsAndTombstones();
    return page.records;
  }

  async function downloadRecordsAndServerTombstones() {
    return listRecordsAndTombstones();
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
    const rows = Array.isArray(opts.prefetchedRows)
      ? opts.prefetchedRows
      : (await downloadRecordsAndServerTombstones()).records;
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

  async function accountStillCurrent(accountId) {
    const latest = await loadMeta();
    return !!(latest && accountId && latest.account_id === accountId);
  }

  async function forgetRecordType(recordType) {
    const meta = await loadMeta();
    if (!meta || !meta.record_ids || !meta.record_ids[recordType]) return { ok: true };
    const accountId = meta.account_id || null;
    const recordId = meta.record_ids[recordType];
    const bases = await stateStore.loadBases(accountId);
    if (Object.prototype.hasOwnProperty.call(bases, recordId)) {
      delete bases[recordId];
      if (!(await accountStillCurrent(accountId))) throw SyncClientError('not_configured');
      await stateStore.saveBases(bases, accountId);
    }
    const versions = await stateStore.loadVersions(accountId);
    const nonces = await stateStore.loadNonces(accountId);
    const tombstones = await loadTombstones(accountId);
    let observedVersion = versions[recordId] != null ? versions[recordId] : null;
    if (observedVersion == null) {
      // A completed delete clears the local version but keeps the tombstone
      // version on recreate intent. A second local delete must not replace it
      // with 0, or a later recreate can never match the server tombstone.
      const pending = await stateStore.loadForgetPending();
      const pendingAccount = pending && pending.account_id ? pending.account_id : null;
      if (
        pending &&
        accountId &&
        pendingAccount === accountId &&
        pending.versions &&
        typeof pending.versions[recordId] === 'number' &&
        pending.versions[recordId] > 0
      ) {
        observedVersion = pending.versions[recordId];
      }
    }
    const nextTombstone = {
      version: observedVersion != null ? observedVersion : 0,
      nonce: nonces[recordId] || null
    };
    // A completed remote delete may already have cleared the local tombstone.
    // Keep that confirmation when the same deleted version is forgotten again.
    // An unfinished restore of that version may already be live, so do not
    // treat a later local delete as confirmation that only a peer recreated it.
    const confirmed = await stateStore.loadConfirmedDeletes(accountId);
    const restoreAttempts = await stateStore.loadRestoreAttempts(accountId);
    const restorePending =
      observedVersion != null && restoreAttempts && restoreAttempts[recordId] === observedVersion;
    if (
      !restorePending &&
      observedVersion != null &&
      observedVersion >= 1 &&
      confirmed &&
      confirmed[recordId] === observedVersion
    ) {
      nextTombstone.remoteDeleted = true;
    }
    tombstones[recordId] = nextTombstone;
    if (!(await accountStillCurrent(accountId))) throw SyncClientError('not_configured');
    await stateStore.saveLocalTombstones(tombstones, accountId);
    // Survive the sync that clears the local tombstone so a later recreate can
    // call restore_deleted without treating any missing base as intent.
    if (!(await accountStillCurrent(accountId))) throw SyncClientError('not_configured');
    await stateStore.addForgetPendingRecord(
      accountId,
      recordId,
      observedVersion != null ? observedVersion : 0
    );
    return { ok: true };
  }

  function forgetPendingHas(forgetPending, recordId, accountId) {
    if (
      !forgetPending ||
      !Array.isArray(forgetPending.record_ids) ||
      forgetPending.record_ids.indexOf(recordId) === -1
    ) {
      return false;
    }
    if (
      accountId &&
      forgetPending.account_id &&
      forgetPending.account_id !== accountId
    ) {
      return false;
    }
    return true;
  }

  function forgetPendingMatchesTombstone(forgetPending, recordId, accountId, serverTomb) {
    if (!forgetPendingHas(forgetPending, recordId, accountId) || !serverTomb) return false;
    const versions = forgetPending && forgetPending.versions;
    if (!versions || typeof versions[recordId] !== 'number') return false;
    return versions[recordId] === serverTomb.version;
  }

  async function clearForgetPendingRecord(recordId) {
    await stateStore.removeForgetPendingRecord(recordId);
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
    assertEnabled();
    const startedGen = await vaultLockGeneration();
    await syncLocalWraps();
    await assertStillUnlocked(startedGen);
    await resumeRotationCleanup(await requireBearer());
    const meta = (await loadMeta()) || {};
    const accountId = meta.account_id;
    const recordIds = meta.record_ids && typeof meta.record_ids === 'object' ? meta.record_ids : {};
    const listed = await downloadRecordsAndServerTombstones();
    const serverTombstones = merge.serverTombstoneMap(listed.tombstones);
    const restoreAttempts = await stateStore.loadRestoreAttempts(accountId);
    const restoreAttemptIds = Object.keys(restoreAttempts || {});
    for (let r = 0; r < restoreAttemptIds.length; r++) {
      const id = restoreAttemptIds[r];
      const serverTomb = serverTombstones[id];
      if (serverTomb && serverTomb.version === restoreAttempts[id]) {
        await stateStore.clearRestoreAttempt(id, accountId, restoreAttempts[id]);
      }
    }
    const metaAfterList = await loadMeta();
    if (!metaAfterList || !accountId || metaAfterList.account_id !== accountId) {
      throw SyncClientError('not_configured');
    }
    const tombstonesForEvidence = await loadTombstones(accountId);
    const evidenceIds = Object.keys(tombstonesForEvidence);
    for (let e = 0; e < evidenceIds.length; e++) {
      const id = evidenceIds[e];
      const serverTomb = serverTombstones[id];
      const localTomb = tombstonesForEvidence[id];
      const localVersion =
        localTomb && typeof localTomb === 'object'
          ? localTomb.version
          : typeof localTomb === 'number'
            ? localTomb
            : null;
      if (
        serverTomb &&
        localVersion != null &&
        localVersion >= 1 &&
        serverTomb.version === localVersion
      ) {
        // Merge into the latest map. Replacing the whole map would drop a
        // tombstone written by forgetRecordType after this read.
        await stateStore.markLocalTombstoneRemoteDeleted(id, localVersion, accountId);
      }
    }
    const remote = await downloadAndDecryptRecords({
      persistVersions: false,
      prefetchedRows: listed.records
    });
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
    let forgetPending = await stateStore.loadForgetPending();
    if (
      forgetPending &&
      forgetPending.account_id &&
      accountId &&
      forgetPending.account_id !== accountId
    ) {
      // Only clear the stale marker we observed; a concurrent forget for the
      // live account must not be wiped by an unconditional clear.
      await stateStore.clearForgetPendingIfAccount(forgetPending.account_id);
      forgetPending = await stateStore.loadForgetPending();
      if (
        forgetPending &&
        forgetPending.account_id &&
        forgetPending.account_id !== accountId
      ) {
        forgetPending = null;
      }
    }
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
      await stateStore.persistAccountProgress({
        accountId: accountId,
        versions: versions,
        bases: bases,
        localTombstones: tombstones,
        nonces: nonces,
        metaPatch: { record_ids: recordIds }
      });
      // Drop recreate intent once a record is live again (base present, no local tomb).
      if (forgetPending && Array.isArray(forgetPending.record_ids)) {
        const pendingIds = forgetPending.record_ids.slice();
        for (let f = 0; f < pendingIds.length; f++) {
          const id = pendingIds[f];
          if (bases[id] != null && tombstones[id] == null) {
            await clearForgetPendingRecord(id);
          }
        }
        forgetPending = await stateStore.loadForgetPending();
      }
    }
    async function adoptRestoreUpload(store, recordId, localValue, uploaded) {
      // Apply the winning payload locally before advancing merge metadata so a
      // crash cannot pair the peer base with the losing local value. A crash
      // between upload and this adopt leaves a conflict on the next sync.
      // If the store changed during the restore PUT, merge the in-flight edit
      // onto the accepted restore (same as the ordinary upload path) so sync
      // does not stick on conflict with no merge base.
      let uploadedPayload =
        uploaded.payload !== undefined ? uploaded.payload : localValue;
      let uploadedVersion = uploaded.recordVersion;
      let uploadedNonce = recordNonce(uploaded.record) || nonces[recordId];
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
          recordId: recordId,
          dekSlot: store.slot,
          recordType: store.recordType,
          schemaVersion: 1,
          payload: mergedAgain,
          localPayload: mergedAgain,
          expectedRecordVersion: uploadedVersion,
          persistBase: false,
          mergeBase: uploadedPayload
        });
        uploadedPayload = rewritten.payload !== undefined ? rewritten.payload : mergedAgain;
        uploadedVersion = rewritten.recordVersion;
        uploadedNonce = recordNonce(rewritten.record) || uploadedNonce;
        expectedLocal = currentAfterUpload;
      }
      await commitLocalStore(store.key, expectedLocal, uploadedPayload);
      versions[recordId] = uploadedVersion;
      bases[recordId] = uploadedPayload;
      delete tombstones[recordId];
      nonces[recordId] = uploadedNonce;
      await clearForgetPendingRecord(recordId);
      forgetPending = await stateStore.loadForgetPending();
      await persistStoreProgress();
      return uploadedPayload;
    }
    const stores = await syncStores();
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
          delete nonces[knownId];
          await persistStoreProgress();
        }
        continue;
      }
      if (!remoteRow && localValue != null) {
        const recordId =
          recordIds[store.recordType] ||
          knownId ||
          (accountId ? await recordIdForStore(accountId, store.recordType) : randomRecordId());
        recordIds[store.recordType] = recordId;
        const serverTomb = serverTombstones[recordId];
        if (previouslySynced) {
          const base = bases[recordId];
          // Stale local copy matching the deleted server version: honor the
          // remote deletion. Do not resurrect another device's delete.
          if (base !== undefined && payloadsEqual(localValue, base)) {
            await commitLocalStore(store.key, localValue, null);
            delete versions[recordId];
            delete bases[recordId];
            delete tombstones[recordId];
            delete nonces[recordId];
            // Keep recreate intent so a later local profile can restore_deleted
            // against the server tombstone without an extra forgetRecordType.
            await stateStore.addForgetPendingRecord(
              accountId,
              recordId,
              serverTomb ? serverTomb.version : null
            );
            forgetPending = await stateStore.loadForgetPending();
            await persistStoreProgress();
            continue;
          }
          // Intentional recreate: forgetPending, or a local tombstone that still
          // matches the current server tombstone version (not a newer peer delete).
          const localTomb = tombstones[recordId];
          const recreateIntent =
            forgetPendingMatchesTombstone(forgetPending, recordId, accountId, serverTomb) ||
            (localTomb != null &&
              serverTomb != null &&
              localTomb.version === serverTomb.version);
          if (recreateIntent && serverTomb) {
            await stateStore.saveRestoreAttempt(recordId, serverTomb.version, accountId);
            let uploaded;
            try {
              uploaded = await uploadRecordWithConflictMerge({
                recordId: recordId,
                dekSlot: store.slot,
                recordType: store.recordType,
                schemaVersion: 1,
                payload: localValue,
                expectedRecordVersion: serverTomb.version,
                restoreDeleted: true,
                persistBase: false
              });
            } catch (restoreErr) {
              // Leave the attempt marker if the response may have been lost.
              // A definite conflict means the restore did not create this row.
              if (restoreErr && restoreErr.message === 'conflict') {
                await stateStore.clearRestoreAttempt(recordId, accountId, serverTomb.version);
              }
              throw restoreErr;
            }
            await assertStillUnlocked(startedGen);
            // Drop recreate intent as soon as the server accepts restore_deleted
            // so a crash before local adopt cannot resurrect a later peer delete.
            await clearForgetPendingRecord(recordId);
            delete tombstones[recordId];
            forgetPending = await stateStore.loadForgetPending();
            await stateStore.clearConfirmedDelete(recordId, accountId, serverTomb.version);
            await stateStore.clearRestoreAttempt(recordId, accountId, serverTomb.version);
            await adoptRestoreUpload(store, recordId, localValue, uploaded);
            continue;
          }
          throw SyncClientError('conflict');
        }
        // Require explicit recreate intent even when this device has no local
        // sync progress, so an interrupted restore cannot undo a newer delete.
        const localTomb = tombstones[recordId];
        if (
          serverTomb &&
          (forgetPendingMatchesTombstone(forgetPending, recordId, accountId, serverTomb) ||
            (localTomb != null && localTomb.version === serverTomb.version))
        ) {
          await stateStore.saveRestoreAttempt(recordId, serverTomb.version, accountId);
          let uploaded;
          try {
            uploaded = await uploadRecordWithConflictMerge({
              recordId: recordId,
              dekSlot: store.slot,
              recordType: store.recordType,
              schemaVersion: 1,
              payload: localValue,
              expectedRecordVersion: serverTomb.version,
              restoreDeleted: true,
              persistBase: false
            });
          } catch (restoreErr) {
            if (restoreErr && restoreErr.message === 'conflict') {
              await stateStore.clearRestoreAttempt(recordId, accountId, serverTomb.version);
            }
            throw restoreErr;
          }
          await assertStillUnlocked(startedGen);
          await clearForgetPendingRecord(recordId);
          delete tombstones[recordId];
          forgetPending = await stateStore.loadForgetPending();
          await stateStore.clearRestoreAttempt(recordId, accountId, serverTomb.version);
          await adoptRestoreUpload(store, recordId, localValue, uploaded);
          continue;
        }
        // A live tombstone can only be recreated by restore_deleted with the
        // observed tombstone version. Do not fall through to a fresh create.
        if (serverTomb) throw SyncClientError('conflict');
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
        if (
          tombstoned &&
          tombstoneRemoteDeleted(tombstones[remoteRow.record_id]) &&
          !serverTombstones[remoteRow.record_id] &&
          remoteRecreatedAfterDelete(tombstones[remoteRow.record_id], remoteRow)
        ) {
          const restored = assertSyncedPayload(store.recordType, remoteRow.payload);
          await commitLocalStore(store.key, null, restored);
          versions[remoteRow.record_id] = remoteRow.record_version;
          bases[remoteRow.record_id] = restored;
          nonces[remoteRow.record_id] = remoteRow.nonce;
          delete tombstones[remoteRow.record_id];
          await stateStore.clearConfirmedDelete(
            remoteRow.record_id,
            accountId,
            tombstoneVersion(tombstonesAtStart[remoteRow.record_id])
          );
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
          // Bind recreate intent to the version this delete will tombstone
          // before the request, so a crash after the delete still matches.
          if (forgetPendingHas(forgetPending, remoteRow.record_id, accountId)) {
            await stateStore.addForgetPendingRecord(
              accountId,
              remoteRow.record_id,
              remoteRow.record_version
            );
            forgetPending = await stateStore.loadForgetPending();
          }
          try {
            await deleteRemoteRecord(session, remoteRow.record_id, remoteRow.record_version);
          } catch (deleteErr) {
            // A lost DELETE response can still have landed. Confirm from the
            // server tombstone before rethrowing so a later peer restore can
            // be adopted even if this sync never saw the DELETE response.
            if (tombstones[remoteRow.record_id] != null) {
              try {
                const landed = await serverTombstoneConfirmsDelete(
                  session,
                  remoteRow.record_id,
                  remoteRow.record_version
                );
                if (landed) {
                  await persistRemoteDeletedEvidence(
                    accountId,
                    remoteRow.record_id,
                    tombstoneVersion(tombstones[remoteRow.record_id]),
                    tombstones,
                    tombstonesAtStart
                  );
                }
              } catch (confirmErr) {
                // Keep the original delete failure if confirmation cannot run.
              }
            }
            throw deleteErr;
          }
          // Persist deletion evidence before clearing the local tombstone so a
          // crash can still recognize a later peer restore_deleted recreate.
          if (tombstones[remoteRow.record_id] != null) {
            await persistRemoteDeletedEvidence(
              accountId,
              remoteRow.record_id,
              tombstoneVersion(tombstones[remoteRow.record_id]),
              tombstones,
              tombstonesAtStart
            );
          }
          delete versions[remoteRow.record_id];
          delete bases[remoteRow.record_id];
          delete tombstones[remoteRow.record_id];
          delete nonces[remoteRow.record_id];
          await persistStoreProgress();
          continue;
        }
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
        await clearForgetPendingRecord(remoteRow.record_id);
        forgetPending = await stateStore.loadForgetPending();
        await persistStoreProgress();
        continue;
      }
      const tombstoned = tombstones[remoteRow.record_id] != null;
      // An unsynced local recreation must not be overwritten by a peer restore.
      // Surface conflict and keep the local profile plus recreate intent.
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
          localPayload: mergedAgain,
          expectedRecordVersion: uploadedVersion,
          persistBase: false,
          mergeBase: uploadedPayload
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
    return { ok: true, records: remote.length };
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

  async function loadDeletePending() {
    return stateStore.loadDeletePending();
  }

  async function saveDeletePending(accountId, opts) {
    await stateStore.saveDeletePending(accountId, opts);
  }

  async function clearDeletePending() {
    await stateStore.clearDeletePending();
  }

  async function finishConfirmedLocalPurge(note, accountId) {
    await saveDeletePending(accountId, { confirmed: true });
    await clearBearer();
    let journalError = null;
    try {
      await clearRotationRollback();
    } catch (e) {
      journalError = e;
    }
    await clearMeta();
    if (vault.rollbackRecoveryRotation) {
      await vault.rollbackRecoveryRotation({});
    }
    if (journalError) throw journalError;
    await clearDeletePending();
    await stateStore.clearDeleteAttempt();
    return {
      ok: true,
      note:
        note ||
        'Live synced ciphertext for this account was deleted. Server backups and point-in-time recovery history are not claimed erased.'
    };
  }

  async function pendingDeleteApplies(pending) {
    if (!pending) return false;
    const meta = await loadMeta();
    const current = meta && meta.account_id ? meta.account_id : null;
    if (!current || !pending.account_id) return !current;
    return current === pending.account_id;
  }

  async function settleInterruptedDeletePending() {
    const pending = await loadDeletePending();
    if (!pending) return null;
    if (pending.confirmed && (await pendingDeleteApplies(pending))) {
      return finishConfirmedLocalPurge(
        'Local sync copy cleared. Server account was already gone.',
        pending.account_id
      );
    }
    await clearDeletePending();
    return null;
  }

  /**
   * After a lost DELETE response, confirm wipe with saved account_id + proof
   * (sessionless probe path). Returns a finished purge result, or null when the
   * server still has the account and a live session delete is still needed.
   */
  async function confirmSavedDeleteAttempt(opts) {
    const attempt = await stateStore.loadDeleteAttempt();
    if (!attempt || !attempt.account_id || !attempt.auth_subject) return null;
    if (!opts || !opts.recoveryKey) throw SyncClientError('recovery_required');
    const meta = await loadMeta();
    const currentAccountId = meta && meta.account_id ? meta.account_id : null;
    // A stale attempt for a previous account must not purge a newly registered
    // account that shares the same recovery key.
    if (currentAccountId && currentAccountId !== attempt.account_id) {
      await stateStore.clearDeleteAttempt();
      return null;
    }
    const authProof = await deriveProofB64(opts.recoveryKey);
    let authSubject = attempt.auth_subject;
    let res = await apiRequest('DELETE', '/api/sync/account', {
      body: {
        account_id: attempt.account_id,
        auth_subject: authSubject,
        auth_proof: authProof
      }
    });
    if (!res.ok && res.status === 401) {
      const derived = await deriveSubjectFromRecovery(opts.recoveryKey);
      if (derived && derived !== authSubject) {
        res = await apiRequest('DELETE', '/api/sync/account', {
          body: {
            account_id: attempt.account_id,
            auth_subject: derived,
            auth_proof: authProof
          }
        });
        if (res.ok) authSubject = derived;
      }
    }
    if (res.ok) {
      return finishConfirmedLocalPurge(
        'Local sync copy cleared. Server account was already gone.',
        attempt.account_id
      );
    }
    // Account still live or proof rejected - keep the attempt for a later
    // authenticated wipe; caller may proceed with requireBearer().
    if (res.status === 401 || res.status === 400) return null;
    throw SyncClientError(res.status === 429 ? 'rate_limited' : 'delete_failed');
  }

  /**
   * Delete synced data: bearer + auth_proof confirmation.
   * UI copy must NOT claim server backups/PITR are erased.
   * After the server wipe succeeds, a confirmed marker covers a crash during
   * the local purge so login/retry finishes idempotently.
   */
  async function deleteSyncedData(opts) {
    assertEnabled();
    opts = opts || {};
    if (!opts.recoveryKey) throw SyncClientError('recovery_required');
    const settled = await settleInterruptedDeletePending();
    if (settled) return settled;
    const confirmedAttempt = await confirmSavedDeleteAttempt(opts);
    if (confirmedAttempt) return confirmedAttempt;
    const session = await requireBearer();
    const meta = await loadMeta();
    if (!meta || !meta.auth_subject) throw SyncClientError('not_configured');
    const accountId = meta.account_id;
    await stateStore.saveDeleteAttempt(accountId, meta.auth_subject);
    const authProof = await deriveProofB64(opts.recoveryKey);
    let authSubject = meta.auth_subject;
    let res = await apiRequest('DELETE', '/api/sync/account', {
      bearer: session.token,
      body: {
        auth_subject: authSubject,
        auth_proof: authProof,
        account_id: accountId
      }
    });
    if (!res.ok && res.status === 401) {
      const derived = await deriveSubjectFromRecovery(opts.recoveryKey);
      if (derived && derived !== authSubject) {
        const retry = await apiRequest('DELETE', '/api/sync/account', {
          bearer: session.token,
          body: {
            auth_subject: derived,
            auth_proof: authProof,
            account_id: accountId
          }
        });
        if (retry.ok) {
          res = retry;
          authSubject = derived;
        } else {
          res = retry;
        }
      }
    }
    if (!res.ok) {
      // Keep deleteAttempt when the outcome is ambiguous (network / 5xx). Only
      // clear on a definitive client error so a lost success can still confirm.
      if (res.status === 401 || res.status === 400 || res.status === 404) {
        await stateStore.clearDeleteAttempt();
      }
      throw SyncClientError(res.status === 401 ? 'unauthorized' : 'delete_failed');
    }
    await saveDeletePending(accountId, { confirmed: true });
    return finishConfirmedLocalPurge(
      'Live synced ciphertext for this account was deleted. Server backups and point-in-time recovery history are not claimed erased.',
      accountId
    );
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
      await clearSessionBearer();
    }
    const bearer = unlocked ? await loadBearer() : null;
    const accountMatch =
      !bearer ||
      !meta ||
      !meta.account_id ||
      !bearer.account_id ||
      bearer.account_id === meta.account_id;
    if (bearer && !accountMatch) await clearBearer();
    return {
      enabled: true,
      configured: !!(meta && meta.auth_subject && meta.account_id),
      loggedIn: !!(bearer && bearer.token && accountMatch),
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
        const wraps =
          payload.wraps || (await vault.getStoredWraps()).umkWraps;
        return { ok: true, result: await uploadKeyWraps(wraps) };
      }
      if (op === 'uploadDekWraps') {
        const wraps =
          payload.wraps || (await vault.getStoredWraps()).dekWraps;
        return { ok: true, result: await uploadDekWraps(wraps) };
      }
      if (op === 'syncLocalWraps') {
        return { ok: true, result: await syncLocalWraps() };
      }
      if (op === 'syncNow') {
        return { ok: true, result: await syncNow() };
      }
      if (op === 'uploadRecord') {
        const safe = Object.assign({}, payload);
        delete safe.dek;
        delete safe.deks;
        return { ok: true, result: await uploadRecordWithConflictMerge(safe) };
      }
      if (op === 'downloadKeyWraps') {
        return { ok: true, wraps: await downloadKeyWraps() };
      }
      if (op === 'downloadDekWraps') {
        return { ok: true, wraps: await downloadDekWraps() };
      }
      if (op === 'downloadAndDecryptRecords') {
        const safe = Object.assign({}, payload);
        delete safe.dek;
        delete safe.deks;
        return {
          ok: true,
          records: await downloadAndDecryptRecords(safe)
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
        passphrase_required: 1,
        deleted_conflict: 1,
        locked: 1,
        account_mismatch: 1,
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
          if (s.authSubject && !subjectInput.value) subjectInput.value = s.authSubject;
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
            showFailure(resp, op + ' failed');
            return;
          }
          if (onOk) onOk(resp);
          refresh();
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
      });
    });

    syncBtn.addEventListener('click', function () {
      sendOp('syncNow');
    });

    logoutBtn.addEventListener('click', function () {
      sendOp('logout');
    });

    deleteBtn.addEventListener('click', function () {
      const recoveryKey = recoveryInput.value;
      clearSensitive();
      sendOp('deleteSyncedData', { recoveryKey: recoveryKey });
    });

    refresh();
    return true;
  }

  CSI.syncClient = {
    META_KEY: META_KEY,
    STATE_KEY: STATE_KEY,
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
    forgetRecordType: forgetRecordType,
    uploadRecordWithConflictMerge: uploadRecordWithConflictMerge,
    downloadKeyWraps: downloadKeyWraps,
    downloadDekWraps: downloadDekWraps,
    downloadRecords: downloadRecords,
    downloadRecordsAndServerTombstones: downloadRecordsAndServerTombstones,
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
      loadState: function () {
        return stateStore.loadState();
      },
      loadDeletePending: loadDeletePending,
      saveDeletePending: saveDeletePending,
      loadDeleteAttempt: function () {
        return stateStore.loadDeleteAttempt();
      },
      saveDeleteAttempt: function (accountId, authSubject) {
        return stateStore.saveDeleteAttempt(accountId, authSubject);
      },
      loadRotationRollback: loadRotationRollback,
      saveRotationRollback: saveRotationRollback,
      patchRotationRollback: patchRotationRollback,
      rollbackFailedRotation: rollbackFailedRotation,
      deleteUploadedRotationWraps: deleteUploadedRotationWraps,
      restorePreRotationRecords: restorePreRotationRecords,
      mergePayloads: mergePayloads,
      clearBearer: clearBearer,
      clearMeta: clearMeta,
      deriveProofB64: deriveProofB64,
      bytesToBase64Url: bytesToBase64Url,
      downloadRecordsAndServerTombstones: downloadRecordsAndServerTombstones
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
