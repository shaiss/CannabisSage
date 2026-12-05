#!/usr/bin/env node
/**
 * Billing-mode guard smoke. No network, no Stripe, no Neon: web/ TypeScript runs
 * through scripts/lib/ts-harness.mjs against a fake Stripe SDK and an in-memory
 * stand-in for the license table.
 *
 * Policy under test: require live-mode billing objects in production; test-mode
 * objects only outside production and only with ALLOW_TEST_MODE_FULFILLMENT=1.
 *
 * Sections:
 *   1. guard + client unit tables
 *   2. matrices: environment x key mode x object mode x row type, per path
 *   3. dev-mock / file-store closure, SQL shape, pricing page markup
 *   4. mutation-revert: strip each guard from source; the matching scenario must FAIL
 *
 * Run: node web/scripts/smoke-billing-guard.mjs
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
  createHarness,
  makeFakeStripe,
  makeFakeNeon,
  nextServerMock,
  makeRequest,
  withEnv,
  webRoot
} from './lib/ts-harness.mjs';

// The webhook route logs one line per event; keep smoke output readable.
const realLog = console.log;
console.log = (...a) => {
  if (!String(a[0]).startsWith('stripe webhook')) realLog(...a);
};

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks += 1;
};
const eq = (a, b, msg) => {
  assert.deepStrictEqual(a, b, msg);
  checks += 1;
};

// ---------------------------------------------------------------- fixtures
// Built from parts so no key-shaped literal sits in the repo.
const KEYS = { live: 'sk_' + 'live_smokefake', test: 'sk_' + 'test_smokefake', unknown: 'smokefake', none: undefined };
const KEY_IS_LIVE = { live: true, test: false, unknown: null, none: null };

const ENVS = {
  prod: { VERCEL_ENV: 'production', ALLOW_TEST_MODE_FULFILLMENT: '1' }, // flag set on purpose: must be ignored
  prodNoFlag: { VERCEL_ENV: 'production', ALLOW_TEST_MODE_FULFILLMENT: undefined },
  preview: { VERCEL_ENV: 'preview', ALLOW_TEST_MODE_FULFILLMENT: '1' },
  previewNoFlag: { VERCEL_ENV: 'preview', ALLOW_TEST_MODE_FULFILLMENT: undefined }
};
const isProd = (e) => e === 'prod' || e === 'prodNoFlag';

const BASE = {
  ALLOW_DEV_MOCK: undefined,
  DATABASE_URL: 'postgres://smoke.invalid/db',
  POSTGRES_URL: undefined,
  STRIPE_WEBHOOK_SECRET: 'whsec' + '_smokefake',
  NEXT_PUBLIC_SITE_URL: 'https://smoke.invalid',
  STRIPE_PRICE_ID_PROMO: 'price_smoke',
  STRIPE_PRICE_ID_PROMO_MONTHLY: 'price_smoke',
  STRIPE_PRICE_ID_REGULAR_ANNUAL: 'price_smoke',
  STRIPE_PRICE_ID_REGULAR_MONTHLY: 'price_smoke'
};
const envFor = (envName, keyKind, extra = {}) => ({
  ...BASE,
  ...ENVS[envName],
  STRIPE_SECRET_KEY: KEYS[keyKind],
  ...extra
});

/** Independent expectation: may a Stripe object of this mode be acted on here? */
function expectAllowed(envName, objLive, keyKind) {
  if (isProd(envName)) return objLive === true && KEY_IS_LIVE[keyKind] === true;
  if (envName === 'previewNoFlag') return false;
  return objLive === false && KEY_IS_LIVE[keyKind] === false;
}
const stamped = (envName) => (isProd(envName) ? 'live' : 'test');

const FUTURE = new Date(Date.now() + 30 * 864e5).toISOString();
const KEY = 'CSG-AAAA-BBBB-CCCC';
const email = 'buyer@example.invalid';

const subObj = (id, live, extra = {}) => ({
  id,
  livemode: live,
  status: 'active',
  customer: `cus_${id}`,
  metadata: { license_key: KEY },
  current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
  ...extra
});
const sessionObj = (id, live, extra = {}) => ({
  id,
  livemode: live,
  status: 'complete',
  payment_status: 'paid',
  subscription: 'sub_1',
  customer: 'cus_sub_1',
  customer_details: { email },
  ...extra
});
const row = (o = {}) => {
  const r = {
    license_key: KEY,
    email,
    stripe_customer_id: 'cus_sub_1',
    stripe_subscription_id: 'sub_1',
    status: 'active',
    current_period_end: FUTURE,
    created_at: FUTURE,
    updated_at: FUTURE,
    ...o
  };
  for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k];
  return r;
};

function boot({ stripeOpts = {}, neonOpts = {}, transform = null } = {}) {
  const stripe = makeFakeStripe(stripeOpts);
  const neon = makeFakeNeon(neonOpts);
  const h = createHarness({
    transform,
    mocks: {
      stripe: stripe.module,
      'next/server': nextServerMock,
      '@neondatabase/serverless': neon.module
    }
  });
  return { h, stripe, neon };
}

const WRITE_CALLS = ['subscriptions.update', 'customers.update', 'subscriptions.retrieve'];
const noWrites = (s, n, msg) => {
  eq(n.rows.length, 0, `${msg}: no license row written`);
  ok(!s.calls.some((c) => WRITE_CALLS.includes(c)), `${msg}: no provider read/write (${s.calls})`);
};

// ------------------------------------------------------------ 1. unit tables
async function sectionUnits() {
  const h = createHarness({});
  const bm = h.load('lib/billing-mode.ts');
  for (const envName of Object.keys(ENVS)) {
    for (const objLive of [true, false, null, undefined]) {
      for (const keyLive of [true, false, null, undefined]) {
        const want = isProd(envName)
          ? objLive === true && keyLive === true
          : envName === 'preview' && objLive === false && keyLive === false;
        eq(
          bm.billingModeGuard({ env: { ...BASE, ...ENVS[envName] }, objectLive: objLive, keyLive }),
          want,
          `billingModeGuard ${envName} obj=${objLive} key=${keyLive}`
        );
      }
    }
  }
  // sourceAllowed: comp always; live only in production; test only outside, flag on.
  const rowTable = {
    prod: { comp: true, live: true, test: false },
    prodNoFlag: { comp: true, live: true, test: false },
    preview: { comp: true, live: false, test: true },
    previewNoFlag: { comp: true, live: false, test: false }
  };
  for (const [e, t] of Object.entries(rowTable)) {
    for (const [src, want] of Object.entries(t)) {
      eq(bm.sourceAllowed(src, { ...BASE, ...ENVS[e] }), want, `sourceAllowed ${e} ${src}`);
    }
  }
  eq(bm.sourceForEnv({ VERCEL_ENV: 'production' }), 'live', 'stamp live in production');
  eq(bm.sourceForEnv({ VERCEL_ENV: 'preview' }), 'test', 'stamp test elsewhere');

  // getStripe: key classification + environment guard, centrally.
  for (const envName of Object.keys(ENVS)) {
    for (const keyKind of Object.keys(KEYS)) {
      await withEnv(envFor(envName, keyKind), async () => {
        const { h: hh } = boot();
        const { getStripe } = hh.load('lib/stripe.ts');
        const allowed = expectAllowed(envName, KEY_IS_LIVE[keyKind], keyKind);
        let threw = null;
        try {
          getStripe();
        } catch (e) {
          threw = e;
        }
        if (keyKind === 'none') {
          ok(threw && /not configured/.test(threw.message), `getStripe none ${envName}`);
        } else if (allowed) {
          eq(threw, null, `getStripe allowed ${envName}/${keyKind}`);
        } else {
          ok(threw && threw.name === 'BillingUnavailableError', `getStripe denied ${envName}/${keyKind}`);
        }
      });
    }
  }
}

// -------------------------------------------------------- 2. path matrices
async function sectionSession() {
  for (const envName of Object.keys(ENVS)) {
    for (const keyKind of ['live', 'test', 'unknown']) {
      for (const objLive of [true, false]) {
        await withEnv(envFor(envName, keyKind), async () => {
          const { h, stripe, neon } = boot({
            stripeOpts: {
              sessions: { cs_1: sessionObj('cs_1', objLive) },
              subscriptions: { sub_1: subObj('sub_1', objLive) }
            }
          });
          const { GET } = h.load('app/api/checkout/session/route.ts');
          const res = await GET(makeRequest({ query: { session_id: 'cs_1' } }));
          const tag = `session ${envName}/${keyKind}/obj=${objLive}`;
          if (expectAllowed(envName, objLive, keyKind)) {
            eq(res.status, 200, `${tag} mints`);
            ok(/^CSG-/.test(res.body.licenseKey), `${tag} key`);
            eq(neon.rows.length, 1, `${tag} row`);
          } else {
            eq(res.status, 404, `${tag} refused`);
            eq(res.body, { error: 'Not available' }, `${tag} generic body`);
            noWrites(stripe, neon, tag);
          }
        });
      }
    }
  }
  // settled sessions only (production, live key, live objects)
  for (const [status, pay, want] of [
    ['complete', 'paid', true],
    ['complete', 'no_payment_required', true],
    ['complete', 'unpaid', false],
    ['open', 'unpaid', false],
    ['open', 'paid', false],
    ['expired', 'unpaid', false]
  ]) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, stripe, neon } = boot({
        stripeOpts: {
          sessions: { cs_1: sessionObj('cs_1', true, { status, payment_status: pay }) },
          subscriptions: { sub_1: subObj('sub_1', true) }
        }
      });
      const res = await h.load('app/api/checkout/session/route.ts').GET(
        makeRequest({ query: { session_id: 'cs_1' } })
      );
      if (want) eq(res.status, 200, `settled ${status}/${pay}`);
      else {
        eq(res.status, 404, `unsettled ${status}/${pay}`);
        noWrites(stripe, neon, `unsettled ${status}/${pay}`);
      }
    });
  }
  // provider error text is never echoed; missing id is a plain 400
  await withEnv(envFor('prod', 'live'), async () => {
    const { h } = boot();
    const { GET } = h.load('app/api/checkout/session/route.ts');
    const r = await GET(makeRequest({ query: { session_id: 'cs_nope' } }));
    eq(r.body, { error: 'Not available' }, 'provider error not echoed');
    eq((await GET(makeRequest({}))).status, 400, 'missing session id');
  });
}

async function sectionWebhook() {
  const mkEvents = (live) => [
    {
      type: 'checkout.session.completed',
      livemode: live,
      data: { object: { mode: 'subscription', subscription: 'sub_1', customer: 'cus_sub_1', customer_details: { email } } }
    },
    { type: 'customer.subscription.created', livemode: live, data: { object: subObj('sub_1', live) } },
    { type: 'customer.subscription.updated', livemode: live, data: { object: subObj('sub_1', live) } }
  ];
  for (const envName of Object.keys(ENVS)) {
    for (const keyKind of ['live', 'test']) {
      for (const evLive of [true, false]) {
        for (const ev of mkEvents(evLive)) {
          await withEnv(envFor(envName, keyKind), async () => {
            const { h, stripe, neon } = boot({ stripeOpts: { subscriptions: { sub_1: subObj('sub_1', evLive) } } });
            const { POST } = h.load('app/api/webhook/route.ts');
            const res = await POST(makeRequest({ text: JSON.stringify(ev), headers: { 'stripe-signature': 'good' } }));
            const tag = `webhook ${envName}/${keyKind}/event.livemode=${evLive}/${ev.type}`;
            const keyOk = expectAllowed(envName, KEY_IS_LIVE[keyKind], keyKind);
            // Key/environment mismatch is a server configuration failure: retryable, no work.
            // Verified out-of-mode events are acknowledged.
            eq(res.status, keyOk ? 200 : 503, `${tag} ${keyOk ? 'acked' : 'retryable (configuration)'}`);
            if (expectAllowed(envName, evLive, keyKind)) {
              eq(neon.rows.length, 1, `${tag} processed`);
              eq(neon.rows[0].source ?? undefined, undefined, `${tag} (column-less store keeps no source)`);
            } else {
              noWrites(stripe, neon, tag);
            }
          });
        }
      }
    }
  }
  // bad signature is still rejected where the environment allows processing
  await withEnv(envFor('prod', 'live'), async () => {
    const { h } = boot();
    const res = await h.load('app/api/webhook/route.ts').POST(
      makeRequest({ text: '{}', headers: { 'stripe-signature': 'bad' } })
    );
    eq(res.status, 400, 'bad signature rejected');
  });
  // source is stamped when the column exists
  for (const envName of ['prod', 'preview']) {
    await withEnv(envFor(envName, isProd(envName) ? 'live' : 'test'), async () => {
      const live = isProd(envName);
      const { h, neon } = boot({
        neonOpts: { sourceColumn: true },
        stripeOpts: { subscriptions: { sub_1: subObj('sub_1', live) } }
      });
      const ev = mkEvents(live)[0];
      await h.load('app/api/webhook/route.ts').POST(
        makeRequest({ text: JSON.stringify(ev), headers: { 'stripe-signature': 'good' } })
      );
      eq(neon.rows[0] && neon.rows[0].source, stamped(envName), `source stamped ${envName}`);
    });
  }
}

const ROW_TYPES = ['comp', 'live', 'test', 'unknownNoSub', 'unknownSubLive', 'unknownSubTest'];
function rowFor(type) {
  switch (type) {
    case 'comp':
      return row({ source: 'comp', stripe_subscription_id: undefined, stripe_customer_id: undefined });
    case 'live':
      return row({ source: 'live' });
    case 'test':
      return row({ source: 'test' });
    case 'unknownNoSub':
      return row({ stripe_subscription_id: undefined, stripe_customer_id: undefined });
    default:
      return row();
  }
}
function expectRow(envName, keyKind, type) {
  switch (type) {
    case 'comp':
    case 'unknownNoSub':
      return true;
    case 'live':
      return isProd(envName);
    case 'test':
      return envName === 'preview';
    case 'unknownSubLive':
      return expectAllowed(envName, true, keyKind);
    case 'unknownSubTest':
      return expectAllowed(envName, false, keyKind);
  }
}

async function sectionRows() {
  for (const endpoint of ['activate', 'validate']) {
    for (const envName of Object.keys(ENVS)) {
      for (const keyKind of ['live', 'test']) {
        for (const type of ROW_TYPES) {
          await withEnv(envFor(envName, keyKind), async () => {
            const { h, stripe } = boot({
              neonOpts: { rows: [rowFor(type)] },
              stripeOpts: { subscriptions: { sub_1: subObj('sub_1', type !== 'unknownSubTest') } }
            });
            const { POST } = h.load(`app/api/license/${endpoint}/route.ts`);
            const res = await POST(makeRequest({ json: { licenseKey: KEY } }));
            const tag = `${endpoint} ${envName}/${keyKind}/${type}`;
            if (expectRow(envName, keyKind, type)) {
              eq(res.status, 200, `${tag} accepted`);
              eq(res.body.active, true, `${tag} active`);
            } else {
              eq(res.status, 404, `${tag} rejected`);
              eq(res.body.active, false, `${tag} inactive`);
            }
            if (['comp', 'live', 'test'].includes(type)) {
              ok(
                !stripe.calls.includes('subscriptions.retrieve'),
                `${tag}: stamped rows need no provider call`
              );
            }
          });
        }
      }
    }
  }
  // unknown row + provider lookup error fails closed
  await withEnv(envFor('prod', 'live'), async () => {
    const { h } = boot({ neonOpts: { rows: [row()] }, stripeOpts: { subscriptions: {} } });
    const res = await h.load('app/api/license/validate/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
    eq(res.status, 404, 'unknown row + lookup error fails closed');
  });
  // expired live row is inactive (402 on activate)
  await withEnv(envFor('prod', 'live'), async () => {
    const { h } = boot({
      neonOpts: { rows: [row({ source: 'live', current_period_end: new Date(Date.now() - 864e5).toISOString() })] }
    });
    const res = await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
    eq(res.status, 402, 'expired live row not active');
  });
  // fallback lookup (no row in the table): provider search obeys the same guard
  for (const envName of Object.keys(ENVS)) {
    for (const keyKind of ['live', 'test']) {
      for (const subLive of [true, false]) {
        for (const sourceColumn of [false, true]) {
          await withEnv(envFor(envName, keyKind), async () => {
            const { h, stripe, neon } = boot({
              neonOpts: { sourceColumn },
              stripeOpts: { searchResults: [subObj('sub_1', subLive)], subscriptions: { sub_1: subObj('sub_1', subLive) } }
            });
            const res = await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
            const tag = `fallback ${envName}/${keyKind}/sub.livemode=${subLive}/col=${sourceColumn}`;
            if (expectAllowed(envName, subLive, keyKind)) {
              eq(res.status, 200, `${tag} accepted`);
              eq(neon.rows.length, 1, `${tag} cached`);
              eq(neon.rows[0].source, sourceColumn ? stamped(envName) : undefined, `${tag} source`);
            } else {
              eq(res.status, 404, `${tag} refused`);
              noWrites(stripe, neon, tag);
            }
          });
        }
      }
    }
  }
}

async function sectionCheckoutPortalMock() {
  for (const envName of Object.keys(ENVS)) {
    for (const keyKind of ['live', 'test']) {
      await withEnv(envFor(envName, keyKind), async () => {
        const { h, stripe } = boot();
        const res = await h.load('app/api/checkout/route.ts').POST(makeRequest({ json: { interval: 'year' } }));
        const tag = `checkout ${envName}/${keyKind}`;
        if (envName === 'preview' && keyKind === 'test') {
          eq(res.status, 200, `${tag} (test flow, non-production, flag on)`);
          ok(stripe.calls.includes('checkout.sessions.create'), `${tag} creates`);
        } else {
          ok(res.status === 503 || res.status === 500, `${tag} closed (${res.status})`);
          ok(!stripe.calls.includes('checkout.sessions.create'), `${tag} creates nothing`);
          if (res.status === 503) eq(res.body, { error: 'Not available' }, `${tag} neutral body`);
        }
      });
    }
  }
  // production + live key + flag: still closed while Pro is coming soon
  await withEnv(envFor('prod', 'live'), async () => {
    const { h, stripe } = boot();
    const res = await h.load('app/api/checkout/route.ts').POST(makeRequest({ json: {} }));
    eq(res.status, 503, 'checkout closed in production');
    ok(!stripe.calls.includes('checkout.sessions.create'), 'no session in production');
  });

  // portal
  for (const envName of Object.keys(ENVS)) {
    for (const keyKind of ['live', 'test']) {
      for (const type of ['live', 'test']) {
        await withEnv(envFor(envName, keyKind), async () => {
          const { h, stripe } = boot({ neonOpts: { rows: [rowFor(type)] } });
          const res = await h.load('app/api/portal/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
          const tag = `portal ${envName}/${keyKind}/${type}`;
          const rowOk = expectRow(envName, keyKind, type);
          const keyOk = expectAllowed(envName, KEY_IS_LIVE[keyKind], keyKind);
          if (rowOk && keyOk) {
            eq(res.status, 200, `${tag} opens`);
          } else {
            ok(res.status !== 200, `${tag} refused (${res.status})`);
            ok(!stripe.calls.includes('billingPortal.sessions.create'), `${tag} creates nothing`);
          }
        });
      }
    }
  }
  await withEnv(envFor('prod', 'live'), async () => {
    const { h, stripe } = boot();
    const res = await h.load('app/api/portal/route.ts').POST(makeRequest({ json: { customerId: 'cus_other' } }));
    eq(res.status, 400, 'portal ignores a customer id from the request body');
    ok(!stripe.calls.includes('billingPortal.sessions.create'), 'no portal for body customer id');
  });

  // dev mock + file store
  for (const envName of Object.keys(ENVS)) {
    for (const sourceColumn of [false, true]) {
      await withEnv(envFor(envName, 'test', { ALLOW_DEV_MOCK: '1' }), async () => {
        const { h, neon } = boot({ neonOpts: { sourceColumn } });
        const res = await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { mock: true } }));
        const tag = `mock ${envName} sourceColumn=${sourceColumn}`;
        eq(res.status, 400, `${tag} refused when a database is configured`);
        eq(neon.rows.length, 0, `${tag} no row`);
      });
    }
    await withEnv(envFor(envName, 'test', { ALLOW_DEV_MOCK: '1', DATABASE_URL: undefined }), async () => {
      const { h } = boot();
      const wantFile = !isProd(envName);
      eq(h.load('lib/db.ts').allowDevFileStore(), wantFile, `file store ${envName}`);
      // No database URL: the file store can record source, so the mint helper is open.
      // Production stays closed at the call site (testBillingEnabled).
      eq(await h.load('lib/db.ts').allowDevMockMint(), true, `mock mint helper file store ${envName}`);
    });
  }
}

// ----------------------------------------- 3. SQL shape + pricing page markup
async function sectionSqlAndPages() {
  // Migration text: the constraint-exists lookup is scoped to the licenses table.
  const migration = fs.readFileSync(path.join(webRoot, 'db/migrations/002_licenses_source.sql'), 'utf8');
  ok(
    /conrelid\s*=\s*'licenses'::regclass\s+AND\s+conname\s*=\s*'licenses_source_check'/.test(migration),
    'migration constraint lookup is scoped to licenses'
  );
  await withEnv(envFor('prod', 'live'), async () => {
    for (const sourceColumn of [false, true]) {
      const { h, neon } = boot({
        neonOpts: { sourceColumn },
        stripeOpts: { searchResults: [subObj('sub_1', true)], subscriptions: { sub_1: subObj('sub_1', true) } }
      });
      await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
      const insert = neon.statements.find((s) => /INSERT INTO licenses/.test(s.text));
      ok(insert, 'insert issued');
      eq(/\bsource\b/.test(insert.text), sourceColumn, `insert mentions source only when column exists (${sourceColumn})`);
      if (sourceColumn) {
        ok(insert.vals.includes('live'), 'insert carries live');
        ok(/licenses\.source = 'comp'/.test(insert.text), 'comp rows are sticky on conflict');
      }
      ok(
        !neon.statements.some((s) => /ALTER TABLE|UPDATE licenses/i.test(s.text)),
        'app never alters or bulk-updates the table at runtime'
      );
    }
  });

  const React = (await import('react')).default ?? (await import('react'));
  const { createRequire } = await import('module');
  const { renderToStaticMarkup } = createRequire(path.join(webRoot, 'package.json'))('react-dom/server');
  const h = createHarness({
    mocks: {
      'next/image': { __esModule: true, default: (p) => React.createElement('img', { src: p.src, alt: p.alt }) },
      'next/link': { __esModule: true, default: (p) => React.createElement('a', { href: p.href }, p.children) }
    }
  });
  for (const mod of ['app/page.tsx', 'app/cancel/page.tsx']) {
    const Page = h.load(mod).default;
    const html = renderToStaticMarkup(React.createElement(Page));
    const text = html.replace(/<[^>]+>/g, ' ');
    ok(!/\$\s?\d/.test(text), `${mod}: no dollar amounts`);
    ok(!/checkout/i.test(html.replace(/Checkout canceled/g, '')), `${mod}: no checkout link or button`);
    ok(!/href="[^"]*(checkout|stripe)/i.test(html), `${mod}: no checkout/provider href`);
    ok(!/\bSubscribe\b|Launch pricing|\bpromo\b|per (year|month)|\/(year|month|yr|mo)\b/i.test(text), `${mod}: no purchase copy`);
    if (mod === 'app/page.tsx') {
      ok(/id="pricing"/.test(html), 'pricing anchor kept');
      ok(/Pro: coming soon/.test(text), 'coming soon copy');
      ok(/href="\/account"/.test(html), 'license activation link kept');
    }
  }
}

// ------------------------------------------------- 4. mutation-revert tests
const rep = (re, to) => (src) => {
  assert.ok(re.test(src), `mutation anchor not found: ${re}`);
  return src.replace(re, to);
};
const only = (rel, fn) => (r, src) => (r === rel ? fn(src) : src);

// Targeted scenarios: each isolates ONE guard (everything else is left in place).
const SC = {
  async objectModeUnit(t) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h } = boot({ transform: t });
      const bm = h.load('lib/billing-mode.ts');
      eq(bm.billingModeGuard({ objectLive: false, keyLive: true }), false, 'prod test object denied');
      eq(bm.billingModeGuard({ objectLive: true, keyLive: false }), false, 'prod test key denied');
    });
  },
  async testKeyInProduction(t) {
    await withEnv(envFor('prod', 'test'), async () => {
      const { h, stripe, neon } = boot({ transform: t, stripeOpts: { subscriptions: { sub_1: subObj('sub_1', false) } } });
      let threw = null;
      try {
        h.load('lib/stripe.ts').getStripe();
      } catch (e) {
        threw = e;
      }
      ok(threw && threw.name === 'BillingUnavailableError', 'test key refused in production');
      const ev = { type: 'checkout.session.completed', livemode: true, data: { object: { mode: 'subscription', subscription: 'sub_1' } } };
      const res = await h.load('app/api/webhook/route.ts').POST(makeRequest({ text: JSON.stringify(ev), headers: { 'stripe-signature': 'good' } }));
      eq(res.status, 503, 'webhook answers retryable under a refused key');
      eq(res.body, { error: 'Not available' }, 'webhook neutral body');
      ok(!stripe.calls.includes('webhooks.constructEvent'), 'webhook ignored under a test key');
      eq(neon.rows.length, 0, 'nothing written');
    });
  },
  async sessionObjectOnly(t) {
    // live subscription behind a test-mode session: only the session guard stops it
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, stripe, neon } = boot({
        transform: t,
        stripeOpts: { sessions: { cs_1: sessionObj('cs_1', false) }, subscriptions: { sub_1: subObj('sub_1', true) } }
      });
      const res = await h.load('app/api/checkout/session/route.ts').GET(makeRequest({ query: { session_id: 'cs_1' } }));
      eq(res.status, 404, 'test-mode session refused');
      noWrites(stripe, neon, 'session guard');
    });
  },
  async sessionSettledOnly(t) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, stripe, neon } = boot({
        transform: t,
        stripeOpts: { sessions: { cs_1: sessionObj('cs_1', true, { status: 'open', payment_status: 'unpaid' }) }, subscriptions: { sub_1: subObj('sub_1', true) } }
      });
      const res = await h.load('app/api/checkout/session/route.ts').GET(makeRequest({ query: { session_id: 'cs_1' } }));
      eq(res.status, 404, 'unsettled session refused');
      noWrites(stripe, neon, 'settled guard');
    });
  },
  async ensureSubscriptionOnly(t) {
    // live session pointing at a test-mode subscription: only the ensure guard stops it
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, neon } = boot({
        transform: t,
        stripeOpts: { sessions: { cs_1: sessionObj('cs_1', true) }, subscriptions: { sub_1: subObj('sub_1', false) } }
      });
      const res = await h.load('app/api/checkout/session/route.ts').GET(makeRequest({ query: { session_id: 'cs_1' } }));
      eq(res.status, 404, 'test-mode subscription refused');
      eq(neon.rows.length, 0, 'no row');
    });
  },
  async syncSubscriptionOnly(t) {
    // live-flagged event carrying a test-mode subscription: only the sync guard stops it
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, neon } = boot({ transform: t });
      const ev = { type: 'customer.subscription.updated', livemode: true, data: { object: subObj('sub_1', false) } };
      await h.load('app/api/webhook/route.ts').POST(makeRequest({ text: JSON.stringify(ev), headers: { 'stripe-signature': 'good' } }));
      eq(neon.rows.length, 0, 'test-mode subscription not synced');
    });
  },
  async lookupPicksLive(t) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h } = boot({
        transform: t,
        stripeOpts: {
          searchResults: [subObj('sub_t', false), subObj('sub_1', true)],
          subscriptions: { sub_t: subObj('sub_t', false), sub_1: subObj('sub_1', true) }
        }
      });
      const res = await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
      eq(res.status, 200, 'lookup skips the test-mode hit and uses the live one');
    });
  },
  async webhookEventOnly(t) {
    // test-flagged event wrapping a live subscription: only the event guard stops it
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, neon } = boot({ transform: t, stripeOpts: { subscriptions: { sub_1: subObj('sub_1', true) } } });
      const ev = { type: 'checkout.session.completed', livemode: false, data: { object: { mode: 'subscription', subscription: 'sub_1' } } };
      const res = await h.load('app/api/webhook/route.ts').POST(makeRequest({ text: JSON.stringify(ev), headers: { 'stripe-signature': 'good' } }));
      eq(res.status, 200, 'acked');
      eq(neon.rows.length, 0, 'test-mode event ignored');
    });
  },
  async prodRejectsTestRow(t, endpoint = 'activate') {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h } = boot({ transform: t, neonOpts: { rows: [row({ source: 'test' })] } });
      const res = await h.load(`app/api/license/${endpoint}/route.ts`).POST(makeRequest({ json: { licenseKey: KEY } }));
      eq(res.status, 404, `${endpoint}: test row rejected in production`);
    });
  },
  async prodRejectsTestRowValidate(t) {
    return SC.prodRejectsTestRow(t, 'validate');
  },
  async portalRejectsTestRow(t) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, stripe } = boot({ transform: t, neonOpts: { rows: [row({ source: 'test' })] } });
      const res = await h.load('app/api/portal/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
      ok(res.status !== 200, 'portal refused for a test row');
      ok(!stripe.calls.includes('billingPortal.sessions.create'), 'no portal session');
    });
  },
  async unknownRowVerified(t) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h } = boot({ transform: t, neonOpts: { rows: [row()] }, stripeOpts: { subscriptions: { sub_1: subObj('sub_1', false) } } });
      const res = await h.load('app/api/license/validate/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
      eq(res.status, 404, 'unclassified row backed by a test-mode subscription rejected');
    });
  },
  async checkoutClosedInProd(t) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, stripe } = boot({ transform: t });
      const res = await h.load('app/api/checkout/route.ts').POST(makeRequest({ json: {} }));
      eq(res.status, 503, 'checkout closed');
      ok(!stripe.calls.includes('checkout.sessions.create'), 'no session created');
    });
  },
  async mockClosedInProd(t) {
    // No database URL, so the new mint helper is open; production must
    // still be closed by testBillingEnabled at the call site.
    await withEnv(envFor('prod', 'test', { ALLOW_DEV_MOCK: '1', DATABASE_URL: undefined }), async () => {
      const { h, neon } = boot({ transform: t });
      const res = await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { mock: true } }));
      eq(res.status, 400, 'mock path closed');
      eq(neon.rows.length, 0, 'no mock row');
    });
  },
  async mockRefusedWhenDatabaseConfigured(t) {
    // Flags would otherwise allow a mint; the new guard must still refuse
    // when a database is configured (column present or missing).
    for (const sourceColumn of [true, false]) {
      await withEnv(envFor('preview', 'test', { ALLOW_DEV_MOCK: '1' }), async () => {
        const { h, neon } = boot({ transform: t, neonOpts: { sourceColumn } });
        const res = await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { mock: true } }));
        eq(res.status, 400, `mock mint refused when a database is configured (sourceColumn=${sourceColumn})`);
        eq(neon.rows.length, 0, `no mock row (sourceColumn=${sourceColumn})`);
      });
    }
  },
  async fileStoreClosedInProd(t) {
    await withEnv(envFor('prod', 'test', { ALLOW_DEV_MOCK: '1', DATABASE_URL: undefined }), async () => {
      const { h } = boot({ transform: t });
      eq(h.load('lib/db.ts').allowDevFileStore(), false, 'file store closed in production');
    });
  },
  async compStickySql(t) {
    await withEnv(envFor('prod', 'live'), async () => {
      const { h, neon } = boot({
        transform: t,
        neonOpts: { sourceColumn: true },
        stripeOpts: { searchResults: [subObj('sub_1', true)], subscriptions: { sub_1: subObj('sub_1', true) } }
      });
      await h.load('app/api/license/activate/route.ts').POST(makeRequest({ json: { licenseKey: KEY } }));
      const insert = neon.statements.find((s) => /INSERT INTO licenses/.test(s.text));
      ok(/licenses\.source = 'comp'/.test(insert.text), 'comp rows stay comp on conflict');
    });
  }
};

const MUTATIONS = [
  ['billingModeGuard core', 'objectModeUnit', only('lib/billing-mode.ts', rep(/if \(isProductionEnv\(env\)\) return opts\.objectLive === true && opts\.keyLive === true;\n  return testBillingEnabled\(env\) && opts\.objectLive === false && opts\.keyLive === false;/, 'return true;'))],
  ['getStripe key-mode guard', 'testKeyInProduction', only('lib/stripe.ts', rep(/if \(!billingModeGuard\(\{ objectLive: keyLive, keyLive \}\)\) \{\n    throw new BillingUnavailableError\(\);\n  \}/, ''))],
  ['webhook: configuration failure is retryable', 'testKeyInProduction', only('app/api/webhook/route.ts', rep(/\{ status: 503 \}/, '{ status: 200 }'))],
  ['session route: object mode', 'sessionObjectOnly', only('app/api/checkout/session/route.ts', rep(/!objectAllowed\(session, 'session-mode'\)/, 'false'))],
  ['session route: complete + paid', 'sessionSettledOnly', only('app/api/checkout/session/route.ts', rep(/!sessionIsComplete\(session, 'session-paid'\)/, 'false'))],
  ['ensureLicenseForSubscription', 'ensureSubscriptionOnly', only('lib/fulfillment.ts', rep(/!objectAllowed\(sub, 'ensure-subscription'\)/, 'false'))],
  ['syncSubscription', 'syncSubscriptionOnly', only('lib/fulfillment.ts', rep(/!objectAllowed\(subscription, 'sync-subscription'\)/, 'false'))],
  ['lookupLicenseViaStripe', 'lookupPicksLive', only('lib/fulfillment.ts', rep(/objectAllowed\(s, 'lookup-subscription'\)/, 'true'))],
  ['webhook: event mode', 'webhookEventOnly', only('app/api/webhook/route.ts', rep(/!objectAllowed\(event, 'webhook-event'\)/, 'false'))],
  ['activate: entitlement gate', 'prodRejectsTestRow', only('app/api/license/activate/route.ts', rep(/record = await requireEntitledRecord\(record, 'activate'\);/, ''))],
  ['validate: entitlement gate', 'prodRejectsTestRowValidate', only('app/api/license/validate/route.ts', rep(/record = await requireEntitledRecord\(record, 'validate'\);/, ''))],
  ['portal: entitlement gate', 'portalRejectsTestRow', only('app/api/portal/route.ts', rep(/record = await requireEntitledRecord\(record, 'portal'\);/, ''))],
  ['requireEntitledRecord: source policy', 'prodRejectsTestRow', only('lib/fulfillment.ts', rep(/if \(record\.source\) return sourceAllowed\(record\.source\) \? record : null;/, 'if (record.source) return record;'))],
  ['sourceAllowed: production policy', 'prodRejectsTestRow', only('lib/billing-mode.ts', rep(/if \(isProductionEnv\(env\)\) return source === 'live';/, 'if (isProductionEnv(env)) return true;'))],
  ['requireEntitledRecord: unclassified rows', 'unknownRowVerified', only('lib/fulfillment.ts', rep(/if \(!objectAllowed\(sub, 'unknown-source-row'\)\) return null;/, ''))],
  ['checkout route closed', 'checkoutClosedInProd', only('app/api/checkout/route.ts', rep(/!testBillingEnabled\(\)/, 'false'))],
  ['testBillingEnabled ignores production', 'checkoutClosedInProd', only('lib/billing-mode.ts', rep(/return !isProductionEnv\(env\) && testFlagOn\(env\);/, 'return testFlagOn(env);'))],
  ['dev mock closed in production', 'mockClosedInProd', only('app/api/license/activate/route.ts', rep(/testBillingEnabled\(\) &&/, 'true &&'))],
  ['dev mock refused when a database is configured', 'mockRefusedWhenDatabaseConfigured', only('app/api/license/activate/route.ts', rep(/\(await allowDevMockMint\(\)\) &&/, ''))],
  ['dev file store closed in production', 'fileStoreClosedInProd', only('lib/db.ts', rep(/ && !isProductionEnv\(\);/, ';'))],
  ['comp rows sticky on conflict', 'compStickySql', only('lib/licenses.ts', rep(/CASE WHEN licenses\.source = 'comp' THEN 'comp' ELSE COALESCE\(EXCLUDED\.source, licenses\.source\) END/, 'COALESCE(EXCLUDED.source, licenses.source)'))]
];

async function sectionMutations() {
  const results = [];
  for (const [name, scenario, transform] of MUTATIONS) {
    // 1) unmutated source passes the scenario
    await SC[scenario](null);
    // 2) the mutation must actually change the source, and the scenario must now fail
    let touched = false;
    const spy = (rel, src) => {
      const out = transform(rel, src);
      if (out !== src) touched = true;
      return out;
    };
    let failed = false;
    try {
      await SC[scenario](spy);
    } catch (e) {
      // Must be a failed assertion about the behaviour, not a broken mutation.
      failed = e instanceof assert.AssertionError;
    }
    ok(touched, `mutation "${name}" changed the source (anchor still matches)`);
    ok(failed, `mutation "${name}": removing the guard makes scenario "${scenario}" fail`);
    results.push(name);
  }
  return results;
}

// ------------------------------------------------------------------ run all
const sections = [
  ['unit tables + getStripe matrix', sectionUnits],
  ['session route matrix', sectionSession],
  ['webhook matrix (event.livemode flipped)', sectionWebhook],
  ['activate/validate/fallback row-type matrix', sectionRows],
  ['checkout, portal, dev-mock, file store', sectionCheckoutPortalMock],
  ['SQL shape + pricing page markup', sectionSqlAndPages]
];
for (const [name, fn] of sections) {
  const before = checks;
  await fn();
  console.log(`  ok  ${name} (${checks - before} checks)`);
}
const before = checks;
const mutated = await sectionMutations();
console.log(`  ok  mutation-revert, ${mutated.length} guards (${checks - before} checks)`);
for (const m of mutated) console.log(`        - ${m}`);
console.log(`smoke-billing-guard: OK (${checks} checks)`);
