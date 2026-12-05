#!/usr/bin/env node
/**
 * Headless checks for the opt-in local taste profile (no Chrome required).
 * Run: node scripts/smoke-profile.mjs
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const ext = path.join(root, 'extension');

function loadScripts(files, sandbox) {
  for (const f of files) {
    const code = fs.readFileSync(path.join(ext, f), 'utf8');
    vm.runInContext(code, sandbox, { filename: f });
  }
}

function makeChrome(store, opts = {}) {
  const runtime = { getURL: (p) => p, lastError: null };
  return {
    runtime,
    storage: {
      local: {
        get: (keys, cb) => {
          opts._getCalls = (opts._getCalls || 0) + 1;
          if (opts.failGetOnCall && opts._getCalls === opts.failGetOnCall) {
            runtime.lastError = { message: 'storage read failed' };
            opts.failGetOnCall = 0;
            cb && cb({});
            runtime.lastError = null;
            return;
          }
          if (keys == null) {
            cb({ ...store });
            return;
          }
          const list = Array.isArray(keys)
            ? keys
            : typeof keys === 'string'
              ? [keys]
              : Object.keys(keys);
          const out = {};
          list.forEach((k) => {
            if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = store[k];
          });
          cb(out);
        },
        set: (obj, cb) => {
          if (opts.failNextSet) {
            runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
            opts.failNextSet = false;
            cb && cb();
            runtime.lastError = null;
            return;
          }
          Object.assign(store, obj);
          cb && cb();
        },
        remove: (keys, cb) => {
          if (opts.failNextRemove) {
            runtime.lastError = { message: 'storage remove failed' };
            opts.failNextRemove = false;
            cb && cb();
            runtime.lastError = null;
            return;
          }
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => {
            delete store[k];
          });
          cb && cb();
        }
      }
    }
  };
}

const store = {};
const chromeOpts = { failNextSet: false, failNextRemove: false, failGetOnCall: 0, _getCalls: 0 };
const sandbox = {
  console,
  URL,
  chrome: makeChrome(store, chromeOpts),
  globalThis: null,
  window: null
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;

loadScripts(
  [
    'lib/csi-packaged-paths.js',
    'lib/csi-core.js',
    'lib/csi-profile.js',
    'lib/csi-storage.js',
    'lib/csi-fetch.js'
  ],
  vm.createContext(sandbox)
);

const CSI = sandbox.CSI;
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

assert(CSI.profile, 'profile module');
assert(CSI.storage.KEYS.PROFILE === 'csi_taste_profile', 'storage key');
assert(CSI.features === undefined, 'profile tests do not require feature gates');

assert(CSI.profile.SCHEMA_VERSION === 2, 'schema version 2');
assert(CSI.profile.STORAGE_KEY === 'csi_taste_profile', 'storage key constant');
assert(
  CSI.profile.FORMS.every((id) => CSI.profile.FORMAT_IDS.includes(id)),
  'popup FORMS are a subset of FORMAT_IDS'
);
assert(
  CSI.profile.formatMatchesProduct(
    { formats: [{ id: 'vape-live-resin-rosin', slot: null }] },
    'vape'
  ),
  'detailed vape format matches productFormKey vape'
);
assert(
  CSI.profile.formatMatchesProduct({ formats: [{ id: 'troche', slot: null }] }, 'edible'),
  'troche format matches edible productFormKey'
);
assert(
  CSI.profile.formatMatchesProduct({ formats: [{ id: 'tincture-rso', slot: null }] }, 'edible'),
  'tincture-rso format matches edible productFormKey'
);

function copyFacingText(node, out = []) {
  if (typeof node === 'string') out.push(node);
  else if (node && typeof node === 'object') Object.values(node).forEach((v) => copyFacingText(v, out));
  return out;
}
const copyBlob = copyFacingText(CSI.profile.COPY).join(' ');
assert(
  !/\b(mood|health|symptom|dosing|dose|medical|effects?|relief|anxiety|pain|treatment|euphoria)\b/i.test(
    copyBlob
  ),
  'no medical or effects language in profile copy'
);
assert(/shopping/i.test(CSI.profile.COPY.goalLabels['sleep-time']), 'goals framed as shopping prefs');

const loadedEmpty = await CSI.storage.loadTasteProfile();
assert(loadedEmpty.enabled === false, 'opt-in default is off');
assert(!Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'nothing stored until opt-in');

const skipped = await CSI.storage.saveTasteProfile({
  enabled: false,
  formats: [{ id: 'flower', slot: null }]
});
assert(skipped.ok, 'disabled payload before opt-in is accepted as a no-store');
assert(!Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'unchecked profile is not written before first opt-in');

const rejectedNotes = CSI.profile.normalize({
  enabled: true,
  notes: 'citrus mood for evenings'
});
assert(!rejectedNotes.ok, 'free-text notes field rejected');

const rejectedUnknown = CSI.profile.normalize({
  enabled: true,
  favoriteVibe: 'calm'
});
assert(!rejectedUnknown.ok && /unknown field/.test(rejectedUnknown.error), 'unknown fields rejected');

const rejectedTerp = CSI.profile.normalize({
  enabled: true,
  likedTerpenes: ['smells like candy']
});
assert(!rejectedTerp.ok, 'unknown terpene string rejected');

const rejectedSubstring = CSI.profile.normalize({
  enabled: true,
  likedTerpenes: ['contains limonene']
});
assert(!rejectedSubstring.ok, 'substring terpene phrases are rejected');

const aliasTerp = CSI.profile.normalize({
  enabled: true,
  likedTerpenes: ['myrcene', 'Limonene']
});
assert(aliasTerp.ok && aliasTerp.value.likedTerpenes.includes('Beta-Myrcene'), 'explicit myrcene alias');
assert(aliasTerp.value.likedTerpenes.includes('Limonene'), 'canonical Limonene id');

const rejectedForm = CSI.profile.normalize({
  enabled: true,
  formats: ['gummies']
});
assert(!rejectedForm.ok, 'unknown format rejected');

const rejectedBrand = CSI.profile.normalize({
  enabled: true,
  brandLoves: ['<script>alert(1)</script>']
});
assert(!rejectedBrand.ok, 'free-text / unsafe brand rejected');

const rejectedUrl = CSI.profile.normalize({
  enabled: true,
  boughtBefore: { 'https://evil.example/product/1': 'rebuy' }
});
assert(!rejectedUrl.ok, 'unsupported product URL rejected');

const sampleUrl = 'https://www.sunnyside.shop/product/abc-1';
const saved = await CSI.storage.saveTasteProfile({
  enabled: true,
  formats: [
    { id: 'flower', slot: 'day' },
    { id: 'vape', slot: null }
  ],
  sizes: ['3.5g'],
  cannabinoidRatio: 'thc-forward',
  potencyBandThc: '15-25',
  likedTerpenes: ['Limonene', 'Beta-Myrcene'],
  avoidTerpenes: ['Linalool'],
  budget: { min: 20, max: 80, currency: 'USD' },
  watchedStores: ['sunnyside', 'zenleaf', 'sunnyside'],
  brandLoves: ['Savvy'],
  brandAvoids: ['House Brand'],
  dealTier: 'sale',
  dealsOnly: false,
  boughtBefore: { [sampleUrl]: 'rebuy' }
});
assert(saved.ok && saved.value.enabled === true, 'opt-in save');
assert(store.csi_taste_profile, 'profile written to chrome.storage.local');
assert(saved.value.schemaVersion === 2, 'stored schema v2');
assert(
  JSON.stringify(saved.value.watchedStores) === JSON.stringify(['sunnyside', 'zenleaf']),
  'watchedStores deduped with home first'
);
assert(saved.value.budget.max === 80 && saved.value.budget.min === 20, 'budget range kept');
assert(saved.value.likedTerpenes.includes('Limonene'), 'liked terpenes kept');
assert(saved.value.boughtBefore[CSI.profile.productKeyFromUrl(sampleUrl)] === 'rebuy', 'flag stored');

const edited = await CSI.storage.saveTasteProfile({
  ...saved.value,
  potencyBandThc: '25-plus',
  budget: { min: null, max: 120, currency: 'USD' }
});
assert(edited.ok && edited.value.potencyBandThc === '25-plus', 'edit persists');
assert(edited.value.budget.max === 120, 'budget edit');

const dumped = await CSI.storage.exportTasteProfile();
assert(dumped.ok && dumped.json.includes('"schemaVersion": 2'), 'export json');
const roundTrip = CSI.profile.normalize(JSON.parse(dumped.json));
assert(roundTrip.ok && roundTrip.value.budget.max === 120, 'export round-trip');

const flagged = await CSI.storage.setBoughtBeforeFlag(sampleUrl, 'never');
assert(flagged.ok && flagged.value.boughtBefore[CSI.profile.productKeyFromUrl(sampleUrl)] === 'never', 'flag update');
const cleared = await CSI.storage.setBoughtBeforeFlag(sampleUrl, 'never');
assert(cleared.ok && !cleared.value.boughtBefore[CSI.profile.productKeyFromUrl(sampleUrl)], 'same flag clears');

const otherUrl = 'https://www.sunnyside.shop/product/xyz-2';
const [flagA, flagB] = await Promise.all([
  CSI.storage.setBoughtBeforeFlag(sampleUrl, 'rebuy'),
  CSI.storage.setBoughtBeforeFlag(otherUrl, 'fine')
]);
assert(flagA.ok && flagB.ok, 'concurrent bought-before writes succeed');
const afterConcurrent = await CSI.storage.loadTasteProfile();
assert(
  afterConcurrent.boughtBefore[CSI.profile.productKeyFromUrl(sampleUrl)] === 'rebuy',
  'first concurrent flag kept'
);
assert(
  afterConcurrent.boughtBefore[CSI.profile.productKeyFromUrl(otherUrl)] === 'fine',
  'second concurrent flag kept'
);

assert(typeof CSI.storeElementProduct === 'function', 'host product cache helper');
const hostCard = { dataset: {} };
CSI.storeElementProduct(hostCard, {
  url: sampleUrl,
  name: 'Test Flower',
  matchScore: 0.88,
  tasteProfile: afterConcurrent,
  tasteMap: { preferredTerpenes: { Limonene: 1 }, avoidTerpenes: [] }
});
const hostJson = JSON.parse(hostCard.dataset.csiProductData);
assert(!Object.prototype.hasOwnProperty.call(hostJson, 'tasteProfile'), 'data-csi-product-data omits taste profile');
assert(!Object.prototype.hasOwnProperty.call(hostJson, 'tasteMap'), 'data-csi-product-data omits taste map');
assert(hostJson.matchScore === 0.88, 'derived match score may be cached on the card');
assert(hostJson.name === 'Test Flower', 'product fields still cached');
assert(!CSI.getElementProduct(hostCard).tasteProfile, 'getElementProduct does not return profile');

const map = {
  preferredTerpenes: { Humulene: 0.4 },
  avoidTerpenes: [],
  minMatchScore: 0.32,
  preferHighTotalTerps: true
};
const merged = CSI.profile.applyToTasteMap(map, edited.value);
assert(merged.preferredTerpenes.Humulene === 0.4, 'existing taste-map weights kept');
assert(merged.preferredTerpenes.Limonene === 0.75, 'profile liked terpenes feed the map');
assert(merged.avoidTerpenes.includes('Linalool'), 'profile avoid terpenes feed the map');
assert(map.preferredTerpenes.Limonene == null, 'taste map object is not mutated in place');

// Uncheck + Save keeps the key with enabled:false (fields + boughtBefore retained).
const boughtKey = CSI.profile.productKeyFromUrl(sampleUrl);
store.csi_taste_profile = {
  ...store.csi_taste_profile,
  boughtBefore: { [boughtKey]: 'rebuy' }
};
const disabled = await CSI.storage.saveTasteProfile({ enabled: false });
assert(disabled.ok && disabled.value.enabled === false, 'disable save ok');
assert(Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'disable keeps the storage key');
assert(store.csi_taste_profile.enabled === false, 'stored enabled is false');
assert(
  CSI.profile.formatIds(store.csi_taste_profile).includes('flower'),
  'formats retained while disabled'
);
assert(store.csi_taste_profile.budget.max === 120, 'budget retained while disabled');
assert(store.csi_taste_profile.dealTier === 'sale', 'deal tier retained while disabled');
assert(store.csi_taste_profile.boughtBefore[boughtKey] === 'rebuy', 'boughtBefore retained while disabled');

const loadedDisabled = await CSI.storage.loadTasteProfile();
assert(loadedDisabled.enabled === false, 'load reports disabled');
assert(CSI.profile.isStoredProfile(loadedDisabled), 'load returns full stored profile when disabled');
assert(loadedDisabled.likedTerpenes.includes('Limonene'), 'popup can reload liked terpenes while off');
assert(loadedDisabled.boughtBefore[boughtKey] === 'rebuy', 'popup can reload boughtBefore while off');

const exportWhileOff = await CSI.storage.exportTasteProfile();
assert(exportWhileOff.ok && exportWhileOff.json.includes('"enabled": false'), 'export stays available while data exists');

const noFlagWhileOff = await CSI.storage.setBoughtBeforeFlag(sampleUrl, 'fine');
assert(!noFlagWhileOff.ok, 'bought-before writes require enabled profile');

const reenabled = await CSI.storage.saveTasteProfile({ ...loadedDisabled, enabled: true });
assert(reenabled.ok && reenabled.value.enabled === true, 're-enable without blank rewrite');
assert(CSI.profile.formatIds(reenabled.value).includes('flower'), 're-enable keeps formats');
assert(reenabled.value.boughtBefore[boughtKey] === 'rebuy', 're-enable keeps boughtBefore');

await CSI.storage.saveTasteProfile({ enabled: false });
await CSI.storage.deleteTasteProfile();
assert(!Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'delete removes the key');
const afterDelete = await CSI.storage.loadTasteProfile();
assert(afterDelete.enabled === false, 'load after delete is off');
assert(!CSI.profile.isStoredProfile(afterDelete), 'delete leaves no stored fields');
const noExport = await CSI.storage.exportTasteProfile();
assert(!noExport.ok, 'export fails when nothing is stored');

// --- v1 → v2 migration ---
const v1WithBudget = {
  schemaVersion: 1,
  enabled: true,
  updatedAt: 1000,
  forms: ['flower', 'vape', 'gummies'],
  sizes: ['3.5g'],
  cannabinoidRatio: 'thc-forward',
  potencyBandThc: '15-25',
  likedTerpenes: ['Limonene'],
  avoidTerpenes: [],
  tripBudgetUsd: 75,
  homeStore: 'zenleaf',
  secondaryStores: ['sunnyside', 'zenleaf', 'dutchie'],
  brandLoyal: ['Savvy'],
  brandAvoid: ['Skip Co'],
  dealTier: 'any',
  boughtBefore: { [sampleUrl]: 'fine' }
};
store.csi_taste_profile = v1WithBudget;
const migrated = await CSI.storage.loadTasteProfile();
assert(migrated.schemaVersion === 2, 'load migrates v1 to v2');
assert(store.csi_taste_profile.schemaVersion === 2, 'migration written back once');
assert(migrated.budget && migrated.budget.max === 75 && migrated.budget.currency === 'USD', 'v1 budget maps to budget.max');
assert(migrated.budget.min == null, 'v1 budget.min stays unset');
assert(
  JSON.stringify(migrated.watchedStores) === JSON.stringify(['zenleaf', 'sunnyside', 'dutchie']),
  'homeStore first then secondary, deduped'
);
assert(
  CSI.profile.formatIds(migrated).includes('flower') && CSI.profile.formatIds(migrated).includes('vape'),
  'v1 forms migrate to formats'
);
assert(!CSI.profile.formatIds(migrated).includes('gummies'), 'unknown v1 form dropped');
assert(migrated.brandLoves.includes('Savvy') && migrated.brandAvoids.includes('Skip Co'), 'brands migrate');
assert(!Object.prototype.hasOwnProperty.call(migrated, 'homeStore'), 'v1 homeStore not retained');
assert(!Object.prototype.hasOwnProperty.call(migrated, 'tripBudgetUsd'), 'v1 tripBudgetUsd not retained');

// Idempotent: loading again does not change shape
const migratedAgain = await CSI.storage.loadTasteProfile();
assert(migratedAgain.schemaVersion === 2, 'second load stays v2');
assert(
  JSON.stringify(migratedAgain.watchedStores) === JSON.stringify(migrated.watchedStores),
  'migration is idempotent'
);

// Migration write failure must still return the in-memory v2 profile (not abort load).
await CSI.storage.deleteTasteProfile();
store.csi_taste_profile = { ...v1WithBudget };
chromeOpts.failNextSet = true;
const migratedDespiteWriteFail = await CSI.storage.loadTasteProfile();
assert(chromeOpts.failNextSet === false, 'migration attempted a write');
assert(migratedDespiteWriteFail.schemaVersion === 2, 'migration returns v2 even when write rejects');
assert(migratedDespiteWriteFail.budget && migratedDespiteWriteFail.budget.max === 75, 'in-memory migrated budget intact');
assert(store.csi_taste_profile.schemaVersion === 1, 'failed migration write left v1 on disk');

// Recheck read failure must keep in-memory v2 (not treat as delete).
await CSI.storage.deleteTasteProfile();
store.csi_taste_profile = { ...v1WithBudget };
chromeOpts._getCalls = 0;
chromeOpts.failGetOnCall = 2; // soft first get succeeds; strict recheck fails
const migratedDespiteReadFail = await CSI.storage.loadTasteProfile();
assert(migratedDespiteReadFail.schemaVersion === 2, 'migration returns v2 when recheck read fails');
assert(migratedDespiteReadFail.enabled === true, 'read-fail path keeps enabled profile');
assert(store.csi_taste_profile.schemaVersion === 1, 'failed recheck read left v1 on disk');

await CSI.storage.deleteTasteProfile();
const v1NoBudget = {
  schemaVersion: 1,
  enabled: true,
  forms: ['edible'],
  sizes: [],
  likedTerpenes: [],
  avoidTerpenes: [],
  tripBudgetUsd: null,
  homeStore: 'sunnyside',
  secondaryStores: [],
  brandLoyal: [],
  brandAvoid: [],
  dealTier: 'any',
  boughtBefore: {}
};
store.csi_taste_profile = v1NoBudget;
const migratedNoBudget = await CSI.storage.loadTasteProfile();
assert(migratedNoBudget.budget == null, 'v1 without tripBudgetUsd leaves budget unset');
assert(migratedNoBudget.watchedStores[0] === 'sunnyside', 'homeStore preserved as watchedStores[0]');

// --- export / import round-trip + hostile imports ---
const exportRound = await CSI.storage.exportTasteProfile();
assert(exportRound.ok, 'export after migration');
// Preview must not migrate-write a stored v1 profile.
await CSI.storage.deleteTasteProfile();
store.csi_taste_profile = {
  schemaVersion: 1,
  enabled: true,
  forms: ['flower'],
  sizes: [],
  likedTerpenes: [],
  avoidTerpenes: [],
  tripBudgetUsd: 40,
  homeStore: 'dutchie',
  secondaryStores: [],
  brandLoyal: [],
  brandAvoid: [],
  dealTier: 'any',
  boughtBefore: {}
};
const previewAgainstV1 = await CSI.storage.previewTasteProfileImport(exportRound.json);
assert(previewAgainstV1.ok, 'preview against stored v1 ok');
assert(store.csi_taste_profile.schemaVersion === 1, 'import preview does not migrate-write');

const previewOk = await CSI.storage.previewTasteProfileImport(exportRound.json);
assert(previewOk.ok && previewOk.value.schemaVersion === 2, 'import preview accepts export');
assert(Array.isArray(previewOk.lines) && previewOk.lines.length >= 0, 'import preview lists diff lines');
assert(Object.prototype.hasOwnProperty.call(previewOk, 'currentRev'), 'preview exposes basis rev');

const applied = await CSI.storage.importTasteProfile(previewOk.value);
assert(applied.ok && applied.value.budget == null, 'confirmed import writes only after normalize');
assert(typeof applied.value.rev === 'number' && applied.value.rev >= 1, 'import assigns rev');

// Stale expectedRev aborts immediately before write (import race guard).
const beforeStale = store.csi_taste_profile;
const staleBasisRev = CSI.profile.profileRev(beforeStale);
store.csi_taste_profile = {
  ...beforeStale,
  rev: staleBasisRev + 1,
  // Equal wall-clock would fool updatedAt checks — rev still detects stale.
  updatedAt: beforeStale.updatedAt
};
const competingExport = CSI.profile.exportJson({
  ...CSI.profile.emptyEnabled(),
  enabled: true,
  watchedStores: ['zenleaf'],
  budget: { min: null, max: 33, currency: 'USD' },
  updatedAt: 1,
  rev: 0
});
assert(competingExport.ok, 'competing import payload ok');
const staleImport = await CSI.storage.importTasteProfile(competingExport.value, {
  expectedRev: staleBasisRev
});
assert(!staleImport.ok && staleImport.stale === true, 'stale expectedRev aborts import');
assert(/profile changed, re-run import/i.test(staleImport.error || ''), 'stale import error text');
assert(store.csi_taste_profile.rev === staleBasisRev + 1, 'stale import did not overwrite');
assert(store.csi_taste_profile.watchedStores[0] !== 'zenleaf', 'stale import left prior stores');

// Matching expectedRev still writes.
const freshImport = await CSI.storage.importTasteProfile(competingExport.value, {
  expectedRev: store.csi_taste_profile.rev
});
assert(freshImport.ok && freshImport.value.watchedStores[0] === 'zenleaf', 'matching basis imports');
assert(
  freshImport.value.rev === CSI.profile.nextRev(staleBasisRev + 1, CSI.profile.profileRev(competingExport.value)),
  'import bumps rev from stored'
);

// Strict stale recheck: a failed storage read must not look like empty storage
// (which would pass when expectedRev is null) and must not write.
await CSI.storage.deleteTasteProfile();
const emptyBasisImport = CSI.profile.exportJson({
  ...CSI.profile.emptyEnabled(),
  enabled: true,
  watchedStores: ['sunnyside'],
  updatedAt: 1,
  rev: 0
});
assert(emptyBasisImport.ok, 'empty-basis import payload ok');
chromeOpts._getCalls = 0;
chromeOpts.failGetOnCall = 1;
const readFailImport = await CSI.storage.importTasteProfile(emptyBasisImport.value, {
  expectedRev: null
});
assert(!readFailImport.ok, 'import aborts when stale recheck read fails');
assert(/storage read failed/i.test(readFailImport.error || ''), 'import reports strict read failure');
assert(!readFailImport.stale, 'read failure is not reported as stale');
assert(!Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'failed recheck did not write');
// Successful empty read (no key) with expectedRev null must still allow the write.
const emptyOkImport = await CSI.storage.importTasteProfile(emptyBasisImport.value, {
  expectedRev: null
});
assert(emptyOkImport.ok && emptyOkImport.value.watchedStores[0] === 'sunnyside', 'empty-basis import writes');
assert(
  Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'),
  'empty-basis import creates storage key'
);
assert(
  store.csi_taste_profile && store.csi_taste_profile.watchedStores[0] === 'sunnyside',
  'empty-basis import persists sunnyside in storage'
);

// Strict remove: chrome.storage.local.remove failure must not report success.
const beforeFailDelete = store.csi_taste_profile;
assert(beforeFailDelete && beforeFailDelete.watchedStores[0] === 'sunnyside', 'profile present before fail-delete');
chromeOpts.failNextRemove = true;
const failedDelete = await CSI.storage.deleteTasteProfile();
assert(!failedDelete.ok, 'delete fails when storage remove fails');
assert(/storage remove failed/i.test(failedDelete.error || ''), 'delete reports remove failure');
assert(
  Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile') &&
    store.csi_taste_profile.watchedStores[0] === 'sunnyside',
  'failed delete leaves profile in storage for retry'
);
assert(chromeOpts.failNextRemove === false, 'failNextRemove was consumed');
// Successful delete still clears the key.
const okDelete = await CSI.storage.deleteTasteProfile();
assert(okDelete.ok, 'delete succeeds after remove recovers');
assert(!Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'successful delete removes key');

// Disabled import into empty storage must still write the key (restore after Delete).
await CSI.storage.deleteTasteProfile();
const disabledExport = CSI.profile.exportJson({
  ...CSI.profile.emptyEnabled(),
  enabled: false,
  goals: ['relaxation'],
  watchedStores: ['sunnyside'],
  updatedAt: 42
});
assert(disabledExport.ok, 'can export a disabled full profile');
const disabledPreview = await CSI.storage.previewTasteProfileImport(disabledExport.json);
assert(disabledPreview.ok, 'disabled import preview ok');
const disabledImport = await CSI.storage.importTasteProfile(disabledPreview.value);
assert(disabledImport.ok && disabledImport.value.enabled === false, 'disabled import writes');
assert(Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'disabled import creates key');
assert(
  store.csi_taste_profile.goals.includes('relaxation'),
  'disabled import retains fields'
);
const loadedDisabledImport = await CSI.storage.loadTasteProfile();
assert(
  CSI.profile.isStoredProfile(loadedDisabledImport) && loadedDisabledImport.enabled === false,
  'load returns full disabled imported profile'
);

// Storage write failures must surface as import errors (not false success).
await CSI.storage.deleteTasteProfile();
chromeOpts.failNextSet = true;
const failedImport = await CSI.storage.importTasteProfile({
  ...CSI.profile.emptyEnabled(),
  enabled: true,
  watchedStores: ['sunnyside'],
  updatedAt: 7
});
assert(!failedImport.ok, 'import fails when storage write fails');
assert(/quota|storage write failed/i.test(failedImport.error || ''), 'import reports write failure');
assert(!Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'), 'failed import leaves storage empty');

// Preserve schema-v2-only fields across a partial (popup-style) save.
const rich = await CSI.storage.saveTasteProfile({
  enabled: true,
  goals: ['relaxation', 'daytime-focus'],
  timeOfUse: ['evening'],
  formats: [
    { id: 'flower', slot: 'day' },
    { id: 'vape-live-resin-rosin', slot: 'night' }
  ],
  minors: ['cbd', 'cbg'],
  budget: { min: 25, max: 90, currency: 'USD' },
  avoidEffects: ['couch-lock'],
  dayRatio: 'cbd-4-1',
  flowerMethod: 'joint-preroll',
  vapeHardware: 'cart-510',
  strainLoves: ['Blue Dream'],
  familyAvoids: ['Cookie'],
  dealsOnly: true,
  watchedStores: ['sunnyside'],
  likedTerpenes: ['Limonene'],
  avoidTerpenes: [],
  sizes: ['3.5g'],
  dealTier: 'any',
  boughtBefore: {}
});
assert(rich.ok, 'rich v2 profile saves');
const partialResave = await CSI.storage.saveTasteProfile({
  ...rich.value,
  // Simulate popup editing only budget.max / watchedStores while keeping the rest.
  budget: { min: rich.value.budget.min, max: 110, currency: 'USD' },
  watchedStores: ['sunnyside', 'zenleaf']
});
assert(partialResave.ok, 'partial resave ok');
assert(
  JSON.stringify(partialResave.value.goals) === JSON.stringify(['relaxation', 'daytime-focus']),
  'goals preserved across partial save'
);
assert(partialResave.value.budget.min === 25 && partialResave.value.budget.max === 110, 'budget.min preserved');

// Lowering max below a preserved/imported min must surface a validation conflict
// (popup keeps the hidden min; normalize rejects) rather than silently clearing it.
const loweredMax = CSI.profile.normalize({
  ...partialResave.value,
  budget: { min: 25, max: 20, currency: 'USD' }
});
assert(!loweredMax.ok, 'normalize still rejects min > max when both are explicit');
assert(/budget\.min must be/i.test(loweredMax.error || ''), 'min>max conflict message');
const popupStyleLower = {
  ...partialResave.value,
  budget: (() => {
    const max = 20;
    const prevMin = 25;
    // Mirror popup readProfileForm: keep prevMin even when max is below it.
    return { min: prevMin, max, currency: 'USD' };
  })()
};
const loweredConflict = CSI.profile.normalize(popupStyleLower);
assert(
  !loweredConflict.ok && /budget\.min must be/i.test(loweredConflict.error || ''),
  'popup keeps min and normalize reports conflict when max drops below it'
);

// Clearing max in the popup must keep an unedited minimum-only budget.
const minOnlyPopup = {
  ...partialResave.value,
  budget: (() => {
    const prevMin = 25;
    const budgetRaw = '';
    if (budgetRaw !== '') return { min: prevMin, max: Number(budgetRaw), currency: 'USD' };
    return { min: prevMin, max: null, currency: 'USD' };
  })()
};
const minOnlyOk = CSI.profile.normalize(minOnlyPopup);
assert(minOnlyOk.ok && minOnlyOk.value.budget.min === 25 && minOnlyOk.value.budget.max == null, 'empty max keeps min-only budget');

// Budget bounds reject boolean/object coercion before Number().
const boolBudget = CSI.profile.normalize({
  enabled: true,
  budget: { min: null, max: true, currency: 'USD' }
});
assert(!boolBudget.ok && /budget\.max must be a number/i.test(boolBudget.error || ''), 'boolean budget.max rejected');
const objBudget = CSI.profile.normalize({
  enabled: true,
  budget: { min: Object.create(null), max: 40, currency: 'USD' }
});
assert(!objBudget.ok && /budget\.min must be a number/i.test(objBudget.error || ''), 'object budget.min rejected');

// v1 notes / missing enabled fail before migration defaults.
const v1Notes = CSI.profile.normalize({
  schemaVersion: 1,
  enabled: true,
  forms: ['flower'],
  notes: 'secret'
});
assert(!v1Notes.ok && /unknown field/i.test(v1Notes.error || ''), 'v1 notes rejected before migrate');
const v1NoEnabled = CSI.profile.normalize({
  schemaVersion: 1,
  forms: ['flower']
});
assert(!v1NoEnabled.ok && /enabled must be boolean/i.test(v1NoEnabled.error || ''), 'v1 missing enabled rejected');

// Import size cap is UTF-8 bytes, not string length.
// Fixture: JS string length under the cap, UTF-8 bytes over it (é is 2 bytes).
const maxImport = CSI.profile.MAX_IMPORT_BYTES;
const multibyteFiller = 'é'.repeat(Math.floor(maxImport / 2) + 256);
const multibyteOver = JSON.stringify({
  schemaVersion: 2,
  enabled: true,
  formats: [],
  sizes: [],
  likedTerpenes: [],
  avoidTerpenes: [],
  watchedStores: [],
  dealTier: 'any',
  boughtBefore: {},
  updatedAt: 1,
  strainLoves: [multibyteFiller]
});
assert(multibyteOver.length < maxImport, 'multibyte fixture string length under cap');
assert(
  CSI.profile.utf8ByteLength(multibyteOver) > maxImport,
  'multibyte fixture UTF-8 bytes over cap'
);
const multibyteResult = CSI.profile.parseImportJson(multibyteOver);
assert(!multibyteResult.ok, 'multibyte oversized import rejected');
assert(
  multibyteResult.error === 'import exceeds size cap',
  'multibyte oversize reports exact size-cap error'
);

// Hostile non-numeric updatedAt must fail closed (not throw).
const badUpdatedAt = CSI.profile.normalize({
  enabled: true,
  updatedAt: { toString: null }
});
assert(!badUpdatedAt.ok && /updatedAt must be a number/i.test(badUpdatedAt.error || ''), 'object updatedAt rejected');
assert(
  partialResave.value.formats.some((f) => f.id === 'vape-live-resin-rosin' && f.slot === 'night'),
  'detailed format + slot preserved'
);
assert(partialResave.value.dealsOnly === true, 'dealsOnly preserved');
assert(partialResave.value.avoidEffects.includes('couch-lock'), 'avoidEffects preserved');
assert(partialResave.value.strainLoves.includes('Blue Dream'), 'strainLoves preserved');

const hostileProto = CSI.profile.parseImportJson(
  '{"enabled":true,"schemaVersion":2,"__proto__":{"polluted":true}}'
);
assert(!hostileProto.ok, '__proto__ key rejected');
assert(hostileProto.error === 'forbidden key', '__proto__ reports forbidden key');

const hostileCtor = CSI.profile.parseImportJson(
  '{"enabled":true,"schemaVersion":2,"constructor":{"prototype":{"x":1}}}'
);
assert(!hostileCtor.ok, 'constructor key rejected');
assert(hostileCtor.error === 'forbidden key', 'constructor reports forbidden key');

const hostilePrototype = CSI.profile.parseImportJson(
  '{"enabled":true,"schemaVersion":2,"prototype":{"x":1}}'
);
assert(!hostilePrototype.ok && hostilePrototype.error === 'forbidden key', 'prototype reports forbidden key');

const hostileUnknown = CSI.profile.parseImportJson(
  JSON.stringify({ enabled: true, schemaVersion: 2, evilKey: 1 })
);
assert(!hostileUnknown.ok && /unknown field/.test(hostileUnknown.error), 'unknown import key rejected');

const oversized = 'x'.repeat(CSI.profile.MAX_IMPORT_BYTES + 1);
assert(!CSI.profile.parseImportJson(oversized).ok, 'oversized import rejected');

const futureSchema = CSI.profile.parseImportJson(
  JSON.stringify({ enabled: true, schemaVersion: 99, watchedStores: ['sunnyside'] })
);
assert(!futureSchema.ok && /schemaVersion/i.test(futureSchema.error), 'future schemaVersion rejected');

const badVocab = CSI.profile.parseImportJson(
  JSON.stringify({
    enabled: true,
    schemaVersion: 2,
    goals: ['not-a-goal'],
    watchedStores: []
  })
);
assert(!badVocab.ok, 'bad goals vocab rejected');

const badAvoid = CSI.profile.parseImportJson(
  JSON.stringify({
    enabled: true,
    schemaVersion: 2,
    avoidEffects: ['euphoria'],
    watchedStores: []
  })
);
assert(!badAvoid.ok, 'bad avoidEffects vocab rejected');

const longToken = 'A'.repeat(49);
const overLong = CSI.profile.parseImportJson(
  JSON.stringify({
    enabled: true,
    schemaVersion: 2,
    brandLoves: [longToken],
    watchedStores: []
  })
);
assert(!overLong.ok, 'over-long token rejected');

const tooMany = Array.from({ length: 31 }, (_, i) => `Brand${i}`);
const overCount = CSI.profile.parseImportJson(
  JSON.stringify({
    enabled: true,
    schemaVersion: 2,
    strainLoves: tooMany,
    watchedStores: []
  })
);
assert(!overCount.ok, 'over-count tokens rejected');

const scripty = CSI.profile.parseImportJson(
  JSON.stringify({
    enabled: true,
    schemaVersion: 2,
    familyLoves: ['<script>alert(1)</script>'],
    watchedStores: []
  })
);
assert(!scripty.ok, 'script-y tokens rejected');

const v1Import = CSI.profile.parseImportJson(
  JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    forms: ['flower'],
    tripBudgetUsd: 50,
    homeStore: 'dutchie',
    secondaryStores: ['shopd'],
    brandLoyal: ['Ok Brand'],
    brandAvoid: [],
    likedTerpenes: [],
    avoidTerpenes: [],
    sizes: [],
    dealTier: 'any',
    boughtBefore: {}
  })
);
assert(v1Import.ok && v1Import.value.schemaVersion === 2, 'import migrates v1');
assert(v1Import.value.budget.max === 50, 'imported v1 budget maps');
assert(
  JSON.stringify(v1Import.value.watchedStores) === JSON.stringify(['dutchie', 'shopd']),
  'imported v1 store order'
);

// avoidEffects stored but never fed into taste-map scoring
const withAvoidEffects = CSI.profile.normalize({
  enabled: true,
  avoidEffects: ['couch-lock', 'racy'],
  likedTerpenes: ['Limonene'],
  watchedStores: ['sunnyside']
});
assert(withAvoidEffects.ok, 'avoidEffects accepted');
const mapped = CSI.profile.applyToTasteMap(
  { preferredTerpenes: {}, avoidTerpenes: [] },
  withAvoidEffects.value
);
assert(!JSON.stringify(mapped).includes('couch-lock'), 'avoidEffects never used in scoring');
assert(
  /never used in scoring/i.test(fs.readFileSync(path.join(ext, 'lib/csi-profile.js'), 'utf8')),
  'avoidEffects scoring lock documented in code'
);

const features = fs.readFileSync(path.join(ext, 'lib/csi-features.js'), 'utf8');
assert(/tasteProfile:\s*true/.test(features), 'tasteProfile is a Free gate');
assert(!/const PRO_FEATURES = \{[^}]*tasteProfile/.test(features), 'tasteProfile is not Pro');
assert(/tasteMap:\s*true/.test(features), 'taste-map stays Pro');

const popupHtml = fs.readFileSync(path.join(ext, 'popup/popup.html'), 'utf8');
assert(popupHtml.includes('id="profile-enable"'), 'popup opt-in');
assert(popupHtml.includes('profile-export'), 'popup export');
assert(popupHtml.includes('profile-import'), 'popup import');
assert(popupHtml.includes('profile-import-confirm'), 'popup import confirm');
assert(popupHtml.includes('profile-delete'), 'popup delete');
assert(/Turning off stops using the profile/i.test(popupHtml), 'popup copy: off stops using');
assert(/Delete wipes it/i.test(popupHtml), 'popup copy: Delete wipes');
const fieldsetMatch = popupHtml.match(/<fieldset[^>]*id="profile-fields"[^>]*>([\s\S]*?)<\/fieldset>/);
assert(fieldsetMatch, 'profile-fields fieldset present');
assert(!/id="profile-save"/.test(fieldsetMatch[1]), 'Save is outside profile-fields');
assert(!/id="profile-export"/.test(fieldsetMatch[1]), 'Export is outside profile-fields');
assert(!/id="profile-import"/.test(fieldsetMatch[1]), 'Import is outside profile-fields');
assert(!/id="profile-delete"/.test(fieldsetMatch[1]), 'Delete is outside profile-fields');
assert(!/eval\(|new Function\(/.test(fs.readFileSync(path.join(ext, 'lib/csi-profile.js'), 'utf8')), 'no eval');
assert(!/storage\.sync/.test(fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8')), 'no storage.sync');
assert(!/geolocation|getCurrentPosition/.test(fs.readFileSync(path.join(ext, 'lib/csi-profile.js'), 'utf8')), 'no geolocation');

// Locks: deal-tier / trip budget stay inert for Free similar-by-chem ranking.
const rankingSrc = fs.readFileSync(path.join(ext, 'lib/csi-core.js'), 'utf8');
const pdpSrc = fs.readFileSync(path.join(ext, 'content-pdp.js'), 'utf8');
const listingSrc = fs.readFileSync(path.join(ext, 'content-listing.js'), 'utf8');
assert(!/dealTier/.test(rankingSrc), 'dealTier not used in core ranking');
assert(!/tripBudget|budget\.max|watchedStores/.test(rankingSrc), 'budget/stores not used in core ranking');
assert(!/dealTier|tripBudget/.test(pdpSrc), 'dealTier/tripBudget inert on PDP');
assert(!/dealTier|tripBudget/.test(listingSrc), 'dealTier/tripBudget inert on listing');
assert(!/p\.tasteProfile\s*=/.test(listingSrc), 'listing storage listener does not attach profile to cards');
assert(listingSrc.includes('tasteProfile: state.profile'), 'listing badges receive profile from content-script state');

const popupJs = fs.readFileSync(path.join(ext, 'popup/popup.js'), 'utf8');
// Save-during-Apply lock: disable profile-save and guard the Save handler.
assert(
  /getElementById\('profile-save'\)[\s\S]{0,120}disabled\s*=\s*importApplyBusy/.test(popupJs) ||
    /saveBtn\.disabled\s*=\s*importApplyBusy/.test(popupJs),
  'setImportApplyBusy disables profile-save'
);
assert(
  /profile-save'\)\.addEventListener\('click'[\s\S]{0,200}if\s*\(\s*importApplyBusy\s*\)\s*return/.test(
    popupJs
  ),
  'Save handler returns early while Apply is busy'
);
assert(
  /deleteTasteProfile\(\)[\s\S]{0,200}!deleted\.ok/.test(popupJs) ||
    /const deleted = await CSI\.storage\.deleteTasteProfile\(\);[\s\S]{0,120}!deleted\.ok/.test(
      popupJs
    ),
  'Delete handler surfaces remove failure and keeps retry available'
);
assert(popupJs.includes("sunnyside: 'Sunnyside'"), 'adapter store labels OK in popup pickers');
assert(popupJs.includes("dutchie: 'Liberty Norristown'"), 'dutchie store label in popup');
assert(CSI.profile.STORE_IDS.includes('dutchie'), 'dutchie in profile store ids');
assert(popupJs.includes("shopd: 'Trulieve Limerick'"), 'shopd store label in popup');
assert(CSI.profile.STORE_IDS.includes('shopd'), 'shopd in profile store ids');
assert(popupJs.includes("zenleaf: 'Zen Leaf'"), 'Zen Leaf label in popup');
assert(popupJs.includes("curaleaf: 'Curaleaf King of Prussia'"), 'Curaleaf store label in popup');
assert(CSI.profile.STORE_IDS.includes('curaleaf'), 'curaleaf in profile store ids');
assert(popupJs.includes("iheartjane: 'RISE / Beyond Hello'"), 'RISE/Beyond Hello label in popup');
const bhPdp =
  'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch';
assert(CSI.profile.productKeyFromUrl(bhPdp), 'beyond-hello west-chester PDP key accepted');
const bhWwwPdp =
  'https://www.beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch';
assert(CSI.profile.productKeyFromUrl(bhWwwPdp), 'www.beyond-hello.com west-chester PDP key accepted');
assert(
  CSI.profile.productKeyFromUrl(bhPdp) === CSI.profile.productKeyFromUrl(bhWwwPdp),
  'beyond-hello www and apex canonicalize to the same profile key'
);
assert(
  CSI.profile.productKeyFromUrl(bhWwwPdp) === bhPdp.replace(/\/$/, ''),
  'beyond-hello profile key uses apex origin'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://beyond-hello.com/pennsylvania-dispensaries/pittsburgh/medical-menu/menu/products/1/foo'
  ),
  'beyond-hello unverified slug PDP key rejected'
);
// HOST_OK: Beyond Hello apex/www only — reject arbitrary *.beyond-hello.com
assert(
  !CSI.profile.productKeyFromUrl(
    'https://evil.beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1/foo'
  ),
  'evil.beyond-hello.com subdomain rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl('https://evil.beyond-hello.com/anything'),
  'evil.beyond-hello.com arbitrary path rejected (must not skip West Chester PDP check)'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://www.www.beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1/foo'
  ),
  'www.www.beyond-hello.com rejected (one-prefix strip must not leave www.beyond-hello.com)'
);

// Dutchie embedded-menu product URLs must be accepted for bought-before / picks keys
const libertyPdp =
  'https://dutchie.com/embedded-menu/liberty-norristown/product/frosted-jungle-3-5g-92815';
const libertyWww =
  'https://www.dutchie.com/embedded-menu/liberty-norristown/product/swampwater-fumez-3-5g';
assert(CSI.profile.productKeyFromUrl(libertyPdp), 'dutchie liberty PDP key accepted');
assert(CSI.profile.productKeyFromUrl(libertyWww), 'www.dutchie.com liberty PDP key accepted');
assert(
  !CSI.profile.productKeyFromUrl('https://www.www.dutchie.com/anything'),
  'www.www.dutchie.com rejected (one-prefix strip must not leave www.dutchie.com)'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://www.www.dutchie.com/embedded-menu/liberty-norristown/product/foo'
  ),
  'www.www.dutchie.com liberty-looking PDP rejected'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://dutchie.com/embedded-menu/other-dispensary/product/foo'
  ),
  'unverified dutchie slug rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://dutchie.com/embedded-menu/liberty-norristown/products/flower'
  ),
  'dutchie listing path rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl('http://dutchie.com/embedded-menu/liberty-norristown/product/x'),
  'non-https dutchie rejected'
);
// HOST_OK: Dutchie apex/www only — reject arbitrary *.dutchie.com and lookalike hosts
assert(
  !CSI.profile.productKeyFromUrl(
    'https://evil.dutchie.com/embedded-menu/liberty-norristown/product/foo'
  ),
  'evil.dutchie.com subdomain rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl('https://evil.dutchie.com/anything'),
  'evil.dutchie.com arbitrary path rejected (must not skip Liberty PDP check)'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://shop.dutchie.com/embedded-menu/liberty-norristown/product/foo'
  ),
  'shop.dutchie.com subdomain rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://dutchie.com.evil.net/embedded-menu/liberty-norristown/product/foo'
  ),
  'dutchie.com.evil.net lookalike host rejected'
);
// Trulieve shopd: apex/www only + /shopd/product/… PDPs
const shopdPdp =
  'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-whole-flower-132538';
assert(CSI.profile.productKeyFromUrl(shopdPdp), 'trulieve shopd PDP key accepted');
assert(
  CSI.profile.productKeyFromUrl(
    'https://trulieve.com/shopd/product/modern-flower-admiral-apple-flower-90728'
  ),
  'trulieve.com apex shopd PDP key accepted'
);
assert(
  !CSI.profile.productKeyFromUrl('https://www.trulieve.com/shopd/category/flower'),
  'trulieve listing path rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl('https://www.www.trulieve.com/shopd/product/foo'),
  'www.www.trulieve.com rejected'
);
assert(
  !CSI.profile.productKeyFromUrl('https://shop.trulieve.com/shopd/product/foo'),
  'shop.trulieve.com subdomain rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl('https://evil.trulieve.com/shopd/product/foo'),
  'evil.trulieve.com subdomain rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl('https://trulieve.com.evil.net/shopd/product/foo'),
  'trulieve.com.evil.net lookalike host rejected'
);
// Curaleaf: apex/www only + verified KOP Sweed PDPs
const clPdp =
  'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227';
assert(CSI.profile.productKeyFromUrl(clPdp), 'curaleaf KOP PDP key accepted');
const clWwwPdp =
  'https://www.curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227';
assert(CSI.profile.productKeyFromUrl(clWwwPdp), 'www.curaleaf.com KOP PDP key accepted');
assert(
  CSI.profile.productKeyFromUrl(clPdp) === CSI.profile.productKeyFromUrl(clWwwPdp),
  'curaleaf www and apex canonicalize to the same profile key'
);
assert(
  CSI.profile.productKeyFromUrl(clWwwPdp) === clPdp.replace(/\/$/, ''),
  'curaleaf profile key uses apex origin'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-philadelphia-city-ave/menu/vape-1/foo-2'
  ),
  'curaleaf unverified slug PDP key rejected'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://curaleaf.com/shop/florida/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
  ),
  'curaleaf non-Pennsylvania state path rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu'
  ),
  'curaleaf listing path rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://evil.curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1/foo-2'
  ),
  'evil.curaleaf.com subdomain rejected for profile key'
);
assert(
  !CSI.profile.productKeyFromUrl('https://evil.curaleaf.com/anything'),
  'evil.curaleaf.com arbitrary path rejected'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://www.www.curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1/foo-2'
  ),
  'www.www.curaleaf.com rejected (one-prefix strip must not leave www.curaleaf.com)'
);
assert(
  !CSI.profile.productKeyFromUrl(
    'https://curaleaf.com.evil.net/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1/foo-2'
  ),
  'curaleaf.com.evil.net lookalike host rejected'
);
// Other partner hosts unchanged (subdomains still allowed where previously allowed)
assert(
  CSI.profile.productKeyFromUrl('https://www.sunnyside.shop/product/abc-1'),
  'sunnyside product key still accepted'
);
assert(
  CSI.profile.productKeyFromUrl('https://menu.sunnyside.shop/product/abc-1'),
  'sunnyside subdomain product key still accepted'
);

const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
assert(manifest.version === '1.3.33', 'manifest 1.3.33');
assert(manifest.permissions.join(',') === 'storage', 'no new permissions');
assert(
  (manifest.content_scripts || []).some(
    (cs) => (cs.world === 'ISOLATED' || !cs.world) && (cs.js || []).includes('lib/csi-profile.js')
  ),
  'profile content script'
);

// --- Fix-first blockers (independent review) ---

// (1) Strict Save read: storage failure must not look like empty → wipe.
assert(typeof CSI.storage.loadTasteProfileStrict === 'function', 'loadTasteProfileStrict exported');
assert(popupJs.includes('loadTasteProfileStrict'), 'Save uses loadTasteProfileStrict');
assert(
  /loadTasteProfileStrict[\s\S]{0,200}Could not read profile/.test(popupJs) ||
    /loadTasteProfileStrict\(\)[\s\S]{0,300}showStatus/.test(popupJs),
  'Save shows error status on strict read failure'
);
assert(
  /saveTasteProfileUnlocked[\s\S]{0,2400}storageGetStrict/.test(
    fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8')
  ),
  'saveTasteProfileUnlocked uses storageGetStrict'
);

await CSI.storage.deleteTasteProfile();
const wipeGuard = await CSI.storage.saveTasteProfile({
  enabled: true,
  formats: [{ id: 'flower', slot: null }],
  sizes: ['3.5g'],
  likedTerpenes: ['Limonene'],
  avoidTerpenes: [],
  watchedStores: ['sunnyside'],
  brandLoves: ['Acme'],
  brandAvoids: [],
  dealTier: 'any',
  boughtBefore: {}
});
assert(wipeGuard.ok && wipeGuard.value.enabled, 'wipe-guard profile saved');
const beforeWipe = JSON.stringify(store.csi_taste_profile);
chromeOpts._getCalls = 0;
chromeOpts.failGetOnCall = 1;
let strictThrew = false;
try {
  await CSI.storage.loadTasteProfileStrict();
} catch (e) {
  strictThrew = /storage read failed/i.test((e && e.message) || '');
}
assert(strictThrew, 'loadTasteProfileStrict throws on read failure');
assert(JSON.stringify(store.csi_taste_profile) === beforeWipe, 'strict read failure did not mutate storage');

// Soft load still returns empty-shaped off on the same failure mode (best-effort).
chromeOpts._getCalls = 0;
chromeOpts.failGetOnCall = 1;
const softOnFail = await CSI.storage.loadTasteProfile();
assert(softOnFail.enabled === false, 'best-effort loadTasteProfile soft-fails to off');
assert(JSON.stringify(store.csi_taste_profile) === beforeWipe, 'soft load failure left profile intact');

// Disable-path strict read: error must not be treated as !hadStored.
chromeOpts._getCalls = 0;
chromeOpts.failGetOnCall = 1;
const disableOnReadFail = await CSI.storage.saveTasteProfile({
  ...wipeGuard.value,
  enabled: false
});
assert(!disableOnReadFail.ok, 'disable save aborts when strict read fails');
assert(/storage read failed/i.test(disableOnReadFail.error || ''), 'disable save reports read failure');
assert(store.csi_taste_profile.enabled === true, 'failed disable read did not wipe enabled profile');
assert(store.csi_taste_profile.brandLoves.includes('Acme'), 'failed disable read kept brandLoves');

// (1b) Failed-read peek / import preview must surface error (not "create" diff).
{
  const storageSrcPeek = fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8');
  const peekFnStart = storageSrcPeek.indexOf('async function peekTasteProfile');
  const peekFn = storageSrcPeek.slice(peekFnStart, peekFnStart + 200);
  assert(peekFnStart >= 0, 'peekTasteProfile found');
  assert(
    /loadTasteProfileStrict/.test(peekFn),
    'peekTasteProfile uses loadTasteProfileStrict'
  );
}
{
  const storageSrcForPreview = fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8');
  const previewFnStart = storageSrcForPreview.indexOf('async function previewTasteProfileImport');
  const previewFn = storageSrcForPreview.slice(previewFnStart, previewFnStart + 900);
  assert(previewFnStart >= 0, 'previewTasteProfileImport found');
  assert(
    previewFn.includes("storage read failed") || previewFn.includes('storage read failed'),
    'previewTasteProfileImport surfaces strict read failure'
  );
}
store.csi_taste_profile = {
  ...wipeGuard.value,
  budget: { min: null, max: 80, currency: 'USD' },
  updatedAt: wipeGuard.value.updatedAt || Date.now()
};
const beforePeekFail = JSON.stringify(store.csi_taste_profile);
chromeOpts._getCalls = 0;
chromeOpts.failGetOnCall = 1;
let peekThrew = false;
try {
  await CSI.storage.peekTasteProfile();
} catch (e) {
  peekThrew = /storage read failed/i.test((e && e.message) || '');
}
assert(peekThrew, 'peekTasteProfile throws on read failure');
assert(JSON.stringify(store.csi_taste_profile) === beforePeekFail, 'failed peek left storage intact');

const replaceExport = CSI.profile.exportJson({
  ...wipeGuard.value,
  budget: { min: null, max: 120, currency: 'USD' },
  updatedAt: 1
});
assert(replaceExport.ok, 'replace-preview export ok');
chromeOpts._getCalls = 0;
chromeOpts.failGetOnCall = 1;
const peekFailPreview = await CSI.storage.previewTasteProfileImport(replaceExport.json);
assert(!peekFailPreview.ok, 'import preview fails when peek/strict read fails');
assert(/storage read failed/i.test(peekFailPreview.error || ''), 'preview reports storage read failed');
assert(!Array.isArray(peekFailPreview.lines), 'failed preview does not emit create/replace diff lines');
assert(JSON.stringify(store.csi_taste_profile) === beforePeekFail, 'failed preview left storage intact');
// Successful strict read against a stored profile still diffs as replace (not create).
const okPreview = await CSI.storage.previewTasteProfileImport(replaceExport.json);
assert(okPreview.ok, 'preview succeeds after read recovers');
assert(
  !(okPreview.lines || []).some((l) => /Create a new local profile/i.test(l)),
  'preview against stored profile is replace, not create'
);
assert(
  (okPreview.lines || []).some((l) => /budget/.test(l)),
  'preview lists budget change for replace'
);

// (1c) Concurrent boughtBefore after Save basis: higher stored rev wins at commit.
// updatedAt is display metadata only — merge order uses monotonic rev.
const raceKey = CSI.profile.productKeyFromUrl('https://www.sunnyside.shop/product/race-bb-1');
const raceBasisAt = 5_000;
const raceBasisRev = 10;
function plantRaceProfile(overrides) {
  store.csi_taste_profile = {
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    formats: [{ id: 'flower', slot: null }],
    sizes: ['3.5g'],
    likedTerpenes: ['Limonene'],
    avoidTerpenes: [],
    watchedStores: ['sunnyside'],
    brandLoves: ['Acme'],
    brandAvoids: [],
    dealTier: 'any',
    boughtBefore: {},
    updatedAt: raceBasisAt,
    rev: raceBasisRev,
    ...overrides
  };
}

// Newer case (stored rev > basis rev; also newer updatedAt).
plantRaceProfile({
  boughtBefore: { [raceKey]: 'rebuy' },
  updatedAt: raceBasisAt + 50,
  rev: raceBasisRev + 1
});
const staleSave = await CSI.storage.saveTasteProfile({
  ...store.csi_taste_profile,
  boughtBefore: {}, // popup's stale map from raceBasis
  brandLoves: ['Acme', 'Savvy'],
  updatedAt: raceBasisAt,
  rev: raceBasisRev
});
assert(staleSave.ok, 'stale-basis Save still commits form edits');
assert(
  staleSave.value.boughtBefore[raceKey] === 'rebuy',
  'concurrent boughtBefore survives Save (newer stored wins)'
);
assert(staleSave.value.brandLoves.includes('Savvy'), 'form edits still applied when merging boughtBefore');
assert(store.csi_taste_profile.boughtBefore[raceKey] === 'rebuy', 'storage kept concurrent flag');
assert(
  typeof staleSave.value.rev === 'number' && staleSave.value.rev > raceBasisRev + 1,
  'Save bumps rev past stored and basis'
);

// Equal-timestamp: stored updatedAt == basis, but stored rev is higher.
plantRaceProfile({
  boughtBefore: { [raceKey]: 'rebuy' },
  updatedAt: raceBasisAt,
  rev: raceBasisRev + 1
});
const equalTsSave = await CSI.storage.saveTasteProfile({
  ...store.csi_taste_profile,
  boughtBefore: {},
  brandLoves: ['Acme', 'Savvy'],
  updatedAt: raceBasisAt,
  rev: raceBasisRev
});
assert(equalTsSave.ok, 'equal-timestamp Save commits');
assert(
  equalTsSave.value.boughtBefore[raceKey] === 'rebuy',
  'concurrent flag survives equal updatedAt (rev orders)'
);
assert(equalTsSave.value.brandLoves.includes('Savvy'), 'form edits apply on equal-timestamp Save');

// Clock-rollback: stored updatedAt older than basis, but stored rev higher.
plantRaceProfile({
  boughtBefore: { [raceKey]: 'rebuy' },
  updatedAt: raceBasisAt - 100,
  rev: raceBasisRev + 1
});
const rollbackSave = await CSI.storage.saveTasteProfile({
  ...store.csi_taste_profile,
  boughtBefore: {},
  brandLoves: ['Acme', 'Savvy'],
  updatedAt: raceBasisAt,
  rev: raceBasisRev
});
assert(rollbackSave.ok, 'clock-rollback Save commits');
assert(
  rollbackSave.value.boughtBefore[raceKey] === 'rebuy',
  'concurrent flag survives clock-rollback (stored updatedAt older, rev higher)'
);
assert(rollbackSave.value.brandLoves.includes('Savvy'), 'form edits apply on clock-rollback Save');

// Missing-basis: no rev on incoming (treated as oldest); stored flag kept.
plantRaceProfile({
  boughtBefore: { [raceKey]: 'rebuy' },
  updatedAt: raceBasisAt + 50,
  rev: raceBasisRev + 1
});
const missingBasisPayload = {
  ...store.csi_taste_profile,
  boughtBefore: {},
  brandLoves: ['Acme', 'Savvy'],
  updatedAt: raceBasisAt
};
delete missingBasisPayload.rev;
const missingBasisSave = await CSI.storage.saveTasteProfile(missingBasisPayload);
assert(missingBasisSave.ok, 'missing-basis Save commits');
assert(
  missingBasisSave.value.boughtBefore[raceKey] === 'rebuy',
  'concurrent flag survives missing basis rev (oldest)'
);
assert(missingBasisSave.value.brandLoves.includes('Savvy'), 'form edits apply on missing-basis Save');

// Non-stale Save: matching basis rev — Save's own boughtBefore change applies.
plantRaceProfile({
  boughtBefore: { [raceKey]: 'rebuy' },
  updatedAt: raceBasisAt,
  rev: raceBasisRev
});
const freshSave = await CSI.storage.saveTasteProfile({
  ...store.csi_taste_profile,
  boughtBefore: { [raceKey]: 'never' },
  brandLoves: ['Acme', 'Savvy'],
  updatedAt: raceBasisAt,
  rev: raceBasisRev
});
assert(freshSave.ok, 'non-stale Save commits');
assert(
  freshSave.value.boughtBefore[raceKey] === 'never',
  'non-stale Save applies its own boughtBefore change'
);
assert(freshSave.value.brandLoves.includes('Savvy'), 'form edits apply on non-stale Save');

// Same-queue setBoughtBeforeFlag still applies (basis rev matches stored rev).
const flagAfterMerge = await CSI.storage.setBoughtBeforeFlag(
  'https://www.sunnyside.shop/product/race-bb-1',
  'fine'
);
assert(
  flagAfterMerge.ok && flagAfterMerge.value.boughtBefore[raceKey] === 'fine',
  'setBoughtBeforeFlag still updates when basis matches'
);

// --- rev coerce / export / import floor / import stale (equal updatedAt) ---
{
  const cr = (v) => CSI.profile.coerceRev(v).value;
  assert(cr(0) === 0 && cr(1) === 1 && cr(42) === 42, 'coerceRev accepts safe non-neg ints');
  assert(cr(null) === 0 && cr(undefined) === 0, 'coerceRev missing → 0');
  assert(cr(-1) === 0, 'coerceRev negative → 0');
  assert(cr(NaN) === 0, 'coerceRev NaN → 0');
  assert(cr('12') === 0, 'coerceRev string → 0');
  assert(cr(true) === 0 && cr(false) === 0, 'coerceRev boolean → 0');
  assert(cr({}) === 0 && cr([]) === 0, 'coerceRev object → 0');
  assert(cr(1.5) === 0, 'coerceRev non-integer → 0');
  assert(cr(1e16) === 0, 'coerceRev 1e16 → 0');
  assert(cr(Number.MAX_SAFE_INTEGER) === 0, 'coerceRev MAX_SAFE_INTEGER → 0');
  assert(cr(Infinity) === 0 && cr(-Infinity) === 0, 'coerceRev Infinity → 0');
  assert(cr(CSI.profile.REV_HARD_CAP) === CSI.profile.REV_HARD_CAP, 'coerceRev hard cap allowed');
  assert(cr(CSI.profile.REV_HARD_CAP + 1) === 0, 'coerceRev above hard cap → 0');
}

// Export includes rev; round-trip normalize keeps a sane rev.
{
  const expProf = {
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['sunnyside'],
    updatedAt: 99,
    rev: 7
  };
  const dumped = CSI.profile.exportJson(expProf);
  assert(dumped.ok && /"rev": 7/.test(dumped.json), 'export includes rev');
  const round = CSI.profile.normalize(JSON.parse(dumped.json));
  assert(round.ok && round.value.rev === 7, 'export/import normalize keeps rev');
}

// Import floor: forged low and forged huge → new rev = nextRev(stored, incoming).
{
  await CSI.storage.deleteTasteProfile();
  store.csi_taste_profile = {
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['sunnyside'],
    updatedAt: 1000,
    rev: 50
  };
  const lowImp = await CSI.storage.importTasteProfile({
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['zenleaf'],
    updatedAt: 1,
    rev: 1
  });
  assert(lowImp.ok, 'forged-low import ok');
  assert(lowImp.value.rev === CSI.profile.nextRev(50, 1), 'forged-low uses max(stored,incoming)+1');
  assert(lowImp.value.rev === 51, 'forged-low advances past stored');
  assert(lowImp.value.rev > 50, 'import rev never goes backward');

  store.csi_taste_profile = { ...store.csi_taste_profile, rev: 50, watchedStores: ['sunnyside'] };
  const hugeIncoming = 50 + CSI.profile.REV_IMPORT_SLACK + 99;
  const hugeImp = await CSI.storage.importTasteProfile({
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['curaleaf'],
    updatedAt: 1,
    rev: hugeIncoming
  });
  assert(hugeImp.ok, 'forged-huge import ok');
  assert(
    hugeImp.value.rev === CSI.profile.nextRev(50, hugeIncoming),
    'forged-huge follows nextRev (ignore absurd incoming)'
  );
  assert(hugeImp.value.rev === 51, 'forged-huge advances from stored only');
  assert(hugeImp.value.rev < hugeIncoming, 'forged-huge rev not adopted');

  const previewHuge = await CSI.storage.previewTasteProfileImport(
    JSON.stringify({
      ...CSI.profile.emptyEnabled(),
      enabled: true,
      watchedStores: ['curaleaf'],
      rev: hugeIncoming
    })
  );
  assert(previewHuge.ok, 'preview with huge rev ok');
  assert(
    (previewHuge.lines || []).some((l) => /rev:.*abnormal/i.test(l)),
    'preview notes abnormal incoming rev'
  );
}

// Import stale-check: equal updatedAt but higher stored rev → stale.
{
  const eqAt = 7777;
  store.csi_taste_profile = {
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['sunnyside'],
    updatedAt: eqAt,
    rev: 20
  };
  const eqPayload = CSI.profile.exportJson({
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['zenleaf'],
    updatedAt: 1,
    rev: 0
  });
  assert(eqPayload.ok, 'equal-ts stale payload ok');
  // Concurrent flag/commit: same wall-clock, higher rev.
  store.csi_taste_profile = {
    ...store.csi_taste_profile,
    boughtBefore: {
      [CSI.profile.productKeyFromUrl('https://www.sunnyside.shop/product/eq-stale-1')]: 'rebuy'
    },
    updatedAt: eqAt,
    rev: 21
  };
  const eqStale = await CSI.storage.importTasteProfile(eqPayload.value, { expectedRev: 20 });
  assert(!eqStale.ok && eqStale.stale === true, 'equal updatedAt + higher rev detected as stale');
  assert(store.csi_taste_profile.rev === 21, 'equal-ts stale import did not write');
  assert(
    store.csi_taste_profile.boughtBefore[
      CSI.profile.productKeyFromUrl('https://www.sunnyside.shop/product/eq-stale-1')
    ] === 'rebuy',
    'equal-ts stale left concurrent flag'
  );
}

// Huge import rev must not freeze counter: flag + stale Save still work.
{
  const freezeKey = CSI.profile.productKeyFromUrl('https://www.sunnyside.shop/product/freeze-1');
  await CSI.storage.deleteTasteProfile();
  const seeded = await CSI.storage.saveTasteProfile({
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    formats: [{ id: 'flower', slot: null }],
    sizes: ['3.5g'],
    likedTerpenes: ['Limonene'],
    avoidTerpenes: [],
    watchedStores: ['sunnyside'],
    brandLoves: ['Acme'],
    brandAvoids: [],
    dealTier: 'any',
    boughtBefore: {}
  });
  assert(seeded.ok, 'freeze-test seed ok');
  const storedBeforeHuge = CSI.profile.profileRev(store.csi_taste_profile);
  const forged = Number.MAX_SAFE_INTEGER;
  const hugeWrite = await CSI.storage.importTasteProfile({
    ...store.csi_taste_profile,
    rev: forged
  });
  assert(hugeWrite.ok, 'import with MAX_SAFE_INTEGER rev ok');
  assert(hugeWrite.value.rev === storedBeforeHuge + 1, 'huge import did not adopt forged rev');
  assert(hugeWrite.value.rev < Number.MAX_SAFE_INTEGER - 10, 'counter remains far from 2^53');

  const basisRev = hugeWrite.value.rev;
  const basisAt = hugeWrite.value.updatedAt;
  // Concurrent flag after import.
  const flagged = await CSI.storage.setBoughtBeforeFlag(
    'https://www.sunnyside.shop/product/freeze-1',
    'rebuy'
  );
  assert(flagged.ok && flagged.value.boughtBefore[freezeKey] === 'rebuy', 'flag after huge import');
  assert(flagged.value.rev === basisRev + 1, 'flag still increments rev');

  // Stale Save with equal/older wall-clock must keep the flag (rev orders).
  const staleAfterHuge = await CSI.storage.saveTasteProfile({
    ...flagged.value,
    boughtBefore: {},
    brandLoves: ['Acme', 'Savvy'],
    updatedAt: basisAt,
    rev: basisRev
  });
  assert(staleAfterHuge.ok, 'stale Save after huge import commits');
  assert(
    staleAfterHuge.value.boughtBefore[freezeKey] === 'rebuy',
    'concurrent flag survives Save after huge-rev import'
  );
  assert(staleAfterHuge.value.rev > flagged.value.rev, 'rev keeps incrementing after huge import');
}

// Popup import Apply uses expectedRev (not updatedAt).
assert(/expectedRev:\s*basisRev/.test(popupJs), 'popup Apply passes expectedRev');
assert(!/expectedUpdatedAt/.test(popupJs), 'popup no longer passes expectedUpdatedAt');
assert(/basisRev:/.test(popupJs), 'popup stores basisRev from preview');

{
  // Behavioral stale-check: drive the real Apply handler (not a source regex).
  // Preview at rev 20 + stored rev 21 must refresh preview and skip importTasteProfile.
  // Matching revs must still call importTasteProfile with expectedRev.
  const applyMatch = popupJs.match(
    /document\.getElementById\('profile-import-confirm'\)\.addEventListener\('click', async \(\) => \{([\s\S]*?)\n  \}\);/
  );
  assert(applyMatch, 'extracted Apply click handler from popup.js');

  const importValue = {
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['zenleaf'],
    updatedAt: 100,
    rev: 5
  };
  const currentAt21 = {
    ...CSI.profile.emptyEnabled(),
    enabled: true,
    watchedStores: ['sunnyside'],
    updatedAt: 200,
    rev: 21
  };
  const currentAt20 = { ...currentAt21, rev: 20, watchedStores: ['sunnyside'] };

  function makeApplySandbox(currentProfile) {
    const statuses = [];
    const previewCalls = [];
    const importCalls = [];
    const nodes = {
      'profile-export-out': { hidden: false, value: '' }
    };
    const sandbox = {
      pendingImport: { value: importValue, basisRev: 20 },
      importPreviewSeq: 7,
      importApplyBusy: false,
      setImportApplyBusy(busy) {
        sandbox.importApplyBusy = !!busy;
      },
      showStatus(msg) {
        statuses.push(msg);
      },
      showImportPreview(preview) {
        previewCalls.push(preview);
        sandbox.pendingImport = {
          value: preview.value,
          basisRev: preview.currentRev == null ? null : preview.currentRev
        };
      },
      hideImportPreview() {
        sandbox.importPreviewSeq += 1;
        sandbox.pendingImport = null;
      },
      async loadProfileUi() {},
      async loadPicksUi() {},
      document: {
        getElementById(id) {
          return nodes[id] || { hidden: true, textContent: '', value: '', disabled: false };
        }
      },
      CSI: {
        profile: CSI.profile,
        storage: {
          peekTasteProfile: async () => currentProfile,
          loadTasteProfileStrict: async () => currentProfile,
          importTasteProfile: async (value, opts) => {
            importCalls.push({ value, opts });
            return { ok: true, value: { ...value, enabled: true, rev: 22 } };
          }
        }
      }
    };
    const handler = vm.runInNewContext(
      `(async function applyPendingImport() {\n${applyMatch[1]}\n})`,
      sandbox
    );
    return { handler, statuses, previewCalls, importCalls, sandbox };
  }

  {
    const { handler, statuses, previewCalls, importCalls, sandbox } = makeApplySandbox(currentAt21);
    await handler();
    assert(importCalls.length === 0, 'stale Apply (rev 21 > basis 20) does not call importTasteProfile');
    assert(previewCalls.length === 1, 'stale Apply refreshes import preview');
    assert(previewCalls[0].currentRev === 21, 'stale Apply preview uses stored rev 21');
    assert(previewCalls[0].value === importValue, 'stale Apply keeps pending import value');
    assert(
      sandbox.pendingImport && sandbox.pendingImport.basisRev === 21,
      'stale Apply updates basisRev to current stored rev'
    );
    assert(
      statuses.some((s) => /stored profile changed/i.test(s)),
      'stale Apply status asks to review again'
    );
    assert(sandbox.importApplyBusy === false, 'stale Apply clears importApplyBusy');
  }

  {
    const { handler, statuses, previewCalls, importCalls, sandbox } = makeApplySandbox(currentAt20);
    await handler();
    assert(importCalls.length === 1, 'matching-rev Apply calls importTasteProfile');
    assert(
      importCalls[0].opts && importCalls[0].opts.expectedRev === 20,
      'matching-rev Apply passes expectedRev from basis'
    );
    assert(importCalls[0].value === importValue, 'matching-rev Apply imports preview value');
    assert(previewCalls.length === 0, 'matching-rev Apply does not re-preview');
    assert(
      statuses.some((s) => /profile imported/i.test(s)),
      'matching-rev Apply reports import success'
    );
    assert(sandbox.importApplyBusy === false, 'matching-rev Apply clears importApplyBusy');
    assert(sandbox.pendingImport === null, 'matching-rev Apply hides preview after success');
  }
}

// (2) Brand checkboxes: case-insensitive fill + preserve stored casing on save.
assert(/caseInsensitive:\s*true/.test(popupJs), 'brand fillChecks use caseInsensitive');
assert(
  /readChecks\(document\.getElementById\('profile-brand-loyal'\),\s*base\.brandLoves/.test(popupJs),
  'brandLoves read preserves preferred casing'
);
assert(
  /readChecks\(document\.getElementById\('profile-brand-avoid'\),\s*base\.brandAvoids/.test(popupJs),
  'brandAvoids read preserves preferred casing'
);

{
  // DOM-driven fillChecks / readChecks extracted from popup.js
  function makeNode(tag) {
    const kids = [];
    const node = {
      tagName: String(tag).toUpperCase(),
      childNodes: kids,
      children: kids,
      parentNode: null,
      checked: false,
      value: '',
      type: '',
      textContent: '',
      appendChild(child) {
        kids.push(child);
        child.parentNode = node;
        return child;
      },
      querySelectorAll(sel) {
        const walk = (n, out = []) => {
          if (n.tagName === 'INPUT') out.push(n);
          (n.childNodes || []).forEach((c) => walk(c, out));
          return out;
        };
        const inputs = walk(node);
        if (sel === 'input:checked') return inputs.filter((i) => i.checked);
        if (sel === 'input') return inputs;
        return [];
      }
    };
    Object.defineProperty(node, 'innerHTML', {
      get() {
        return '';
      },
      set() {
        kids.length = 0;
      }
    });
    return node;
  }
  const doc = {
    createElement: (tag) => makeNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: t })
  };
  const fillMatch = popupJs.match(/function fillChecks\(container, items, selected, opts\) \{[\s\S]*?\n  \}/);
  const readMatch = popupJs.match(/function readChecks\(container, preferred\) \{[\s\S]*?\n  \}/);
  assert(fillMatch && readMatch, 'extracted fillChecks/readChecks from popup');
  const brandFns = vm.runInNewContext(
    `${fillMatch[0]}\n${readMatch[0]}\n({ fillChecks, readChecks })`,
    { document: doc }
  );
  const brandBox = makeNode('div');
  brandFns.fillChecks(
    brandBox,
    [
      { id: 'ACME', label: 'ACME' },
      { id: 'Other', label: 'Other' }
    ],
    ['Acme'],
    { caseInsensitive: true }
  );
  const checkedVals = brandBox.querySelectorAll('input:checked').map((el) => el.value);
  assert(checkedVals.length === 1 && checkedVals[0] === 'ACME', 'case-insensitive fill checks ACME for Acme');
  const preserved = brandFns.readChecks(brandBox, ['Acme']);
  assert(preserved.length === 1 && preserved[0] === 'Acme', 'readChecks preserves stored Acme casing');
  // Exact matching elsewhere: forms must not use caseInsensitive.
  assert(
    /fillChecks\(\s*document\.getElementById\('profile-forms'\)[\s\S]*?\);/.test(popupJs) &&
      !/fillChecks\(\s*document\.getElementById\('profile-forms'\)[\s\S]{0,200}caseInsensitive/.test(
        popupJs
      ),
    'profile-forms fillChecks stays exact'
  );
}

// (3) commitSavedDigest ok===false must take the error path (not Pro upgrade card).
assert(
  /commitSavedDigest[\s\S]{0,200}result\.ok === false[\s\S]{0,120}throw new Error/.test(popupJs),
  'commitSavedDigest ok===false throws before renderDigestResult'
);
assert(!/result\.ok === true/.test(popupJs.match(/commitSavedDigest[\s\S]{0,400}/)[0]), 'does not require ok===true');
assert(
  /catch\s*\(\s*e\s*\)\s*\{[\s\S]{0,200}status:\s*['"]error['"]/.test(popupJs),
  'loadDigestUi catch renders error status (string assert)'
);

{
  // Exercise real renderDigestResult: error view must not clear the badge.
  const renderSrc = popupJs.slice(
    popupJs.indexOf('function renderDigestResult'),
    popupJs.indexOf('async function loadDigestUi')
  );
  assert(renderSrc.includes("view.status !== 'error'"), 'error path does not reset badge');
  assert(
    !/syncBadge\?\.\(view && view\.status === ['"]digest['"] \?/.test(renderSrc),
    'badge sync is no longer unconditional ternary to 0'
  );
  const escapeSrc = popupJs.match(/function escapeHtml\(value\) \{[\s\S]*?\n  \}/);
  assert(escapeSrc, 'extracted escapeHtml from popup');

  function el() {
    return {
      hidden: true,
      textContent: '',
      innerHTML: '',
      appendChild() {
        return null;
      }
    };
  }
  const nodes = {
    'digest-locked': el(),
    'digest-status': el(),
    'digest-list': el(),
    'digest-disclaimer': el(),
    'digest-saved': el(),
    'digest-saved-list': el()
  };
  const badgeCalls = [];
  const digestCtx = {
    document: {
      getElementById(id) {
        return nodes[id] || el();
      },
      createElement() {
        return {
          className: '',
          innerHTML: '',
          appendChild() {
            return null;
          }
        };
      }
    },
    CSI: {
      digest: {
        COPY: {},
        allowlistedUrl: () => false,
        reasons: () => [],
        badgeCount: () => 3,
        syncBadge(n) {
          badgeCalls.push(n);
        }
      },
      escapeHtml: (v) => String(v ?? '')
    }
  };
  const renderDigestResult = vm.runInNewContext(
    `${escapeSrc[0]}\n${renderSrc}\nrenderDigestResult`,
    digestCtx
  );
  renderDigestResult({ status: 'error', message: 'watch update failed' }, []);
  assert(badgeCalls.length === 0, 'real renderDigestResult error path does not syncBadge');
  assert(nodes['digest-status'].hidden === false, 'error status element shown');
  assert(
    nodes['digest-status'].textContent === 'watch update failed',
    'error message rendered from view'
  );
  assert(nodes['digest-locked'].hidden === true, 'error path does not show locked/upgrade card');

  // Exercise real loadDigestUi with commitSavedDigest {ok:false}.
  const loadDigestSrc = popupJs.slice(
    popupJs.indexOf('async function loadDigestUi'),
    popupJs.indexOf("document.getElementById('digest-saved-list').addEventListener")
  );
  assert(loadDigestSrc.includes('commitSavedDigest'), 'extracted loadDigestUi');
  nodes['digest-status'].hidden = true;
  nodes['digest-status'].textContent = '';
  badgeCalls.length = 0;
  digestCtx.CSI.features = { can: () => true };
  digestCtx.CSI.storage = {
    loadSavedItems: async () => [{ url: 'https://www.sunnyside.shop/product/watched-1' }],
    commitSavedDigest: async () => ({ ok: false, error: 'Saved-watch write failed' })
  };
  const loadDigestUi = vm.runInNewContext(
    `${escapeSrc[0]}\n${renderSrc}\n${loadDigestSrc}\nloadDigestUi`,
    digestCtx
  );
  await loadDigestUi();
  assert(nodes['digest-status'].hidden === false, 'loadDigestUi ok:false shows status');
  assert(
    nodes['digest-status'].textContent === 'Saved-watch write failed',
    'loadDigestUi ok:false surfaces commit error'
  );
  assert(nodes['digest-locked'].hidden === true, 'loadDigestUi ok:false does not show upgrade card');
  assert(badgeCalls.length === 0, 'loadDigestUi ok:false does not clear badge');
}

// Import Apply showStatus catch path (strict peek failure during Apply).
{
  const confirmIdx = popupJs.indexOf(
    "getElementById('profile-import-confirm').addEventListener"
  );
  assert(confirmIdx >= 0, 'profile-import-confirm listener found');
  const confirmChunk = popupJs.slice(confirmIdx, confirmIdx + 4500);
  assert(
    /catch\s*\(\s*e\s*\)\s*\{[\s\S]{0,120}Could not read profile/.test(confirmChunk),
    'import Apply catch shows Could not read profile'
  );
  // Extract the showStatus expression used in Apply peek catches (literal from popup).
  const statusExpr = confirmChunk.match(
    /showStatus\(\(e && e\.message\) \|\| 'Could not read profile'\)/
  );
  assert(statusExpr, 'Apply catch uses showStatus((e && e.message) || …)');
  const statusCalls = [];
  const evalStatus = vm.runInNewContext(
    `(function (e) { ${statusExpr[0]}; })`,
    {
      showStatus(msg) {
        statusCalls.push(msg);
      }
    }
  );
  evalStatus(new Error('storage read failed'));
  assert(statusCalls[0] === 'storage read failed', 'Apply catch showStatus uses error message');
  statusCalls.length = 0;
  evalStatus({});
  assert(statusCalls[0] === 'Could not read profile', 'Apply catch falls back when message missing');
}

// (4) Cross-context csi_taste_profile writer via CSI_TASTE_PROFILE (mirrors CSI_SAVED_WATCH).
const storageSrc = fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8');
const bgSrc = fs.readFileSync(path.join(ext, 'background.js'), 'utf8');
assert(storageSrc.includes('CSI_TASTE_PROFILE'), 'storage proxies taste-profile mutations');
assert(storageSrc.includes('tasteProfileUsesLocalQueue'), 'taste profile local-queue gate');
assert(storageSrc.includes('migrateTasteProfileWrite'), 'migration write-back is a queued mutation');
assert(bgSrc.includes('CSI_TASTE_PROFILE'), 'service worker handles CSI_TASTE_PROFILE');
assert(bgSrc.includes('ensureTasteProfileModules'), 'worker checks taste profile modules');
{
  const workerStore = {};
  const listeners = [];
  const profileSends = [];
  const workerChrome = {
    runtime: {
      id: 'csi-test-extension',
      getURL: (p) => p,
      lastError: null,
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          listeners.push(fn);
        }
      },
      sendMessage(msg, cb) {
        profileSends.push(msg);
        if (cb) cb({ ok: true });
      }
    },
    storage: {
      local: {
        get(keys, cb) {
          const out = {};
          if (keys == null) Object.assign(out, workerStore);
          else {
            const list = Array.isArray(keys)
              ? keys
              : typeof keys === 'string'
                ? [keys]
                : Object.keys(keys);
            list.forEach((k) => {
              if (Object.prototype.hasOwnProperty.call(workerStore, k)) out[k] = workerStore[k];
            });
          }
          if (typeof cb === 'function') {
            cb(out);
            return undefined;
          }
          return Promise.resolve(out);
        },
        set(obj, cb) {
          Object.assign(workerStore, obj);
          if (typeof cb === 'function') cb();
          else return Promise.resolve();
        },
        remove(keys, cb) {
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete workerStore[k]);
          if (typeof cb === 'function') cb();
          else return Promise.resolve();
        }
      }
    },
    action: {
      setBadgeBackgroundColor(_d, cb) {
        if (cb) cb();
      },
      setBadgeText(_d, cb) {
        if (cb) cb();
      }
    }
  };
  const workerSandbox = {
    console,
    URL,
    fetch: () => Promise.reject(new Error('profile worker must not fetch')),
    XMLHttpRequest: function XMLHttpRequest() {
      throw new Error('profile worker must not XHR');
    },
    chrome: workerChrome,
    ServiceWorkerGlobalScope: function ServiceWorkerGlobalScope() {},
    importScripts() {},
    globalThis: null,
    window: null,
    self: null,
    location: { href: 'https://chrome-extension.invalid/background' }
  };
  workerSandbox.globalThis = workerSandbox;
  workerSandbox.window = workerSandbox;
  workerSandbox.self = workerSandbox;
  const workerContext = vm.createContext(workerSandbox);
  loadScripts(
    [
      'lib/csi-packaged-paths.js',
      'lib/csi-core.js',
      'adapters/interface.js',
      'adapters/sunnyside.js',
      'adapters/zenleaf.js',
      'adapters/terravida.js',
      'adapters/curaleaf.js',
      'adapters/iheartjane.js',
      'adapters/dutchie.js',
      'adapters/shopd.js',
      'adapters/registry.js',
      'lib/csi-entitlement.js',
      'lib/csi-features.js',
      'lib/csi-storage.js',
      'lib/csi-profile.js',
      'lib/csi-digest.js'
    ],
    workerContext
  );
  vm.runInContext(fs.readFileSync(path.join(ext, 'background.js'), 'utf8'), workerContext, {
    filename: 'background.js'
  });
  assert(listeners.length === 1, 'profile worker registers one message listener');

  function dispatch(message, senderExtra = {}) {
    return new Promise((resolve) => {
      const keep = listeners[0](
        message,
        { id: workerChrome.runtime.id, ...senderExtra },
        (value) => resolve(value)
      );
      if (keep !== true) resolve(undefined);
    });
  }

  const denied = await dispatch({
    type: 'CSI_TASTE_PROFILE',
    op: 'save',
    payload: { raw: { enabled: true, watchedStores: ['sunnyside'] } }
  });
  // Extension-page sender (no tab) may save/delete/import.
  assert(denied && denied.ok === true, 'SW save writes a valid profile');
  assert(workerStore.csi_taste_profile && workerStore.csi_taste_profile.enabled === true, 'SW save persisted');

  const tabSender = { tab: { id: 42 } };
  const tabSave = await dispatch(
    {
      type: 'CSI_TASTE_PROFILE',
      op: 'save',
      payload: { raw: { enabled: true, watchedStores: ['evil'] } }
    },
    tabSender
  );
  assert(tabSave && tabSave.ok === false, 'content-script save rejected');
  assert(/content script/i.test(tabSave.error || ''), 'content-script save error names scope');
  assert(workerStore.csi_taste_profile.watchedStores[0] === 'sunnyside', 'rejected save did not write');

  const tabDelete = await dispatch({ type: 'CSI_TASTE_PROFILE', op: 'delete' }, tabSender);
  assert(tabDelete && tabDelete.ok === false, 'content-script delete rejected');
  assert(workerStore.csi_taste_profile, 'rejected delete left profile');

  const tabImport = await dispatch(
    {
      type: 'CSI_TASTE_PROFILE',
      op: 'import',
      payload: { raw: { enabled: true, watchedStores: ['sunnyside'] }, opts: {} }
    },
    tabSender
  );
  assert(tabImport && tabImport.ok === false, 'content-script import rejected');

  const foreign = await new Promise((resolve) => {
    const keep = listeners[0](
      { type: 'CSI_TASTE_PROFILE', op: 'delete' },
      { id: 'not-this-extension' },
      (value) => resolve(value)
    );
    if (keep !== true) resolve(undefined);
  });
  assert(foreign && foreign.ok === false, 'foreign sender blocked');
  assert(workerStore.csi_taste_profile, 'foreign delete did not remove profile');

  // migrateWrite on the queue: v1 on disk → v2 write-back; Delete wins if key gone.
  workerStore.csi_taste_profile = {
    schemaVersion: 1,
    enabled: true,
    forms: ['flower'],
    sizes: [],
    likedTerpenes: [],
    avoidTerpenes: [],
    tripBudgetUsd: 40,
    homeStore: 'sunnyside',
    secondaryStores: [],
    brandLoyal: [],
    brandAvoid: [],
    dealTier: 'any',
    boughtBefore: {}
  };
  const W = workerSandbox.CSI;
  const v1raw = workerStore.csi_taste_profile;
  const migrated = W.profile.migrateIfNeeded(v1raw);
  assert(migrated.ok && migrated.didMigrate, 'fixture migrates');
  const normalized = W.profile.normalize(migrated.value);
  assert(normalized.ok, 'migrated normalizes');
  const migWrite = await dispatch({
    type: 'CSI_TASTE_PROFILE',
    op: 'migrateWrite',
    payload: { value: normalized.value }
  });
  assert(migWrite && migWrite.ok, 'migrateWrite ok');
  assert(workerStore.csi_taste_profile.schemaVersion === 2, 'migrateWrite persisted v2');

  // Content scripts may migrateWrite (and boughtBefore); payload shape is validated.
  workerStore.csi_taste_profile = { ...v1raw };
  const tabMig = await dispatch(
    {
      type: 'CSI_TASTE_PROFILE',
      op: 'migrateWrite',
      payload: { value: normalized.value }
    },
    tabSender
  );
  assert(tabMig && tabMig.ok, 'content-script migrateWrite allowed');
  assert(workerStore.csi_taste_profile.schemaVersion === 2, 'tab migrateWrite persisted v2');

  // Caller-supplied migrateWrite payload must not replace storage: persist only
  // the upgrade of the re-read v1 profile (content scripts cannot smuggle a
  // different valid v2, e.g. enabled:false or alternate prefs).
  workerStore.csi_taste_profile = {
    schemaVersion: 1,
    enabled: true,
    forms: ['flower'],
    sizes: [],
    likedTerpenes: [],
    avoidTerpenes: [],
    tripBudgetUsd: 40,
    homeStore: 'sunnyside',
    secondaryStores: [],
    brandLoyal: ['Savvy'],
    brandAvoid: [],
    dealTier: 'any',
    boughtBefore: {}
  };
  const storedV1 = { ...workerStore.csi_taste_profile };
  const expectedUpgrade = W.profile.normalize(W.profile.migrateIfNeeded(storedV1).value);
  assert(expectedUpgrade.ok && expectedUpgrade.value.enabled === true, 'fixture upgrade expected');
  assert(expectedUpgrade.value.brandLoves.includes('Savvy'), 'fixture keeps brandLoyal→brandLoves');
  const hostileDiffering = W.profile.emptyEnabled();
  hostileDiffering.enabled = false;
  hostileDiffering.schemaVersion = 2;
  hostileDiffering.watchedStores = ['curaleaf'];
  hostileDiffering.brandLoves = ['HostileBrand'];
  hostileDiffering.budget = { min: null, max: 1, currency: 'USD' };
  const hostileNorm = W.profile.normalize(hostileDiffering);
  assert(
    hostileNorm.ok && W.profile.isStoredProfile(hostileNorm.value),
    'hostile differing payload is valid stored shape'
  );
  const differMig = await dispatch(
    {
      type: 'CSI_TASTE_PROFILE',
      op: 'migrateWrite',
      payload: { value: hostileNorm.value }
    },
    tabSender
  );
  assert(differMig && differMig.ok, 'migrateWrite accepts valid payload gate');
  assert(workerStore.csi_taste_profile.schemaVersion === 2, 'differing payload still wrote v2');
  assert(
    workerStore.csi_taste_profile.enabled === true,
    'migrateWrite did not persist caller enabled:false'
  );
  assert(
    workerStore.csi_taste_profile.brandLoves.includes('Savvy') &&
      !workerStore.csi_taste_profile.brandLoves.includes('HostileBrand'),
    'migrateWrite persisted upgrade of stored v1, not caller brands'
  );
  assert(
    workerStore.csi_taste_profile.watchedStores[0] === 'sunnyside' &&
      !workerStore.csi_taste_profile.watchedStores.includes('curaleaf'),
    'migrateWrite persisted upgrade of stored homeStore, not caller watchedStores'
  );
  assert(
    differMig.value &&
      differMig.value.enabled === true &&
      differMig.value.brandLoves.includes('Savvy'),
    'migrateWrite response reflects stored upgrade, not caller payload'
  );

  const badMigShape = await dispatch({
    type: 'CSI_TASTE_PROFILE',
    op: 'migrateWrite',
    payload: { value: 'not-an-object' }
  });
  assert(badMigShape && badMigShape.ok === false, 'migrateWrite rejects non-object payload');
  assert(/invalid migration payload/i.test(badMigShape.error || ''), 'migrateWrite shape error');

  const hostileMig = await dispatch({
    type: 'CSI_TASTE_PROFILE',
    op: 'migrateWrite',
    payload: { value: { enabled: true, schemaVersion: 2, evilKey: 1, watchedStores: [] } }
  });
  assert(hostileMig && hostileMig.ok === false, 'migrateWrite re-normalize rejects unknown fields');

  await dispatch({ type: 'CSI_TASTE_PROFILE', op: 'delete' });
  assert(!Object.prototype.hasOwnProperty.call(workerStore, 'csi_taste_profile'), 'SW delete removed key');
  const migAfterDelete = await dispatch({
    type: 'CSI_TASTE_PROFILE',
    op: 'migrateWrite',
    payload: { value: normalized.value }
  });
  assert(migAfterDelete && migAfterDelete.value && migAfterDelete.value.enabled === false, 'migrate after delete yields off');
  assert(
    !Object.prototype.hasOwnProperty.call(workerStore, 'csi_taste_profile'),
    'migrateWrite does not resurrect a deleted key'
  );

  // Content-script-shaped heap proxies mutations (runtime.id set, not a ServiceWorker).
  const pageStore = {};
  const pageSends = [];
  const pageChrome = {
    runtime: {
      id: 'csi-test-extension',
      getURL: (p) => p,
      lastError: null,
      sendMessage(msg, cb) {
        pageSends.push(msg);
        // Content-script-shaped sender (tab set) round-trips through the worker.
        dispatch(msg, tabSender).then((response) => cb && cb(response));
      }
    },
    storage: {
      local: {
        get(keys, cb) {
          const out = {};
          const list = Array.isArray(keys)
            ? keys
            : typeof keys === 'string'
              ? [keys]
              : Object.keys(keys || {});
          list.forEach((k) => {
            if (Object.prototype.hasOwnProperty.call(pageStore, k)) out[k] = pageStore[k];
          });
          cb && cb(out);
        },
        set(obj, cb) {
          Object.assign(pageStore, obj);
          cb && cb();
        },
        remove(keys, cb) {
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete pageStore[k]);
          cb && cb();
        }
      }
    }
  };
  const pageSandbox = {
    console,
    URL,
    chrome: pageChrome,
    globalThis: null,
    window: null,
    location: { href: 'https://www.sunnyside.shop/product/x' }
  };
  pageSandbox.globalThis = pageSandbox;
  pageSandbox.window = pageSandbox;
  const pageCtx = vm.createContext(pageSandbox);
  loadScripts(
    [
      'lib/csi-packaged-paths.js',
      'lib/csi-core.js',
      'lib/csi-profile.js',
      'lib/csi-storage.js'
    ],
    pageCtx
  );
  const pageCSI = pageSandbox.CSI;
  // Seed via extension-page sender so boughtBefore has a profile to mutate.
  await dispatch({
    type: 'CSI_TASTE_PROFILE',
    op: 'save',
    payload: {
      raw: {
        enabled: true,
        formats: [{ id: 'flower', slot: null }],
        sizes: [],
        likedTerpenes: [],
        avoidTerpenes: [],
        watchedStores: ['zenleaf'],
        dealTier: 'any',
        boughtBefore: {}
      }
    }
  });

  const proxiedSave = await pageCSI.storage.saveTasteProfile({
    enabled: true,
    formats: [{ id: 'flower', slot: null }],
    sizes: [],
    likedTerpenes: [],
    avoidTerpenes: [],
    watchedStores: ['evil-from-content'],
    dealTier: 'any',
    boughtBefore: {}
  });
  assert(proxiedSave && proxiedSave.ok === false, 'content-script proxied save rejected');
  assert(
    pageSends.some((m) => m.type === 'CSI_TASTE_PROFILE' && m.op === 'save'),
    'page save sent CSI_TASTE_PROFILE'
  );
  assert(
    workerStore.csi_taste_profile && workerStore.csi_taste_profile.watchedStores[0] === 'zenleaf',
    'rejected content save did not overwrite worker store'
  );
  assert(!pageStore.csi_taste_profile, 'page heap did not write local storage directly');

  const proxiedDelete = await pageCSI.storage.deleteTasteProfile();
  assert(proxiedDelete && proxiedDelete.ok === false, 'content-script proxied delete rejected');
  assert(workerStore.csi_taste_profile, 'rejected content delete left worker profile');

  const boughtUrl = pageCSI.profile.productKeyFromUrl(
    'https://www.sunnyside.shop/product/proxied-flag-item'
  );
  const proxiedFlag = await pageCSI.storage.setBoughtBeforeFlag(boughtUrl, 'rebuy');
  assert(proxiedFlag.ok, 'page bought-before proxied ok');
  assert(
    pageSends.some((m) => m.type === 'CSI_TASTE_PROFILE' && m.op === 'boughtBefore'),
    'bought-before sent CSI_TASTE_PROFILE'
  );
  assert(
    workerStore.csi_taste_profile.boughtBefore[boughtUrl] === 'rebuy',
    'proxied bought-before landed in worker store'
  );
}

// Concurrent Delete during v1→v2 upgrade: queued write-back must not resurrect.
{
  await CSI.storage.deleteTasteProfile();
  store.csi_taste_profile = {
    schemaVersion: 1,
    enabled: true,
    forms: ['flower'],
    sizes: [],
    likedTerpenes: [],
    avoidTerpenes: [],
    tripBudgetUsd: 40,
    homeStore: 'sunnyside',
    secondaryStores: [],
    brandLoyal: [],
    brandAvoid: [],
    dealTier: 'any',
    boughtBefore: {}
  };
  const loadP = CSI.storage.loadTasteProfile();
  const delP = CSI.storage.deleteTasteProfile();
  const [, deleted] = await Promise.all([loadP, delP]);
  assert(deleted && deleted.ok, 'concurrent delete ok');
  assert(
    !Object.prototype.hasOwnProperty.call(store, 'csi_taste_profile'),
    'Delete during upgrade wins (no resurrected key)'
  );
}

console.log('smoke-profile: OK');
