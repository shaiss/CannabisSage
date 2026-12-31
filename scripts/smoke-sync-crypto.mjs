#!/usr/bin/env node
globalThis.__CSI_SYNC_TEST_HOOKS__ = true;
/**
 * Headless checks for extension/lib/csi-sync-crypto.js (WebCrypto via Node).
 * Run: node scripts/smoke-sync-crypto.mjs
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';
import { webcrypto } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const ext = path.join(root, 'extension');
const libPath = path.join(ext, 'lib/csi-sync-crypto.js');

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const WRAP_ID = '22222222-2222-4222-8222-222222222222';
const RECORD_ID = '33333333-3333-4333-8333-333333333333';
const PASSPHRASE = 'correct horse battery staple!!'; // >= 14 code points

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

async function assertRejects(fn, msg) {
  let threw = false;
  try {
    await fn();
  } catch (e) {
    threw = true;
    assert(e && e.name === 'SyncCryptoError', msg || `expected SyncCryptoError, got ${e && e.name}: ${e && e.message}`);
  }
  assert(threw, msg || 'expected throw');
}

function bytesEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function flipByte(u8, index) {
  const out = new Uint8Array(u8);
  out[index] = (out[index] + 1) & 0xff;
  return out;
}

function loadModule(clock) {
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
    __CSI_SYNC_TEST_HOOKS__: true,
    globalThis: null
  };
  sandbox.globalThis = sandbox;
  if (clock) {
    // Optional: expose clock via Date if needed; key ring uses injected now()
  }
  const code = fs.readFileSync(libPath, 'utf8');
  vm.runInContext(code, vm.createContext(sandbox), { filename: 'csi-sync-crypto.js' });
  assert(sandbox.CSI && sandbox.CSI.syncCrypto, 'CSI.syncCrypto missing after load');
  assert(!sandbox.chrome, 'chrome must not be present');
  assert(typeof sandbox.fetch !== 'function', 'fetch must not be present');
  return sandbox.CSI.syncCrypto;
}

async function main() {
  // -------------------------------------------------------------------------
  // 1. Load alone
  // -------------------------------------------------------------------------
  {
    const sandbox = {
      console,
      crypto: webcrypto,
      CryptoKey: webcrypto.CryptoKey,
      TextEncoder,
      TextDecoder,
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      Buffer,
      __CSI_SYNC_TEST_HOOKS__: true,
      globalThis: null
    };
    sandbox.globalThis = sandbox;
    assert(sandbox.CSI === undefined, 'no CSI before load');
    const code = fs.readFileSync(libPath, 'utf8');
    vm.runInContext(code, vm.createContext(sandbox), { filename: 'csi-sync-crypto.js' });
    assert(sandbox.CSI.syncCrypto, 'exposes CSI.syncCrypto without CSI core');
    assert(!('chrome' in sandbox) || sandbox.chrome === undefined, 'no chrome');
  }

  const sc = loadModule();
  const subtle = webcrypto.subtle;

  // Frozen AAD vectors
  {
    const saltB64 = 'AAAAAAAAAAAAAAAAAAAAAA'; // 16 zero bytes, base64url no pad
    const keywrap = sc._aad.keywrap(
      ACCOUNT,
      WRAP_ID,
      'passphrase',
      1,
      1,
      { alg: 'PBKDF2-SHA-256', iterations: 600000, salt: saltB64 }
    );
    assert(
      keywrap ===
        `cs-sync|keywrap|${ACCOUNT}|${WRAP_ID}|passphrase|1|1|{"alg":"PBKDF2-SHA-256","iterations":600000,"salt":"${saltB64}"}`,
      'frozen UMK wrap AAD'
    );

    const dekwrap = sc._aad.dekwrap(ACCOUNT, 0, 2, 1, 1, { salt: saltB64 });
    assert(
      dekwrap === `cs-sync|dekwrap|${ACCOUNT}|0|2|1|1|{"salt":"${saltB64}"}`,
      'frozen DEK wrap AAD'
    );

    const record = sc._aad.record(ACCOUNT, RECORD_ID, 0, 1, 7, 1);
    assert(
      record === `cs-sync|record|${ACCOUNT}|${RECORD_ID}|0|1|7|1`,
      'frozen record AAD'
    );
  }

  // -------------------------------------------------------------------------
  // 2. Passphrase wrap round trip
  // -------------------------------------------------------------------------
  const umkRaw = webcrypto.getRandomValues(new Uint8Array(32));
  const passWrap = await sc.wrapUmkWithPassphrase({
    umkRaw,
    passphrase: PASSPHRASE,
    accountId: ACCOUNT,
    wrapId: WRAP_ID,
    keyVersion: 1
  });
  assert(passWrap.nonce.length === 12, 'passphrase nonce 12 bytes');
  assert(passWrap.wrapped_umk.length === 32 + 16, 'wrapped_umk = 32+16');
  assert(passWrap.wrap_kind === 'passphrase', 'wrap_kind passphrase');
  assert(passWrap.kdf_params.alg === 'PBKDF2-SHA-256', 'kdf alg');
  assert(passWrap.kdf_params.iterations === 600000, 'kdf iterations');
  assert(typeof passWrap.kdf_params.salt === 'string', 'salt b64url string');
  assert(!passWrap.kdf_params.salt.includes('='), 'salt unpadded');

  const umk = await sc.unwrapUmkWithPassphrase(passWrap, PASSPHRASE);
  // UMK works: wrap a DEK with it
  const dekRaw = webcrypto.getRandomValues(new Uint8Array(32));
  const dekWrap0 = await sc.wrapDek({
    dekRaw,
    umk,
    accountId: ACCOUNT,
    dekSlot: 0,
    umkKeyVersion: 1,
    dekKeyVersion: 1
  });
  assert(dekWrap0.umk_key_version === 1 && dekWrap0.dek_key_version === 1, 'version fields');

  // -------------------------------------------------------------------------
  // 3. Recovery wrap round trip
  // -------------------------------------------------------------------------
  const recovery = await sc.generateRecoveryKey();
  assert(recovery.keyBytes.length === 32, 'recovery key 32 bytes');
  assert(typeof recovery.display === 'string' && recovery.display.length > 0, 'recovery display');

    const decoded = await sc.decodeRecoveryKey(recovery.display.toLowerCase().replace(/-/g, ' '));
    assert(bytesEq(decoded, recovery.keyBytes), 'decode case/separator tolerant');
    await assertRejects(async () => {
      await sc.decodeRecoveryKey(recovery.display + 'AAAA');
    }, 'recovery decoder rejects trailing data');

  const recWrap = await sc.wrapUmkWithRecovery({
    umkRaw,
    recoveryBytes: recovery.keyBytes,
    accountId: ACCOUNT,
    wrapId: WRAP_ID,
    keyVersion: 1
  });
  assert(recWrap.wrap_kind === 'recovery', 'recovery wrap_kind');
  assert(recWrap.nonce.length === 12, 'recovery nonce');
  assert(recWrap.wrapped_umk.length === 48, 'recovery wrapped length');

  const umkFromRec = await sc.unwrapUmkWithRecovery(recWrap, recovery.display);
  // Same material: both can wrap DEK successfully with same dekRaw producing decryptable wraps
  const dekFromRecWrap = await sc.wrapDek({
    dekRaw,
    umk: umkFromRec,
    accountId: ACCOUNT,
    dekSlot: 0,
    umkKeyVersion: 1,
    dekKeyVersion: 1
  });
  const dekUnwrapped = await sc.unwrapDek(dekFromRecWrap, umkFromRec);
  assert(dekUnwrapped, 'dek unwrap via recovery umk');

  // -------------------------------------------------------------------------
  // 4. DEK wrap round trip (both version fields)
  // -------------------------------------------------------------------------
  const dekWrap = await sc.wrapDek({
    dekRaw,
    umk,
    accountId: ACCOUNT,
    dekSlot: 0,
    umkKeyVersion: 2,
    dekKeyVersion: 1
  });
  assert(dekWrap.umk_key_version === 2, 'umk_key_version stored');
  assert(dekWrap.dek_key_version === 1, 'dek_key_version stored');
  assert(dekWrap.nonce.length === 12, 'dek nonce');
  assert(dekWrap.wrapped_dek.length === 48, 'wrapped_dek length');
  const dek = await sc.unwrapDek(dekWrap, umk);
  assert(dek, 'dek round trip');

  // -------------------------------------------------------------------------
  // 5. Row round trip and padding
  // -------------------------------------------------------------------------
  const slotToRecordType = { 0: 'taste_profile' };

  async function encryptSize(payloadObj) {
    return sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: payloadObj
    });
  }

  // Exact boundaries: envelope JSON of length 1020 and 1021 (bucket = length+4)
  // Build payloads that yield target JSON byte lengths.
  function envelopeBytes(payload) {
    return new TextEncoder().encode(
      JSON.stringify({
        record_type: 'taste_profile',
        schema_version: 2,
        payload
      })
    ).length;
  }

  // Find a payload that hits exact envelope sizes near boundaries
  function payloadForEnvelopeLen(target) {
    // Base envelope without pad: {"record_type":"taste_profile","schema_version":2,"payload":{}}
    const base = envelopeBytes({});
    if (target < base) throw new Error('target too small');
    const need = target - base;
    // Adding "x":"<str>" increases size; simpler: payload as string of known length
    // Use payload: "..." where quotes add 2 + content
    // Actually change approach: payload is a string S; JSON adds quotes around S
    // total = prefix + JSON.stringify(S) + suffix
    // Easier: binary search string length
    let lo = 0;
    let hi = target;
    let best = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const p = 'a'.repeat(mid);
      const n = envelopeBytes(p);
      if (n === target) {
        best = p;
        break;
      }
      if (n < target) lo = mid + 1;
      else hi = mid - 1;
    }
    if (!best) {
      // try object with pad field
      for (let n = 0; n < 10000; n++) {
        const p = { p: 'a'.repeat(n) };
        if (envelopeBytes(p) === target) return p;
      }
      throw new Error(`could not hit envelope length ${target}`);
    }
    return best;
  }

  const p1020 = payloadForEnvelopeLen(1020);
  const p1021 = payloadForEnvelopeLen(1021);
  assert(envelopeBytes(p1020) === 1020, '1020 envelope');
  assert(envelopeBytes(p1021) === 1021, '1021 envelope');

  const row1020 = await encryptSize(p1020);
  assert(row1020.ciphertext.length === 1024 + 16, '1020 -> 1KiB bucket + tag');
  const row1021 = await encryptSize(p1021);
  assert(row1021.ciphertext.length === 4096 + 16, '1021 -> 4KiB bucket + tag');

  const dec1020 = await sc.decryptRecord(row1020, dek, { slotToRecordType });
  assert(dec1020.record_type === 'taste_profile', 'record_type from envelope');
  assert(JSON.stringify(dec1020.payload) === JSON.stringify(p1020), 'payload 1020');

  const floatRow = await encryptSize({ rating: 4.5, budget: 12.25 });
  const floatDec = await sc.decryptRecord(floatRow, dek, { slotToRecordType });
  assert(floatDec.payload.rating === 4.5 && floatDec.payload.budget === 12.25, 'decimal payload round trip');

  // 4 KiB and 16 KiB and 64 KiB buckets via larger payloads
  const p4k = payloadForEnvelopeLen(4000);
  const row4k = await encryptSize(p4k);
  assert(row4k.ciphertext.length === 4096 + 16, '4KiB bucket');

  const p16k = payloadForEnvelopeLen(16000);
  const row16k = await encryptSize(p16k);
  assert(row16k.ciphertext.length === 16384 + 16, '16KiB bucket');

  const p64k = payloadForEnvelopeLen(65000);
  const row64k = await encryptSize(p64k);
  assert(row64k.ciphertext.length === 65536 + 16, '64KiB bucket');

  await assertRejects(async () => {
    await encryptSize(payloadForEnvelopeLen(65533)); // 65533+4 > 65536
  }, 'oversize rejected');

  // Also reject clear oversize via huge string
  await assertRejects(async () => {
    await encryptSize('x'.repeat(70000));
  }, 'huge payload rejected');

  await assertRejects(async () => {
    await sc.decryptRecord(row1020, dek, { slotToRecordType: { 0: 'other_type' } });
  }, 'record_type / dek_slot mismatch');

  await assertRejects(async () => {
    await sc.decryptRecord(row1020, dek);
  }, 'decryptRecord requires slotToRecordType');

  await assertRejects(async () => {
    await sc.decryptRecord(row1020, dek, { slotToRecordType: {} });
  }, 'decryptRecord rejects empty slotToRecordType');

  await assertRejects(async () => {
    await sc.decryptRecord(row1020, dek, { slotToRecordType: { 1: 'taste_profile' } });
  }, 'decryptRecord rejects missing dek_slot in map');

  await assertRejects(async () => {
    await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { bad: Number.NaN }
    });
  }, 'encryptRecord rejects NaN');

  await assertRejects(async () => {
    await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { bad: Number.POSITIVE_INFINITY }
    });
  }, 'encryptRecord rejects Infinity');

  await assertRejects(async () => {
    await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { bad: Number.NEGATIVE_INFINITY }
    });
  }, 'encryptRecord rejects -Infinity');

  await assertRejects(async () => {
    const proto = {
      toJSON: function () {
        return { x: Number.POSITIVE_INFINITY };
      }
    };
    await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: Object.create(proto)
    });
  }, 'encryptRecord rejects inherited toJSON non-finite payload');

  {
    let reads = 0;
    const payload = { x: 1 };
    Object.defineProperty(payload, 'toJSON', {
      configurable: true,
      enumerable: false,
      get: function () {
        reads += 1;
        if (reads === 1) return undefined;
        return function () {
          return { x: null };
        };
      }
    });
    await assertRejects(async () => {
      await sc.encryptRecord({
        dek,
        accountId: ACCOUNT,
        recordId: RECORD_ID,
        dekSlot: 0,
        keyVersion: 1,
        recordVersion: 1,
        recordType: 'taste_profile',
        schemaVersion: 2,
        payload: payload
      });
    }, 'encryptRecord rejects accessor-backed toJSON hook');
    assert(reads === 0, 'accessor toJSON getter was not invoked');
  }

  await assertRejects(async () => {
    const target = { x: 1 };
    const payload = new Proxy(target, {
      get: function (obj, prop, receiver) {
        if (prop === 'toJSON') {
          return function () {
            return { x: null };
          };
        }
        return Reflect.get(obj, prop, receiver);
      }
    });
    await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: payload
    });
  }, 'encryptRecord rejects Proxy toJSON hook');

  await assertRejects(async () => {
    const payload = {};
    const proxy = new Proxy(payload, {
      getPrototypeOf: function () {
        return proxy;
      }
    });
    await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: proxy
    });
  }, 'encryptRecord rejects cyclic Proxy prototype');

  await assertRejects(async () => {
    await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: Number.MAX_SAFE_INTEGER + 1,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: {}
    });
  }, 'assertNonNegInt rejects above MAX_SAFE_INTEGER');

  await assertRejects(async () => {
    await sc.wrapUmkWithPassphrase({
      umkRaw: webcrypto.getRandomValues(new Uint8Array(32)),
      passphrase: PASSPHRASE,
      accountId: ACCOUNT,
      wrapId: WRAP_ID,
      keyVersion: 1,
      salt: webcrypto.getRandomValues(new Uint8Array(16))
    });
  }, 'production wrapUmkWithPassphrase rejects caller salt');

  await assertRejects(async () => {
    await sc.wrapUmkWithRecovery({
      umkRaw: webcrypto.getRandomValues(new Uint8Array(32)),
      recoveryBytes: webcrypto.getRandomValues(new Uint8Array(32)),
      accountId: ACCOUNT,
      wrapId: WRAP_ID,
      keyVersion: 1,
      salt: webcrypto.getRandomValues(new Uint8Array(16))
    });
  }, 'production wrapUmkWithRecovery rejects caller salt');

  await assertRejects(async () => {
    await sc.wrapDek({
      dekRaw: webcrypto.getRandomValues(new Uint8Array(32)),
      umk,
      accountId: ACCOUNT,
      dekSlot: 0,
      umkKeyVersion: 1,
      dekKeyVersion: 1,
      salt: webcrypto.getRandomValues(new Uint8Array(16))
    });
  }, 'production wrapDek rejects caller salt');

  {
    const fixedSalt = webcrypto.getRandomValues(new Uint8Array(16));
    const testWrap = await sc._testOnly.wrapUmkWithPassphrase({
      umkRaw: webcrypto.getRandomValues(new Uint8Array(32)),
      passphrase: PASSPHRASE,
      accountId: ACCOUNT,
      wrapId: WRAP_ID,
      keyVersion: 1,
      salt: fixedSalt
    });
    assert(typeof testWrap.kdf_params.salt === 'string', 'test-only wrap accepts salt');
  }

  // -------------------------------------------------------------------------
  // 6. Nonce uniqueness
  // -------------------------------------------------------------------------
  {
    const nonces = new Set();
    for (let i = 0; i < 32; i++) {
      const row = await sc.encryptRecord({
        dek,
        accountId: ACCOUNT,
        recordId: RECORD_ID,
        dekSlot: 0,
        keyVersion: 1,
        recordVersion: i + 10,
        recordType: 'taste_profile',
        schemaVersion: 2,
        payload: { i }
      });
      nonces.add(Buffer.from(row.nonce).toString('hex'));
    }
    assert(nonces.size === 32, '32 distinct nonces');
  }

  // -------------------------------------------------------------------------
  // 7. Non-extractable
  // -------------------------------------------------------------------------
  {
    let umkExportFailed = false;
    try {
      await subtle.exportKey('raw', umk);
    } catch (e) {
      umkExportFailed = true;
    }
    assert(umkExportFailed, 'UMK exportKey rejects');

    let dekExportFailed = false;
    try {
      await subtle.exportKey('raw', dek);
    } catch (e) {
      dekExportFailed = true;
    }
    assert(dekExportFailed, 'DEK exportKey rejects');

    const genUmk = await sc.generateUmk();
    let genUmkFail = false;
    try {
      await subtle.exportKey('raw', genUmk);
    } catch (e) {
      genUmkFail = true;
    }
    assert(genUmkFail, 'generateUmk non-extractable');

    const genDek = await sc.generateDek();
    let genDekFail = false;
    try {
      await subtle.exportKey('raw', genDek);
    } catch (e) {
      genDekFail = true;
    }
    assert(genDekFail, 'generateDek non-extractable');
  }

  // -------------------------------------------------------------------------
  // 8. Negative, UMK wraps
  // -------------------------------------------------------------------------
  {
    // Flip ciphertext byte
    await assertRejects(async () => {
      const bad = { ...passWrap, wrapped_umk: flipByte(passWrap.wrapped_umk, 0) };
      await sc.unwrapUmkWithPassphrase(bad, PASSPHRASE);
    }, 'flip ciphertext byte');

    // Flip tag byte (last byte)
    await assertRejects(async () => {
      const bad = {
        ...passWrap,
        wrapped_umk: flipByte(passWrap.wrapped_umk, passWrap.wrapped_umk.length - 1)
      };
      await sc.unwrapUmkWithPassphrase(bad, PASSPHRASE);
    }, 'flip tag byte');

    await assertRejects(async () => {
      await sc.unwrapUmkWithPassphrase(
        { ...passWrap, account_id: '44444444-4444-4444-8444-444444444444' },
        PASSPHRASE
      );
    }, 'swap account_id');

    await assertRejects(async () => {
      await sc.unwrapUmkWithPassphrase(
        { ...passWrap, wrap_id: '44444444-4444-4444-8444-444444444444' },
        PASSPHRASE
      );
    }, 'swap wrap_id');

    await assertRejects(async () => {
      await sc.unwrapUmkWithPassphrase({ ...passWrap, wrap_kind: 'recovery' }, PASSPHRASE);
    }, 'wrap_kind swap');

    await assertRejects(async () => {
      await sc.unwrapUmkWithPassphrase({ ...passWrap, key_version: 99 }, PASSPHRASE);
    }, 'key_version change');

    await assertRejects(async () => {
      await sc.unwrapUmkWithPassphrase({ ...passWrap, format_version: 99 }, PASSPHRASE);
    }, 'format_version change');

    await assertRejects(async () => {
      const bad = {
        ...passWrap,
        kdf_params: { ...passWrap.kdf_params, iterations: 100000 }
      };
      await sc.unwrapUmkWithPassphrase(bad, PASSPHRASE);
    }, 'downgrade iterations below floor');

    await assertRejects(async () => {
      const bad = {
        ...passWrap,
        kdf_params: { ...passWrap.kdf_params, iterations: 600001 }
      };
      await sc.unwrapUmkWithPassphrase(bad, PASSPHRASE);
    }, 'iterations mismatch in AAD');

    {
      const subtle = webcrypto.subtle;
      const origDeriveBits = subtle.deriveBits.bind(subtle);
      let deriveCalls = 0;
      subtle.deriveBits = function () {
        deriveCalls += 1;
        return origDeriveBits.apply(this, arguments);
      };
      try {
        await assertRejects(async () => {
          const bad = {
            ...passWrap,
            kdf_params: { ...passWrap.kdf_params, iterations: sc.PBKDF2_MAX_ITERATIONS + 1 }
          };
          await sc.unwrapUmkWithPassphrase(bad, PASSPHRASE);
        }, 'iterations above cap rejected before KDF');
        assert(deriveCalls === 0, 'over-cap reject must not invoke PBKDF2');
      } finally {
        subtle.deriveBits = origDeriveBits;
      }
    }

    await assertRejects(async () => {
      const otherSalt = Buffer.from(webcrypto.getRandomValues(new Uint8Array(16)))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
      const bad = {
        ...passWrap,
        kdf_params: { ...passWrap.kdf_params, salt: otherSalt }
      };
      await sc.unwrapUmkWithPassphrase(bad, PASSPHRASE);
    }, 'swap salt');

    await assertRejects(async () => {
      const bad = {
        ...passWrap,
        kdf_params: { ...passWrap.kdf_params, extra: true }
      };
      await sc.unwrapUmkWithPassphrase(bad, PASSPHRASE);
    }, 'unknown passphrase kdf_params key rejected');

    await assertRejects(async () => {
      await sc.unwrapUmkWithPassphrase(
        { ...passWrap, nonce: passWrap.nonce.slice(0, 11) },
        PASSPHRASE
      );
    }, '11-byte nonce');

    await assertRejects(async () => {
      const n13 = new Uint8Array(13);
      n13.set(passWrap.nonce);
      await sc.unwrapUmkWithPassphrase({ ...passWrap, nonce: n13 }, PASSPHRASE);
    }, '13-byte nonce');

    await assertRejects(async () => {
      await sc.unwrapUmkWithPassphrase(passWrap, 'wrong passphrase!!');
    }, 'wrong passphrase');

    await assertRejects(async () => {
      const wrong = webcrypto.getRandomValues(new Uint8Array(32));
      await sc.unwrapUmkWithRecovery(recWrap, wrong);
    }, 'wrong recovery key');

    await assertRejects(async () => {
      // Corrupt an early character so key material / checksum diverge (last
      // crockford char may only carry padding bits and not affect the 36 bytes).
      const compact = recovery.display.replace(/-/g, '');
      const flipped = (compact[0] === 'A' ? 'B' : 'A') + compact.slice(1);
      await sc.decodeRecoveryKey(flipped);
    }, 'recovery checksum failure');
  }

  // -------------------------------------------------------------------------
  // 9. Negative, DEK wraps
  // -------------------------------------------------------------------------
  {
    await assertRejects(async () => {
      await sc.unwrapDek(
        { ...dekWrap, account_id: '44444444-4444-4444-8444-444444444444' },
        umk
      );
    }, 'dek swap account_id');

    await assertRejects(async () => {
      await sc.unwrapDek({ ...dekWrap, dek_slot: 9 }, umk);
    }, 'dek swap dek_slot');

    await assertRejects(async () => {
      await sc.unwrapDek({ ...dekWrap, umk_key_version: 99 }, umk);
    }, 'change umk_key_version');

    await assertRejects(async () => {
      await sc.unwrapDek({ ...dekWrap, dek_key_version: 99 }, umk);
    }, 'change dek_key_version');

    await assertRejects(async () => {
      const otherSalt = Buffer.from(webcrypto.getRandomValues(new Uint8Array(16)))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
      await sc.unwrapDek(
        { ...dekWrap, kdf_params: { salt: otherSalt } },
        umk
      );
    }, 'substitute HKDF salt');

    await assertRejects(async () => {
      await sc.unwrapDek(
        { ...dekWrap, kdf_params: { ...dekWrap.kdf_params, extra: 1 } },
        umk
      );
    }, 'unknown dek kdf_params key rejected');

    const otherUmkRaw = webcrypto.getRandomValues(new Uint8Array(32));
    const otherUmkWrap = await sc.wrapUmkWithPassphrase({
      umkRaw: otherUmkRaw,
      passphrase: PASSPHRASE,
      accountId: ACCOUNT,
      wrapId: WRAP_ID,
      keyVersion: 1
    });
    const otherUmk = await sc.unwrapUmkWithPassphrase(otherUmkWrap, PASSPHRASE);
    await assertRejects(async () => {
      await sc.unwrapDek(dekWrap, otherUmk);
    }, 'unwrap with different UMK');
  }

  // -------------------------------------------------------------------------
  // 10. Negative, rows
  // -------------------------------------------------------------------------
  {
    const goodRow = await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 7,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { ok: true }
    });

    await assertRejects(async () => {
      await sc.decryptRecord(
        { ...goodRow, ciphertext: flipByte(goodRow.ciphertext, 0) },
        dek,
        { slotToRecordType }
      );
    }, 'flip row byte');

    await assertRejects(async () => {
      await sc.decryptRecord(
        { ...goodRow, account_id: '44444444-4444-4444-8444-444444444444' },
        dek,
        { slotToRecordType }
      );
    }, 'swap row account_id');

    await assertRejects(async () => {
      await sc.decryptRecord(
        { ...goodRow, record_id: '44444444-4444-4444-8444-444444444444' },
        dek,
        { slotToRecordType }
      );
    }, 'swap record_id');

    await assertRejects(async () => {
      await sc.decryptRecord({ ...goodRow, dek_slot: 3 }, dek, { slotToRecordType });
    }, 'swap dek_slot');

    await assertRejects(async () => {
      await sc.decryptRecord({ ...goodRow, key_version: 9 }, dek, { slotToRecordType });
    }, 'change key_version');

    // Replay old ciphertext under bumped record_version
    await assertRejects(async () => {
      await sc.decryptRecord(
        { ...goodRow, record_version: goodRow.record_version + 1 },
        dek,
        { slotToRecordType }
      );
    }, 'replay under bumped record_version');

    await assertRejects(async () => {
      await sc.decryptRecord({ ...goodRow, format_version: 9 }, dek, { slotToRecordType });
    }, 'unknown format_version');

    const otherDekRaw = webcrypto.getRandomValues(new Uint8Array(32));
    const otherDekWrap = await sc.wrapDek({
      dekRaw: otherDekRaw,
      umk,
      accountId: ACCOUNT,
      dekSlot: 1,
      umkKeyVersion: 2,
      dekKeyVersion: 1
    });
    const otherDek = await sc.unwrapDek(otherDekWrap, umk);
    await assertRejects(async () => {
      await sc.decryptRecord(goodRow, otherDek, { slotToRecordType });
    }, 'wrong DEK');

    // Corrupt length prefix / non-zero padding: craft plaintext and encrypt via subtle
    // by wrapping through encrypt then manually isn't easy; use decrypt path after
    // forging with a temporary extractable key matching dekRaw.
    {
      const aesKey = await subtle.importKey(
        'raw',
        dekRaw,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      // Corrupt length: pad with wrong length prefix
      const json = new TextEncoder().encode(
        JSON.stringify({
          record_type: 'taste_profile',
          schema_version: 2,
          payload: { a: 1 }
        })
      );
      const bucket = 1024;
      const padded = new Uint8Array(bucket);
      const fakeLen = json.length + 5;
      padded[0] = (fakeLen >>> 24) & 0xff;
      padded[1] = (fakeLen >>> 16) & 0xff;
      padded[2] = (fakeLen >>> 8) & 0xff;
      padded[3] = fakeLen & 0xff;
      padded.set(json, 4);
      // leave rest zero - length claims more than available content region wrongly
      // Actually fakeLen+4 may still be <= bucket; make length too large
      const tooBig = 2000;
      padded[0] = (tooBig >>> 24) & 0xff;
      padded[1] = (tooBig >>> 16) & 0xff;
      padded[2] = (tooBig >>> 8) & 0xff;
      padded[3] = tooBig & 0xff;

      const aad = sc._aad.record(ACCOUNT, RECORD_ID, 0, 1, 8, 1);
      const nonce = webcrypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(
        await subtle.encrypt(
          {
            name: 'AES-GCM',
            iv: nonce,
            additionalData: new TextEncoder().encode(aad),
            tagLength: 128
          },
          aesKey,
          padded
        )
      );
      await assertRejects(async () => {
        await sc.decryptRecord(
          {
            account_id: ACCOUNT,
            record_id: RECORD_ID,
            dek_slot: 0,
            key_version: 1,
            record_version: 8,
            format_version: 1,
            nonce,
            ciphertext: ct
          },
          dek,
          { slotToRecordType }
        );
      }, 'corrupt length prefix');

      // Non-zero padding
      const padded2 = new Uint8Array(bucket);
      padded2[0] = (json.length >>> 24) & 0xff;
      padded2[1] = (json.length >>> 16) & 0xff;
      padded2[2] = (json.length >>> 8) & 0xff;
      padded2[3] = json.length & 0xff;
      padded2.set(json, 4);
      padded2[bucket - 1] = 1;
      const nonce2 = webcrypto.getRandomValues(new Uint8Array(12));
      const aad2 = sc._aad.record(ACCOUNT, RECORD_ID, 0, 1, 9, 1);
      const ct2 = new Uint8Array(
        await subtle.encrypt(
          {
            name: 'AES-GCM',
            iv: nonce2,
            additionalData: new TextEncoder().encode(aad2),
            tagLength: 128
          },
          aesKey,
          padded2
        )
      );
      await assertRejects(async () => {
        await sc.decryptRecord(
          {
            account_id: ACCOUNT,
            record_id: RECORD_ID,
            dek_slot: 0,
            key_version: 1,
            record_version: 9,
            format_version: 1,
            nonce: nonce2,
            ciphertext: ct2
          },
          dek,
          { slotToRecordType }
        );
      }, 'non-zero padding');
    }
  }

  // -------------------------------------------------------------------------
  // 11. Routine rotation (5.2)
  // -------------------------------------------------------------------------
  {
    const oldRow = await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1, // dek_key_version
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { rotated: false }
    });
    // Snapshot ciphertext
    const oldCt = new Uint8Array(oldRow.ciphertext);

    const rotated = await sc.routineRotateUmk({
      accountId: ACCOUNT,
      newKeyVersion: 3,
      currentUmk: umk,
      umkWraps: [
        { wrapKind: 'passphrase', passphrase: PASSPHRASE, wrapId: WRAP_ID }
      ],
      dekWraps: [dekWrap]
    });
    assert(rotated.umkKeyVersion === 3, 'new umk version');
    assert(rotated.dekWraps[0].umk_key_version === 3, 'dek wrap new umk_key_version');
    assert(rotated.dekWraps[0].dek_key_version === 1, 'same dek_key_version');

    // Old rows still decrypt with unchanged ciphertext under old DEK
    const still = await sc.decryptRecord(oldRow, dek, { slotToRecordType });
    assert(still.payload.rotated === false, 'old row decrypts');
    assert(bytesEq(oldRow.ciphertext, oldCt), 'ciphertext unchanged');

    // Old DEK wraps fail under new UMK version binding
    await assertRejects(async () => {
      await sc.unwrapDek(dekWrap, rotated.umk);
    }, 'old dek wrap fails under new umk');

    // New dek wrap works
    const newDek = await sc.unwrapDek(rotated.dekWraps[0], rotated.umk);
    const still2 = await sc.decryptRecord(oldRow, newDek, { slotToRecordType });
    assert(still2.payload.rotated === false, 'same dek decrypts old rows');

    // Same slot, distinct dek_key_version generations are all rewrapped.
    // Each output DEK must decrypt a record encrypted under its input DEK.
    const olderGenRaw = webcrypto.getRandomValues(new Uint8Array(32));
    const olderGenDek = await webcrypto.subtle.importKey(
      'raw',
      olderGenRaw,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const olderGenWrap = await sc.wrapDek({
      dekRaw: olderGenRaw,
      umk,
      accountId: ACCOUNT,
      dekSlot: 0,
      umkKeyVersion: 2,
      dekKeyVersion: 0
    });
    const olderGenRow = await sc.encryptRecord({
      dek: olderGenDek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 0,
      recordVersion: 1,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { gen: 0 }
    });
    const newerGenRow = await sc.encryptRecord({
      dek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 2,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { gen: 1 }
    });
    const multi = await sc.routineRotateUmk({
      accountId: ACCOUNT,
      newKeyVersion: 4,
      currentUmk: umk,
      umkWraps: [
        { wrapKind: 'passphrase', passphrase: PASSPHRASE, wrapId: WRAP_ID }
      ],
      dekWraps: [dekWrap, olderGenWrap]
    });
    assert(multi.dekWraps.length === 2, 'both DEK generations rewrapped');
    assert(multi.dekWraps[0].dek_slot === 0 && multi.dekWraps[0].dek_key_version === 1, 'gen1 slot/version');
    assert(multi.dekWraps[1].dek_slot === 0 && multi.dekWraps[1].dek_key_version === 0, 'gen0 slot/version');
    assert(multi.dekWraps[0].umk_key_version === 4 && multi.dekWraps[1].umk_key_version === 4, 'both new umk version');
    const multiDek1 = await sc.unwrapDek(multi.dekWraps[0], multi.umk);
    const multiDek0 = await sc.unwrapDek(multi.dekWraps[1], multi.umk);
    const decGen1 = await sc.decryptRecord(newerGenRow, multiDek1, { slotToRecordType });
    assert(decGen1.payload.gen === 1, 'output DEK gen1 decrypts its input-DEK record');
    const decGen0 = await sc.decryptRecord(olderGenRow, multiDek0, { slotToRecordType });
    assert(decGen0.payload.gen === 0, 'output DEK gen0 decrypts its input-DEK record');
    await assertRejects(async () => {
      await sc.decryptRecord(newerGenRow, multiDek0, { slotToRecordType });
    }, 'gen0 DEK cannot decrypt gen1 ciphertext');
    await assertRejects(async () => {
      await sc.decryptRecord(olderGenRow, multiDek1, { slotToRecordType });
    }, 'gen1 DEK cannot decrypt gen0 ciphertext');

    await assertRejects(async () => {
      await sc.routineRotateUmk({
        accountId: ACCOUNT,
        newKeyVersion: 5,
        currentUmk: umk,
        umkWraps: [
          { wrapKind: 'passphrase', passphrase: PASSPHRASE, wrapId: WRAP_ID }
        ],
        dekWraps: [dekWrap, dekWrap]
      });
    }, 'routine rotation rejects duplicate (dekSlot, dekKeyVersion)');
  }

  // -------------------------------------------------------------------------
  // 12. Compromise rotation (5.3)
  // -------------------------------------------------------------------------
  {
    const oldDek = dek;
    const oldRow = await sc.encryptRecord({
      dek: oldDek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 3,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { secret: 'v1' }
    });

    const result = await sc.compromiseRotate({
      accountId: ACCOUNT,
      newUmkKeyVersion: 5,
      newDekKeyVersion: 2,
      umkWraps: [
        { wrapKind: 'passphrase', passphrase: PASSPHRASE, wrapId: WRAP_ID }
      ],
      slotToRecordType,
      slots: [
        {
          dekSlot: 0,
          records: [{ row: oldRow, dek: oldDek }]
        }
      ]
    });

    assert(result.records.length === 1, 'one re-encrypted row');
    assert(result.records[0].record_version === 4, 'record_version + 1');
    assert(result.records[0].key_version === 2, 'new key_version');
    assert(!bytesEq(result.records[0].ciphertext, oldRow.ciphertext), 'fresh ciphertext');

    const newDek = result.deks[0];
    const decNew = await sc.decryptRecord(result.records[0], newDek, { slotToRecordType });
    assert(decNew.payload.secret === 'v1', 'payload preserved');

    // Old DEK cannot decrypt new rows
    await assertRejects(async () => {
      await sc.decryptRecord(result.records[0], oldDek, { slotToRecordType });
    }, 'old DEK cannot decrypt new rows');

    // Old ciphertext fails under new key_version / record_version
    await assertRejects(async () => {
      await sc.decryptRecord(
        {
          ...oldRow,
          key_version: 2,
          record_version: 4
        },
        newDek,
        { slotToRecordType }
      );
    }, 'old ciphertext fails under new versions');

    const otherAccount = '44444444-4444-4444-8444-444444444444';
    const otherSlotRow = await sc.encryptRecord({
      dek: oldDek,
      accountId: ACCOUNT,
      recordId: RECORD_ID,
      dekSlot: 1,
      keyVersion: 1,
      recordVersion: 3,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { secret: 'slot1' }
    });
    const otherSlotDec = await sc.decryptRecord(otherSlotRow, oldDek, {
      slotToRecordType: { 0: 'taste_profile', 1: 'taste_profile' }
    });
    assert(otherSlotDec.payload.secret === 'slot1', 'other-slot row is authentic');
    await assertRejects(async () => {
      await sc.compromiseRotate({
        accountId: ACCOUNT,
        newUmkKeyVersion: 6,
        newDekKeyVersion: 3,
        umkWraps: [
          { wrapKind: 'passphrase', passphrase: PASSPHRASE, wrapId: WRAP_ID }
        ],
        slotToRecordType,
        slots: [
          {
            dekSlot: 0,
            records: [{ row: otherSlotRow, dek: oldDek }]
          }
        ]
      });
    }, 'compromise rotation rejects authentic row from another slot');

    const otherAccountRow = await sc.encryptRecord({
      dek: oldDek,
      accountId: otherAccount,
      recordId: RECORD_ID,
      dekSlot: 0,
      keyVersion: 1,
      recordVersion: 3,
      recordType: 'taste_profile',
      schemaVersion: 2,
      payload: { secret: 'other-account' }
    });
    const otherAccountDec = await sc.decryptRecord(otherAccountRow, oldDek, {
      slotToRecordType
    });
    assert(otherAccountDec.payload.secret === 'other-account', 'other-account row is authentic');
    await assertRejects(async () => {
      await sc.compromiseRotate({
        accountId: ACCOUNT,
        newUmkKeyVersion: 6,
        newDekKeyVersion: 3,
        umkWraps: [
          { wrapKind: 'passphrase', passphrase: PASSPHRASE, wrapId: WRAP_ID }
        ],
        slotToRecordType,
        slots: [
          {
            dekSlot: 0,
            records: [{ row: otherAccountRow, dek: oldDek }]
          }
        ]
      });
    }, 'compromise rotation rejects authentic row from another account');

    await assertRejects(async () => {
      await sc.compromiseRotate({
        accountId: ACCOUNT,
        newUmkKeyVersion: 6,
        newDekKeyVersion: 3,
        umkWraps: [
          { wrapKind: 'passphrase', passphrase: PASSPHRASE, wrapId: WRAP_ID }
        ],
        slotToRecordType,
        slots: [
          { dekSlot: 0, records: [{ row: oldRow, dek: oldDek }] },
          { dek_slot: 0, records: [] }
        ]
      });
    }, 'compromise rotation rejects duplicate slots');
  }

  // -------------------------------------------------------------------------
  // 13. Key ring
  // -------------------------------------------------------------------------
  {
    let t = 1_000_000;
    const ring = sc.createKeyRing({
      idleMs: 1000,
      now: () => t
    });
    assert(ring.isLocked(), 'starts locked');

    let lockCount = 0;
    ring.onLock(() => {
      lockCount += 1;
    });

    ring.unlock({ umk, deks: { 0: dek } });
    assert(!ring.isLocked(), 'unlocked');
    assert(ring.getUmk() === umk, 'getUmk');
    assert(ring.getDek(0) === dek, 'getDek');

    t += 500;
    ring.touch();
    t += 500;
    assert(!ring.isLocked(), 'touch extends idle window');
    assert(ring.getDek(0) === dek, 'still readable');

    t += 1001;
    assert(ring.isLocked(), 'idle lock');
    assert(lockCount === 1, 'onLock once after idle');

    await assertRejects(async () => {
      ring.getUmk();
    }, 'reads while locked throw');

    const sessionDek1 = await sc.generateDek();
    const replacementUmk = await sc.generateUmk();
    const replacementDek = await sc.generateDek();
    ring.unlock({ umk, deks: { 0: dek, 1: sessionDek1 } });
    assert(!ring.isLocked(), 're-unlock works');
    await assertRejects(async () => {
      ring.unlock({ umk: replacementUmk, deks: { 0: replacementDek, 1: null } });
    }, 'failed unlock rejects');
    assert(!ring.isLocked(), 'failed unlock leaves prior session');
    assert(ring.getUmk() === umk, 'failed unlock keeps umk');
    assert(ring.getDek(0) === dek, 'failed unlock keeps dek');
    assert(ring.getDek(1) === sessionDek1, 'failed unlock keeps second dek');
    assert(ring.getUmk() !== replacementUmk, 'failed unlock does not install replacement umk');
    assert(ring.getDek(0) !== replacementDek, 'failed unlock does not install replacement dek');
    ring.lock();
    assert(ring.isLocked(), 'manual lock');
    assert(lockCount === 2, 'onLock on manual lock');
    await assertRejects(async () => {
      ring.getDek(0);
    }, 'locked getDek throws');

    // onLock does not fire again while already locked
    ring.lock();
    assert(lockCount === 2, 'onLock once per unlock session');

    t = 2_000_000;
    ring.unlock({ umk, deks: { 0: dek }, lastTouch: t - 400 });
    assert(!ring.isLocked(), 'restore keeps prior lastTouch');
    t += 599;
    assert(!ring.isLocked(), 'restored idle window still open');
    t += 2;
    assert(ring.isLocked(), 'restored idle window expires from original lastTouch');
    await assertRejects(async () => {
      ring.unlock({ umk, deks: { 0: dek }, lastTouch: t + 1 });
    }, 'future lastTouch rejected');
    await assertRejects(async () => {
      ring.unlock({ umk, deks: { 0: dek }, lastTouch: Infinity });
    }, 'non-finite lastTouch rejected');
  }

  // -------------------------------------------------------------------------
  // 14. Static guards
  // -------------------------------------------------------------------------
  {
    const src = fs.readFileSync(libPath, 'utf8');
    const banned = [
      'chrome.',
      'fetch(',
      'XMLHttpRequest',
      'indexedDB',
      'localStorage',
      'eval',
      'Math.random'
    ];
    for (const b of banned) {
      assert(!src.includes(b), `source must not contain ${b}`);
    }
    // eval as word - already checked substring; also avoid Function(
    assert(!/\beval\b/.test(src), 'no eval identifier');
    // Module must not touch Math at all (no Math.random or dynamic Math[...] access).
    assert(!/\bMath\b/.test(src), 'source must not reference Math');

    const manifest = fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8');
    assert(!manifest.includes('csi-sync-crypto'), 'manifest does not reference module');
  }

  // Passphrase length / NFC
  {
    const acuteA = '\u00e1';
    assert(
      sc.assertPassphrase(acuteA.normalize('NFC').repeat(14)) === acuteA.repeat(14),
      'NFC ok'
    );
    let failed = false;
    try {
      sc.assertPassphrase('short');
    } catch (e) {
      failed = e.name === 'SyncCryptoError';
    }
    assert(failed, 'short passphrase rejected');
  }

  // Smoke source must stay 100% ASCII
  {
    const smokeSrc = fs.readFileSync(path.join(root, 'scripts/smoke-sync-crypto.mjs'));
    for (let i = 0; i < smokeSrc.length; i++) {
      assert(smokeSrc[i] < 128, 'smoke-sync-crypto.mjs must be 100% ASCII at offset ' + i);
    }
  }

  // -------------------------------------------------------------------------
  // 15. Pass
  // -------------------------------------------------------------------------
  console.log('smoke-sync-crypto: OK');
}

main().catch((err) => {
  console.error('smoke-sync-crypto FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
