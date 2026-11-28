#!/usr/bin/env node
/**
 * Monetization smoke (no Stripe / Neon network required by default).
 * Run from repo root: node web/scripts/smoke-monetization.mjs
 * Or: cd web && npm run smoke
 *
 * Optional live path (Assay / Cipher gate): set SMOKE_LIVE=1 with test-mode
 * Stripe + DATABASE_URL — still must not use prod keys.
 */
import assert from 'assert';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import fs from 'fs';
import os from 'os';
import { randomBytes } from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const extRoot = path.resolve(webRoot, '..', 'extension');

const pricingSrc = fs.readFileSync(path.join(webRoot, 'lib/pricing.ts'), 'utf8');
assert(pricingSrc.includes("LAUNCH_DATE = process.env.LAUNCH_DATE || '2026-09-20'"), 'launch date default');
assert(pricingSrc.includes('PROMO_DAYS = Number(process.env.PROMO_DAYS || 30)'), 'promo days');
assert(pricingSrc.includes('PRICE_PROMO_YEAR_CENTS = 900'), 'promo $9/yr');
assert(pricingSrc.includes('PRICE_PROMO_MONTH_CENTS = 400'), 'promo $4/mo');
assert(pricingSrc.includes('PRICE_REGULAR_YEAR_CENTS = 5900'), 'regular $59/yr');
assert(pricingSrc.includes('STRIPE_PRICE_ID_PROMO'), 'promo annual env');
assert(pricingSrc.includes('STRIPE_PRICE_ID_PROMO_MONTHLY'), 'promo monthly env');
assert(pricingSrc.includes('STRIPE_PRICE_ID_REGULAR_ANNUAL'), 'regular annual env');
assert(pricingSrc.includes('STRIPE_PRICE_ID_REGULAR_MONTHLY'), 'regular monthly env');
assert(pricingSrc.includes('STRIPE_PRICE_ID_AFTER_PROMO'), 'after-promo alias');
assert(pricingSrc.includes('STRIPE_PRICE_ID'), 'price id alias');

const gatesSrc = fs.readFileSync(path.join(webRoot, 'lib/feature-gates.ts'), 'utf8');
assert(gatesSrc.includes('tasteMap'), 'pro tasteMap');
assert(gatesSrc.includes('picksForYou'), 'pro picksForYou');
assert(gatesSrc.includes('savedItemDigest'), 'pro savedItemDigest');
assert(gatesSrc.includes('multiStore'), 'pro multiStore');
assert(gatesSrc.includes('hoverTooltip'), 'free hover');

const licensesSrc = fs.readFileSync(path.join(webRoot, 'lib/licenses.ts'), 'utf8');
assert(licensesSrc.includes('CSG-'), 'license prefix');
assert(licensesSrc.includes('hasDatabaseUrl'), 'neon gate');
assert(licensesSrc.includes('allowDevFileStore'), 'dev file fallback gate');
assert(licensesSrc.includes('upsertLicense'), 'sole CRUD upsert');
assert(licensesSrc.includes('getLicense'), 'sole CRUD get');
assert(licensesSrc.includes('isEntitlementActive'), 'entitlement active helper');
assert(
  !licensesSrc.includes('if (!Number.isNaN(end) && end < now.getTime()) return false;'),
  'isEntitlementActive no longer fail-opens when period-end parse is NaN'
);

const dbSrc = fs.readFileSync(path.join(webRoot, 'lib/db.ts'), 'utf8');
assert(dbSrc.includes('@neondatabase/serverless'), 'neon driver');
assert(dbSrc.includes('DATABASE_URL'), 'DATABASE_URL');
assert(dbSrc.includes('POSTGRES_URL'), 'POSTGRES_URL alias');
assert(dbSrc.includes('ALLOW_DEV_MOCK'), 'dev mock gate');

const migration = fs.readFileSync(
  path.join(webRoot, 'db/migrations/001_licenses.sql'),
  'utf8'
);
assert(migration.includes('CREATE TABLE IF NOT EXISTS licenses'), 'licenses table');
assert(migration.includes('license_key'), 'license_key column');
assert(migration.includes('stripe_customer_id'), 'stripe_customer_id');
assert(migration.includes('stripe_subscription_id'), 'stripe_subscription_id');
assert(migration.includes('current_period_end'), 'current_period_end');

const envExample = fs.readFileSync(path.join(webRoot, '.env.example'), 'utf8');
assert(envExample.includes('DATABASE_URL='), 'env DATABASE_URL');
assert(envExample.includes('STRIPE_SECRET_KEY='), 'env STRIPE_SECRET_KEY');
assert(envExample.includes('STRIPE_WEBHOOK_SECRET='), 'env STRIPE_WEBHOOK_SECRET');
assert(envExample.includes('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY='), 'env publishable key');
assert(envExample.includes('STRIPE_PRICE_ID_PROMO='), 'env promo annual');
assert(envExample.includes('STRIPE_PRICE_ID_PROMO_MONTHLY='), 'env promo monthly');
assert(envExample.includes('STRIPE_PRICE_ID_REGULAR_ANNUAL='), 'env regular annual');
assert(envExample.includes('STRIPE_PRICE_ID_REGULAR_MONTHLY='), 'env regular monthly');
assert(envExample.includes('cannabissage.app'), 'prod site URL documented');
assert(envExample.includes('cannabissage.vercel.app'), 'vercel fallback documented');
assert(!/sk_live_|whsec_[A-Za-z0-9]{20,}/.test(envExample), 'no live secrets in .env.example');

const pkg = JSON.parse(fs.readFileSync(path.join(webRoot, 'package.json'), 'utf8'));
assert(pkg.dependencies['@neondatabase/serverless'], 'neon dep in package.json');
assert(pkg.dependencies.stripe, 'stripe dep');

const webhookSrc = fs.readFileSync(path.join(webRoot, 'app/api/webhook/route.ts'), 'utf8');
assert(webhookSrc.includes('STRIPE_WEBHOOK_SECRET'), 'webhook secret verify');
assert(webhookSrc.includes('checkout.session.completed'), 'checkout completed');
assert(webhookSrc.includes("console.log('stripe webhook', event.type)"), 'log type only');

const checkoutSrc = fs.readFileSync(path.join(webRoot, 'app/api/checkout/route.ts'), 'utf8');
assert(checkoutSrc.includes("mode: 'subscription'"), 'hosted subscription checkout');
assert(checkoutSrc.includes('resolveStripePriceId'), 'env price id');
assert(checkoutSrc.includes('billing_interval'), 'interval metadata');
assert(checkoutSrc.includes('interval'), 'checkout interval body');
assert(checkoutSrc.includes('/success?session_id='), 'success url');
assert(checkoutSrc.includes('/cancel'), 'cancel url');

const fulfillmentSrc = fs.readFileSync(path.join(webRoot, 'lib/fulfillment.ts'), 'utf8');
assert(fulfillmentSrc.includes('CSG_KEY_RE'), 'CSG key sanitize before Stripe search');
assert(fulfillmentSrc.includes('subscriptions.search'), 'stripe subscription search');
assert(fulfillmentSrc.includes("CSG-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}"), 'CSG pattern');

// Extension feature gates
const feat = fs.readFileSync(path.join(extRoot, 'lib/csi-features.js'), 'utf8');
assert(feat.includes('multiStore: true'), 'ext multiStore pro');
assert(feat.includes('compareTray: true'), 'ext compare free');
assert(feat.includes('tasteProfile: true'), 'ext tasteProfile free');
assert(feat.includes('picksForYou: true'), 'ext picksForYou pro');
assert(feat.includes('savedItemDigest: true'), 'ext savedItemDigest pro');

const entitlements = fs.readFileSync(path.join(extRoot, 'lib/csi-entitlement.js'), 'utf8');
assert(entitlements.includes('/api/license/activate'), 'activate endpoint');
assert(entitlements.includes('openUpgrade'), 'upgrade deep link');
assert(!/stripe\.elements|PaymentElement|cardNumber/i.test(entitlements), 'no card elements in extension');
assert(!/\?key=/.test(entitlements), 'openManage must not put license in ?key= query');
assert(!/&key=/.test(entitlements), 'openManage must not put license in &key= query');
assert(/#key=/.test(entitlements), 'openManage hands license in #key= fragment');

const accountSrc = fs.readFileSync(path.join(webRoot, 'app/account/page.tsx'), 'utf8');
assert(accountSrc.includes('@/lib/license-handoff'), 'account imports license-handoff helper');
assert(accountSrc.includes('takeLicenseKeyFromUrl'), 'account calls takeLicenseKeyFromUrl');
const handoffSrc = fs.readFileSync(path.join(webRoot, 'lib/license-handoff.ts'), 'utf8');
assert(handoffSrc.includes('replaceState'), 'handoff clears fragment/query key from URL');
assert(!/\.pushState\s*\(/.test(handoffSrc), 'handoff must replace history, not push');
assert(/loc\.hash/.test(handoffSrc), 'handoff reads fragment');

const validateSrc = fs.readFileSync(path.join(webRoot, 'app/api/license/validate/route.ts'), 'utf8');
assert(/status:\s*405/.test(validateSrc), 'validate GET returns 405');
assert(!/searchParams\.get\(\s*['"]key['"]\s*\)/.test(validateSrc), 'validate has no GET ?key= path');

const apiErrorSrc = fs.readFileSync(path.join(webRoot, 'lib/api-errors.ts'), 'utf8');
assert(apiErrorSrc.includes('Something went wrong. Please try again.'), 'generic API 500 message');
assert(apiErrorSrc.includes('console.error'), 'API errors log server-side');
const activateSrc = fs.readFileSync(path.join(webRoot, 'app/api/license/activate/route.ts'), 'utf8');
const portalSrc = fs.readFileSync(path.join(webRoot, 'app/api/portal/route.ts'), 'utf8');
const sessionSrc = fs.readFileSync(path.join(webRoot, 'app/api/checkout/session/route.ts'), 'utf8');
for (const [label, src] of [
  ['checkout', checkoutSrc],
  ['checkout/session', sessionSrc],
  ['portal', portalSrc],
  ['activate', activateSrc],
  ['validate', validateSrc],
  ['webhook', webhookSrc]
]) {
  assert(src.includes('GENERIC_API_ERROR'), `${label} returns generic 500 message`);
  assert(!/error:\s*message/.test(src), `${label} does not return err.message to clients`);
}
assert(webhookSrc.includes("error: 'Invalid signature'"), 'webhook signature failure stays 400');

assert(!portalSrc.includes('body.customerId'), 'portal does not read a customer id from the request body');
assert(
  !/pass a Stripe customer id/i.test(portalSrc),
  'portal 400 message does not mention a customer id'
);
assert(
  portalSrc.includes("Activate a license first."),
  'portal missing license returns a fixed 400 message'
);
assert(
  /JSON\.stringify\(\s*\{\s*licenseKey\s*\}\s*\)/.test(accountSrc),
  'account portal call sends only the license key'
);
assert(!/customerId/.test(accountSrc), 'account page does not send a customer id');

const nextConfigSrc = fs.readFileSync(path.join(webRoot, 'next.config.js'), 'utf8');
assert(/Content-Security-Policy/.test(nextConfigSrc), 'account CSP present');

/**
 * Parse a CSP header value into { directive: token[] }.
 * Rejects policies where a directive name appears more than once
 * (case-insensitive): browsers honor the first occurrence, so a later
 * allowlist-only repeat must not overwrite an earlier host-permissive one.
 */
function parseCspDirectives(csp) {
  const out = Object.create(null);
  for (const part of String(csp).split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...tokens] = trimmed.split(/\s+/);
    const key = name.toLowerCase();
    assert.ok(
      !Object.prototype.hasOwnProperty.call(out, key),
      `duplicate CSP directive: ${key}`
    );
    out[key] = tokens;
  }
  return out;
}

// Rejection case: first script-src allows a CDN; a second 'self'-only repeat
// must not overwrite it (browsers keep the first).
{
  let rejected = false;
  try {
    parseCspDirectives("script-src 'self' https://cdn.example.com; script-src 'self'");
  } catch (e) {
    rejected = /duplicate CSP directive:\s*script-src/i.test(String(e && e.message));
  }
  assert.ok(rejected, 'duplicate script-src directive must be rejected');
  rejected = false;
  try {
    parseCspDirectives("SCRIPT-SRC 'self' https://cdn.example.com; script-src 'self'");
  } catch (e) {
    rejected = /duplicate CSP directive:\s*script-src/i.test(String(e && e.message));
  }
  assert.ok(rejected, 'duplicate SCRIPT-SRC / script-src (case-insensitive) must be rejected');
}

{
  const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
  const configPath = path.join(webRoot, 'next.config.js');
  delete requireFromWeb.cache[requireFromWeb.resolve(configPath)];
  const nextConfig = requireFromWeb(configPath);
  assert.equal(typeof nextConfig.headers, 'function', 'next.config exports headers()');
  const headerBlocks = await Promise.resolve(nextConfig.headers());
  const account = (headerBlocks || []).find((h) => h && h.source === '/account');
  assert.ok(account, '/account header block present');
  const cspHeader = (account.headers || []).find(
    (h) => h && String(h.key).toLowerCase() === 'content-security-policy'
  );
  assert.ok(cspHeader && cspHeader.value, 'Content-Security-Policy header present');
  const directives = parseCspDirectives(cspHeader.value);
  const scriptSrc = directives['script-src'];
  assert.ok(Array.isArray(scriptSrc) && scriptSrc.length, 'script-src directive present');
  // Exact allowlist: Next needs unsafe-inline/eval; external hosts must fail.
  const SCRIPT_SRC_ALLOWLIST = new Set(["'self'", "'unsafe-inline'", "'unsafe-eval'"]);
  for (const token of scriptSrc) {
    assert.ok(
      SCRIPT_SRC_ALLOWLIST.has(token),
      `account CSP script-src token not in allowlist: ${token}`
    );
  }
  assert.ok(scriptSrc.includes("'self'"), "script-src must include 'self'");
  const scriptSrcElem = directives['script-src-elem'];
  if (scriptSrcElem) {
    for (const token of scriptSrcElem) {
      assert.ok(
        SCRIPT_SRC_ALLOWLIST.has(token),
        `account CSP script-src-elem token not in allowlist: ${token}`
      );
    }
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(extRoot, 'manifest.json'), 'utf8'));
assert(manifest.version === '1.3.32', 'extension 1.3.32');
assert(manifest.host_permissions.includes('https://cannabissage.app/*'), 'prod API host (custom domain)');
assert(manifest.host_permissions.includes('https://cannabissage.vercel.app/*'), 'prod API host (vercel fallback)');
assert(
  !manifest.host_permissions.some((h) => /localhost|127\.0\.0\.1/i.test(h)),
  'published manifest has no localhost API host'
);
{
  const repoRoot = path.resolve(webRoot, '..');
  const overlay = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'dev/manifest-localhost-overlay.json'), 'utf8')
  );
  assert(
    overlay.host_permissions.includes('http://localhost:3000/*'),
    'dev overlay http localhost'
  );
  assert(
    overlay.host_permissions.includes('https://localhost:3000/*'),
    'dev overlay https localhost'
  );
}
assert(
  !JSON.stringify(manifest.web_accessible_resources || []).includes('data/config.json'),
  'config not in WAR (loaded via CSI_FETCH_PACKAGED)'
);
assert(
  fs.existsSync(path.join(extRoot, 'lib/csi-packaged-paths.js')),
  'shared packaged-path allowlist present'
);

const config = JSON.parse(fs.readFileSync(path.join(extRoot, 'data/config.json'), 'utf8'));
assert(config.apiBaseUrl === 'https://cannabissage.app', 'prod apiBaseUrl');
assert(config.upgradeUrl.includes('cannabissage.app'), 'prod upgradeUrl');
assert(config.accountUrl.includes('cannabissage.app'), 'prod accountUrl');

function generateLicenseKey() {
  const raw = randomBytes(9).toString('hex').toUpperCase();
  return `CSG-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}
const key = generateLicenseKey();
assert(/^CSG-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(key), `key format ${key}`);

function promoEndsAt(launchDate = '2026-09-20', promoDays = 30) {
  const start = new Date(`${launchDate}T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + promoDays);
  return end;
}
assert(promoEndsAt().toISOString().slice(0, 10) === '2026-10-20', 'promo end date');

const PORTAL_STUBS_SRC = `
export const calls = {
  getLicense: [],
  lookupLicenseViaStripe: [],
  getStripe: [],
  billingPortalCreate: []
};

export const licenses = new Map();
export const stripeLookups = new Map();

export function resetStubs() {
  for (const list of Object.values(calls)) list.length = 0;
  licenses.clear();
  stripeLookups.clear();
}

export async function getLicense(key) {
  calls.getLicense.push(key);
  return licenses.has(key) ? licenses.get(key) : null;
}

export async function lookupLicenseViaStripe(key) {
  calls.lookupLicenseViaStripe.push(key);
  return stripeLookups.has(key) ? stripeLookups.get(key) : null;
}

export function getStripe() {
  calls.getStripe.push(true);
  return {
    billingPortal: {
      sessions: {
        create: async (args) => {
          calls.billingPortalCreate.push(args);
          return { url: 'https://billing.example.test/session' };
        }
      }
    }
  };
}

export function siteUrl() {
  return 'http://localhost:3000';
}

export const GENERIC_API_ERROR = 'Something went wrong. Please try again.';

export function logApiError() {}
`;

const NEXT_STUB_SRC = `
export function NextResponse() {}
NextResponse.json = function json(data, init = {}) {
  return {
    status: init.status ?? 200,
    headers: init.headers || {},
    json: async () => data
  };
};
export class NextRequest {}
`;

async function loadPortalHandler() {
  const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
  const ts = requireFromWeb('typescript');
  const importMap = [
    ["from 'next/server'", "from './next-stub.mjs'"],
    ['from "next/server"', "from './next-stub.mjs'"],
    ["from '@/lib/stripe'", "from './portal-stubs.mjs'"],
    ['from "@/lib/stripe"', "from './portal-stubs.mjs'"],
    ["from '@/lib/licenses'", "from './portal-stubs.mjs'"],
    ['from "@/lib/licenses"', "from './portal-stubs.mjs'"],
    ["from '@/lib/fulfillment'", "from './portal-stubs.mjs'"],
    ['from "@/lib/fulfillment"', "from './portal-stubs.mjs'"],
    ["from '@/lib/api-errors'", "from './portal-stubs.mjs'"],
    ['from "@/lib/api-errors"', "from './portal-stubs.mjs'"]
  ];
  let rewritten = portalSrc;
  for (const [from, to] of importMap) {
    rewritten = rewritten.split(from).join(to);
  }
  assert(
    !rewritten.includes('next/server') && !rewritten.includes('@/lib/'),
    'portal smoke rewrite left an original import'
  );
  const { outputText } = ts.transpileModule(rewritten, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      removeComments: false
    },
    fileName: 'portal-route.ts'
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csi-portal-'));
  fs.writeFileSync(path.join(dir, 'portal-stubs.mjs'), PORTAL_STUBS_SRC);
  fs.writeFileSync(path.join(dir, 'next-stub.mjs'), NEXT_STUB_SRC);
  const out = path.join(dir, 'portal-route.mjs');
  fs.writeFileSync(out, outputText);
  const handler = await import(pathToFileURL(out).href);
  const stubs = await import(pathToFileURL(path.join(dir, 'portal-stubs.mjs')).href);
  return { handler, stubs };
}

function portalRequest(body) {
  return { json: async () => body };
}

{
  const { handler, stubs } = await loadPortalHandler();
  assert(typeof handler.POST === 'function', 'portal POST loaded for smoke');

  stubs.resetStubs();
  const onlyCustomer = await handler.POST(portalRequest({ customerId: 'cus_only_in_body' }));
  const onlyCustomerBody = await onlyCustomer.json();
  assert.equal(onlyCustomer.status, 400, 'body with only customerId returns 400');
  assert.equal(
    onlyCustomerBody.error,
    'Activate a license first.',
    'body with only customerId returns the fixed message'
  );
  assert.equal(stubs.calls.getStripe.length, 0, 'body with only customerId does not call getStripe');
  assert.equal(
    stubs.calls.billingPortalCreate.length,
    0,
    'body with only customerId does not call billingPortal'
  );
  assert.equal(
    stubs.calls.getLicense.length,
    0,
    'body with only customerId does not look up a license'
  );

  stubs.resetStubs();
  const unknownKey = 'CSG-MISS-XXXX-YYYY';
  const withUnknownKey = await handler.POST(
    portalRequest({ licenseKey: unknownKey, customerId: 'cus_only_in_body' })
  );
  const withUnknownKeyBody = await withUnknownKey.json();
  assert.equal(withUnknownKey.status, 400, 'unknown license plus customerId returns 400');
  assert.equal(
    withUnknownKeyBody.error,
    'Activate a license first.',
    'unknown license plus customerId returns the fixed message'
  );
  assert.equal(
    stubs.calls.billingPortalCreate.length,
    0,
    'unknown license plus customerId does not call billingPortal'
  );
  assert.deepEqual(stubs.calls.getLicense, [unknownKey]);
  assert.deepEqual(stubs.calls.lookupLicenseViaStripe, [unknownKey]);

  stubs.resetStubs();
  const knownKey = 'CSG-TEST-AAAA-BBBB';
  stubs.licenses.set(knownKey, { stripeCustomerId: 'cus_from_record' });
  const derived = await handler.POST(
    portalRequest({ licenseKey: knownKey.toLowerCase(), customerId: 'cus_only_in_body' })
  );
  const derivedBody = await derived.json();
  assert.equal(derived.status, 200, 'license record derives the customer');
  assert.equal(derivedBody.url, 'https://billing.example.test/session');
  assert.equal(stubs.calls.billingPortalCreate.length, 1, 'license record creates a portal session');
  assert.equal(
    stubs.calls.billingPortalCreate[0].customer,
    'cus_from_record',
    'portal session uses the customer from the license record'
  );
  assert.equal(stubs.calls.lookupLicenseViaStripe.length, 0, 'stripe lookup skipped when the record exists');
}

if (process.env.SMOKE_LIVE === '1') {
  const hasDb = !!(process.env.DATABASE_URL || process.env.POSTGRES_URL);
  const stripeKey = process.env.STRIPE_SECRET_KEY || '';
  assert(hasDb, 'SMOKE_LIVE requires DATABASE_URL or POSTGRES_URL');
  assert(stripeKey.startsWith('sk_test_'), 'SMOKE_LIVE requires Stripe test secret (sk_test_)');
  assert(!stripeKey.startsWith('sk_live_'), 'SMOKE_LIVE must not use live Stripe keys');
  console.log('smoke-monetization: SMOKE_LIVE env gate OK (network checks left to Assay)');
}

console.log('smoke-monetization: OK');
