#!/usr/bin/env node
/**
 * Chrome MV3 end-to-end sync checks against a local disposable Postgres.
 *
 * Starts a local Next sync API, loads an unpacked extension copy in Chrome,
 * and drives the service worker through opt-in, sync, delete/recreate via
 * restore_deleted, peer-restore conflict, signed-out non-resurrection, delete-confirm recovery,
 * two-account isolation, and a worker restart. Source SYNC_VAULT_ENABLED stays
 * false; this harness opts in through _testOnly hooks.
 *
 * Usage:
 *   SYNC_DATABASE_URL=postgres://sync_app:sync_app_local_test@127.0.0.1:5432/cannabissage_sync_e2e \
 *     node scripts/e2e-sync-chrome.mjs
 */
import assert from 'assert';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const webRoot = path.join(root, 'web');
const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));

const SYNC_DATABASE_URL = (process.env.SYNC_DATABASE_URL || '').trim();
if (!SYNC_DATABASE_URL) {
  console.error('SYNC_DATABASE_URL is required');
  process.exit(2);
}
try {
  const parsedDb = new URL(SYNC_DATABASE_URL);
  const dbHost = (parsedDb.hostname || '').toLowerCase();
  if (
    (parsedDb.protocol !== 'postgres:' && parsedDb.protocol !== 'postgresql:') ||
    parsedDb.searchParams.has('host') ||
    parsedDb.searchParams.has('hostaddr') ||
    (dbHost !== '127.0.0.1' && dbHost !== 'localhost' && dbHost !== '::1' && dbHost !== '[::1]')
  ) {
    console.error('SYNC_DATABASE_URL must be a loopback Postgres URL');
    process.exit(2);
  }
} catch {
  console.error('SYNC_DATABASE_URL must be a loopback Postgres URL');
  process.exit(2);
}

const PORT = Number(process.env.CSI_E2E_PORT || 3456);
const API_BASE = 'http://127.0.0.1:' + PORT;
const PASSPHRASE = 'fourteen chars!!';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const tick = () => {
      if (Date.now() > deadline) {
        finish(reject, new Error('server did not become ready'));
        return;
      }
      const req = http.get(url, (res) => {
        res.resume();
        finish(resolve, res.statusCode);
      });
      const timer = setTimeout(() => {
        req.destroy();
        finish(reject, new Error('server did not become ready'));
      }, Math.max(1, deadline - Date.now()));
      req.on('error', () => {
        clearTimeout(timer);
        if (settled) return;
        if (Date.now() > deadline) {
          finish(reject, new Error('server did not become ready'));
          return;
        }
        setTimeout(tick, 250);
      });
      req.on('response', () => {
        clearTimeout(timer);
      });
    };
    tick();
  });
}

function copyExtension() {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'csi-e2e-ext-'));
  const src = path.join(root, 'extension');
  fs.cpSync(src, dest, { recursive: true });
  const manifestPath = path.join(dest, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const hosts = new Set(manifest.host_permissions || []);
  hosts.add(API_BASE + '/*');
  hosts.add('http://127.0.0.1:' + PORT + '/*');
  manifest.host_permissions = Array.from(hosts);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const cfgPath = path.join(dest, 'data', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.apiBaseUrl = API_BASE;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return dest;
}

async function resetE2eDatabase() {
  // Best-effort wipe so prior smoke/e2e runs do not trip rate limits.
  // Prefer DELETE (granted to sync_app) over TRUNCATE.
  try {
    const { createLocalSyncDb } = await import(
      path.join(webRoot, 'scripts/lib/local-sync-db.mjs')
    );
    const db = createLocalSyncDb(SYNC_DATABASE_URL);
    await db.sql`DELETE FROM sync_rate_limits`;
    await db.sql`DELETE FROM sync_sessions`;
    await db.sql`DELETE FROM sync_auth_verifiers`;
    try {
      await db.sql`DELETE FROM sync_deleted_auth_subjects`;
    } catch (deletedSubjectsErr) {
      // Migration 006 may not be applied yet in older local DBs.
    }
    await db.sql`DELETE FROM sync_key_wraps`;
    await db.sql`DELETE FROM sync_dek_wraps`;
    try {
      await db.sql`DELETE FROM sync_record_tombstones`;
    } catch (tombErr) {
      // Migration 007 may be absent on older local DBs.
    }
    await db.sql`DELETE FROM sync_records`;
    await db.sql`DELETE FROM sync_accounts`;
    await db.end();
  } catch (e) {
    console.warn(
      'e2e reset skipped:',
      e && e.message ? e.message : e
    );
  }
}

async function startNextServer() {
  const child = spawn(
    process.execPath,
    [path.join(webRoot, 'node_modules/next/dist/bin/next'), 'dev', '-p', String(PORT)],
    {
      cwd: webRoot,
      env: {
        ...process.env,
        SYNC_API_ENABLED: 'true',
        SYNC_DATABASE_URL,
        SYNC_CURSOR_HMAC_SECRET:
          process.env.SYNC_CURSOR_HMAC_SECRET || 'ci-sync-cursor-hmac',
        ALLOW_DEV_MOCK: 'false',
        PORT: String(PORT)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  let log = '';
  child.stdout.on('data', (d) => {
    log += d.toString();
  });
  child.stderr.on('data', (d) => {
    log += d.toString();
  });
  try {
    await waitForHttp(API_BASE + '/', 60000);
    // Warm the sync register route so the first extension call is not a compile.
    await waitForHttp(API_BASE + '/api/sync/auth/register', 60000);
  } catch (e) {
    child.kill('SIGTERM');
    throw new Error('Next failed to start: ' + e.message + '\n' + log.slice(-2000));
  }
  return { child, log: () => log };
}

async function getExtensionWorker(browser) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const targets = browser.targets();
    const sw = targets.find(
      (t) =>
        t.type() === 'service_worker' &&
        t.url().startsWith('chrome-extension://') &&
        t.url().endsWith('/background.js')
    );
    if (sw) {
      const worker = await sw.worker();
      if (worker) return { target: sw, worker, extensionId: new URL(sw.url()).host };
    }
    await sleep(200);
  }
  const seen = browser.targets().map((t) => t.type() + ':' + t.url());
  throw new Error('extension service worker not found; targets=' + JSON.stringify(seen));
}

async function main() {
  let puppeteer;
  try {
    puppeteer = requireFromWeb('puppeteer');
  } catch (e) {
    console.error('Install puppeteer in web/ to run this e2e (npm i -D puppeteer)');
    process.exit(2);
  }

  const extPath = copyExtension();
  await resetE2eDatabase();
  const server = await startNextServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csi-e2e-chrome-'));

  let browser;
  try {
    // Prefer Chrome for Testing / Chromium via Puppeteer. Branded Google Chrome
    // ignores --load-extension; Puppeteer's enableExtensions uses loadUnpacked.
    const launchOpts = {
      headless: false,
      userDataDir,
      enableExtensions: [extPath],
      // Required for enableExtensions path lists on modern Puppeteer/Chrome.
      pipe: true,
      // Vault setup + register runs PBKDF2 (>=600k) several times in the SW.
      protocolTimeout: 600000,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    };
    if (process.env.CHROME_PATH) {
      launchOpts.executablePath = process.env.CHROME_PATH;
    }
    browser = await puppeteer.launch(launchOpts);

    const { worker } = await getExtensionWorker(browser);
    console.log('e2e: service worker ready');

    // Point sync client at the local API and confirm feature flag.
    // apiBase() only honors _testOnly.setApiBase (not storage); set both.
    await worker.evaluate(async (apiBase) => {
      await chrome.storage.local.set({ csi_api_base: apiBase });
      // PR B keeps SYNC_VAULT_ENABLED false in source; e2e opts in via test hooks.
      if (self.CSI.syncVault && self.CSI.syncVault._testOnly) {
        self.CSI.syncVault._testOnly.setEnabled(true);
      }
      if (self.CSI.syncClient && self.CSI.syncClient._testOnly) {
        self.CSI.syncClient._testOnly.setEnabled(true);
        self.CSI.syncClient._testOnly.setApiBase(apiBase);
      }
    }, API_BASE);

    async function sw(fn, arg) {
      return worker.evaluate(fn, arg);
    }

    // ---- Account A: setup vault, register, sync a profile ----
    console.log('e2e: vault setup');
    const preparedA = await sw(async (passphrase) => {
      const vault = self.CSI.syncVault;
      const prepared = await vault.prepareSetup();
      await vault.completeSetup({
        passphrase,
        recoveryKeySavedConfirmed: true,
        recoveryConfirm: prepared.recoveryDisplay
      });
      return { recoveryDisplay: prepared.recoveryDisplay };
    }, PASSPHRASE);

    console.log('e2e: register');
    const registeredA = await sw(async (payload) => {
      const client = self.CSI.syncClient;
      const sc = self.CSI.syncCrypto;
      const recovery = await sc.generateRecoveryKey();
      const reg = await client.enableAndRegister({
        recoveryKey: recovery.display,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      return {
        accountId: reg.accountId,
        authSubject: reg.authSubject,
        recoveryDisplay: payload.recoveryDisplay,
        syncRecovery: recovery.display
      };
    }, { passphrase: PASSPHRASE, recoveryDisplay: preparedA.recoveryDisplay });

    console.log('e2e: seed local data + syncNow');
    await sw(async () => {
      const client = self.CSI.syncClient;
      await chrome.storage.local.set({
        csi_taste_profile: {
          schemaVersion: 2,
          goals: ['relaxation'],
          updatedAt: 1,
          rev: 1,
          boughtBefore: {}
        },
        csi_compare: [{ name: 'keep-me', url: 'https://example.com/a' }]
      });
      await client.syncNow();
      return true;
    });
    const accountA = registeredA;
    assert(accountA.accountId, 'account A registered');
    console.log('e2e: account A ok');

    // Service worker / process restart resilience: relaunch Chrome on the same
    // profile so the MV3 worker starts cold while storage.local persists.
    console.log('e2e: relaunch chrome for cold service worker');
    await browser.close();
    browser = await puppeteer.launch(launchOpts);
    const afterReload = await getExtensionWorker(browser);
    const worker2 = afterReload.worker;
    console.log('e2e: service worker after relaunch');
    await worker2.evaluate(async (apiBase) => {
      await chrome.storage.local.set({ csi_api_base: apiBase });
      if (self.CSI.syncVault && self.CSI.syncVault._testOnly) {
        self.CSI.syncVault._testOnly.setEnabled(true);
      }
      if (self.CSI.syncClient && self.CSI.syncClient._testOnly) {
        self.CSI.syncClient._testOnly.setEnabled(true);
        self.CSI.syncClient._testOnly.setApiBase(apiBase);
      }
    }, API_BASE);

    async function sw2(fn, arg) {
      return worker2.evaluate(fn, arg);
    }

    console.log('e2e: unlock after relaunch');
    await sw2(async (passphrase) => {
      await self.CSI.syncVault.unlockWithPassphrase(passphrase);
      return true;
    }, PASSPHRASE);
    console.log('e2e: login after relaunch');
    const unlocked = await sw2(async (payload) => {
      const client = self.CSI.syncClient;
      await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      const st = await client.status();
      return { loggedIn: st.loggedIn, configured: st.configured };
    }, {
      passphrase: PASSPHRASE,
      authSubject: accountA.authSubject,
      syncRecovery: accountA.syncRecovery,
      recoveryDisplay: accountA.recoveryDisplay
    });
    assert(unlocked.loggedIn && unlocked.configured, 'login works after service worker restart');
    console.log('e2e: login after relaunch ok');

    console.log('e2e: after profile delete');
    // Delete profile only removes taste profile; sync copy for other stores remains.
    const afterProfileDelete = await sw2(async () => {
      await chrome.storage.local.remove('csi_taste_profile');
      if (self.CSI.syncClient.forgetRecordType) {
        await self.CSI.syncClient.forgetRecordType('taste_profile');
      }
      const local = await chrome.storage.local.get([
        'csi_taste_profile',
        'csi_compare',
        'csi_sync_client_meta',
        'csi_sync_client_state'
      ]);
      const state = local.csi_sync_client_state;
      return {
        profile: local.csi_taste_profile || null,
        compare: local.csi_compare || null,
        meta:
          (state && state.meta) ||
          local.csi_sync_client_meta ||
          null
      };
    });
    assert(afterProfileDelete.profile == null, 'Delete profile removes taste profile');
    assert(afterProfileDelete.compare && afterProfileDelete.compare.length === 1, 'compare remains');
    assert(afterProfileDelete.meta && afterProfileDelete.meta.account_id, 'sync meta remains after profile delete');

    console.log('e2e: delete recover');
    // Injected storage failure during delete, then recoverable retry.
    const deleteRecover = await sw2(async (payload) => {
      const client = self.CSI.syncClient;
      const realRemove = chrome.storage.session.remove.bind(chrome.storage.session);
      let failedOnce = false;
      chrome.storage.session.remove = function (keys, cb) {
        const list = Array.isArray(keys) ? keys : [keys];
        if (!failedOnce && list.indexOf('csi_sync_client_bearer') !== -1) {
          failedOnce = true;
          // chrome.runtime.lastError is not writable here, so fail the call
          // synchronously. storageRemove treats a thrown remove as an error.
          throw new Error('injected session failure');
        }
        return realRemove(keys, cb);
      };
      let firstError = null;
      try {
        await client.deleteSyncedData({ recoveryKey: payload.syncRecovery });
      } catch (e) {
        firstError = e && e.message ? e.message : 'error';
      }
      chrome.storage.session.remove = realRemove;
      const afterFirst = await chrome.storage.local.get([
        'csi_sync_client_meta',
        'csi_sync_client_bases',
        'csi_sync_client_versions',
        'csi_sync_client_state'
      ]);
      const retry = await client.deleteSyncedData({ recoveryKey: payload.syncRecovery });
      const local = await chrome.storage.local.get([
        'csi_sync_client_meta',
        'csi_sync_client_bases',
        'csi_sync_client_versions',
        'csi_compare',
        'csi_sync_client_state'
      ]);
      const pendingAfterFirst =
        afterFirst.csi_sync_client_state && afterFirst.csi_sync_client_state.deletePending;
      const pendingAfter =
        local.csi_sync_client_state && local.csi_sync_client_state.deletePending;
      const stateMeta =
        (local.csi_sync_client_state && local.csi_sync_client_state.meta) ||
        local.csi_sync_client_meta ||
        null;
      const byAccount =
        (local.csi_sync_client_state && local.csi_sync_client_state.byAccount) || {};
      const accountIds = Object.keys(byAccount);
      const bucket = accountIds.length ? byAccount[accountIds[0]] : null;
      return {
        firstError,
        injectionFired: failedOnce,
        firstPending: !!(
          pendingAfterFirst &&
          (pendingAfterFirst === true || pendingAfterFirst.account_id)
        ),
        firstPendingConfirmed: !!(
          pendingAfterFirst && pendingAfterFirst.confirmed === true
        ),
        pendingAfterRetry: !!(
          pendingAfter && (pendingAfter === true || pendingAfter.account_id)
        ),
        retryOk: !!(retry && retry.ok),
        meta: stateMeta,
        bases: bucket ? bucket.bases : local.csi_sync_client_bases || null,
        versions: bucket ? bucket.versions : local.csi_sync_client_versions || null,
        compare: local.csi_compare || null
      };
    }, { syncRecovery: accountA.syncRecovery });
    assert(deleteRecover.injectionFired, 'injected session failure reaches deleteSyncedData');
    assert(deleteRecover.firstError, 'first delete reports a failure');
    assert(deleteRecover.firstPending, 'confirmed server delete leaves a local purge marker');
    assert(deleteRecover.firstPendingConfirmed, 'interrupted purge marker is confirmed');
    assert(deleteRecover.retryOk, 'delete retry succeeds after injected failure');
    assert(!deleteRecover.pendingAfterRetry, 'delete retry clears the local purge marker');
    assert(deleteRecover.meta == null, 'Delete synced data clears sync meta');
    assert(deleteRecover.bases == null, 'Delete synced data clears sync bases');
    assert(deleteRecover.versions == null, 'Delete synced data clears sync versions');
    assert(deleteRecover.compare && deleteRecover.compare.length === 1, 'compare survives synced-data delete');

    console.log('e2e: signed-out keep');
    // Re-register, sync, then sign-out clears local sync copy.
    const signedOut = await sw2(async (payload) => {
      const vault = self.CSI.syncVault;
      const client = self.CSI.syncClient;
      const sc = self.CSI.syncCrypto;
      // Vault may still be unlocked from earlier; ensure configured.
      let status = await vault.status();
      if (!status.configured) {
        const prepared = await vault.prepareSetup();
        await vault.completeSetup({
          passphrase: payload.passphrase,
          recoveryKeySavedConfirmed: true,
          recoveryConfirm: prepared.recoveryDisplay
        });
        payload.recoveryDisplay = prepared.recoveryDisplay;
      } else if (!status.unlocked) {
        await vault.unlockWithPassphrase(payload.passphrase);
      }
      if (client._testOnly) {
        client._testOnly.setEnabled(true);
        client._testOnly.setApiBase(payload.apiBase);
      }
      if (vault._testOnly) vault._testOnly.setEnabled(true);
      const recovery = await sc.generateRecoveryKey();
      const reg = await client.enableAndRegister({
        recoveryKey: recovery.display,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      await chrome.storage.local.set({
        csi_taste_profile: {
          schemaVersion: 2,
          goals: ['daytime-focus'],
          updatedAt: 2,
          rev: 2,
          boughtBefore: {}
        }
      });
      await client.syncNow();
      await client.logout();
      const local = await chrome.storage.local.get([
        'csi_sync_client_meta',
        'csi_sync_client_state',
        'csi_taste_profile'
      ]);
      const bearer = await chrome.storage.session.get('csi_sync_client_bearer');
      return {
        accountId: reg.accountId,
        authSubject: reg.authSubject,
        syncRecovery: recovery.display,
        recoveryDisplay: payload.recoveryDisplay,
        meta:
          (local.csi_sync_client_state && local.csi_sync_client_state.meta) ||
          local.csi_sync_client_meta ||
          null,
        profile: local.csi_taste_profile || null,
        bearer: bearer.csi_sync_client_bearer || null
      };
    }, {
      passphrase: PASSPHRASE,
      recoveryDisplay: accountA.recoveryDisplay,
      apiBase: API_BASE
    });
    assert(signedOut.bearer == null, 'sign-out clears bearer');
    assert(signedOut.meta && signedOut.meta.account_id, 'sign-out keeps sync meta (session-only logout)');
    assert(signedOut.profile && signedOut.profile.goals[0] === 'daytime-focus', 'sign-out keeps taste profile');

    console.log('e2e: delete+recreate');
    // Delete then recreate taste profile must sync via restore_deleted.
    const recreate = await sw2(async (payload) => {
      const vault = self.CSI.syncVault;
      const client = self.CSI.syncClient;
      let status = await vault.status();
      if (!status.configured) {
        const prepared = await vault.prepareSetup();
        await vault.completeSetup({
          passphrase: payload.passphrase,
          recoveryKeySavedConfirmed: true,
          recoveryConfirm: prepared.recoveryDisplay
        });
        payload.recoveryDisplay = prepared.recoveryDisplay;
      } else if (!status.unlocked) {
        await vault.unlockWithPassphrase(payload.passphrase);
      }
      if (client._testOnly) {
        client._testOnly.setEnabled(true);
        client._testOnly.setApiBase(payload.apiBase);
      }
      if (vault._testOnly) vault._testOnly.setEnabled(true);
      // Same account as the signed-out session -- do not mint a new auth subject.
      await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      // Align with remote before intentional delete + recreate.
      await client.syncNow();
      const beforeDelete = await client.downloadAndDecryptRecords();
      const tasteBefore = beforeDelete.find((row) => row.record_type === 'taste_profile');
      await chrome.storage.local.remove('csi_taste_profile');
      await client.forgetRecordType('taste_profile');
      await client.syncNow();
      const afterDelete = await client._testOnly.downloadRecordsAndServerTombstones();
      const liveTaste = afterDelete.records.filter(
        (row) => tasteBefore && row.record_id === tasteBefore.record_id
      );
      await chrome.storage.local.set({
        csi_taste_profile: {
          schemaVersion: 2,
          goals: ['mood-creative'],
          updatedAt: Date.now(),
          rev: 11,
          boughtBefore: {}
        }
      });
      await client.syncNow();
      const after = await client.downloadAndDecryptRecords();
      const taste = after.find((row) => row.record_type === 'taste_profile');
      await client.logout();
      return {
        deletedLive: liveTaste.length,
        tombstones: afterDelete.tombstones.length,
        restoredGoal: taste && taste.payload && taste.payload.goals && taste.payload.goals[0],
        recoveryDisplay: payload.recoveryDisplay
      };
    }, {
      passphrase: PASSPHRASE,
      recoveryDisplay: signedOut.recoveryDisplay,
      authSubject: signedOut.authSubject,
      syncRecovery: signedOut.syncRecovery,
      apiBase: API_BASE
    });
    assert(recreate.deletedLive === 0, 'delete clears the live remote profile');
    assert(recreate.tombstones >= 1, 'server tombstone exists after delete');
    assert(recreate.restoredGoal === 'mood-creative', 'recreate syncs via restore_deleted');

    // A signed-out device that still holds a pre-delete local copy must not
    // resurrect another device's deletion after it signs back in.
    console.log('e2e: signed-out no-resurrect');
    const noResurrect = await sw2(async (payload) => {
      const vault = self.CSI.syncVault;
      const client = self.CSI.syncClient;
      let status = await vault.status();
      if (!status.configured) {
        const prepared = await vault.prepareSetup();
        await vault.completeSetup({
          passphrase: payload.passphrase,
          recoveryKeySavedConfirmed: true,
          recoveryConfirm: prepared.recoveryDisplay
        });
        payload.recoveryDisplay = prepared.recoveryDisplay;
      } else if (!status.unlocked) {
        await vault.unlockWithPassphrase(payload.passphrase);
      }
      if (client._testOnly) {
        client._testOnly.setEnabled(true);
        client._testOnly.setApiBase(payload.apiBase);
      }
      if (vault._testOnly) vault._testOnly.setEnabled(true);
      await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      // Align local with remote so the signed-out snapshot matches the merge base.
      await client.syncNow();
      const before = await client.downloadAndDecryptRecords();
      const taste = before.find((row) => row.record_type === 'taste_profile');
      if (!taste) throw new Error('expected live taste profile before deletion');
      const base = payload.apiBase;
      const snap = await chrome.storage.local.get(['csi_sync_client_state', 'csi_taste_profile']);
      await client.logout();
      // Another device deletes while this device is signed out.
      const other = await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      const otherBearer = await chrome.storage.session.get('csi_sync_client_bearer');
      const otherToken =
        otherBearer && otherBearer.csi_sync_client_bearer
          ? otherBearer.csi_sync_client_bearer.token
          : null;
      const del = await fetch(String(base).replace(/\/+$/, '') + '/api/sync/records', {
        method: 'DELETE',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer ' + otherToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          record_id: taste.record_id,
          expected_record_version: taste.record_version
        })
      });
      await client.logout();
      // Signed-out device comes back with its pre-delete local copy.
      await chrome.storage.local.set({
        csi_sync_client_state: snap.csi_sync_client_state,
        csi_taste_profile: snap.csi_taste_profile
      });
      await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      await client.syncNow();
      const after = await client.downloadAndDecryptRecords();
      const local = await chrome.storage.local.get('csi_taste_profile');
      await client.logout();
      return {
        otherLogin: !!(other && other.accountId),
        deleteStatus: del.status,
        stillGone: !after.find((row) => row.record_type === 'taste_profile'),
        localCleared: local.csi_taste_profile == null
      };
    }, {
      passphrase: PASSPHRASE,
      recoveryDisplay: signedOut.recoveryDisplay,
      authSubject: signedOut.authSubject,
      syncRecovery: signedOut.syncRecovery,
      apiBase: API_BASE
    });
    assert(noResurrect.deleteStatus === 200, 'remote profile deleted');
    assert(noResurrect.stillGone, 'stale device does not resurrect remote deletion');
    assert(noResurrect.localCleared, 'matching stale local is cleared');

    // Device A deletes locally (keeps tombstone), device B restores via
    // restore_deleted, then A reconnects and conflicts instead of adopting.
    console.log('e2e: peer-restore conflict');
    const peerAdopt = await sw2(async (payload) => {
      const vault = self.CSI.syncVault;
      const client = self.CSI.syncClient;
      let status = await vault.status();
      if (!status.configured) {
        const prepared = await vault.prepareSetup();
        await vault.completeSetup({
          passphrase: payload.passphrase,
          recoveryKeySavedConfirmed: true,
          recoveryConfirm: prepared.recoveryDisplay
        });
        payload.recoveryDisplay = prepared.recoveryDisplay;
      } else if (!status.unlocked) {
        await vault.unlockWithPassphrase(payload.passphrase);
      }
      if (client._testOnly) {
        client._testOnly.setEnabled(true);
        client._testOnly.setApiBase(payload.apiBase);
      }
      if (vault._testOnly) vault._testOnly.setEnabled(true);
      await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      // Prior tests may have left a server tombstone; recreate intentionally.
      await chrome.storage.local.remove('csi_taste_profile');
      await client.forgetRecordType('taste_profile');
      await client.syncNow();
      await chrome.storage.local.set({
        csi_taste_profile: {
          enabled: true,
          schemaVersion: 2,
          goals: ['daytime-focus'],
          updatedAt: Date.now(),
          rev: 20,
          boughtBefore: {}
        }
      });
      await client.syncNow();
      const before = await client.downloadAndDecryptRecords();
      const taste = before.find((row) => row.record_type === 'taste_profile');
      if (!taste) throw new Error('expected live taste profile before peer-restore test');
      await chrome.storage.local.remove('csi_taste_profile');
      await client.forgetRecordType('taste_profile');
      // Lose the DELETE response after the server applies it. The local
      // tombstone must stay durable for the reconnect.
      const realFetch = globalThis.fetch.bind(globalThis);
      let deletedThenStopped = false;
      if (client._testOnly) {
        client._testOnly.setFetch(async (url, init) => {
          const res = await realFetch(url, init);
          if (
            !deletedThenStopped &&
            init &&
            init.method === 'DELETE' &&
            String(url).includes('/api/sync/records') &&
            res &&
            res.ok
          ) {
            deletedThenStopped = true;
            throw new Error('stop_after_delete');
          }
          return res;
        });
      }
      let stopped = false;
      try {
        await client.syncNow();
      } catch (e) {
        stopped = !!(e && e.message === 'stop_after_delete');
      }
      if (client._testOnly) client._testOnly.setFetch(null);
      if (!stopped || !deletedThenStopped) {
        throw new Error('expected delete interrupt after the remote delete');
      }
      const deletedState = await chrome.storage.local.get('csi_sync_client_state');
      const accountId =
        (deletedState.csi_sync_client_state &&
          deletedState.csi_sync_client_state.meta &&
          deletedState.csi_sync_client_state.meta.account_id) ||
        null;
      if (!accountId || !deletedState.csi_sync_client_state.byAccount[accountId]) {
        throw new Error('missing account state after remote delete');
      }
      const interruptedTomb =
        deletedState.csi_sync_client_state.byAccount[accountId].localTombstones &&
        deletedState.csi_sync_client_state.byAccount[accountId].localTombstones[taste.record_id];
      if (!interruptedTomb) {
        throw new Error('interrupted delete did not keep the local tombstone');
      }
      await chrome.storage.local.remove('csi_taste_profile');
      const offline = await chrome.storage.local.get(['csi_sync_client_state', 'csi_taste_profile']);
      const offlineTombs =
        offline.csi_sync_client_state.byAccount[accountId].localTombstones;
      const offlineTomb = offlineTombs && offlineTombs[taste.record_id];
      const hadTombstone = !!offlineTomb;
      const tombstoneVersion =
        offlineTomb && typeof offlineTomb.version === 'number' ? offlineTomb.version : null;
      await client.logout();

      // Device B restores against the existing server tombstone. Keep recreate
      // intent, but do not reuse A's local tombstone as the reconnect snapshot.
      const peerState = JSON.parse(JSON.stringify(offline.csi_sync_client_state));
      if (accountId && peerState.byAccount && peerState.byAccount[accountId]) {
        peerState.byAccount[accountId].localTombstones = {};
      }
      await chrome.storage.local.set({ csi_sync_client_state: peerState });
      await chrome.storage.local.remove('csi_taste_profile');
      await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      await chrome.storage.local.set({
        csi_taste_profile: {
          enabled: true,
          schemaVersion: 2,
          goals: ['mood-creative'],
          updatedAt: Date.now(),
          rev: 21,
          boughtBefore: {}
        }
      });
      await client.syncNow();
      const peerRows = await client.downloadAndDecryptRecords();
      const peerTaste = peerRows.find((row) => row.record_type === 'taste_profile');
      await client.logout();

      // Device A reconnects with its offline tombstone and must conflict.
      await chrome.storage.local.set({
        csi_sync_client_state: offline.csi_sync_client_state
      });
      await chrome.storage.local.remove('csi_taste_profile');
      await client.login({
        authSubject: payload.authSubject,
        recoveryKey: payload.syncRecovery,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      let conflicted = false;
      try {
        await client.syncNow();
      } catch (e) {
        conflicted = !!(e && e.message === 'conflict');
      }
      const after = await chrome.storage.local.get('csi_taste_profile');
      const remote = await client.downloadAndDecryptRecords();
      const remoteTaste = remote.find((row) => row.record_type === 'taste_profile');
      await client.logout();
      return {
        hadTombstone: hadTombstone,
        tombstoneVersion: tombstoneVersion,
        peerVersion: peerTaste && peerTaste.record_version,
        peerGoal: peerTaste && peerTaste.payload && peerTaste.payload.goals && peerTaste.payload.goals[0],
        conflicted: conflicted,
        localMissing: after.csi_taste_profile == null,
        remoteGoal:
          remoteTaste && remoteTaste.payload && remoteTaste.payload.goals && remoteTaste.payload.goals[0],
        recoveryDisplay: payload.recoveryDisplay
      };
    }, {
      passphrase: PASSPHRASE,
      recoveryDisplay: signedOut.recoveryDisplay,
      authSubject: signedOut.authSubject,
      syncRecovery: signedOut.syncRecovery,
      apiBase: API_BASE
    });
    assert(peerAdopt.hadTombstone, 'device A kept a local tombstone while offline');
    assert(
      peerAdopt.tombstoneVersion != null &&
        peerAdopt.peerVersion === peerAdopt.tombstoneVersion + 1,
      'device B restore_deleted recreates at tombstone version + 1'
    );
    assert(peerAdopt.peerGoal === 'mood-creative', 'device B restored the new profile');
    assert(peerAdopt.conflicted, 'device A conflicts with the peer recreate');
    assert(peerAdopt.localMissing, 'device A does not adopt the peer recreate locally');
    assert(peerAdopt.remoteGoal === 'mood-creative', 'peer recreate stays live on the server');

    // Two-account isolation: A and B cannot read each other's wraps via the API.
    const isolation = await sw2(async (payload) => {
      const vault = self.CSI.syncVault;
      const client = self.CSI.syncClient;
      const sc = self.CSI.syncCrypto;
      let status = await vault.status();
      if (!status.unlocked) {
        await vault.unlockWithPassphrase(payload.passphrase);
      }
      if (client._testOnly) {
        client._testOnly.setEnabled(true);
        client._testOnly.setApiBase(payload.apiBase);
        // Drop prior account meta so a new recovery key can mint a new auth subject.
        await client._testOnly.clearMeta();
      }
      if (vault._testOnly) vault._testOnly.setEnabled(true);
      const recoveryA = await sc.generateRecoveryKey();
      const a = await client.enableAndRegister({
        recoveryKey: recoveryA.display,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      await client.syncLocalWraps();
      await client.syncNow();
      const wrapsA = await client.downloadKeyWraps();
      const recordsA = await client.downloadRecords();
      const bearerA = await chrome.storage.session.get('csi_sync_client_bearer');
      const tokenA =
        bearerA && bearerA.csi_sync_client_bearer
          ? bearerA.csi_sync_client_bearer.token
          : null;
      await client.logout();

      // Second vault/account on the same device profile is simulated by a fresh
      // register after logout; uses a new recovery key for auth subject.
      if (client._testOnly) await client._testOnly.clearMeta();
      const recoveryB = await sc.generateRecoveryKey();
      const b = await client.enableAndRegister({
        recoveryKey: recoveryB.display,
        vaultRecoveryKey: payload.recoveryDisplay,
        passphrase: payload.passphrase
      });
      await client.syncLocalWraps();
      await client.syncNow();
      const wrapsB = await client.downloadKeyWraps();
      const recordsB = await client.downloadRecords();
      // A's prior bearer must not authorize reads after logout / account switch.
      let staleStatus = null;
      if (tokenA) {
        const base = payload.apiBase;
        const res = await fetch(String(base).replace(/\/+$/, '') + '/api/sync/key-wraps?limit=10', {
          headers: {
            Accept: 'application/json',
            Authorization: 'Bearer ' + tokenA
          }
        });
        staleStatus = res.status;
      }
      const idsA = recordsA.map((row) => row.record_id);
      const idsB = recordsB.map((row) => row.record_id);
      const overlap = idsA.filter((id) => idsB.indexOf(id) !== -1);
      return {
        accountA: a.accountId,
        accountB: b.accountId,
        wrapsA: wrapsA.length,
        wrapsB: wrapsB.length,
        recordsA: idsA.length,
        recordsB: idsB.length,
        overlap: overlap.length,
        distinct: a.accountId !== b.accountId,
        staleStatus: staleStatus
      };
    }, { passphrase: PASSPHRASE, recoveryDisplay: accountA.recoveryDisplay, apiBase: API_BASE });
    assert(isolation.distinct, 'two accounts are distinct');
    assert(isolation.wrapsA >= 1, 'account A uploaded wraps');
    assert(isolation.wrapsB >= 1, 'account B uploaded wraps');
    assert(isolation.recordsA >= 1, 'account A uploaded records');
    assert(isolation.recordsB >= 1, 'account B uploaded records');
    assert(isolation.overlap === 0, 'account B records do not include account A record ids');
    assert(
      isolation.staleStatus === 401 || isolation.staleStatus === 403,
      'prior account bearer is rejected after logout'
    );

    console.log('e2e-sync-chrome: OK');
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (e) {
        /* ignore */
      }
    }
    try {
      server.child.kill('SIGTERM');
    } catch (e) {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error('e2e-sync-chrome FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
