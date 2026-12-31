#!/usr/bin/env node
/**
 * Two-account isolation against a local disposable Postgres.
 *
 * Usage:
 *   SYNC_DATABASE_URL=postgres://sync_app:sync_app_local_test@127.0.0.1:5432/cannabissage_sync_test \
 *     node web/scripts/smoke-sync-isolation.mjs
 *
 * Requires migrations 003, 004, 005, 006, and 007 applied, and the sync_app role granted.
 * Does not touch production Neon.
 */
import assert from 'assert';
import { randomBytes, randomUUID } from 'crypto';
import { createHarness } from './lib/ts-harness.mjs';
import { createLocalSyncDb } from './lib/local-sync-db.mjs';

const url = (process.env.SYNC_DATABASE_URL || '').trim();
if (!url) {
  // CI must provide a disposable Postgres URL. Local runs without one may skip.
  if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') {
    console.error('smoke-sync-isolation: SYNC_DATABASE_URL is required in CI');
    process.exit(1);
  }
  console.log('smoke-sync-isolation: SKIP (set SYNC_DATABASE_URL to run)');
  process.exit(0);
}

function isLoopbackPostgresUrl(value) {
  try {
    const parsed = new URL(value);
    const host = (parsed.hostname || '').toLowerCase();
    // pg lets a host or hostaddr query parameter replace the URL authority.
    if (parsed.searchParams.has('host') || parsed.searchParams.has('hostaddr')) {
      return false;
    }
    return (
      (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') &&
      (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]')
    );
  } catch {
    return false;
  }
}

if (!isLoopbackPostgresUrl(url)) {
  console.error('smoke-sync-isolation: SYNC_DATABASE_URL must be a loopback Postgres URL');
  process.exit(2);
}

const db = createLocalSyncDb(url);

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

async function main() {
  process.env.SYNC_API_ENABLED = 'true';
  process.env.SYNC_DATABASE_URL = url;

  const harness = createHarness({
    mocks: {
      '@neondatabase/serverless': {
        neon() {
          throw new Error('isolation smoke must use local pg adapter');
        }
      }
    }
  });

  const syncDb = harness.load('lib/sync-db.ts');
  syncDb.setSyncDbForTests(db);

  const syncAuth = harness.load('lib/sync-auth.ts');
  const syncData = harness.load('lib/sync-data.ts');
  const auth = syncAuth.getAuthStore();
  const store = syncData.getSyncDataStore();

  const subjectA = randomBytes(16).toString('hex');
  const subjectB = randomBytes(16).toString('hex');

  const registeredA = await auth.registerAccount({
    authSubject: subjectA,
    verifierSalt: randomBytes(16),
    verifierHash: randomBytes(32)
  });
  const registeredB = await auth.registerAccount({
    authSubject: subjectB,
    verifierSalt: randomBytes(16),
    verifierHash: randomBytes(32)
  });
  assert(registeredA && registeredA.accountId, 'account A registered');
  assert(registeredB && registeredB.accountId, 'account B registered');
  assert(
    registeredA.accountId !== registeredB.accountId,
    'accounts are distinct'
  );

  const wrapId = randomUUID();
  const putA = await store.putKeyWrap(registeredA.accountId, {
    wrapId,
    wrapKind: 'passphrase',
    keyVersion: 1,
    formatVersion: 1,
    kdfParams: {
      alg: 'PBKDF2-SHA-256',
      iterations: 600000,
      salt: b64url(randomBytes(16))
    },
    nonce: randomBytes(12),
    wrappedUmk: randomBytes(48)
  });
  assert(putA.ok, 'account A can store a key wrap');

  const listedB = await store.listKeyWraps(registeredB.accountId, { limit: 50 });
  assert(listedB.items.length === 0, 'account B does not see account A wraps');

  const listedA = await store.listKeyWraps(registeredA.accountId, { limit: 50 });
  assert(listedA.items.length === 1, 'account A sees its own wrap');
  assert(listedA.items[0].wrapId === wrapId, 'listed wrap id matches');

  const putB = await store.putKeyWrap(registeredB.accountId, {
    wrapId,
    wrapKind: 'passphrase',
    keyVersion: 1,
    formatVersion: 1,
    kdfParams: {
      alg: 'PBKDF2-SHA-256',
      iterations: 600000,
      salt: b64url(randomBytes(16))
    },
    nonce: randomBytes(12),
    wrappedUmk: randomBytes(48)
  });
  assert(putB.ok, 'account B can store its own wrap with the same wrap_id');

  const recordId = randomUUID();
  const recA = await store.putRecord(registeredA.accountId, {
    recordId,
    dekSlot: 0,
    keyVersion: 1,
    formatVersion: 1,
    recordVersion: 1,
    expectedRecordVersion: 0,
    nonce: randomBytes(12),
    ciphertext: randomBytes(1040)
  });
  assert(recA.ok, 'account A stores a record');

  const recordsB = await store.listRecords(registeredB.accountId, { limit: 50 });
  assert(recordsB.items.length === 0, 'account B does not see account A records');

  const deletedA = await store.deleteRecord(registeredA.accountId, recordId, 1);
  assert(deletedA.ok, 'account A deletes its record');
  const tombstonesA = await store.listRecordTombstones(registeredA.accountId);
  assert(
    tombstonesA.items.length === 1 && tombstonesA.items[0].recordId === recordId,
    'delete writes a tombstone for account A'
  );
  const tombstonesB = await store.listRecordTombstones(registeredB.accountId);
  assert(tombstonesB.items.length === 0, 'account B does not see account A tombstones');
  const resurrect = await store.putRecord(registeredA.accountId, {
    recordId,
    dekSlot: 0,
    keyVersion: 1,
    formatVersion: 1,
    recordVersion: 1,
    expectedRecordVersion: 0,
    nonce: randomBytes(12),
    ciphertext: randomBytes(1040)
  });
  assert(
    resurrect.ok === false && resurrect.conflict === true,
    'fresh create cannot resurrect a tombstoned record'
  );
  const restoreNonce = randomBytes(12);
  const restoreCiphertext = randomBytes(1040);
  const restored = await store.putRecord(registeredA.accountId, {
    recordId,
    dekSlot: 0,
    keyVersion: 1,
    formatVersion: 1,
    recordVersion: 2,
    expectedRecordVersion: 1,
    restoreDeleted: true,
    nonce: restoreNonce,
    ciphertext: restoreCiphertext
  });
  assert(restored.ok, 'explicit restore recreates a tombstoned record');
  const restoreRetry = await store.putRecord(registeredA.accountId, {
    recordId,
    dekSlot: 0,
    keyVersion: 1,
    formatVersion: 1,
    recordVersion: 2,
    expectedRecordVersion: 1,
    restoreDeleted: true,
    nonce: restoreNonce,
    ciphertext: restoreCiphertext
  });
  assert(restoreRetry.ok, 'identical restore retry stays successful');
  const tombstonesAfter = await store.listRecordTombstones(registeredA.accountId);
  assert(tombstonesAfter.items.length === 0, 'restore clears the tombstone');

  const newerDek = await store.putDekWrap(registeredA.accountId, {
    dekSlot: 0,
    umkKeyVersion: 1,
    dekKeyVersion: 2,
    formatVersion: 1,
    kdfParams: {
      alg: 'PBKDF2-SHA-256',
      iterations: 600000,
      salt: b64url(randomBytes(16))
    },
    nonce: randomBytes(12),
    wrappedDek: randomBytes(48)
  });
  assert(newerDek.ok, 'newer dek wrap stores after restore');
  const restoreAfterNewer = await store.putRecord(registeredA.accountId, {
    recordId,
    dekSlot: 0,
    keyVersion: 1,
    formatVersion: 1,
    recordVersion: 2,
    expectedRecordVersion: 1,
    restoreDeleted: true,
    nonce: restoreNonce,
    ciphertext: restoreCiphertext
  });
  assert(restoreAfterNewer.ok, 'identical restore retry stays successful after a newer dek wrap');

  const subjectC = randomBytes(16).toString('hex');
  const registeredC = await auth.registerAccount({
    authSubject: subjectC,
    verifierSalt: randomBytes(16),
    verifierHash: randomBytes(32)
  });
  assert(registeredC && registeredC.accountId, 'account C registered');
  const quotaIds = [];
  for (let i = 0; i < syncData.MAX_RECORDS_PER_ACCOUNT; i++) {
    const id = randomUUID();
    quotaIds.push(id);
    const put = await store.putRecord(registeredC.accountId, {
      recordId: id,
      dekSlot: 0,
      keyVersion: 1,
      formatVersion: 1,
      recordVersion: 1,
      expectedRecordVersion: 0,
      nonce: randomBytes(12),
      ciphertext: randomBytes(1040)
    });
    assert(put.ok, 'quota seed record stores');
  }
  const quotaDeleteId = quotaIds[0];
  const quotaDeleted = await store.deleteRecord(registeredC.accountId, quotaDeleteId, 1);
  assert(quotaDeleted.ok, 'quota seed record deletes');
  const quotaNonce = randomBytes(12);
  const quotaCiphertext = randomBytes(1040);
  const quotaRestore = await store.putRecord(registeredC.accountId, {
    recordId: quotaDeleteId,
    dekSlot: 0,
    keyVersion: 1,
    formatVersion: 1,
    recordVersion: 2,
    expectedRecordVersion: 1,
    restoreDeleted: true,
    nonce: quotaNonce,
    ciphertext: quotaCiphertext
  });
  assert(quotaRestore.ok, 'restore fills the live-record quota');
  const quotaRetry = await store.putRecord(registeredC.accountId, {
    recordId: quotaDeleteId,
    dekSlot: 0,
    keyVersion: 1,
    formatVersion: 1,
    recordVersion: 2,
    expectedRecordVersion: 1,
    restoreDeleted: true,
    nonce: quotaNonce,
    ciphertext: quotaCiphertext
  });
  assert(quotaRetry.ok, 'identical restore retry stays successful at the record quota');

  const cursor = syncData.encodeOpaqueCursor(registeredA.accountId, 'uuid', wrapId);
  const decodedB = syncData.decodeOpaqueCursor(registeredB.accountId, 'uuid', cursor);
  assert(decodedB.ok === false, 'opaque cursor cannot be reused across accounts');
  const decodedA = syncData.decodeOpaqueCursor(registeredA.accountId, 'uuid', cursor);
  assert(decodedA.ok === true && decodedA.cursor === wrapId, 'owner can decode opaque cursor');

  // Lower key_version than an existing generation is rejected.
  const low = await store.putKeyWrap(registeredA.accountId, {
    wrapId: randomUUID(),
    wrapKind: 'passphrase',
    keyVersion: 1,
    formatVersion: 1,
    kdfParams: {
      alg: 'PBKDF2-SHA-256',
      iterations: 600000,
      salt: b64url(randomBytes(16))
    },
    nonce: randomBytes(12),
    wrappedUmk: randomBytes(48)
  });
  assert(low.ok === false && low.conflict === true, 'second passphrase wrap at same generation conflicts');

  const olderWrap = {
    wrapId: randomUUID(),
    wrapKind: 'recovery',
    keyVersion: 1,
    formatVersion: 1,
    kdfParams: {
      alg: 'PBKDF2-SHA-256',
      iterations: 600000,
      salt: b64url(randomBytes(16))
    },
    nonce: randomBytes(12),
    wrappedUmk: randomBytes(48)
  };
  const olderPut = await store.putKeyWrap(registeredA.accountId, olderWrap);
  assert(olderPut.ok, 'older recovery wrap stores');
  const newerPut = await store.putKeyWrap(registeredA.accountId, {
    wrapId: randomUUID(),
    wrapKind: 'recovery',
    keyVersion: 2,
    formatVersion: 1,
    kdfParams: {
      alg: 'PBKDF2-SHA-256',
      iterations: 600000,
      salt: b64url(randomBytes(16))
    },
    nonce: randomBytes(12),
    wrappedUmk: randomBytes(48)
  });
  assert(newerPut.ok, 'newer recovery wrap stores');
  const olderRetry = await store.putKeyWrap(registeredA.accountId, olderWrap);
  assert(olderRetry.ok, 'identical retry of an older wrap stays successful');

  console.log('smoke-sync-isolation: OK');
}

main()
  .catch((err) => {
    console.error('smoke-sync-isolation FAILED:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await db.end();
    } catch (e) {
      /* ignore */
    }
  });
