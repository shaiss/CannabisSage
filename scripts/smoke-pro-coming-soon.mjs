/**
 * Pro coming soon — extension surfaces must not open checkout/pricing,
 * while license key entry and activation markup stay intact.
 * Run: node scripts/smoke-pro-coming-soon.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extension');

const popupHtml = fs.readFileSync(path.join(ext, 'popup/popup.html'), 'utf8');
const popupJs = fs.readFileSync(path.join(ext, 'popup/popup.js'), 'utf8');
const popupCss = fs.readFileSync(path.join(ext, 'popup/popup.css'), 'utf8');
const entitlementSrc = fs.readFileSync(path.join(ext, 'lib/csi-entitlement.js'), 'utf8');
const uiSrc = fs.readFileSync(path.join(ext, 'lib/csi-ui.js'), 'utf8');
const listingSrc = fs.readFileSync(path.join(ext, 'content-listing.js'), 'utf8');
const pdpSrc = fs.readFileSync(path.join(ext, 'content-pdp.js'), 'utf8');
const picksSrc = fs.readFileSync(path.join(ext, 'lib/csi-picks.js'), 'utf8');
const digestSrc = fs.readFileSync(path.join(ext, 'lib/csi-digest.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));

// --- openUpgrade must not navigate to checkout / pricing
assert(entitlementSrc.includes('async function openUpgrade'), 'openUpgrade remains exported');
assert(/async function openUpgrade\(\)\s*\{\s*return;\s*\}/.test(entitlementSrc), 'openUpgrade is a no-op');
assert(
  !/tabs\?\.create[\s\S]{0,120}upgradeUrl|window\.open\([\s\S]{0,80}upgradeUrl/.test(entitlementSrc),
  'openUpgrade does not open upgradeUrl'
);
assert(!/chrome\.tabs\.create/.test(entitlementSrc.match(/async function openUpgrade[\s\S]*?(?=async function openManage)/)?.[0] || ''), 'openUpgrade body has no tabs.create');

// No surface wires a purchase click
for (const [label, src] of [
  ['popup.js', popupJs],
  ['content-listing.js', listingSrc],
  ['content-pdp.js', pdpSrc],
  ['csi-ui.js', uiSrc]
]) {
  assert(!src.includes('openUpgrade'), `${label} does not call openUpgrade`);
}

// --- Popup: coming soon copy, no purchase CTA, license entry intact
assert(popupHtml.includes('id="upgrade"'), 'popup subscription coming-soon marker');
assert(popupHtml.includes('id="picks-upgrade"'), 'popup picks coming-soon marker');
assert(popupHtml.includes('id="digest-upgrade"'), 'popup digest coming-soon marker');
assert((popupHtml.match(/Pro is coming soon/g) || []).length >= 3, 'popup shows Pro is coming soon on locked surfaces');
assert(!/Upgrade\s*—|Upgrade to Pro|>Upgrade</.test(popupHtml), 'popup has no Upgrade purchase CTA');
assert(!/\$9|\$4|\$59|Stripe|Checkout opens/i.test(popupHtml), 'popup names no price or payment provider');
assert(popupHtml.includes('id="license-key"'), 'license key input still renders');
assert(popupHtml.includes('placeholder="CSG-XXXX-XXXX-XXXX"'), 'license key placeholder unchanged');
assert(popupHtml.includes('id="activate"'), 'Activate control still renders');
assert(/>Activate</.test(popupHtml), 'Activate button label unchanged');
assert(popupHtml.includes('Activate license key'), 'license label still renders');
assert(/Enter it above to activate/.test(popupHtml), 'license hint points above to the key field');
assert(!/Enter it below/.test(popupHtml), 'license hint does not say below');
assert(popupHtml.includes('id="manage"'), 'Manage stays for existing licenses');
assert(popupCss.includes('.pro-coming-soon'), 'popup styles coming-soon note');
assert(!popupJs.includes("getElementById('upgrade')"), 'popup does not wire #upgrade to checkout');
assert(!popupJs.includes("getElementById('picks-upgrade')"), 'popup does not wire picks-upgrade to checkout');
assert(!popupJs.includes("getElementById('digest-upgrade')"), 'popup does not wire digest-upgrade to checkout');
assert(popupJs.includes('CSI.entitlement.activate'), 'activate handler remains');
assert(popupJs.includes('CSI.entitlement.openManage'), 'manage handler remains');

// --- In-page panels / badges / soft unlock
assert(listingSrc.includes('Pro is coming soon'), 'filter bar locked note says coming soon');
assert(listingSrc.includes('csi-pro-coming-soon'), 'filter bar uses coming-soon class');
assert(!/csi-upgrade-inline|>Upgrade</.test(listingSrc), 'filter bar has no Upgrade purchase button');

assert(
  /SOFT_UNLOCK_COPY\s*=\s*\{[\s\S]*?upgrade:\s*'Pro is coming soon'/.test(uiSrc),
  'soft unlock copy is coming soon'
);
assert(
  /CROSS_STORE_COPY\s*=\s*\{[\s\S]*?upgrade:\s*'Pro is coming soon'/.test(uiSrc),
  'cross-store copy is coming soon'
);
assert(uiSrc.includes('data-csi-pro-coming-soon="1"'), 'soft unlock / cross-store mark coming soon');
assert(!/>Upgrade<\/button>/.test(uiSrc), 'UI builders drop Upgrade purchase button');
assert(!/upgrade:\s*'Upgrade'/.test(uiSrc), 'UI copy constants are not Upgrade');
assert(uiSrc.includes('Export — Pro is coming soon'), 'compare export locked says coming soon');
assert(!/exportLocked\?\.addEventListener\('click'/.test(uiSrc), 'export locked does not open checkout');

assert(picksSrc.includes("upgrade: 'Pro is coming soon'"), 'picks copy');
assert(digestSrc.includes("upgrade: 'Pro is coming soon'"), 'digest copy');

assert(!/Pro via Stripe/i.test(manifest.description), 'manifest description does not name a payment provider');
assert(/Pro is coming soon/i.test(manifest.description), 'manifest description says Pro is coming soon');

// --- Runtime: build soft unlock + cross-store locked HTML; no checkout hooks
function loadScripts(files, sandbox) {
  for (const f of files) {
    const code = fs.readFileSync(path.join(ext, f), 'utf8');
    vm.runInContext(code, sandbox, { filename: f });
  }
}

const sandbox = {
  console,
  location: { href: 'https://www.sunnyside.shop/products/flower', hostname: 'www.sunnyside.shop' },
  document: { querySelectorAll: () => [], querySelector: () => null, body: null },
  URL,
  globalThis: null,
  window: null
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
const ctx = vm.createContext(sandbox);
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
    'lib/csi-ui.js'
  ],
  ctx
);
const CSI = sandbox.CSI;
assert(CSI?.ui?.buildSoftUnlockPrompt, 'soft unlock builder loaded');
const soft = CSI.ui.buildSoftUnlockPrompt();
assert(soft.includes('Pro is coming soon'), 'built soft unlock says coming soon');
assert(soft.includes('data-csi-pro-coming-soon="1"'), 'built soft unlock marker');
assert(!/<button[^>]*data-csi-soft-unlock-upgrade/i.test(soft), 'soft unlock coming soon is not a button');

sandbox.CSI.features = { can: () => false };
const lockedCross = CSI.ui.buildCrossStoreMatchPanel({
  crossStoreMatch: { locked: true, matches: [] }
});
assert(lockedCross.includes('Pro is coming soon'), 'locked cross-store says coming soon');
assert(lockedCross.includes('data-csi-pro-coming-soon="1"'), 'locked cross-store marker');
assert(!/<button[^>]*data-csi-cross-store-upgrade/i.test(lockedCross), 'locked cross-store is not a purchase button');

console.log('smoke-pro-coming-soon: OK');
