/**
 * Atomic sync-client persistent state.
 * One versioned chrome.storage.local record plus an IndexedDB write-ahead
 * journal for key-rotation rollback snapshots. Bearer tokens stay in session.
 */
(function (global) {
  'use strict';

  const CSI = (global.CSI = global.CSI || {});

  const STATE_KEY = 'csi_sync_client_state';
  const STATE_VERSION = 1;
  const BEARER_SESSION_KEY = 'csi_sync_client_bearer';
  const ROTATION_ROLLBACK_KEY = 'csi_sync_client_rotation_rollback';
  const ROTATION_JOURNAL_DB = 'csi_sync_rotation_journal';

  // Legacy multi-key layout (migrated on first read).
  const LEGACY_META_KEY = 'csi_sync_client_meta';
  const LEGACY_VERSIONS_KEY = 'csi_sync_client_versions';
  const LEGACY_BASES_KEY = 'csi_sync_client_bases';
  const LEGACY_TOMBSTONES_KEY = 'csi_sync_client_tombstones';
  const LEGACY_NONCES_KEY = 'csi_sync_client_nonces';
  const LEGACY_ROTATION_CLEANUP_KEY = 'csi_sync_client_rotation_cleanup';
  const LEGACY_DELETE_PENDING_KEY = 'csi_sync_delete_pending';
  const LEGACY_DELETE_ATTEMPT_KEY = 'csi_sync_delete_attempt';
  const LEGACY_CONFLICT_KEY = 'csi_sync_conflict';
  const LEGACY_FORGET_PENDING_KEY = 'csi_sync_forget_pending';
  const LEGACY_ROTATION_ROLLBACK_KEY = 'csi_sync_client_rotation_rollback';

  const LEGACY_KEYS = [
    LEGACY_META_KEY,
    LEGACY_VERSIONS_KEY,
    LEGACY_BASES_KEY,
    LEGACY_TOMBSTONES_KEY,
    LEGACY_NONCES_KEY,
    LEGACY_ROTATION_CLEANUP_KEY,
    LEGACY_DELETE_PENDING_KEY,
    LEGACY_DELETE_ATTEMPT_KEY,
    LEGACY_CONFLICT_KEY,
    LEGACY_FORGET_PENDING_KEY,
    LEGACY_ROTATION_ROLLBACK_KEY
  ];

  function SyncStateError(message) {
    const err = new Error(message || 'sync state error');
    err.name = 'SyncClientError';
    return err;
  }

  function getChrome() {
    return global.chrome;
  }

  function storageArea(name) {
    const chrome = getChrome();
    if (!chrome || !chrome.storage || !chrome.storage[name]) return null;
    return chrome.storage[name];
  }

  function storageGet(area, keys) {
    return new Promise(function (resolve, reject) {
      try {
        area.get(keys, function (got) {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncStateError());
            return;
          }
          resolve(got || {});
        });
      } catch (e) {
        reject(SyncStateError());
      }
    });
  }

  function storageSet(area, obj) {
    return new Promise(function (resolve, reject) {
      try {
        area.set(obj, function () {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncStateError());
            return;
          }
          resolve();
        });
      } catch (e) {
        reject(SyncStateError());
      }
    });
  }

  function storageRemove(area, keys) {
    return new Promise(function (resolve, reject) {
      try {
        area.remove(keys, function () {
          const chrome = getChrome();
          if (chrome && chrome.runtime && chrome.runtime.lastError) {
            reject(SyncStateError());
            return;
          }
          resolve();
        });
      } catch (e) {
        reject(SyncStateError());
      }
    });
  }

  function emptyAccountBucket() {
    return {
      versions: {},
      bases: {},
      localTombstones: {},
      nonces: {}
    };
  }

  function emptyState() {
    return {
      v: STATE_VERSION,
      meta: null,
      byAccount: {},
      deletePending: null,
      deleteAttempt: null,
      forgetPending: null,
      conflict: null,
      rotationCleanup: null
    };
  }

  function cloneJson(value) {
    if (value == null) return value;
    return JSON.parse(JSON.stringify(value));
  }

  function ensureAccountBucket(state, accountId) {
    if (!accountId) throw SyncStateError('not_configured');
    if (!state.byAccount || typeof state.byAccount !== 'object') state.byAccount = {};
    if (!state.byAccount[accountId] || typeof state.byAccount[accountId] !== 'object') {
      state.byAccount[accountId] = emptyAccountBucket();
    }
    const bucket = state.byAccount[accountId];
    if (!bucket.versions || typeof bucket.versions !== 'object') bucket.versions = {};
    if (!bucket.bases || typeof bucket.bases !== 'object') bucket.bases = {};
    if (!bucket.localTombstones || typeof bucket.localTombstones !== 'object') {
      bucket.localTombstones = {};
    }
    if (!bucket.nonces || typeof bucket.nonces !== 'object') bucket.nonces = {};
    return bucket;
  }

  function normalizeDeletePending(row) {
    if (row === true) return { account_id: null, confirmed: false };
    if (!row || typeof row !== 'object') return null;
    return {
      account_id: row.account_id || null,
      confirmed: row.confirmed === true
    };
  }

  function migrateLegacyRoot(got) {
    const next = emptyState();
    const meta = got[LEGACY_META_KEY];
    if (meta && typeof meta === 'object') next.meta = cloneJson(meta);
    next.byAccount = {};

    function absorbMap(legacyKey, field) {
      const root = got[legacyKey];
      if (!root || typeof root !== 'object') return;
      const ids = Object.keys(root);
      for (let i = 0; i < ids.length; i++) {
        const accountId = ids[i];
        const scoped = root[accountId];
        if (!scoped || typeof scoped !== 'object') continue;
        const bucket = ensureAccountBucket(next, accountId);
        bucket[field] = cloneJson(scoped);
      }
    }

    absorbMap(LEGACY_VERSIONS_KEY, 'versions');
    absorbMap(LEGACY_BASES_KEY, 'bases');
    absorbMap(LEGACY_TOMBSTONES_KEY, 'localTombstones');
    absorbMap(LEGACY_NONCES_KEY, 'nonces');

    const cleanup = got[LEGACY_ROTATION_CLEANUP_KEY];
    if (cleanup && typeof cleanup === 'object') next.rotationCleanup = cloneJson(cleanup);
    next.deletePending = normalizeDeletePending(got[LEGACY_DELETE_PENDING_KEY]);
    const attempt = got[LEGACY_DELETE_ATTEMPT_KEY];
    if (attempt && typeof attempt === 'object') next.deleteAttempt = cloneJson(attempt);
    const conflict = got[LEGACY_CONFLICT_KEY];
    if (conflict && typeof conflict === 'object') next.conflict = cloneJson(conflict);
    const forget = got[LEGACY_FORGET_PENDING_KEY];
    if (forget && typeof forget === 'object') next.forgetPending = cloneJson(forget);
    return next;
  }

  function loadStateRecord(got) {
    const existing = got[STATE_KEY];
    if (existing && typeof existing === 'object' && existing.v === STATE_VERSION) {
      const copy = cloneJson(existing);
      if (!copy.byAccount || typeof copy.byAccount !== 'object') copy.byAccount = {};
      return { kind: 'ready', state: copy };
    }
    let hasLegacy = false;
    for (let i = 0; i < LEGACY_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(got, LEGACY_KEYS[i]) && got[LEGACY_KEYS[i]] != null) {
        hasLegacy = true;
        break;
      }
    }
    if (!hasLegacy) return { kind: 'ready', state: emptyState() };
    return { kind: 'legacy', got: got };
  }

  async function readStorageStateRecord() {
    const local = storageArea('local');
    if (!local) return { kind: 'ready', state: emptyState() };
    const got = await storageGet(local, [STATE_KEY].concat(LEGACY_KEYS));
    return loadStateRecord(got);
  }

  async function removeMigratedLegacyKeys() {
    const local = storageArea('local');
    if (!local) return;
    // Keep the legacy rotation snapshot until the journal load/save path
    // consumes it. Deleting it here loses an in-flight rollback after upgrade.
    await storageRemove(
      local,
      LEGACY_KEYS.filter(function (key) {
        return key !== LEGACY_ROTATION_ROLLBACK_KEY;
      })
    );
  }

  /**
   * Read the versioned state record. Legacy multi-key layouts migrate through
   * updateState so concurrent writers share the same lock and writeGen CAS.
   */
  async function readRawState() {
    const loaded = await readStorageStateRecord();
    if (loaded.kind === 'ready') return loaded.state;
    await updateState(function () {});
    const again = await readStorageStateRecord();
    if (again.kind === 'ready') return again.state;
    return emptyState();
  }

  async function writeRawState(state) {
    const local = storageArea('local');
    if (!local) throw SyncStateError();
    const next = cloneJson(state);
    next.v = STATE_VERSION;
    await storageSet(local, { [STATE_KEY]: next });
  }

  // Serialize writers in this JS realm; cross-context uses writeGen CAS below.
  let updateChain = Promise.resolve();

  /**
   * Atomic read-modify-write of the single state record.
   * mutator receives a mutable clone and may return a value.
   * Cross-context writers (popup + service worker) coordinate via writeGen CAS;
   * same-realm callers are queued. navigator.locks is used when available.
   * Legacy-key migration also runs here so it cannot clobber a concurrent write.
   */
  async function updateState(mutator) {
    const run = function () {
      const attempt = async function () {
        if (
          global.navigator &&
          global.navigator.locks &&
          typeof global.navigator.locks.request === 'function'
        ) {
          return global.navigator.locks.request('csi-sync-client-state', function () {
            return updateStateCas(mutator);
          });
        }
        return updateStateCas(mutator);
      };
      return attempt();
    };
    const next = updateChain.then(run, run);
    updateChain = next.then(
      function () {},
      function () {}
    );
    return next;
  }

  async function updateStateCas(mutator) {
    let lastErr = null;
    for (let i = 0; i < 12; i++) {
      const loaded = await readStorageStateRecord();
      const hadLegacy = loaded.kind === 'legacy';
      const current = hadLegacy ? migrateLegacyRoot(loaded.got) : loaded.state;
      const gen = typeof current.writeGen === 'number' ? current.writeGen : 0;
      const draft = cloneJson(current);
      const result = await mutator(draft);
      draft.v = STATE_VERSION;
      draft.writeGen = gen + 1;
      const latest = await readStorageStateRecord();
      if (latest.kind === 'legacy') {
        // No versioned row yet. Another migrator may still be in flight; only
        // proceed when we also started from legacy at writeGen 0.
        if (!hadLegacy || gen !== 0) {
          lastErr = SyncStateError('state_write_conflict');
          continue;
        }
      } else {
        const latestGen = typeof latest.state.writeGen === 'number' ? latest.state.writeGen : 0;
        if (latestGen !== gen) {
          lastErr = SyncStateError('state_write_conflict');
          continue;
        }
      }
      await writeRawState(draft);
      if (hadLegacy) await removeMigratedLegacyKeys();
      return result;
    }
    throw lastErr || SyncStateError('state_write_conflict');
  }

  async function loadState() {
    return readRawState();
  }

  async function replaceState(next) {
    await writeRawState(next || emptyState());
  }

  async function clearSyncState(opts) {
    opts = opts || {};
    await updateState(function (state) {
      state.meta = null;
      state.byAccount = {};
      state.rotationCleanup = null;
      state.conflict = null;
      state.forgetPending = null;
      if (opts.keepDeletePending !== true) state.deletePending = null;
      if (opts.keepDeleteAttempt !== true) state.deleteAttempt = null;
    });
    const local = storageArea('local');
    if (local) await storageRemove(local, LEGACY_KEYS);
  }

  function currentAccountIdFrom(state) {
    return state && state.meta && state.meta.account_id ? state.meta.account_id : null;
  }

  async function loadMeta() {
    const state = await loadState();
    return state.meta && typeof state.meta === 'object' ? cloneJson(state.meta) : null;
  }

  async function saveMeta(meta) {
    await updateState(function (state) {
      state.meta = meta && typeof meta === 'object' ? cloneJson(meta) : null;
    });
  }

  async function loadAccountMap(field, accountId) {
    const state = await loadState();
    const scopedId = accountId || currentAccountIdFrom(state);
    if (!scopedId) return {};
    const bucket = state.byAccount[scopedId];
    if (!bucket || typeof bucket !== 'object') return {};
    const map = bucket[field];
    return map && typeof map === 'object' ? cloneJson(map) : {};
  }

  async function saveAccountMap(field, map, accountId) {
    await updateState(function (state) {
      const scopedId = accountId || currentAccountIdFrom(state);
      const bucket = ensureAccountBucket(state, scopedId);
      bucket[field] = map && typeof map === 'object' ? cloneJson(map) : {};
    });
  }

  async function loadVersions(accountId) {
    return loadAccountMap('versions', accountId);
  }

  async function saveVersions(map, accountId) {
    return saveAccountMap('versions', map, accountId);
  }

  async function loadBases(accountId) {
    return loadAccountMap('bases', accountId);
  }

  async function saveBases(map, accountId) {
    return saveAccountMap('bases', map, accountId);
  }

  async function loadLocalTombstones(accountId) {
    return loadAccountMap('localTombstones', accountId);
  }

  async function saveLocalTombstones(map, accountId) {
    return saveAccountMap('localTombstones', map, accountId);
  }

  /**
   * Record a local delete in one account-scoped write: drop the merge base,
   * store the tombstone, and bind recreate intent to the observed version.
   */
  async function forgetLocalRecord(accountId, recordId) {
    if (!accountId || !recordId) throw SyncStateError('not_configured');
    await updateState(function (state) {
      if (currentAccountIdFrom(state) !== accountId) throw SyncStateError('not_configured');
      const bucket = ensureAccountBucket(state, accountId);
      if (Object.prototype.hasOwnProperty.call(bucket.bases, recordId)) {
        delete bucket.bases[recordId];
      }
      let observedVersion =
        typeof bucket.versions[recordId] === 'number' ? bucket.versions[recordId] : null;
      const pending = state.forgetPending;
      if (
        observedVersion == null &&
        pending &&
        pending.account_id === accountId &&
        pending.versions &&
        typeof pending.versions[recordId] === 'number' &&
        pending.versions[recordId] > 0
      ) {
        // A completed delete clears the local version but keeps the tombstone
        // version on recreate intent. A second local delete must not replace it
        // with 0, or a later recreate can never match the server tombstone.
        observedVersion = pending.versions[recordId];
      }
      bucket.localTombstones[recordId] = {
        version: observedVersion != null ? observedVersion : 0,
        nonce: bucket.nonces[recordId] || null
      };
      const row =
        pending &&
        typeof pending === 'object' &&
        (!pending.account_id || pending.account_id === accountId)
          ? pending
          : { account_id: accountId, record_ids: [], versions: {} };
      const ids = Array.isArray(row.record_ids) ? row.record_ids.slice() : [];
      if (ids.indexOf(recordId) === -1) ids.push(recordId);
      const versions = forgetVersionMap(row);
      versions[recordId] = observedVersion != null ? observedVersion : 0;
      state.forgetPending = {
        account_id: accountId,
        record_ids: ids,
        versions: versions
      };
    });
  }

  async function loadNonces(accountId) {
    return loadAccountMap('nonces', accountId);
  }

  async function saveNonces(map, accountId) {
    return saveAccountMap('nonces', map, accountId);
  }

  function tombstoneEntryVersion(entry) {
    if (entry && typeof entry === 'object') {
      return typeof entry.version === 'number' ? entry.version : null;
    }
    return typeof entry === 'number' ? entry : null;
  }

  function tombstoneEntryNonce(entry) {
    if (entry && typeof entry === 'object' && typeof entry.nonce === 'string' && entry.nonce) {
      return entry.nonce;
    }
    return null;
  }

  function sameTombstoneEntry(left, right) {
    return (
      tombstoneEntryVersion(left) === tombstoneEntryVersion(right) &&
      tombstoneEntryNonce(left) === tombstoneEntryNonce(right)
    );
  }

  /**
   * Persist several account-scoped maps and optional meta fields in one write.
   * Tombstones are merged from the live bucket inside this write so a local
   * delete that commits after the caller last read state is not overwritten.
   */
  async function persistAccountProgress(opts) {
    opts = opts || {};
    let saved = null;
    await updateState(function (state) {
      const accountId = opts.accountId || currentAccountIdFrom(state);
      if (!accountId) throw SyncStateError('not_configured');
      const bucket = ensureAccountBucket(state, accountId);
      if (opts.versions) bucket.versions = cloneJson(opts.versions);
      if (opts.bases) bucket.bases = cloneJson(opts.bases);
      if (opts.localTombstones) {
        const incoming = cloneJson(opts.localTombstones) || {};
        const live = bucket.localTombstones || {};
        const started = opts.tombstonesAtStart || {};
        const liveIds = Object.keys(live);
        for (let i = 0; i < liveIds.length; i++) {
          const id = liveIds[i];
          if (incoming[id] != null) continue;
          const startEntry = started[id];
          if (startEntry != null && sameTombstoneEntry(startEntry, live[id])) continue;
          incoming[id] = cloneJson(live[id]);
          if (bucket.bases && Object.prototype.hasOwnProperty.call(bucket.bases, id)) {
            delete bucket.bases[id];
          }
        }
        bucket.localTombstones = incoming;
      }
      if (opts.nonces) bucket.nonces = cloneJson(opts.nonces);
      if (opts.metaPatch && state.meta && typeof state.meta === 'object') {
        const keys = Object.keys(opts.metaPatch);
        for (let i = 0; i < keys.length; i++) {
          state.meta[keys[i]] = cloneJson(opts.metaPatch[keys[i]]);
        }
      }
      saved = {
        bases: cloneJson(bucket.bases),
        localTombstones: cloneJson(bucket.localTombstones)
      };
    });
    return saved;
  }

  async function loadDeletePending() {
    const state = await loadState();
    return normalizeDeletePending(state.deletePending);
  }

  async function saveDeletePending(accountId, opts) {
    await updateState(function (state) {
      state.deletePending = {
        account_id: accountId || null,
        confirmed: !!(opts && opts.confirmed)
      };
    });
  }

  async function clearDeletePending() {
    await updateState(function (state) {
      state.deletePending = null;
    });
  }

  async function loadDeleteAttempt() {
    const state = await loadState();
    const row = state.deleteAttempt;
    if (!row || typeof row !== 'object') return null;
    return {
      account_id: row.account_id || null,
      auth_subject: row.auth_subject || null
    };
  }

  async function saveDeleteAttempt(accountId, authSubject) {
    await updateState(function (state) {
      state.deleteAttempt = {
        account_id: accountId || null,
        auth_subject: authSubject || null
      };
    });
  }

  async function clearDeleteAttempt() {
    await updateState(function (state) {
      state.deleteAttempt = null;
    });
  }

  async function loadForgetPending() {
    const state = await loadState();
    const row = state.forgetPending;
    return row && typeof row === 'object' ? cloneJson(row) : null;
  }

  function forgetVersionMap(row) {
    const versions = Object.create(null);
    if (row && row.versions && typeof row.versions === 'object') {
      const keys = Object.keys(row.versions);
      for (let i = 0; i < keys.length; i++) {
        const id = keys[i];
        if (typeof row.versions[id] === 'number') versions[id] = row.versions[id];
      }
    }
    return versions;
  }

  async function saveForgetPending(accountId, recordIds, versions) {
    await updateState(function (state) {
      state.forgetPending = {
        account_id: accountId || null,
        record_ids: Array.isArray(recordIds) ? recordIds.slice() : [],
        versions: versions && typeof versions === 'object' ? forgetVersionMap({ versions: versions }) : {}
      };
    });
  }

  /**
   * Atomically add a record id to recreate intent so popup + syncNow cannot
   * clobber each other with a stale load/save pair. The tombstone version
   * binds that intent to the deletion the device observed.
   */
  async function addForgetPendingRecord(accountId, recordId, tombstoneVersion) {
    if (!recordId) return;
    await updateState(function (state) {
      const row =
        state.forgetPending &&
        typeof state.forgetPending === 'object' &&
        (!accountId ||
          !state.forgetPending.account_id ||
          state.forgetPending.account_id === accountId)
          ? state.forgetPending
          : { account_id: accountId || null, record_ids: [], versions: {} };
      const ids = Array.isArray(row.record_ids) ? row.record_ids.slice() : [];
      if (ids.indexOf(recordId) === -1) ids.push(recordId);
      const versions = forgetVersionMap(row);
      if (typeof tombstoneVersion === 'number') versions[recordId] = tombstoneVersion;
      state.forgetPending = {
        account_id: accountId || row.account_id || null,
        record_ids: ids,
        versions: versions
      };
    });
  }

  /**
   * Atomically drop one recreate-intent id (or clear the whole marker).
   */
  async function removeForgetPendingRecord(recordId) {
    if (!recordId) return;
    await updateState(function (state) {
      const row = state.forgetPending;
      if (!row || typeof row !== 'object' || !Array.isArray(row.record_ids)) return;
      if (row.record_ids.indexOf(recordId) === -1) return;
      const next = row.record_ids.filter(function (id) {
        return id !== recordId;
      });
      const versions = forgetVersionMap(row);
      delete versions[recordId];
      state.forgetPending = next.length
        ? { account_id: row.account_id || null, record_ids: next, versions: versions }
        : null;
    });
  }

  async function clearForgetPending() {
    await updateState(function (state) {
      state.forgetPending = null;
    });
  }

  /**
   * Clear forgetPending only if it still belongs to staleAccountId, so a
   * concurrent forget for the live account is not dropped.
   */
  async function clearForgetPendingIfAccount(staleAccountId) {
    if (!staleAccountId) return;
    await updateState(function (state) {
      const row = state.forgetPending;
      if (!row || typeof row !== 'object') return;
      if (row.account_id !== staleAccountId) return;
      state.forgetPending = null;
    });
  }





  async function loadConflict() {
    const state = await loadState();
    const row = state.conflict;
    return row && typeof row === 'object' ? cloneJson(row) : null;
  }

  async function saveConflict(row) {
    await updateState(function (state) {
      state.conflict = row && typeof row === 'object' ? cloneJson(row) : null;
    });
  }

  async function clearConflict() {
    await updateState(function (state) {
      state.conflict = null;
    });
  }

  async function loadRotationCleanup() {
    const state = await loadState();
    const row = state.rotationCleanup;
    return row && typeof row === 'object' ? cloneJson(row) : null;
  }

  async function saveRotationCleanup(snapshot) {
    await updateState(function (state) {
      state.rotationCleanup = snapshot && typeof snapshot === 'object' ? cloneJson(snapshot) : null;
    });
  }

  async function clearRotationCleanup() {
    await updateState(function (state) {
      state.rotationCleanup = null;
    });
  }

  async function loadBearer() {
    const session = storageArea('session');
    if (!session) return null;
    const got = await storageGet(session, [BEARER_SESSION_KEY]);
    const row = got[BEARER_SESSION_KEY];
    return row && typeof row === 'object' ? cloneJson(row) : null;
  }

  async function saveBearer(row) {
    const session = storageArea('session');
    if (!session) throw SyncStateError('session_unavailable');
    await storageSet(session, { [BEARER_SESSION_KEY]: cloneJson(row) });
  }

  async function clearBearer() {
    const session = storageArea('session');
    if (!session) return;
    await storageRemove(session, [BEARER_SESSION_KEY]);
  }

  function openRollbackDb() {
    const idb = global.indexedDB;
    // Local storage is the journal only when IndexedDB is absent. If IndexedDB
    // exists but fails to open, abort instead of forking a second snapshot.
    if (!idb || typeof idb.open !== 'function') return Promise.resolve(null);
    return new Promise(function (resolve, reject) {
      let req;
      try {
        req = idb.open(ROTATION_JOURNAL_DB, 1);
      } catch (e) {
        reject(SyncStateError());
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
        reject(SyncStateError());
      };
    });
  }

  function idbRequest(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(SyncStateError());
      };
    });
  }

  function idbTransactionDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () {
        resolve();
      };
      tx.onabort = function () {
        reject(SyncStateError());
      };
      tx.onerror = function () {
        reject(SyncStateError());
      };
    });
  }

  async function readLocalRollbackSnapshot() {
    const local = storageArea('local');
    if (!local) return null;
    const got = await storageGet(local, [LEGACY_ROTATION_ROLLBACK_KEY]);
    const legacy = got[LEGACY_ROTATION_ROLLBACK_KEY];
    return legacy && typeof legacy === 'object' ? legacy : null;
  }

  async function loadRotationRollback() {
    // IndexedDB is authoritative once it holds a snapshot. A leftover local
    // key is only a migration source, never a reason to replace a newer journal.
    const localSnap = await readLocalRollbackSnapshot();
    const db = await openRollbackDb();
    if (db) {
      try {
        const readTx = db.transaction('journal', 'readonly');
        const readDone = idbTransactionDone(readTx);
        const row = await idbRequest(readTx.objectStore('journal').get(ROTATION_ROLLBACK_KEY));
        await readDone;
        if (row && typeof row === 'object') {
          const local = storageArea('local');
          if (local && localSnap) await storageRemove(local, [LEGACY_ROTATION_ROLLBACK_KEY]);
          return row;
        }
        if (localSnap) {
          const writeTx = db.transaction('journal', 'readwrite');
          const writeDone = idbTransactionDone(writeTx);
          writeTx.objectStore('journal').put(localSnap, ROTATION_ROLLBACK_KEY);
          await writeDone;
          const local = storageArea('local');
          if (local) await storageRemove(local, [LEGACY_ROTATION_ROLLBACK_KEY]);
          return localSnap;
        }
        return null;
      } finally {
        db.close();
      }
    }
    return localSnap;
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
      if (local) await storageRemove(local, [LEGACY_ROTATION_ROLLBACK_KEY]);
      return;
    }
    const local = storageArea('local');
    if (!local) throw SyncStateError();
    await storageSet(local, { [LEGACY_ROTATION_ROLLBACK_KEY]: snapshot });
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
    await storageRemove(local, [LEGACY_ROTATION_ROLLBACK_KEY]);
  }

  /**
   * Update the rotation WAL phase without dropping the snapshot body.
   * Used so a crash between wrap deletion and record restore leaves a
   * resumable marker.
   */
  async function patchRotationRollback(patch) {
    const current = await loadRotationRollback();
    if (!current || typeof current !== 'object') throw SyncStateError('rotate_failed');
    const next = Object.assign({}, current, patch || {});
    await saveRotationRollback(next);
    return next;
  }

  CSI.syncClientState = {
    STATE_KEY: STATE_KEY,
    STATE_VERSION: STATE_VERSION,
    BEARER_SESSION_KEY: BEARER_SESSION_KEY,
    ROTATION_ROLLBACK_KEY: ROTATION_ROLLBACK_KEY,
    LEGACY_META_KEY: LEGACY_META_KEY,
    LEGACY_VERSIONS_KEY: LEGACY_VERSIONS_KEY,
    LEGACY_BASES_KEY: LEGACY_BASES_KEY,
    LEGACY_TOMBSTONES_KEY: LEGACY_TOMBSTONES_KEY,
    LEGACY_NONCES_KEY: LEGACY_NONCES_KEY,
    emptyState: emptyState,
    loadState: loadState,
    updateState: updateState,
    replaceState: replaceState,
    clearSyncState: clearSyncState,
    loadMeta: loadMeta,
    saveMeta: saveMeta,
    loadVersions: loadVersions,
    saveVersions: saveVersions,
    loadBases: loadBases,
    saveBases: saveBases,
    loadLocalTombstones: loadLocalTombstones,
    saveLocalTombstones: saveLocalTombstones,
    forgetLocalRecord: forgetLocalRecord,
    loadNonces: loadNonces,
    saveNonces: saveNonces,
    persistAccountProgress: persistAccountProgress,
    loadDeletePending: loadDeletePending,
    saveDeletePending: saveDeletePending,
    clearDeletePending: clearDeletePending,
    loadDeleteAttempt: loadDeleteAttempt,
    saveDeleteAttempt: saveDeleteAttempt,
    clearDeleteAttempt: clearDeleteAttempt,
    loadForgetPending: loadForgetPending,
    saveForgetPending: saveForgetPending,
    addForgetPendingRecord: addForgetPendingRecord,
    removeForgetPendingRecord: removeForgetPendingRecord,
    clearForgetPending: clearForgetPending,
    clearForgetPendingIfAccount: clearForgetPendingIfAccount,
    loadConflict: loadConflict,
    saveConflict: saveConflict,
    clearConflict: clearConflict,
    loadRotationCleanup: loadRotationCleanup,
    saveRotationCleanup: saveRotationCleanup,
    clearRotationCleanup: clearRotationCleanup,
    loadBearer: loadBearer,
    saveBearer: saveBearer,
    clearBearer: clearBearer,
    loadRotationRollback: loadRotationRollback,
    saveRotationRollback: saveRotationRollback,
    clearRotationRollback: clearRotationRollback,
    patchRotationRollback: patchRotationRollback,
    storageArea: storageArea,
    storageGet: storageGet,
    storageSet: storageSet,
    storageRemove: storageRemove
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
