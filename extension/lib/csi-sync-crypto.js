/**
 * Client-side sync crypto primitives (WebCrypto only).
 * Attaches CSI.syncCrypto. Does not require CSI core. Makes no network or storage calls.
 */
(function (global) {
  'use strict';

  const CSI = (global.CSI = global.CSI || {});

  const FORMAT_VERSION = 1;
  const PBKDF2_MIN_ITERATIONS = 600000;
  const PBKDF2_MAX_ITERATIONS = 10000000;
  const SALT_BYTES = 16;
  const NONCE_BYTES = 12;
  const TAG_BYTES = 16;
  const KEY_BYTES = 32;
  const MIN_PASSPHRASE_CHARS = 14;
  const PAD_BUCKETS = [1024, 4096, 16384, 65536];
  const DEFAULT_IDLE_LOCK_MS = 15 * 60 * 1000;
  const MAX_ENVELOPE_BYTES = 65536 - 4;

  const HKDF_INFO = {
    passphrase: 'cannabissage-sync/v1/wrap/passphrase',
    recovery: 'cannabissage-sync/v1/wrap/recovery',
    dek: 'cannabissage-sync/v1/wrap/dek',
    auth: 'cannabissage-sync/v1/auth',
    authSubject: 'cannabissage-sync/v1/auth-subject'
  };

  const WRAP_KINDS = { passphrase: 'passphrase', recovery: 'recovery' };

  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  // Crockford base32 (no I, L, O, U)
  const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const CROCKFORD_DECODE = (function () {
    const map = Object.create(null);
    for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
      map[CROCKFORD_ALPHABET[i]] = i;
      map[CROCKFORD_ALPHABET[i].toLowerCase()] = i;
    }
    // Common confusions
    map.I = map.i = map.L = map.l = 1;
    map.O = map.o = 0;
    return map;
  })();

  function SyncCryptoError(message) {
    const err = new Error(message || 'sync crypto error');
    err.name = 'SyncCryptoError';
    return err;
  }

  function getSubtle() {
    const c = global.crypto;
    if (!c || !c.subtle) throw SyncCryptoError();
    return c.subtle;
  }

  function getRandomValues(buf) {
    const c = global.crypto;
    if (!c || typeof c.getRandomValues !== 'function') throw SyncCryptoError();
    return c.getRandomValues(buf);
  }

  function teEncode(str) {
    const TE = global.TextEncoder;
    if (!TE) throw SyncCryptoError();
    return new TE().encode(str);
  }

  function tdDecode(bytes) {
    const TD = global.TextDecoder;
    if (!TD) throw SyncCryptoError();
    return new TD().decode(bytes);
  }

  function isPlainObject(v) {
    // Use toString so objects created outside a vm sandbox still count as plain.
    return Object.prototype.toString.call(v) === '[object Object]';
  }

  function canonicalJson(obj) {
    return canonicalize(obj);
  }

  function canonicalize(value) {
    if (value === null) return 'null';
    const t = typeof value;
    if (t === 'boolean') return value ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(value);
    if (t === 'number') {
      if (!Number.isInteger(value) || !Number.isFinite(value)) throw SyncCryptoError();
      return String(value);
    }
    if (Array.isArray(value)) {
      return '[' + value.map(canonicalize).join(',') + ']';
    }
    if (isPlainObject(value)) {
      const keys = Object.keys(value).sort();
      return (
        '{' +
        keys
          .map(function (k) {
            return JSON.stringify(k) + ':' + canonicalize(value[k]);
          })
          .join(',') +
        '}'
      );
    }
    throw SyncCryptoError();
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
    if (typeof str !== 'string' || !str) throw SyncCryptoError();
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const padded = b64 + pad;
    let bin;
    if (typeof global.atob === 'function') {
      try {
        bin = global.atob(padded);
      } catch (e) {
        throw SyncCryptoError();
      }
    } else {
      bin = Buffer.from(padded, 'base64').toString('binary');
    }
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function randomBytes(n) {
    return getRandomValues(new Uint8Array(n));
  }

  function assertUuid(id) {
    if (typeof id !== 'string' || !UUID_RE.test(id) || id.indexOf('|') !== -1) {
      throw SyncCryptoError();
    }
  }

  function assertNonNegInt(n) {
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw SyncCryptoError();
  }

  function hasToJsonHook(value) {
    const seen = [];
    let cur = value;
    let depth = 0;
    while (cur) {
      if (depth > 32) return true;
      for (let i = 0; i < seen.length; i++) {
        if (seen[i] === cur) return true;
      }
      seen.push(cur);
      depth += 1;
      let desc;
      try {
        desc = Object.getOwnPropertyDescriptor(cur, 'toJSON');
      } catch (e) {
        return true;
      }
      if (desc) {
        // Reject accessors without invoking them: a getter can change between
        // validation and JSON.stringify.
        if (typeof desc.get === 'function' || typeof desc.set === 'function') return true;
        if (typeof desc.value === 'function') return true;
      }
      let next;
      try {
        next = Object.getPrototypeOf(cur);
      } catch (e) {
        return true;
      }
      if (next === cur) return true;
      cur = next;
    }
    // JSON.stringify uses Get, which a Proxy can answer differently from the
    // descriptor scan. Observe that value only after accessors are rejected.
    try {
      if (typeof value.toJSON === 'function') return true;
    } catch (e) {
      return true;
    }
    return false;
  }

  function assertJsonSafeValue(value) {
    if (value === null) return;
    const t = typeof value;
    if (t === 'string' || t === 'boolean') return;
    if (t === 'number') {
      if (!Number.isFinite(value)) throw SyncCryptoError();
      return;
    }
    if (Array.isArray(value)) {
      if (hasToJsonHook(value)) throw SyncCryptoError();
      for (let i = 0; i < value.length; i++) assertJsonSafeValue(value[i]);
      return;
    }
    if (isPlainObject(value)) {
      if (hasToJsonHook(value)) throw SyncCryptoError();
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) assertJsonSafeValue(value[keys[i]]);
      return;
    }
    throw SyncCryptoError();
  }

  function assertExactKeys(obj, expectedKeys) {
    if (!isPlainObject(obj)) throw SyncCryptoError();
    const keys = Object.keys(obj).sort();
    if (keys.length !== expectedKeys.length) throw SyncCryptoError();
    for (let i = 0; i < expectedKeys.length; i++) {
      if (keys[i] !== expectedKeys[i]) throw SyncCryptoError();
    }
  }

  function assertPassphraseKdfParams(kdf) {
    assertExactKeys(kdf, ['alg', 'iterations', 'salt']);
    if (kdf.alg !== 'PBKDF2-SHA-256') throw SyncCryptoError();
    assertPbkdf2Iterations(kdf.iterations);
    if (typeof kdf.salt !== 'string' || !kdf.salt) throw SyncCryptoError();
  }

  function assertSaltOnlyKdfParams(kdf) {
    assertExactKeys(kdf, ['salt']);
    if (typeof kdf.salt !== 'string' || !kdf.salt) throw SyncCryptoError();
  }

  function resolveFreshSalt(opts) {
    opts = opts || {};
    if (Object.prototype.hasOwnProperty.call(opts, 'salt')) {
      throw SyncCryptoError();
    }
    return randomBytes(SALT_BYTES);
  }

  function resolveSaltForTest(opts) {
    opts = opts || {};
    if (Object.prototype.hasOwnProperty.call(opts, 'salt') && opts.salt != null) {
      const salt = toU8(opts.salt);
      if (salt.length !== SALT_BYTES) throw SyncCryptoError();
      return salt;
    }
    return randomBytes(SALT_BYTES);
  }

  function assertPbkdf2Iterations(iterations) {
    if (
      !Number.isInteger(iterations) ||
      iterations < PBKDF2_MIN_ITERATIONS ||
      iterations > PBKDF2_MAX_ITERATIONS
    ) {
      throw SyncCryptoError();
    }
  }

  function assertFormatVersion(v) {
    if (v !== FORMAT_VERSION) throw SyncCryptoError();
  }

  function assertNonce(nonce) {
    const u8 = toU8(nonce);
    if (u8.length !== NONCE_BYTES) throw SyncCryptoError();
    return u8;
  }

  function assertCipherOrTag(bytes) {
    const u8 = toU8(bytes);
    if (u8.length < TAG_BYTES) throw SyncCryptoError();
    return u8;
  }

  function toU8(bytes) {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes == null || typeof bytes !== 'object') throw SyncCryptoError();
    // Cross-realm TypedArray / ArrayBuffer (Node vm smoke): copy by index.
    if (typeof bytes.BYTES_PER_ELEMENT === 'number' && typeof bytes.byteLength === 'number') {
      const out = new Uint8Array(bytes.byteLength);
      for (let i = 0; i < bytes.byteLength; i++) out[i] = bytes[i] & 0xff;
      return out;
    }
    if (Object.prototype.toString.call(bytes) === '[object ArrayBuffer]') {
      return new Uint8Array(bytes);
    }
    throw SyncCryptoError();
  }

  function copyBytes(bytes) {
    const u8 = toU8(bytes);
    return new Uint8Array(u8);
  }

  function assertPassphrase(p) {
    if (typeof p !== 'string') throw SyncCryptoError();
    const normalized = p.normalize('NFC');
    if ([...normalized].length < MIN_PASSPHRASE_CHARS) throw SyncCryptoError();
    return normalized;
  }

  function encodeCrockford(bytes) {
    const u8 = toU8(bytes);
    let bits = 0;
    let value = 0;
    let out = '';
    for (let i = 0; i < u8.length; i++) {
      value = (value << 8) | u8[i];
      bits += 8;
      while (bits >= 5) {
        out += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) {
      out += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
    }
    return out;
  }

  function decodeCrockford(str) {
    if (typeof str !== 'string') throw SyncCryptoError();
    const cleaned = str.replace(/[\s\-]/g, '');
    if (!cleaned) throw SyncCryptoError();
    let bits = 0;
    let value = 0;
    const out = [];
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (!(ch in CROCKFORD_DECODE)) throw SyncCryptoError();
      value = (value << 5) | CROCKFORD_DECODE[ch];
      bits += 5;
      if (bits >= 8) {
        out.push((value >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    // Leftover bits are encoder padding and must be zero.
    if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) throw SyncCryptoError();
    return new Uint8Array(out);
  }

  function groupRecoveryDisplay(encoded) {
    const parts = [];
    for (let i = 0; i < encoded.length; i += 4) {
      parts.push(encoded.slice(i, i + 4));
    }
    return parts.join('-');
  }

  async function sha256(bytes) {
    const subtle = getSubtle();
    const dig = await subtle.digest('SHA-256', toU8(bytes));
    return new Uint8Array(dig);
  }

  async function encodeRecoveryKey(bytes) {
    const key = toU8(bytes);
    if (key.length !== KEY_BYTES) throw SyncCryptoError();
    const hash = await sha256(key);
    const withChecksum = new Uint8Array(KEY_BYTES + 4);
    withChecksum.set(key, 0);
    withChecksum.set(hash.subarray(0, 4), KEY_BYTES);
    return groupRecoveryDisplay(encodeCrockford(withChecksum));
  }

  async function decodeRecoveryKey(str) {
    if (typeof str !== 'string') throw SyncCryptoError();
    const cleaned = str.replace(/[\s\-]/g, '');
    // 36 bytes (32-byte key + 4-byte checksum) encode to 58 Crockford characters.
    if (cleaned.length !== 58) throw SyncCryptoError();
    const decoded = decodeCrockford(cleaned);
    if (decoded.length !== KEY_BYTES + 4) throw SyncCryptoError();
    const key = decoded.subarray(0, KEY_BYTES);
    const checksum = decoded.subarray(KEY_BYTES, KEY_BYTES + 4);
    const hash = await sha256(key);
    for (let i = 0; i < 4; i++) {
      if (checksum[i] !== hash[i]) throw SyncCryptoError();
    }
    return copyBytes(key);
  }

  async function generateRecoveryKey() {
    const keyBytes = randomBytes(KEY_BYTES);
    const display = await encodeRecoveryKey(keyBytes);
    return { keyBytes: copyBytes(keyBytes), display };
  }

  async function importHkdfKey(raw) {
    const subtle = getSubtle();
    return subtle.importKey('raw', toU8(raw), 'HKDF', false, ['deriveKey']);
  }

  async function importAesGcmKey(raw, extractable) {
    const subtle = getSubtle();
    return subtle.importKey(
      'raw',
      toU8(raw),
      { name: 'AES-GCM', length: 256 },
      !!extractable,
      ['encrypt', 'decrypt']
    );
  }

  async function generateUmk() {
    const raw = randomBytes(KEY_BYTES);
    try {
      return await importHkdfKey(raw);
    } finally {
      raw.fill(0);
    }
  }

  async function generateDek() {
    const raw = randomBytes(KEY_BYTES);
    try {
      return await importAesGcmKey(raw, false);
    } finally {
      raw.fill(0);
    }
  }

  async function derivePassphraseWrapKey(passphrase, salt, iterations) {
    const subtle = getSubtle();
    assertPbkdf2Iterations(iterations);
    const baseKey = await subtle.importKey(
      'raw',
      teEncode(passphrase),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const ikm = await subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: toU8(salt),
        iterations: iterations,
        hash: 'SHA-256'
      },
      baseKey,
      256
    );
    const hkdfKey = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(0),
        info: teEncode(HKDF_INFO.passphrase)
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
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

  /**
   * Derive the 256-bit sync auth_proof from the recovery key only.
   * Never from passphrase, UMK, or wrap KEK. Deterministic: fixed zero salt.
   */
  async function deriveAuthProof(recoveryBytes) {
    const ikm = toU8(recoveryBytes);
    if (ikm.length !== KEY_BYTES) throw SyncCryptoError();
    const subtle = getSubtle();
    const hkdfKey = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(SALT_BYTES),
        info: teEncode(HKDF_INFO.auth)
      },
      hkdfKey,
      KEY_BYTES * 8
    );
    return new Uint8Array(bits);
  }

  /**
   * Derive a stable 32-char auth subject from the recovery key.
   * Recoverable on a second device that holds the same recovery key.
   */
  async function deriveAuthSubject(recoveryBytes) {
    const ikm = toU8(recoveryBytes);
    if (ikm.length !== KEY_BYTES) throw SyncCryptoError();
    const subtle = getSubtle();
    const hkdfKey = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(SALT_BYTES),
        info: teEncode(HKDF_INFO.authSubject)
      },
      hkdfKey,
      16 * 8
    );
    const raw = new Uint8Array(bits);
    const hex = '0123456789abcdef';
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      out += hex[(raw[i] >> 4) & 0x0f] + hex[raw[i] & 0x0f];
    }
    raw.fill(0);
    return out;
  }

  async function deriveHkdfWrapKey(ikmRawOrKey, salt, infoString) {
    const subtle = getSubtle();
    let hkdfKey = ikmRawOrKey;
    if (!isCryptoKey(ikmRawOrKey)) {
      hkdfKey = await importHkdfKey(ikmRawOrKey);
    } else if (ikmRawOrKey.algorithm && ikmRawOrKey.algorithm.name !== 'HKDF') {
      throw SyncCryptoError();
    }
    return subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toU8(salt),
        info: teEncode(infoString)
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function aesGcmEncrypt(key, nonce, plaintext, aadStr) {
    const subtle = getSubtle();
    const ct = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toU8(nonce),
        additionalData: teEncode(aadStr),
        tagLength: TAG_BYTES * 8
      },
      key,
      toU8(plaintext)
    );
    return new Uint8Array(ct);
  }

  async function aesGcmDecrypt(key, nonce, ciphertextAndTag, aadStr) {
    const subtle = getSubtle();
    try {
      const pt = await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: toU8(nonce),
          additionalData: teEncode(aadStr),
          tagLength: TAG_BYTES * 8
        },
        key,
        toU8(ciphertextAndTag)
      );
      return new Uint8Array(pt);
    } catch (e) {
      throw SyncCryptoError();
    }
  }

  function aadKeywrap(accountId, wrapId, wrapKind, keyVersion, formatVersion, kdfParams) {
    assertUuid(accountId);
    assertUuid(wrapId);
    if (wrapKind !== WRAP_KINDS.passphrase && wrapKind !== WRAP_KINDS.recovery) {
      throw SyncCryptoError();
    }
    assertNonNegInt(keyVersion);
    assertFormatVersion(formatVersion);
    return [
      'cs-sync',
      'keywrap',
      accountId,
      wrapId,
      wrapKind,
      String(keyVersion),
      String(formatVersion),
      canonicalJson(kdfParams)
    ].join('|');
  }

  function aadDekwrap(accountId, dekSlot, umkKeyVersion, dekKeyVersion, formatVersion, kdfParams) {
    assertUuid(accountId);
    assertNonNegInt(dekSlot);
    assertNonNegInt(umkKeyVersion);
    assertNonNegInt(dekKeyVersion);
    assertFormatVersion(formatVersion);
    return [
      'cs-sync',
      'dekwrap',
      accountId,
      String(dekSlot),
      String(umkKeyVersion),
      String(dekKeyVersion),
      String(formatVersion),
      canonicalJson(kdfParams)
    ].join('|');
  }

  function aadRecord(accountId, recordId, dekSlot, keyVersion, recordVersion, formatVersion) {
    assertUuid(accountId);
    assertUuid(recordId);
    assertNonNegInt(dekSlot);
    assertNonNegInt(keyVersion);
    assertNonNegInt(recordVersion);
    assertFormatVersion(formatVersion);
    return [
      'cs-sync',
      'record',
      accountId,
      recordId,
      String(dekSlot),
      String(keyVersion),
      String(recordVersion),
      String(formatVersion)
    ].join('|');
  }

  async function wrapUmkWithPassphraseInternal(opts, saltResolver) {
    opts = opts || {};
    const passphrase = assertPassphrase(opts.passphrase);
    const umkRaw = toU8(opts.umkRaw);
    if (umkRaw.length !== KEY_BYTES) throw SyncCryptoError();
    assertUuid(opts.accountId);
    assertUuid(opts.wrapId);
    assertNonNegInt(opts.keyVersion);

    const iterations =
      opts.iterations != null ? opts.iterations : PBKDF2_MIN_ITERATIONS;
    assertPbkdf2Iterations(iterations);
    const salt = saltResolver(opts);
    if (salt.length !== SALT_BYTES) throw SyncCryptoError();

    const kdfParams = {
      alg: 'PBKDF2-SHA-256',
      iterations: iterations,
      salt: bytesToBase64Url(salt)
    };
    const aad = aadKeywrap(
      opts.accountId,
      opts.wrapId,
      WRAP_KINDS.passphrase,
      opts.keyVersion,
      FORMAT_VERSION,
      kdfParams
    );
    const wrapKey = await derivePassphraseWrapKey(passphrase, salt, iterations);
    const nonce = randomBytes(NONCE_BYTES);
    const wrapped = await aesGcmEncrypt(wrapKey, nonce, umkRaw, aad);

    return {
      account_id: opts.accountId,
      wrap_id: opts.wrapId,
      wrap_kind: WRAP_KINDS.passphrase,
      kdf_params: kdfParams,
      format_version: FORMAT_VERSION,
      key_version: opts.keyVersion,
      nonce: copyBytes(nonce),
      wrapped_umk: copyBytes(wrapped)
    };
  }

  async function wrapUmkWithPassphrase(opts) {
    return wrapUmkWithPassphraseInternal(opts, resolveFreshSalt);
  }

  async function wrapUmkWithRecoveryInternal(opts, saltResolver) {
    opts = opts || {};
    const umkRaw = toU8(opts.umkRaw);
    if (umkRaw.length !== KEY_BYTES) throw SyncCryptoError();
    const recoveryBytes = toU8(opts.recoveryBytes);
    if (recoveryBytes.length !== KEY_BYTES) throw SyncCryptoError();
    assertUuid(opts.accountId);
    assertUuid(opts.wrapId);
    assertNonNegInt(opts.keyVersion);

    const salt = saltResolver(opts);
    if (salt.length !== SALT_BYTES) throw SyncCryptoError();

    const kdfParams = { salt: bytesToBase64Url(salt) };
    const aad = aadKeywrap(
      opts.accountId,
      opts.wrapId,
      WRAP_KINDS.recovery,
      opts.keyVersion,
      FORMAT_VERSION,
      kdfParams
    );
    const wrapKey = await deriveHkdfWrapKey(recoveryBytes, salt, HKDF_INFO.recovery);
    const nonce = randomBytes(NONCE_BYTES);
    const wrapped = await aesGcmEncrypt(wrapKey, nonce, umkRaw, aad);

    return {
      account_id: opts.accountId,
      wrap_id: opts.wrapId,
      wrap_kind: WRAP_KINDS.recovery,
      kdf_params: kdfParams,
      format_version: FORMAT_VERSION,
      key_version: opts.keyVersion,
      nonce: copyBytes(nonce),
      wrapped_umk: copyBytes(wrapped)
    };
  }

  async function wrapUmkWithRecovery(opts) {
    return wrapUmkWithRecoveryInternal(opts, resolveFreshSalt);
  }

  async function unwrapUmkRawWithPassphrase(row, passphrase) {
    const p = assertPassphrase(passphrase);
    if (!row || row.wrap_kind !== WRAP_KINDS.passphrase) throw SyncCryptoError();
    assertFormatVersion(row.format_version);
    const nonce = assertNonce(row.nonce);
    const wrapped = assertCipherOrTag(row.wrapped_umk);
    const kdf = row.kdf_params;
    assertPassphraseKdfParams(kdf);
    const iterations = kdf.iterations;
    const salt = base64UrlToBytes(kdf.salt);
    if (salt.length !== SALT_BYTES) throw SyncCryptoError();
    const aad = aadKeywrap(
      row.account_id,
      row.wrap_id,
      WRAP_KINDS.passphrase,
      row.key_version,
      row.format_version,
      {
        alg: 'PBKDF2-SHA-256',
        iterations: iterations,
        salt: kdf.salt
      }
    );
    const wrapKey = await derivePassphraseWrapKey(p, salt, iterations);
    const raw = await aesGcmDecrypt(wrapKey, nonce, wrapped, aad);
    if (raw.length !== KEY_BYTES) throw SyncCryptoError();
    return raw;
  }

  async function unwrapUmkWithPassphrase(row, passphrase) {
    let raw = null;
    try {
      raw = await unwrapUmkRawWithPassphrase(row, passphrase);
      return await importHkdfKey(raw);
    } catch (e) {
      if (e && e.name === 'SyncCryptoError') throw e;
      throw SyncCryptoError();
    } finally {
      if (raw) raw.fill(0);
    }
  }

  async function unwrapUmkRawWithRecovery(row, recoveryInput) {
    if (!row || row.wrap_kind !== WRAP_KINDS.recovery) throw SyncCryptoError();
    assertFormatVersion(row.format_version);
    const nonce = assertNonce(row.nonce);
    const wrapped = assertCipherOrTag(row.wrapped_umk);
    let recoveryBytes;
    let owned = false;
    if (typeof recoveryInput === 'string') {
      recoveryBytes = await decodeRecoveryKey(recoveryInput);
      owned = true;
    } else {
      recoveryBytes = toU8(recoveryInput);
      if (recoveryBytes.length !== KEY_BYTES) throw SyncCryptoError();
    }
    try {
      const kdf = row.kdf_params;
      assertSaltOnlyKdfParams(kdf);
      const salt = base64UrlToBytes(kdf.salt);
      if (salt.length !== SALT_BYTES) throw SyncCryptoError();
      const aad = aadKeywrap(
        row.account_id,
        row.wrap_id,
        WRAP_KINDS.recovery,
        row.key_version,
        row.format_version,
        { salt: kdf.salt }
      );
      const wrapKey = await deriveHkdfWrapKey(recoveryBytes, salt, HKDF_INFO.recovery);
      const raw = await aesGcmDecrypt(wrapKey, nonce, wrapped, aad);
      if (raw.length !== KEY_BYTES) throw SyncCryptoError();
      return raw;
    } finally {
      if (owned && recoveryBytes && recoveryBytes.fill) recoveryBytes.fill(0);
    }
  }

  async function unwrapUmkWithRecovery(row, recoveryInput) {
    let raw = null;
    try {
      raw = await unwrapUmkRawWithRecovery(row, recoveryInput);
      return await importHkdfKey(raw);
    } catch (e) {
      if (e && e.name === 'SyncCryptoError') throw e;
      throw SyncCryptoError();
    } finally {
      if (raw) raw.fill(0);
    }
  }

  async function wrapDekInternal(opts, saltResolver) {
    opts = opts || {};
    const dekRaw = toU8(opts.dekRaw);
    if (dekRaw.length !== KEY_BYTES) throw SyncCryptoError();
    if (!isCryptoKey(opts.umk)) throw SyncCryptoError();
    assertUuid(opts.accountId);
    assertNonNegInt(opts.dekSlot);
    assertNonNegInt(opts.umkKeyVersion);
    assertNonNegInt(opts.dekKeyVersion);

    const salt = saltResolver(opts);
    if (salt.length !== SALT_BYTES) throw SyncCryptoError();
    const kdfParams = { salt: bytesToBase64Url(salt) };
    const aad = aadDekwrap(
      opts.accountId,
      opts.dekSlot,
      opts.umkKeyVersion,
      opts.dekKeyVersion,
      FORMAT_VERSION,
      kdfParams
    );
    const wrapKey = await deriveHkdfWrapKey(opts.umk, salt, HKDF_INFO.dek);
    const nonce = randomBytes(NONCE_BYTES);
    const wrapped = await aesGcmEncrypt(wrapKey, nonce, dekRaw, aad);

    return {
      account_id: opts.accountId,
      dek_slot: opts.dekSlot,
      umk_key_version: opts.umkKeyVersion,
      dek_key_version: opts.dekKeyVersion,
      format_version: FORMAT_VERSION,
      kdf_params: kdfParams,
      nonce: copyBytes(nonce),
      wrapped_dek: copyBytes(wrapped)
    };
  }

  async function wrapDek(opts) {
    return wrapDekInternal(opts, resolveFreshSalt);
  }

  async function unwrapDekRaw(row, umk) {
    if (!row || !isCryptoKey(umk)) throw SyncCryptoError();
    assertFormatVersion(row.format_version);
    const nonce = assertNonce(row.nonce);
    const wrapped = assertCipherOrTag(row.wrapped_dek);
    const kdf = row.kdf_params;
    assertSaltOnlyKdfParams(kdf);
    const salt = base64UrlToBytes(kdf.salt);
    if (salt.length !== SALT_BYTES) throw SyncCryptoError();
    const aad = aadDekwrap(
      row.account_id,
      row.dek_slot,
      row.umk_key_version,
      row.dek_key_version,
      row.format_version,
      { salt: kdf.salt }
    );
    const wrapKey = await deriveHkdfWrapKey(umk, salt, HKDF_INFO.dek);
    const raw = await aesGcmDecrypt(wrapKey, nonce, wrapped, aad);
    if (raw.length !== KEY_BYTES) throw SyncCryptoError();
    return raw;
  }

  async function unwrapDek(row, umk) {
    let raw = null;
    try {
      raw = await unwrapDekRaw(row, umk);
      return await importAesGcmKey(raw, false);
    } catch (e) {
      if (e && e.name === 'SyncCryptoError') throw e;
      throw SyncCryptoError();
    } finally {
      if (raw) raw.fill(0);
    }
  }

  function padEnvelope(jsonBytes) {
    const len = jsonBytes.length;
    if (len > MAX_ENVELOPE_BYTES) throw SyncCryptoError();
    const total = len + 4;
    let bucket = 0;
    for (let i = 0; i < PAD_BUCKETS.length; i++) {
      if (total <= PAD_BUCKETS[i]) {
        bucket = PAD_BUCKETS[i];
        break;
      }
    }
    if (!bucket) throw SyncCryptoError();
    const out = new Uint8Array(bucket);
    out[0] = (len >>> 24) & 0xff;
    out[1] = (len >>> 16) & 0xff;
    out[2] = (len >>> 8) & 0xff;
    out[3] = len & 0xff;
    out.set(jsonBytes, 4);
    return out;
  }

  function unpadEnvelope(padded) {
    const u8 = toU8(padded);
    if (PAD_BUCKETS.indexOf(u8.length) === -1) throw SyncCryptoError();
    const len = ((u8[0] << 24) | (u8[1] << 16) | (u8[2] << 8) | u8[3]) >>> 0;
    if (len > MAX_ENVELOPE_BYTES || len + 4 > u8.length) throw SyncCryptoError();
    for (let i = 4 + len; i < u8.length; i++) {
      if (u8[i] !== 0) throw SyncCryptoError();
    }
    return u8.subarray(4, 4 + len);
  }

  async function encryptRecord(opts) {
    opts = opts || {};
    if (!isCryptoKey(opts.dek)) throw SyncCryptoError();
    assertUuid(opts.accountId);
    assertUuid(opts.recordId);
    assertNonNegInt(opts.dekSlot);
    assertNonNegInt(opts.keyVersion);
    assertNonNegInt(opts.recordVersion);
    if (typeof opts.recordType !== 'string' || !opts.recordType) throw SyncCryptoError();
    assertNonNegInt(opts.schemaVersion);

    const envelope = {
      record_type: opts.recordType,
      schema_version: opts.schemaVersion,
      payload: opts.payload === undefined ? null : opts.payload
    };
    assertJsonSafeValue(envelope);
    let jsonStr;
    try {
      jsonStr = JSON.stringify(envelope);
    } catch (e) {
      throw SyncCryptoError();
    }
    if (typeof jsonStr !== 'string') throw SyncCryptoError();
    const jsonBytes = teEncode(jsonStr);
    const padded = padEnvelope(jsonBytes);
    const aad = aadRecord(
      opts.accountId,
      opts.recordId,
      opts.dekSlot,
      opts.keyVersion,
      opts.recordVersion,
      FORMAT_VERSION
    );
    const nonce = randomBytes(NONCE_BYTES);
    const ciphertext = await aesGcmEncrypt(opts.dek, nonce, padded, aad);

    return {
      account_id: opts.accountId,
      record_id: opts.recordId,
      dek_slot: opts.dekSlot,
      key_version: opts.keyVersion,
      record_version: opts.recordVersion,
      format_version: FORMAT_VERSION,
      nonce: copyBytes(nonce),
      ciphertext: copyBytes(ciphertext)
    };
  }

  async function decryptRecord(row, dek, opts) {
    opts = opts || {};
    try {
      if (!row || !isCryptoKey(dek)) throw SyncCryptoError();
      assertFormatVersion(row.format_version);
      const nonce = assertNonce(row.nonce);
      const ciphertext = assertCipherOrTag(row.ciphertext);
      const aad = aadRecord(
        row.account_id,
        row.record_id,
        row.dek_slot,
        row.key_version,
        row.record_version,
        row.format_version
      );
      const padded = await aesGcmDecrypt(dek, nonce, ciphertext, aad);
      const jsonBytes = unpadEnvelope(padded);
      let envelope;
      try {
        envelope = JSON.parse(tdDecode(jsonBytes));
      } catch (e) {
        throw SyncCryptoError();
      }
      if (!envelope || typeof envelope.record_type !== 'string') throw SyncCryptoError();
      const slotMap = opts.slotToRecordType;
      if (!isPlainObject(slotMap) || Object.keys(slotMap).length === 0) {
        throw SyncCryptoError();
      }
      const slotKey = String(row.dek_slot);
      if (!Object.prototype.hasOwnProperty.call(slotMap, slotKey)) {
        throw SyncCryptoError();
      }
      if (slotMap[slotKey] !== envelope.record_type) {
        throw SyncCryptoError();
      }
      return {
        record_type: envelope.record_type,
        schema_version: envelope.schema_version,
        payload: envelope.payload
      };
    } catch (e) {
      if (e && e.name === 'SyncCryptoError') throw e;
      throw SyncCryptoError();
    }
  }

  async function routineRotateUmk(opts) {
    opts = opts || {};
    assertUuid(opts.accountId);
    assertNonNegInt(opts.newKeyVersion);
    const umkRaw = randomBytes(KEY_BYTES);
    const opened = [];
    try {
      const umk = await importHkdfKey(umkRaw);
      const umkWraps = [];
      const wrapInputs = opts.umkWraps || [];
      for (let i = 0; i < wrapInputs.length; i++) {
        const w = wrapInputs[i];
        if (w.wrapKind === WRAP_KINDS.passphrase || w.wrap_kind === WRAP_KINDS.passphrase) {
          umkWraps.push(
            await wrapUmkWithPassphrase({
              umkRaw: umkRaw,
              passphrase: w.passphrase,
              accountId: opts.accountId,
              wrapId: w.wrapId || w.wrap_id,
              keyVersion: opts.newKeyVersion
            })
          );
        } else if (w.wrapKind === WRAP_KINDS.recovery || w.wrap_kind === WRAP_KINDS.recovery) {
          umkWraps.push(
            await wrapUmkWithRecovery({
              umkRaw: umkRaw,
              recoveryBytes: w.recoveryBytes || w.recovery_bytes,
              accountId: opts.accountId,
              wrapId: w.wrapId || w.wrap_id,
              keyVersion: opts.newKeyVersion
            })
          );
        } else {
          throw SyncCryptoError();
        }
      }

      const dekWraps = [];
      const deks = opts.deks || opts.dekWraps || [];
      const currentUmk = opts.currentUmk || opts.umk;
      const seenDekGens = Object.create(null);
      for (let i = 0; i < deks.length; i++) {
        const d = deks[i];
        let dekRaw;
        let dekSlot;
        let dekKeyVersion;
        if (d && (d.dekRaw || d.dek_raw)) {
          dekRaw = toU8(d.dekRaw || d.dek_raw);
          dekSlot = d.dekSlot != null ? d.dekSlot : d.dek_slot;
          dekKeyVersion = d.dekKeyVersion != null ? d.dekKeyVersion : d.dek_key_version;
        } else if (d && (d.wrapped_dek || d.wrap)) {
          const wrap = d.wrapped_dek ? d : d.wrap;
          if (wrap.account_id !== opts.accountId) throw SyncCryptoError();
          dekRaw = await unwrapDekRaw(wrap, currentUmk);
          opened.push(dekRaw);
          dekSlot = wrap.dek_slot;
          dekKeyVersion = wrap.dek_key_version;
        } else {
          throw SyncCryptoError();
        }
        assertNonNegInt(dekSlot);
        assertNonNegInt(dekKeyVersion);
        const genKey = dekSlot + '|' + dekKeyVersion;
        if (seenDekGens[genKey]) throw SyncCryptoError();
        seenDekGens[genKey] = true;
        dekWraps.push(
          await wrapDek({
            dekRaw: dekRaw,
            umk: umk,
            accountId: opts.accountId,
            dekSlot: dekSlot,
            umkKeyVersion: opts.newKeyVersion,
            dekKeyVersion: dekKeyVersion
          })
        );
      }

      return {
        umk: umk,
        umkKeyVersion: opts.newKeyVersion,
        umkWraps: umkWraps,
        dekWraps: dekWraps
      };
    } finally {
      umkRaw.fill(0);
      for (let i = 0; i < opened.length; i++) opened[i].fill(0);
    }
  }

  async function compromiseRotate(opts) {
    opts = opts || {};
    assertUuid(opts.accountId);
    assertNonNegInt(opts.newUmkKeyVersion);
    assertNonNegInt(opts.newDekKeyVersion);

    const umkRaw = randomBytes(KEY_BYTES);
    const opened = [];
    try {
      const umk = await importHkdfKey(umkRaw);

      const umkWraps = [];
      const wrapInputs = opts.umkWraps || [];
      for (let i = 0; i < wrapInputs.length; i++) {
        const w = wrapInputs[i];
        if (w.wrapKind === WRAP_KINDS.passphrase || w.wrap_kind === WRAP_KINDS.passphrase) {
          umkWraps.push(
            await wrapUmkWithPassphrase({
              umkRaw: umkRaw,
              passphrase: w.passphrase,
              accountId: opts.accountId,
              wrapId: w.wrapId || w.wrap_id,
              keyVersion: opts.newUmkKeyVersion
            })
          );
        } else if (w.wrapKind === WRAP_KINDS.recovery || w.wrap_kind === WRAP_KINDS.recovery) {
          umkWraps.push(
            await wrapUmkWithRecovery({
              umkRaw: umkRaw,
              recoveryBytes: w.recoveryBytes || w.recovery_bytes,
              accountId: opts.accountId,
              wrapId: w.wrapId || w.wrap_id,
              keyVersion: opts.newUmkKeyVersion
            })
          );
        } else {
          throw SyncCryptoError();
        }
      }

      const dekWraps = [];
      const recordsOut = [];
      const slots = opts.slots || [];
      const newDeks = {};
      const seenSlots = Object.create(null);

      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const dekSlot = slot.dekSlot != null ? slot.dekSlot : slot.dek_slot;
        assertNonNegInt(dekSlot);
        if (seenSlots[dekSlot]) throw SyncCryptoError();
        seenSlots[dekSlot] = true;
        const dekRaw = randomBytes(KEY_BYTES);
        opened.push(dekRaw);
        const dek = await importAesGcmKey(dekRaw, false);
        newDeks[dekSlot] = dek;

        dekWraps.push(
          await wrapDek({
            dekRaw: dekRaw,
            umk: umk,
            accountId: opts.accountId,
            dekSlot: dekSlot,
            umkKeyVersion: opts.newUmkKeyVersion,
            dekKeyVersion: opts.newDekKeyVersion
          })
        );

        const rows = slot.records || [];
        for (let j = 0; j < rows.length; j++) {
          const old = rows[j];
          if (!old || !old.row) throw SyncCryptoError();
          if (old.row.account_id !== opts.accountId) throw SyncCryptoError();
          if (old.row.dek_slot !== dekSlot) throw SyncCryptoError();
          const decrypted = await decryptRecord(old.row, old.dek, {
            slotToRecordType: opts.slotToRecordType
          });
          const newRow = await encryptRecord({
            dek: dek,
            accountId: opts.accountId,
            recordId: old.row.record_id,
            dekSlot: dekSlot,
            keyVersion: opts.newDekKeyVersion,
            recordVersion: old.row.record_version + 1,
            recordType: decrypted.record_type,
            schemaVersion: decrypted.schema_version,
            payload: decrypted.payload
          });
          recordsOut.push(newRow);
        }
      }

      return {
        umk: umk,
        umkKeyVersion: opts.newUmkKeyVersion,
        dekKeyVersion: opts.newDekKeyVersion,
        deks: newDeks,
        umkWraps: umkWraps,
        dekWraps: dekWraps,
        records: recordsOut
      };
    } finally {
      umkRaw.fill(0);
      for (let i = 0; i < opened.length; i++) opened[i].fill(0);
    }
  }

  function createKeyRing(opts) {
    opts = opts || {};
    const idleMs =
      opts.idleMs != null ? opts.idleMs : DEFAULT_IDLE_LOCK_MS;
    if (!Number.isFinite(idleMs) || idleMs < 0) throw SyncCryptoError();
    const nowFn =
      typeof opts.now === 'function'
        ? opts.now
        : function () {
            return Date.now();
          };

    let locked = true;
    let umk = null;
    let deks = Object.create(null);
    let lastTouch = 0;
    const lockListeners = [];
    let lockEventFired = false;

    function fireLock() {
      if (lockEventFired) return;
      lockEventFired = true;
      for (let i = 0; i < lockListeners.length; i++) {
        try {
          lockListeners[i]();
        } catch (e) {
          /* ignore listener errors */
        }
      }
    }

    function ensureUnlocked() {
      if (locked) throw SyncCryptoError();
      if (nowFn() - lastTouch >= idleMs) {
        lock();
        throw SyncCryptoError();
      }
    }

    function unlock(state) {
      state = state || {};
      if (!isCryptoKey(state.umk)) throw SyncCryptoError();
      const nextDeks = Object.create(null);
      const incoming = state.deks || {};
      const keys = Object.keys(incoming);
      for (let i = 0; i < keys.length; i++) {
        const slot = Number(keys[i]);
        assertNonNegInt(slot);
        if (!isCryptoKey(incoming[keys[i]])) throw SyncCryptoError();
        nextDeks[slot] = incoming[keys[i]];
      }
      // Optional lastTouch restores a prior idle window (session restore).
      // Omit it for a fresh unlock, which starts idle from now.
      let nextTouch = nowFn();
      if (state.lastTouch != null) {
        if (
          typeof state.lastTouch !== 'number' ||
          !Number.isFinite(state.lastTouch) ||
          state.lastTouch > nextTouch
        ) {
          throw SyncCryptoError();
        }
        nextTouch = state.lastTouch;
      }
      umk = state.umk;
      deks = nextDeks;
      locked = false;
      lockEventFired = false;
      lastTouch = nextTouch;
    }

    function getUmk() {
      ensureUnlocked();
      return umk;
    }

    function getDek(slot) {
      ensureUnlocked();
      assertNonNegInt(slot);
      const k = deks[slot];
      if (!k) throw SyncCryptoError();
      return k;
    }

    function touch() {
      ensureUnlocked();
      lastTouch = nowFn();
    }

    function lock() {
      const wasLocked = locked;
      locked = true;
      umk = null;
      deks = Object.create(null);
      lastTouch = 0;
      if (!wasLocked) fireLock();
    }

    function isLocked() {
      if (!locked && nowFn() - lastTouch >= idleMs) {
        lock();
      }
      return locked;
    }

    function onLock(cb) {
      if (typeof cb !== 'function') throw SyncCryptoError();
      lockListeners.push(cb);
    }

    return {
      unlock: unlock,
      getUmk: getUmk,
      getDek: getDek,
      touch: touch,
      lock: lock,
      isLocked: isLocked,
      onLock: onLock
    };
  }

  // Expose AAD builders for frozen vector tests (read-only helpers)
  function buildKeywrapAad(accountId, wrapId, wrapKind, keyVersion, formatVersion, kdfParams) {
    return aadKeywrap(accountId, wrapId, wrapKind, keyVersion, formatVersion, kdfParams);
  }
  function buildDekwrapAad(accountId, dekSlot, umkKeyVersion, dekKeyVersion, formatVersion, kdfParams) {
    return aadDekwrap(accountId, dekSlot, umkKeyVersion, dekKeyVersion, formatVersion, kdfParams);
  }
  function buildRecordAad(accountId, recordId, dekSlot, keyVersion, recordVersion, formatVersion) {
    return aadRecord(accountId, recordId, dekSlot, keyVersion, recordVersion, formatVersion);
  }

  CSI.syncCrypto = {
    FORMAT_VERSION: FORMAT_VERSION,
    PBKDF2_MIN_ITERATIONS: PBKDF2_MIN_ITERATIONS,
    PBKDF2_MAX_ITERATIONS: PBKDF2_MAX_ITERATIONS,
    SALT_BYTES: SALT_BYTES,
    NONCE_BYTES: NONCE_BYTES,
    TAG_BYTES: TAG_BYTES,
    KEY_BYTES: KEY_BYTES,
    MIN_PASSPHRASE_CHARS: MIN_PASSPHRASE_CHARS,
    PAD_BUCKETS: PAD_BUCKETS.slice(),
    DEFAULT_IDLE_LOCK_MS: DEFAULT_IDLE_LOCK_MS,
    SyncCryptoError: SyncCryptoError,
    canonicalJson: canonicalJson,
    assertPassphrase: assertPassphrase,
    generateUmk: generateUmk,
    generateDek: generateDek,
    generateRecoveryKey: generateRecoveryKey,
    encodeRecoveryKey: encodeRecoveryKey,
    decodeRecoveryKey: decodeRecoveryKey,
    wrapUmkWithPassphrase: wrapUmkWithPassphrase,
    wrapUmkWithRecovery: wrapUmkWithRecovery,
    unwrapUmkWithPassphrase: unwrapUmkWithPassphrase,
    unwrapUmkWithRecovery: unwrapUmkWithRecovery,
    wrapDek: wrapDek,
    unwrapDek: unwrapDek,
    unwrapDekRaw: unwrapDekRaw,
    unwrapUmkRawWithPassphrase: unwrapUmkRawWithPassphrase,
    unwrapUmkRawWithRecovery: unwrapUmkRawWithRecovery,
    encryptRecord: encryptRecord,
    decryptRecord: decryptRecord,
    routineRotateUmk: routineRotateUmk,
    compromiseRotate: compromiseRotate,
    createKeyRing: createKeyRing,
    deriveAuthProof: deriveAuthProof,
    deriveAuthSubject: deriveAuthSubject,
    // Test helpers for frozen AAD vectors
    _aad: {
      keywrap: buildKeywrapAad,
      dekwrap: buildDekwrapAad,
      record: buildRecordAad
    },
    // Test-only wrap helpers that may accept a caller-supplied salt.
    // Production wrap/rotation entry points always generate a fresh CSPRNG salt.
    _testOnly: {
      wrapUmkWithPassphrase: function (opts) {
        return wrapUmkWithPassphraseInternal(opts, resolveSaltForTest);
      },
      wrapUmkWithRecovery: function (opts) {
        return wrapUmkWithRecoveryInternal(opts, resolveSaltForTest);
      },
      wrapDek: function (opts) {
        return wrapDekInternal(opts, resolveSaltForTest);
      }
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
