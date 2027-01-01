/**
 * Sync payload merge helpers and local-tombstone predicates.
 * Pure-ish utilities shared by the sync client orchestrator.
 */
(function (global) {
  'use strict';

  const CSI = (global.CSI = global.CSI || {});

  function SyncMergeError(message) {
    const err = new Error(message || 'conflict');
    err.name = 'SyncClientError';
    return err;
  }

  function payloadCanonical(value) {
    if (value === null) return 'null';
    const t = typeof value;
    if (t === 'boolean') return value ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(value);
    if (t === 'number') {
      if (!Number.isFinite(value)) throw SyncMergeError('conflict');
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
    throw SyncMergeError('conflict');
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
    if (base === undefined) throw SyncMergeError('conflict');
    if (payloadsEqual(localPayload, base)) {
      return { payload: remotePayload, merged: true };
    }
    if (payloadsEqual(remotePayload, base)) {
      return { payload: localPayload, merged: true };
    }
    if (!isPlainPayload(base) || !isPlainPayload(localPayload) || !isPlainPayload(remotePayload)) {
      throw SyncMergeError('conflict');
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
        throw SyncMergeError('conflict');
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

  function assertSyncedPayload(recordType, payload) {
    if (recordType === 'taste_profile') {
      const bought = payload && payload.boughtBefore;
      if (bought && typeof bought === 'object' && Object.keys(bought).length > 200) {
        throw SyncMergeError('conflict');
      }
      if (CSI.profile && typeof CSI.profile.normalize === 'function') {
        const normalized = CSI.profile.normalize(payload);
        if (!normalized || normalized.ok !== true) throw SyncMergeError('conflict');
        return normalized.value;
      }
    }
    if (recordType === 'compare') {
      const max = CSI.MAX_COMPARE || 3;
      if (!Array.isArray(payload) || payload.length > max) throw SyncMergeError('conflict');
    }
    return payload;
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

  function recordNonce(row, bytesToBase64Url) {
    if (!row || row.nonce == null) return '';
    if (typeof row.nonce === 'string') return row.nonce;
    if (typeof bytesToBase64Url === 'function') return bytesToBase64Url(row.nonce);
    return '';
  }

  function remoteMatchesTombstone(entry, remoteRow, bytesToBase64Url) {
    const nonce = tombstoneNonce(entry);
    if (nonce) return recordNonce(remoteRow, bytesToBase64Url) === nonce;
    const version = tombstoneVersion(entry);
    return version != null && remoteRow && remoteRow.record_version === version;
  }

  function tombstoneRemoteDeleted(entry) {
    return !!(entry && typeof entry === 'object' && entry.remoteDeleted === true);
  }

  function remoteRecreatedAfterDelete(entry, remoteRow, bytesToBase64Url) {
    const version = tombstoneVersion(entry);
    // Version 0 means the deleted version was never observed. A live version-1
    // row is then the original record, not a restore_deleted recreate.
    if (version == null || version < 1 || !remoteRow) return false;
    if (remoteRow.record_version < version) return true;
    // restore_deleted recreates at the deleted tombstone version + 1, but only
    // after this device has evidence the remote delete landed. A one-step peer
    // edit produces the same version bump on a still-live row.
    if (remoteRow.record_version === version + 1) {
      if (!tombstoneRemoteDeleted(entry)) return false;
      const nonce = tombstoneNonce(entry);
      if (!nonce) return true;
      return recordNonce(remoteRow, bytesToBase64Url) !== nonce;
    }
    // Legacy recreate-at-version-1 protocol: same version, different nonce.
    if (remoteRow.record_version !== 1 || version !== 1) return false;
    const nonce = tombstoneNonce(entry);
    return !!(nonce && recordNonce(remoteRow, bytesToBase64Url) !== nonce);
  }

  function sameTombstone(left, right) {
    return (
      tombstoneVersion(left) === tombstoneVersion(right) &&
      tombstoneNonce(left) === tombstoneNonce(right) &&
      tombstoneRemoteDeleted(left) === tombstoneRemoteDeleted(right)
    );
  }

  function serverTombstoneMap(rows) {
    const out = Object.create(null);
    const list = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      if (!row || !row.record_id) continue;
      const version =
        typeof row.record_version === 'number'
          ? row.record_version
          : typeof row.version === 'number'
            ? row.version
            : null;
      if (version == null) continue;
      out[row.record_id] = { version: version };
    }
    return out;
  }

  CSI.syncClientMerge = {
    payloadCanonical: payloadCanonical,
    payloadsEqual: payloadsEqual,
    mergePayloads: mergePayloads,
    assertSyncedPayload: assertSyncedPayload,
    tombstoneVersion: tombstoneVersion,
    tombstoneNonce: tombstoneNonce,
    recordNonce: recordNonce,
    remoteMatchesTombstone: remoteMatchesTombstone,
    remoteRecreatedAfterDelete: remoteRecreatedAfterDelete,
    tombstoneRemoteDeleted: tombstoneRemoteDeleted,
    sameTombstone: sameTombstone,
    serverTombstoneMap: serverTombstoneMap
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
