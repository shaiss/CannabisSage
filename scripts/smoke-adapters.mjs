#!/usr/bin/env node
/**
 * Headless smoke checks for store adapters (no Chrome required).
 * Run: node scripts/smoke-adapters.mjs
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { execFileSync, spawnSync } from 'child_process';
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

/**
 * Minimal HTML tree for adapter smokes. Supports data-cy / class / tag selectors,
 * nested querySelector(All), and spaced textContent (element boundaries → spaces)
 * so Sunnyside label/value pairs parse like a real DOM.
 */
function miniParseAttrs(raw) {
  const attrs = {};
  const re = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(String(raw || ''))) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function miniMatchSel(el, sel) {
  if (!el || el.nodeType !== 1 || !sel) return false;
  const parts = String(sel)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.some((part) => {
    let rest = part;
    let tag = null;
    const tagM = rest.match(/^([a-zA-Z][\w-]*)/);
    if (tagM) {
      tag = tagM[1].toUpperCase();
      rest = rest.slice(tagM[0].length);
    }
    if (tag && el.tagName !== tag) return false;
    while (rest.length) {
      if (rest[0] === '.') {
        const cm = rest.match(/^\.([a-zA-Z_][\w-]*)/);
        if (!cm) return false;
        const classes = String(el.attrs.class || '').split(/\s+/);
        if (!classes.includes(cm[1])) return false;
        rest = rest.slice(cm[0].length);
        continue;
      }
      if (rest[0] === '#') {
        const im = rest.match(/^#([a-zA-Z_][\w-]*)/);
        if (!im || el.attrs.id !== im[1]) return false;
        rest = rest.slice(im[0].length);
        continue;
      }
      if (rest[0] === '[') {
        const am = rest.match(/^\[([^\s=\]]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/);
        if (!am) return false;
        const key = am[1].toLowerCase();
        const expect = am[2] ?? am[3] ?? am[4];
        const actual = el.attrs[key];
        if (expect === undefined) {
          if (actual == null) return false;
        } else if (String(actual) !== String(expect).replace(/^["']|["']$/g, '')) {
          return false;
        }
        rest = rest.slice(am[0].length);
        continue;
      }
      if (rest.startsWith('*=')) return false;
      return false;
    }
    return true;
  });
}

function miniCreateEl(tagName, attrs) {
  const el = {
    nodeType: 1,
    tagName: String(tagName || 'DIV').toUpperCase(),
    attrs: attrs || {},
    childNodes: [],
    parentElement: null,
    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    },
    get className() {
      return this.attrs.class || '';
    },
    get id() {
      return this.attrs.id || '';
    },
    getAttribute(name) {
      const v = this.attrs[String(name || '').toLowerCase()];
      return v == null ? null : v;
    },
    matches(sel) {
      return miniMatchSel(this, sel);
    },
    closest(sel) {
      let n = this;
      while (n) {
        if (n.nodeType === 1 && miniMatchSel(n, sel)) return n;
        n = n.parentElement;
      }
      return null;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const child of node.childNodes || []) {
          if (child.nodeType === 1) {
            if (miniMatchSel(child, sel)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    },
    get textContent() {
      return this.childNodes
        .map((c) => (c.nodeType === 3 ? c.textContent : c.textContent))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
    },
    set textContent(v) {
      this.childNodes = [{ nodeType: 3, textContent: String(v ?? '') }];
    },
    get innerText() {
      return this.textContent;
    },
    get innerHTML() {
      return this.childNodes
        .map((c) => {
          if (c.nodeType === 3) return c.textContent;
          const attrs = Object.entries(c.attrs || {})
            .map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`)
            .join('');
          return `<${c.tagName.toLowerCase()}${attrs}>${c.innerHTML}</${c.tagName.toLowerCase()}>`;
        })
        .join('');
    }
  };
  return el;
}

function miniParseHtml(html) {
  const root = miniCreateEl('DOCUMENT', {});
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)([^>]*)\/?\s*>|([^<]+)/g;
  const voidTags = new Set([
    'AREA',
    'BASE',
    'BR',
    'COL',
    'EMBED',
    'HR',
    'IMG',
    'INPUT',
    'LINK',
    'META',
    'PARAM',
    'SOURCE',
    'TRACK',
    'WBR'
  ]);
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const close = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === close) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toUpperCase();
      const rawAttrs = m[3] || '';
      const selfClosing = /\/>\s*$/.test(m[0]) || voidTags.has(tag);
      const el = miniCreateEl(tag, miniParseAttrs(rawAttrs));
      const parent = stack[stack.length - 1];
      el.parentElement = parent === root ? null : parent;
      parent.childNodes.push(el);
      if (!selfClosing) stack.push(el);
      continue;
    }
    if (m[4] != null) {
      const text = m[4];
      if (!text) continue;
      stack[stack.length - 1].childNodes.push({ nodeType: 3, textContent: text });
    }
  }
  const body =
    root.querySelector('body') ||
    (() => {
      const b = miniCreateEl('BODY', {});
      b.childNodes = root.childNodes.filter((c) => c.nodeType === 1 && c.tagName !== 'HTML');
      return b;
    })();
  // Ensure body.parent chain still queryable from document-like root.
  const htmlEl = root.querySelector('html');
  const doc = miniCreateEl('DOCUMENT', {});
  doc.childNodes = htmlEl ? [htmlEl] : [body];
  const titleEl = doc.querySelector('title');
  doc.title = titleEl ? titleEl.textContent : '';
  doc.body = body;
  // Document-level query should search the whole tree.
  doc.querySelector = (sel) => doc.querySelectorAll(sel)[0] || null;
  doc.querySelectorAll = (sel) => {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType === 1) {
          if (miniMatchSel(child, sel)) out.push(child);
          walk(child);
        }
      }
    };
    walk(doc);
    return out;
  };
  return doc;
}

class FakeDOMParser {
  parseFromString(html) {
    return miniParseHtml(html);
  }
}

const sandbox = {
  console,
  location: { href: 'https://www.sunnyside.shop/products/flower', hostname: 'www.sunnyside.shop', pathname: '/products/flower', search: '' },
  document: { querySelectorAll: () => [], querySelector: () => null, body: null },
  DOMParser: FakeDOMParser,
  URL,
  CSS: { escape: (s) => s },
  globalThis: null,
  window: null,
  chrome: undefined,
  localStorage: { getItem: () => null }
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;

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
    'adapters/registry.js'
  ],
  vm.createContext(sandbox)
);

const CSI = sandbox.CSI;
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

// Registry order / resolve
assert(CSI.adapters.sunnyside, 'sunnyside registered');
assert(CSI.adapters.zenleaf, 'zenleaf registered');
assert(CSI.adapters.terravida, 'terravida registered');
assert(CSI.adapters.iheartjane, 'iheartjane registered');
assert(
  CSI.registry.BUILTIN_ORDER.indexOf('iheartjane') > CSI.registry.BUILTIN_ORDER.indexOf('zenleaf'),
  'iheartjane after zenleaf'
);
assert(CSI.adapters.dutchie, 'dutchie registered');
assert(
  CSI.registry.BUILTIN_ORDER.indexOf('dutchie') > CSI.registry.BUILTIN_ORDER.indexOf('iheartjane'),
  'dutchie after iheartjane'
);
assert(CSI.adapters.shopd, 'shopd registered');
assert(
  CSI.registry.BUILTIN_ORDER.indexOf('shopd') > CSI.registry.BUILTIN_ORDER.indexOf('dutchie'),
  'shopd after dutchie'
);

const sy = CSI.registry.resolveAdapter('https://www.sunnyside.shop/products/flower');
assert(sy?.id === 'sunnyside', `expected sunnyside got ${sy?.id}`);
assert(sy.routeMode('/products/flower') === 'listing', 'sunnyside listing');
assert(sy.routeMode('/product/abc') === 'pdp', 'sunnyside pdp');
assert(sy.isAllowedFetchUrl('https://www.sunnyside.shop/product/123'), 'sunnyside fetch ok');
assert(!sy.isAllowedFetchUrl('https://evil.example/product/123'), 'sunnyside fetch block');

const zl = CSI.registry.resolveAdapter(
  'https://zenleafdispensaries.com/locations/abington/medical-menu/menu'
);
assert(zl?.id === 'zenleaf', `expected zenleaf got ${zl?.id}`);
assert(zl.routeMode('/locations/abington/medical-menu/menu') === 'listing', 'zl listing');
assert(
  zl.routeMode('/locations/abington/medical-menu/menu/vapes-1/foo-2') === 'pdp',
  'zl pdp'
);

const tv = CSI.registry.resolveAdapter(
  'https://zenleafdispensaries.com/locations/malvern/medical-menu/menu'
);
assert(tv?.id === 'terravida', `expected terravida on Malvern got ${tv?.id}`);
assert(tv.displayName.includes('TerraVida'), 'terravida display name');

const tvPdp = CSI.registry.resolveAdapter(
  'https://www.zenleafdispensaries.com/locations/malvern/recreational-menu/menu/flower-709/savvy-x-526093'
);
assert(tvPdp?.id === 'terravida', 'terravida pdp');

assert(
  !CSI.adapters.zenleaf.buildProductUrl('175458'),
  'zenleaf must not invent URL from bare id'
);
assert(
  CSI.adapters.zenleaf.buildProductUrl(
    '/locations/malvern/recreational-menu/menu/flower-709/savvy-x-526093'
  ),
  'zenleaf accepts full path'
);

// Curaleaf King of Prussia (Sweed — shared parsers with Zen Leaf)
assert(CSI.adapters.curaleaf, 'curaleaf registered');
assert(CSI.adapters._sweedShared, 'sweed shared helpers exported from zenleaf');
assert(
  CSI.registry.BUILTIN_ORDER.indexOf('curaleaf') > CSI.registry.BUILTIN_ORDER.indexOf('zenleaf'),
  'curaleaf after zenleaf'
);
assert(
  CSI.registry.BUILTIN_ORDER.indexOf('iheartjane') > CSI.registry.BUILTIN_ORDER.indexOf('curaleaf'),
  'iheartjane after curaleaf'
);
const clListing =
  'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu';
const cl = CSI.registry.resolveAdapter(clListing);
assert(cl?.id === 'curaleaf', `expected curaleaf got ${cl?.id}`);
assert(
  cl.routeMode('/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu') === 'listing',
  'curaleaf listing route'
);
assert(
  cl.routeMode(
    '/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
  ) === 'pdp',
  'curaleaf pdp route'
);
assert(
  cl.isAllowedFetchUrl(
    'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
  ),
  'curaleaf KOP PDP fetch ok'
);
assert(
  cl.isAllowedFetchUrl(
    'https://www.curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
  ),
  'curaleaf www KOP PDP fetch ok'
);
assert(
  !cl.isAllowedFetchUrl('https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu'),
  'curaleaf listing not fetchable'
);
assert(
  !cl.isAllowedFetchUrl(
    'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-philadelphia-city-ave/menu/vape-1/foo-2'
  ),
  'curaleaf unverified slug PDP fetch blocked'
);
assert(
  !CSI.registry.resolveAdapter(
    'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-philadelphia-city-ave/menu'
  ),
  'curaleaf unverified location fails closed'
);
assert(
  !CSI.registry.resolveAdapter(
    'https://curaleaf.com/shop/florida/curaleaf-pa-king-of-prussia/menu'
  ),
  'curaleaf non-Pennsylvania state path fails closed'
);
assert(
  !cl.isAllowedFetchUrl(
    'https://curaleaf.com/shop/florida/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
  ),
  'curaleaf non-Pennsylvania PDP fetch blocked'
);
assert(
  !CSI.registry.resolveAdapter('https://evil.curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu'),
  'curaleaf subdomain not matched'
);
assert(!cl.buildProductUrl('100227'), 'curaleaf must not invent URL from bare id');
assert(
  cl.buildProductUrl(
    '/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
  ) ===
    'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227',
  'curaleaf accepts full path and canonicalizes to apex'
);
assert(
  !cl.buildProductUrl(
    '/shop/pennsylvania/curaleaf-pa-gettysburg/menu/vape-1/foo-2'
  ),
  'curaleaf buildProductUrl fails closed for unverified slug'
);

const janeListing =
  'https://risecannabis.com/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/';
const jane = CSI.registry.resolveAdapter(janeListing);
assert(jane?.id === 'iheartjane', `expected iheartjane got ${jane?.id}`);
assert(jane.displayName === 'RISE', `rise displayName ${jane.displayName}`);
assert(
  jane.routeMode('/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/') === 'listing',
  'jane listing route'
);
assert(
  jane.routeMode(
    '/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/product/2778500/modern-flower-skunk-hero/'
  ) === 'pdp',
  'jane pdp route'
);
assert(
  jane.isAllowedFetchUrl(
    'https://risecannabis.com/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/product/2778500/modern-flower-skunk-hero/'
  ),
  'jane fetch ok'
);
assert(!jane.isAllowedFetchUrl('https://risecannabis.com/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/'), 'jane listing not fetchable');
assert(!jane.isAllowedFetchUrl('https://evil.example/product/1'), 'jane fetch block');
assert(
  !jane.buildProductUrl('2778500'),
  'jane must not invent URL from bare id'
);
assert(
  jane.buildProductUrl(
    '/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/product/2778500/modern-flower-skunk-hero/'
  ),
  'jane accepts full path'
);
const janeSibling = CSI.registry.resolveAdapter(
  'https://www.risecannabis.com/dispensaries/pennsylvania/philadelphia/5383/medical-menu/'
);
assert(janeSibling?.id === 'iheartjane', 'sibling RISE store uses iheartjane');

// Beyond Hello West Chester (Jane Boost partner-hosted)
const bhListing =
  'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/';
const bh = CSI.registry.resolveAdapter(bhListing);
assert(bh?.id === 'iheartjane', `expected iheartjane for BH got ${bh?.id}`);
assert(
  bh.routeMode('/pennsylvania-dispensaries/west-chester/medical-menu/') === 'listing',
  'bh listing route'
);
assert(
  bh.routeMode('/pennsylvania-dispensaries/west-chester/medical-menu/menu/') === 'listing',
  'bh listing route with /menu/'
);
assert(
  bh.routeMode(
    '/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch'
  ) === 'pdp',
  'bh pdp route'
);
assert(
  bh.isAllowedFetchUrl(
    'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch'
  ),
  'bh west-chester PDP fetch ok'
);
assert(
  !bh.isAllowedFetchUrl(
    'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/'
  ),
  'bh listing not fetchable'
);
assert(
  !bh.isAllowedFetchUrl(
    'https://beyond-hello.com/pennsylvania-dispensaries/pittsburgh/medical-menu/menu/products/1/foo'
  ),
  'bh unverified slug PDP fetch blocked'
);
assert(
  !CSI.registry.resolveAdapter(
    'https://beyond-hello.com/pennsylvania-dispensaries/pittsburgh/medical-menu/'
  ),
  'bh unverified location fails closed (no adapter)'
);
assert(
  !CSI.registry.resolveAdapter(
    'https://beyond-hello.com/pennsylvania-dispensaries/ardmore/medical-menu/'
  ),
  'bh ardmore not in Wave 1 allowlist (fail closed until verified activation)'
);
assert(
  bh.buildProductUrl(
    '/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch'
  ) ===
    'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch',
  'bh buildProductUrl'
);
assert(
  bh.buildProductUrl(
    'https://www.beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch'
  ) ===
    'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch',
  'bh buildProductUrl canonicalizes www → apex'
);
assert(
  !bh.buildProductUrl(
    '/pennsylvania-dispensaries/pittsburgh/medical-menu/menu/products/1/foo'
  ),
  'bh buildProductUrl rejects unverified slug'
);
// Dutchie / Liberty Norristown
const dutchieListing = CSI.registry.resolveAdapter(
  'https://dutchie.com/embedded-menu/liberty-norristown/products/flower'
);
assert(dutchieListing?.id === 'dutchie', `expected dutchie got ${dutchieListing?.id}`);
assert(
  dutchieListing.routeMode('/embedded-menu/liberty-norristown/products/flower') === 'listing',
  'dutchie listing route'
);
assert(
  dutchieListing.routeMode('/embedded-menu/liberty-norristown/product/swampwater-fumez-3-5g') ===
    'pdp',
  'dutchie pdp route'
);
assert(
  dutchieListing.isAllowedFetchUrl(
    'https://dutchie.com/embedded-menu/liberty-norristown/product/frosted-jungle-3-5g-92815'
  ),
  'dutchie fetch ok for verified slug'
);
assert(
  !dutchieListing.isAllowedFetchUrl(
    'https://dutchie.com/embedded-menu/other-dispensary/product/foo'
  ),
  'dutchie fetch blocks unverified slug'
);
assert(
  !CSI.registry.resolveAdapter('https://dutchie.com/embedded-menu/random-shop/products'),
  'unverified dutchie slug does not resolve'
);
const libertyParent = CSI.registry.resolveAdapter('https://libertycannabis.com/shop/norristown/');
assert(libertyParent?.id === 'dutchie', 'liberty parent shell resolves dutchie');
// Parent is thin — routeMode null when hostname is retailer (simulated via direct call with path only is listing-agnostic; matchesUrl is enough)
assert(
  CSI.adapters.dutchie.buildProductUrl(
    '/embedded-menu/liberty-norristown/product/frosted-jungle-3-5g-92815'
  ),
  'dutchie accepts embed PDP path'
);
assert(
  !CSI.adapters.dutchie.buildProductUrl('/embedded-menu/other/product/x'),
  'dutchie rejects unverified PDP path'
);

// Trulieve shopd / Limerick (Wave 1 store_id 109)
// Default sandbox location is Sunnyside (cross-origin) — set Limerick context first.
const prevLoc = { ...sandbox.location };
sandbox.location.href = 'https://www.trulieve.com/shopd/category/flower';
sandbox.location.hostname = 'www.trulieve.com';
sandbox.location.pathname = '/shopd/category/flower';
sandbox.localStorage.getItem = (k) => (k === 'store_id' ? '109' : null);

const shopdListing = CSI.registry.resolveAdapter('https://www.trulieve.com/shopd/category/flower');
assert(shopdListing?.id === 'shopd', `expected shopd got ${shopdListing?.id}`);
assert(shopdListing.routeMode('/shopd/category/flower') === 'listing', 'shopd listing route');
assert(
  shopdListing.routeMode('/shopd/product/avenue-gsh-mnts-whole-flower-132538') === 'pdp',
  'shopd pdp route'
);
assert(
  shopdListing.routeMode('/dispensaries/pennsylvania/limerick') === null,
  'shopd limerick landing is thin shell'
);
const shopdPdpBare =
  'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-whole-flower-132538';
const shopdPdpStore109 = `${shopdPdpBare}?store_id=109`;
assert(shopdListing.isAllowedFetchUrl(shopdPdpStore109), 'shopd fetch ok for PDP with store_id=109');
assert(
  !shopdListing.isAllowedFetchUrl(shopdPdpBare),
  'shopd fetch blocks PDP without store_id query'
);
assert(
  !shopdListing.isAllowedFetchUrl(`${shopdPdpBare}?store_id=109&x=1`),
  'shopd fetch blocks PDP with extra query params'
);
assert(
  !shopdListing.isAllowedFetchUrl(`${shopdPdpBare}?store_id=109&store_id=999`),
  'shopd fetch blocks PDP with duplicate store_id'
);
assert(
  !shopdListing.isAllowedFetchUrl(`${shopdPdpBare}?store_id=999`),
  'shopd fetch blocks PDP with non-109 store_id'
);
assert(
  !shopdListing.isAllowedFetchUrl('https://www.trulieve.com/shopd/category/flower'),
  'shopd fetch blocks listing URL'
);
assert(
  CSI.adapters.shopd.authorizeFetchUrl(shopdPdpBare) === shopdPdpStore109,
  'authorizeFetchUrl mints store_id=109 on verified Limerick page'
);
assert(
  !CSI.adapters.shopd.authorizeFetchUrl(`${shopdPdpBare}?store_id=999`),
  'authorizeFetchUrl fails closed for explicit non-109 store_id despite page context'
);
assert(
  CSI.adapters.shopd.authorizeFetchUrl(shopdPdpStore109) === shopdPdpStore109,
  'authorizeFetchUrl keeps mint for explicit store_id=109'
);
assert(
  CSI.adapters.shopd.buildProductUrl('/shopd/product/modern-flower-admiral-apple-flower-90728'),
  'shopd accepts PDP path'
);
assert(!CSI.adapters.shopd.buildProductUrl('/product/fl-only-path'), 'shopd rejects non-shopd PDP');
const limerickLanding = CSI.registry.resolveAdapter(
  'https://www.trulieve.com/dispensaries/pennsylvania/limerick'
);
assert(limerickLanding?.id === 'shopd', 'limerick landing resolves shopd');
assert(CSI.adapters.shopd.bridgeStrategy === 'shopd', 'shopd bridge strategy');
assert(CSI.adapters.shopd.displayName.includes('Limerick'), 'shopd display name Limerick');

// Unverified store_id must not activate on same-origin Trulieve pages (Wave 1 Limerick-only)
sandbox.localStorage.getItem = (k) => (k === 'store_id' ? '999' : null);
assert(
  !CSI.registry.resolveAdapter('https://www.trulieve.com/shopd/category/flower'),
  'same-origin unverified shopd store_id does not resolve'
);
assert(
  !CSI.adapters.shopd.authorizeFetchUrl(shopdPdpBare),
  'authorizeFetchUrl refuses mint when store_id is not 109'
);
sandbox.localStorage.getItem = (k) => (k === 'store_id' ? '109' : null);
assert(
  CSI.registry.resolveAdapter('https://www.trulieve.com/shopd/category/flower')?.id === 'shopd',
  'same-origin verified store_id 109 resolves shopd'
);
// Cross-origin / popup callers: no localStorage inheritance; bare shopd URLs refused
sandbox.location.href = 'https://www.sunnyside.shop/products/flower';
sandbox.location.hostname = 'www.sunnyside.shop';
sandbox.location.pathname = '/products/flower';
sandbox.localStorage.getItem = (k) => (k === 'store_id' ? '109' : null);
assert(
  !CSI.registry.resolveAdapter('https://www.trulieve.com/shopd/category/flower'),
  'cross-origin / popup bare shopd URL does not resolve without store proof'
);
assert(
  !CSI.adapters.shopd.authorizeFetchUrl(shopdPdpBare),
  'cross-origin authorizeFetchUrl cannot mint store_id token'
);
// Explicit store proof on the URL works for any caller surface
assert(
  CSI.registry.resolveAdapter(
    'https://www.trulieve.com/shopd/category/flower?store_id=109'
  )?.id === 'shopd',
  'cross-origin shopd URL with store_id=109 resolves'
);
assert(
  !CSI.registry.resolveAdapter('https://www.trulieve.com/shopd/category/flower?store_id=999'),
  'cross-origin shopd URL with store_id=999 refused'
);
// Limerick landing path proves store without query/localStorage
sandbox.localStorage.getItem = () => null;
assert(
  CSI.registry.resolveAdapter('https://www.trulieve.com/dispensaries/pennsylvania/limerick')
    ?.id === 'shopd',
  'cross-origin limerick landing still resolves shopd'
);

// Popup surface (chrome-extension origin): null adapter = neutral unsupported-site path
const popupLoc = {
  href: 'chrome-extension://csi-test/popup/popup.html',
  hostname: 'csi-test',
  pathname: '/popup/popup.html',
  search: ''
};
Object.assign(sandbox.location, popupLoc);
sandbox.localStorage.getItem = () => null;
CSI.registry.setActiveAdapter(null);
const bareShopdListing = 'https://www.trulieve.com/shopd/category/flower';
const bareShopdPdp =
  'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-whole-flower-132538';
const provenShopdListing = `${bareShopdListing}?store_id=109`;
const provenShopdPdp = `${bareShopdPdp}?store_id=109`;
assert(
  !CSI.registry.resolveAdapter(bareShopdListing),
  'popup: unproven /shopd listing has no adapter'
);
assert(
  !CSI.registry.resolveAdapter(bareShopdPdp),
  'popup: unproven /shopd PDP has no adapter'
);
assert(
  CSI.adapterIdFromUrl(bareShopdListing) == null && CSI.adapterIdFromUrl(bareShopdPdp) == null,
  'popup: unproven shopd URLs yield null adapterId'
);
assert(
  CSI.adapterDisplayName(CSI.adapterIdFromUrl(bareShopdPdp)) === '',
  'popup: null adapter has no retailer display name'
);
assert(
  CSI.registry.getActiveAdapter() == null,
  'popup: active adapter stays null on unproven shopd (unsupported site)'
);
// Proven store 109 restores normal adapter resolution in the same popup context
assert(
  CSI.registry.resolveAdapter(provenShopdListing)?.id === 'shopd',
  'popup: store_id=109 listing resolves shopd'
);
assert(
  CSI.registry.resolveAdapter(provenShopdPdp)?.id === 'shopd',
  'popup: store_id=109 PDP resolves shopd'
);
assert(CSI.adapterIdFromUrl(provenShopdPdp) === 'shopd', 'popup: proven PDP adapterId is shopd');
assert(
  CSI.adapterDisplayName('shopd').includes('Limerick'),
  'popup: proven store shows Limerick display name'
);
// Popup source: no tab-aware adapter path that could throw/blank on null adapter
const popupJsSrc = fs.readFileSync(path.join(ext, 'popup/popup.js'), 'utf8');
const popupHtmlSrc = fs.readFileSync(path.join(ext, 'popup/popup.html'), 'utf8');
assert(
  !/resolveAdapter|getActiveAdapter|refreshActiveAdapter|matchesUrl\s*\(/.test(popupJsSrc),
  'popup.js has no tab adapter resolve (null adapter cannot throw/blank)'
);
assert(
  !/id="[^"]*site[^"]*"|unsupported site|active.?store|current.?site/i.test(popupHtmlSrc),
  'popup has no site-status panel that could blank when adapter is null'
);
assert(
  popupHtmlSrc.includes('id="picks-section"') && popupHtmlSrc.includes('id="profile-section"'),
  'popup keeps neutral settings sections when site is unsupported'
);
{
  const packagedIdx = popupHtmlSrc.indexOf('csi-packaged-paths.js');
  const coreIdx = popupHtmlSrc.indexOf('csi-core.js');
  assert(
    packagedIdx !== -1 && coreIdx !== -1 && packagedIdx < coreIdx,
    'popup loads csi-packaged-paths.js before csi-core.js'
  );
}

Object.assign(sandbox.location, prevLoc);
sandbox.localStorage.getItem = () => null;

// Bare /shopd is a listing route (manifest must inject there too)
assert(CSI.adapters.shopd.routeMode('/shopd') === 'listing', 'bare /shopd is listing');
assert(CSI.adapters.shopd.routeMode('/shopd/') === 'listing', 'bare /shopd/ is listing');
assert(
  CSI.adapters.shopd.matchPatterns.includes('https://www.trulieve.com/shopd') &&
    CSI.adapters.shopd.matchPatterns.includes('https://trulieve.com/shopd'),
  'adapter matchPatterns include bare /shopd'
);

// Terpene total: word boundary — do not treat "Terpsichore" as Terps.
const shopdPotency = CSI.adapters._shopdShared.parseShopdPotencyLine;
assert(
  shopdPotency('28.9% THC | 2.81 Terps.').totalTerpenes === 2.81,
  'shopd terps line parses total'
);
assert(
  shopdPotency('28.9% THC | 2.81 Terps').totalTerpenes === 2.81,
  'shopd terps without trailing period'
);
assert(
  shopdPotency('Lot 2.81 Terpsichore strain notes').totalTerpenes == null,
  'shopd terps does not match Terpsichore'
);
assert(
  shopdPotency('Score 5 TerpeneX blend').totalTerpenes == null,
  'shopd terps does not match TerpeneX'
);

const dutchieCardHtml = `
<div data-testid="product-list-item">
  <div data-testid="card-brand">Strane Reserve</div>
  <a href="/embedded-menu/liberty-norristown/product/frosted-jungle-3-5g-92815">
    <span class="card-potency__PotencyItem">THC: 30.77%</span>
    <span class="card-potency__PotencyItem">TERPS: 1.51%</span>
  </a>
  <b>$26.00</b><span>$40.00</span><div>35% off</div>
</div>`;
const dutchieParsed = CSI.adapters.dutchie.parseProductHtml(
  dutchieCardHtml,
  'https://dutchie.com/embedded-menu/liberty-norristown/product/frosted-jungle-3-5g-92815'
);
assert(dutchieParsed.cannabinoids?.THC === 30.77, `dutchie thc ${dutchieParsed.cannabinoids?.THC}`);
assert(
  dutchieParsed.terpenes?.['Total Terpenes'] === 1.51 ||
    (Array.isArray(dutchieParsed.terpenes) &&
      dutchieParsed.terpenes.some((t) => t.name === 'Total Terpenes' && t.percentage === 1.51)),
  'dutchie listing total terps'
);
assert(dutchieParsed.onSale === true, 'dutchie sale from % off');

// Menu-home carousels (Liberty shop embed, 2026-10): price is on the wrapper,
// not the card-link anchor. Anchors alone fail isLikelyProductCard.
{
  const carouselLink = {
    getAttribute: (n) =>
      n === 'href' ? '/embedded-menu/liberty-norristown/product/mule-fuel-1g' : n === 'data-testid' ? 'card-link' : null,
    href: 'https://dutchie.com/embedded-menu/liberty-norristown/product/mule-fuel-1g',
    matches: () => false,
    closest(sel) {
      return String(sel).includes('carousel-product-card') ? carouselCard : null;
    },
    querySelector: () => null,
    textContent: 'Mule Fuel | 1g Strane Indica THC: 87.39% TERPS: 6.48%'
  };
  const carouselCard = {
    getAttribute: (n) => (n === 'data-testid' ? 'carousel-product-card' : null),
    matches: (sel) => String(sel).includes('carousel-product-card'),
    closest(sel) {
      return String(sel).includes('carousel-product-card') ? this : null;
    },
    querySelector(sel) {
      return String(sel).includes('/product/') ? carouselLink : null;
    },
    textContent: 'Mule Fuel | 1g THC: 87.39% TERPS: 6.48% $31.50 $45.00 30% off'
  };
  const gridCard = {
    getAttribute: (n) => (n === 'data-testid' ? 'product-list-item' : null),
    matches: (sel) => String(sel).includes('product-list-item'),
    closest(sel) {
      return String(sel).includes('product-list-item') ? this : null;
    },
    querySelector: () => null,
    textContent: 'THC: 30% $26.00'
  };
  const prevDoc = sandbox.document;
  sandbox.document = {
    querySelectorAll(sel) {
      const s = String(sel);
      if (s.includes('product-list-item') && s.includes('carousel-product-card')) return [gridCard, carouselCard];
      if (s.includes('carousel-product-card')) return [carouselCard];
      if (s.includes('product-list-item')) return [];
      if (s.includes('/embedded-menu/') && s.includes('/product/')) return [carouselLink];
      return [];
    },
    querySelector: () => null,
    body: null
  };
  const homeCards = CSI.adapters.dutchie.findProductCards();
  assert(homeCards.length === 1 && homeCards[0] === carouselCard, 'dutchie homepage carousel uses wrapper not anchor');
  assert(CSI.adapters.dutchie.isLikelyProductCard(carouselCard), 'carousel wrapper is a product card');
  assert(
    CSI.adapters.dutchie.cardHost(carouselLink) === carouselCard,
    'cardHost climbs to carousel-product-card'
  );
  assert(
    CSI.adapters.dutchie.resolveProductUrlFromDom(carouselCard) ===
      'https://dutchie.com/embedded-menu/liberty-norristown/product/mule-fuel-1g',
    'carousel card resolves embed PDP url'
  );
  sandbox.document = {
    querySelectorAll(sel) {
      const s = String(sel);
      if (s.includes('product-list-item')) return [gridCard];
      if (s.includes('carousel-product-card')) return [];
      return [];
    },
    querySelector: () => null,
    body: null
  };
  const gridCards = CSI.adapters.dutchie.findProductCards();
  assert(gridCards.length === 1 && gridCards[0] === gridCard, 'dutchie grid still uses product-list-item');
  sandbox.document = prevDoc;
}

const dutchiePdpHtml = `
<html><body>
<span data-testid="info-chip"><b>THC:</b> 32.09%</span>
<span data-testid="info-chip"><b>TERPS:</b> 1.69%</span>
<div>THCA: 32.09%</div><div>CBGA: 1.62%</div>
<div>Linalool 0.57%</div><div>Beta Caryophyllene 0.51%</div>
<div>Limonene 0.38%</div><div>Humulene 0.16%</div>
</body></html>`;
const dutchiePdp = CSI.adapters.dutchie.parseProductHtml(
  dutchiePdpHtml,
  'https://dutchie.com/embedded-menu/liberty-norristown/product/swampwater-fumez-3-5g'
);
assert(dutchiePdp.cannabinoids?.THC === 32.09, 'dutchie pdp thc');
assert(dutchiePdp.cannabinoids?.THCA === 32.09, 'dutchie pdp thca');
assert(
  Array.isArray(dutchiePdp.terpenes) &&
    dutchiePdp.terpenes.some((t) => t.name === 'Linalool' && t.percentage === 0.57),
  'dutchie pdp named terpene'
);
assert(
  Array.isArray(dutchiePdp.terpenes) &&
    dutchiePdp.terpenes.some((t) => /caryophyllene/i.test(t.name)),
  'dutchie pdp caryophyllene'
);

const dutchieMockCard = {
  textContent: 'Frosted Jungle THC: 30.77% TERPS: 1.51% $26.00',
  querySelector: (sel) => {
    if (String(sel).includes('card-potency') || String(sel).includes('Potency')) {
      return { textContent: 'THC: 30.77% TERPS: 1.51%' };
    }
    return null;
  },
  querySelectorAll: (sel) => {
    if (String(sel).includes('potency') || String(sel).includes('Potency')) {
      return [{ textContent: 'THC: 30.77%' }, { textContent: 'TERPS: 1.51%' }];
    }
    return [];
  },
  closest: () => dutchieMockCard,
  matches: () => true,
  parentElement: null
};
const dutchieHints = CSI.adapters.dutchie.parseListingHints(dutchieMockCard);
assert(dutchieHints.cannabinoids?.THC === 30.77, 'dutchie listing hint thc');
assert(dutchieHints.terpenes?.['Total Terpenes'] === 1.51, 'dutchie listing hint terps');
assert(
  CSI.adapters.dutchie.shouldSuppressListingCannabinoidBadges(dutchieMockCard) === true,
  'dutchie suppresses duplicate THC badge'
);
assert(CSI.adapters.dutchie.bridgeStrategy === 'dutchie', 'dutchie bridge strategy');

// CBDV must not collapse to CBD (prefix order)
const dutchieCbdvHtml = `
<script type="application/json">
{"cannabinoidsV2":[{"cannabinoid":{"name":"CBDV"},"value":0.42},{"cannabinoid":{"name":"CBD"},"value":1.1}],
"THCContent":{"range":[22.0]},"CBDContent":{"range":[1.1]},"totalTerpenes":{"range":[1.2]}}
</script>
<body><p>No visible potency chips</p></body>`;
const dutchieCbdv = CSI.adapters.dutchie.parseProductHtml(
  dutchieCbdvHtml,
  'https://dutchie.com/embedded-menu/liberty-norristown/product/cbdv-test'
);
assert(dutchieCbdv.cannabinoids?.CBDV === 0.42, `dutchie CBDV mapped ${dutchieCbdv.cannabinoids?.CBDV}`);
assert(dutchieCbdv.cannabinoids?.CBD === 1.1, 'dutchie real CBD preserved alongside CBDV');
assert(dutchieCbdv.cannabinoids?.THC === 22, 'dutchie GraphQL THCContent from script');
assert(
  dutchieCbdv.terpenes?.['Total Terpenes'] === 1.2 ||
    (Array.isArray(dutchieCbdv.terpenes) &&
      dutchieCbdv.terpenes.some((t) => t.name === 'Total Terpenes' && t.percentage === 1.2)),
  'dutchie GraphQL totalTerpenes from script'
);

// Beta-Pinene must not also register as Alpha-Pinene
const dutchiePineneHtml = `<body><div>Beta-Pinene 0.44%</div><div>Alpha-Pinene 0.21%</div></body>`;
const dutchiePinene = CSI.adapters.dutchie.parseProductHtml(
  dutchiePineneHtml,
  'https://dutchie.com/embedded-menu/liberty-norristown/product/pinene-test'
);
assert(
  Array.isArray(dutchiePinene.terpenes) &&
    dutchiePinene.terpenes.some((t) => t.name === 'Beta-Pinene' && t.percentage === 0.44),
  'dutchie beta-pinene'
);
assert(
  Array.isArray(dutchiePinene.terpenes) &&
    dutchiePinene.terpenes.some((t) => t.name === 'Alpha-Pinene' && t.percentage === 0.21),
  'dutchie alpha-pinene own value'
);
assert(
  !dutchiePinene.terpenes.some((t) => t.name === 'Alpha-Pinene' && t.percentage === 0.44),
  'dutchie bare pinene does not steal beta-pinene %'
);

// bridge.js dutchieNamedTerpenes: space-separated Beta Pinene must not also yield Alpha-Pinene;
// bare Pinene (space/newline/start) and Alpha Pinene must still map to Alpha-Pinene.
function bridgeDutchieNamedTerpenes(text) {
  const canon = [
    ['Beta-Pinene', /beta[\s-]?pinene/i],
    ['Alpha-Pinene', /alpha[\s-]?pinene|(?<!beta[\s-]?)(?<![a-z-])pinene/i]
  ];
  const out = [];
  const src = String(text || '');
  canon.forEach(([name, nameRe]) => {
    const re = new RegExp(`(?:${nameRe.source})\\s*[:\\-]?\\s*([0-9]+(?:\\.[0-9]+)?)\\s*%`, 'gi');
    let m;
    while ((m = re.exec(src)) !== null) {
      const pct = parseFloat(m[1]);
      if (Number.isNaN(pct) || pct <= 0 || pct > 100) continue;
      const existing = out.find((t) => t.name === name);
      if (!existing) out.push({ name, percentage: pct });
      else if (pct > existing.percentage) existing.percentage = pct;
    }
  });
  return out;
}
for (const text of ['Beta Pinene: 1%', 'Beta-Pinene 1%']) {
  const named = bridgeDutchieNamedTerpenes(text);
  assert(
    named.length === 1 && named[0].name === 'Beta-Pinene' && named[0].percentage === 1,
    `bridge only Beta-Pinene for ${JSON.stringify(text)}`
  );
}
for (const text of ['Alpha Pinene: 1%', 'alpha-pinene 1%', 'Pinene 1%', ' Terpenes: Pinene 0.5%', '\nPinene 1%']) {
  const named = bridgeDutchieNamedTerpenes(text);
  const expectPct = text.includes('0.5') ? 0.5 : 1;
  assert(
    named.length === 1 && named[0].name === 'Alpha-Pinene' && named[0].percentage === expectPct,
    `bridge Alpha-Pinene for ${JSON.stringify(text)}`
  );
}

// Presence-only marketing badge must not borrow nearby THC/TERPS %
const dutchieBadgeHtml = `<body><div>High Limonene</div><span>THC: 31.86%</span><span>TERPS: 1.89%</span></body>`;
const dutchieBadge = CSI.adapters.dutchie.parseProductHtml(
  dutchieBadgeHtml,
  'https://dutchie.com/embedded-menu/liberty-norristown/product/badge-test'
);
assert(dutchieBadge.cannabinoids?.THC === 31.86, 'badge card keeps THC');
assert(
  !Array.isArray(dutchieBadge.terpenes) ||
    !dutchieBadge.terpenes.some((t) => t.name === 'Limonene'),
  'High Limonene badge produces no named-terpene value'
);
assert(
  dutchieBadge.terpenes?.['Total Terpenes'] === 1.89 ||
    (Array.isArray(dutchieBadge.terpenes) &&
      dutchieBadge.terpenes.some((t) => t.name === 'Total Terpenes' && t.percentage === 1.89)),
  'badge card keeps total terps'
);

// Trulieve shopd fixtures captured from live Limerick API / card DOM shape (2026-10)
const shopdListingHtml = `
<div class="relative flex flex-col">
  <a href="/shopd/product/modern-flower-admiral-apple-flower-90728">
    <h3>Admiral Apple Flower</h3>
    <span>28.9% THC | 2.81 Terps.</span>
    <span>$35.00</span>
  </a>
</div>`;
const shopdListingParsed = CSI.adapters.shopd.parseProductHtml(
  shopdListingHtml,
  'https://www.trulieve.com/shopd/product/modern-flower-admiral-apple-flower-90728'
);
assert(shopdListingParsed.cannabinoids?.THC === 28.9, `shopd listing thc ${shopdListingParsed.cannabinoids?.THC}`);
assert(
  shopdListingParsed.terpenes?.['Total Terpenes'] === 2.81 ||
    (Array.isArray(shopdListingParsed.terpenes) &&
      shopdListingParsed.terpenes.some((t) => t.name === 'Total Terpenes' && t.percentage === 2.81)),
  'shopd listing total terps'
);
assert(
  !Array.isArray(shopdListingParsed.terpenes) ||
    !shopdListingParsed.terpenes.some((t) => t.name === 'Limonene'),
  'shopd listing has no named terpene from totals-only card'
);

const shopdMockCard = {
  textContent: 'Admiral Apple Flower 28.9% THC | 2.81 Terps. $35.00',
  querySelector: (sel) =>
    String(sel).includes('/shopd/product/')
      ? { getAttribute: () => '/shopd/product/modern-flower-admiral-apple-flower-90728', href: '/shopd/product/modern-flower-admiral-apple-flower-90728' }
      : null,
  closest: () => shopdMockCard,
  matches: () => false
};
const shopdHints = CSI.adapters.shopd.parseListingHints(shopdMockCard);
assert(shopdHints.cannabinoids?.THC === 28.9, 'shopd listing hint thc');
assert(shopdHints.terpenes?.['Total Terpenes'] === 2.81, 'shopd listing hint terps');
assert(
  CSI.adapters.shopd.shouldSuppressListingCannabinoidBadges(shopdMockCard) === true,
  'shopd suppresses duplicate THC badge'
);

// Live Limerick PDP JSON from api.trulieve.com/api/v2/products/…/109/MEDICAL/
const shopdPdpJson = JSON.stringify({
  name: 'GSH MNTS Flower',
  sku: '132538',
  product_id: '6aa31b305dfcf0989e7b5381',
  slug: 'AVENUE_GSH-MNTS-Flower',
  thc_content: 26.75,
  thc_content_unit: '%',
  cbd_content: 0,
  cbd_content_unit: '%',
  cannabinoids: [
    { name: 'CBG (Cannabigerol)', unit: 'PERCENTAGE', value: 0.29 },
    { name: 'THCA (Δ9-tetrahydrocannabinolic acid)', unit: 'PERCENTAGE', value: 26.51 }
  ],
  terpenes: [
    { name: 'Alpha Pinene', unit: 'PERCENTAGE', value: 0.01, unitSymbol: '%' },
    { name: 'Beta Caryophyllene', unit: 'PERCENTAGE', value: 0.47, unitSymbol: '%' },
    { name: 'Beta Myrcene', unit: 'PERCENTAGE', value: 0.26, unitSymbol: '%' },
    { name: 'Limonene', unit: 'PERCENTAGE', value: 0.46, unitSymbol: '%' },
    { name: 'Linalool', unit: 'PERCENTAGE', value: 0.16, unitSymbol: '%' },
    { name: 'Humulene', unit: 'PERCENTAGE', value: 0.1, unitSymbol: '%' },
    { name: 'Ocimene', unit: 'PERCENTAGE', value: 0, unitSymbol: '%' }
  ],
  unit_price: 40,
  specials: [],
  subcategory: 'WHOLE-FLOWER',
  store_id: 109
});
const shopdPdp = CSI.adapters.shopd.parseProductHtml(
  shopdPdpJson,
  'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-whole-flower-132538'
);
assert(shopdPdp.cannabinoids?.THC === 26.75, 'shopd pdp thc from API JSON');
assert(shopdPdp.cannabinoids?.THCA === 26.51, 'shopd pdp thca');
assert(shopdPdp.cannabinoids?.CBG === 0.29, 'shopd pdp cbg');
assert(
  Array.isArray(shopdPdp.terpenes) &&
    shopdPdp.terpenes.some((t) => t.name === 'Limonene' && t.percentage === 0.46),
  'shopd pdp named limonene'
);
assert(
  Array.isArray(shopdPdp.terpenes) &&
    shopdPdp.terpenes.some((t) => /caryophyllene/i.test(t.name) && t.percentage === 0.47),
  'shopd pdp caryophyllene'
);
assert(
  !shopdPdp.terpenes.some((t) => t.name === 'Ocimene'),
  'shopd skips zero-percent ocimene'
);
assert(shopdPdp.name === 'GSH MNTS Flower', 'shopd pdp name');
assert(shopdPdp.price === 40, 'shopd pdp price');
assert(shopdPdp.provenance?.source === '132538', 'shopd provenance sku');

// PDP visible DOM shape (Top Terpenes panel)
const shopdPdpDom = `
<main>
  <h1>GSH MNTS Flower</h1>
  <div>26.8% THC | 1.51% Terps.</div>
  <h2>Top Terpenes</h2>
  <div>Beta Caryophyllene 0.470% / 1.510%</div>
  <div>Limonene 0.460% / 1.510%</div>
  <div>$40.00</div>
</main>`;
const shopdPdpDomParsed = CSI.adapters.shopd.parseProductHtml(
  shopdPdpDom,
  'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-flower-132538'
);
assert(shopdPdpDomParsed.cannabinoids?.THC === 26.8, 'shopd pdp dom thc');
assert(
  Array.isArray(shopdPdpDomParsed.terpenes) &&
    shopdPdpDomParsed.terpenes.some((t) => t.name === 'Limonene' && t.percentage === 0.46),
  'shopd pdp dom named limonene'
);

const bridgeSrcDutchie = fs.readFileSync(path.join(ext, 'bridge.js'), 'utf8');
assert(
  bridgeSrcDutchie.includes('(?<!beta[\\s-]?)(?<![a-z-])pinene'),
  'bridge Alpha-Pinene lookbehind excludes beta prefix and hyphen (no beta double-count)'
);
assert(
  !bridgeSrcDutchie.includes('(?<![a-z\\s-])pinene'),
  'bridge does not ban whitespace before bare pinene (keeps "Pinene 1%")'
);
assert(
  !/nameRe\.source\)\[\^0-9%\]\{0,16\}/.test(bridgeSrcDutchie),
  'bridge named-terp matcher no longer uses loose 16-char window'
);
assert(bridgeSrcDutchie.includes('[:\\\\-]?'), 'bridge named-terp matcher requires value next to name');
assert(bridgeSrcDutchie.includes("strategy === 'shopd'") || bridgeSrcDutchie.includes('summarizeShopdFromDom'), 'bridge has shopd strategy');
assert(bridgeSrcDutchie.includes("host === 'trulieve.com'"), 'bridge detects trulieve host');
assert(bridgeSrcDutchie.includes('Terps?\\b'), 'bridge terps regex has word boundary');
assert(bridgeSrcDutchie.includes('function shopdSummaryScope'), 'bridge scopes shopd PDP away from related cards');
assert(
  bridgeSrcDutchie.includes('location.pathname') && bridgeSrcDutchie.includes('shopdSummaryScope'),
  'bridge PDP prefers location.pathname and scoped text'
);

// Behavioral: shopd PDP scope strips related cards; slug/chem come from the primary product
{
  const pdpSlug = '/shopd/product/avenue-gsh-mnts-whole-flower-132538';
  const relatedSlug = '/shopd/product/other-strain-cheap-99999';
  const makeEl = (tag, props = {}, children = []) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      textContent: props.textContent || '',
      href: props.href,
      className: props.className || '',
      parentElement: null,
      children: [],
      getAttribute(name) {
        return name === 'href' ? this.href || null : null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        if (sel.includes(',')) {
          sel.split(',').forEach((part) => {
            this.querySelectorAll(part.trim()).forEach((n) => {
              if (!out.includes(n)) out.push(n);
            });
          });
          return out;
        }
        const walk = (node) => {
          if (!node) return;
          if (sel === 'h1' && node.tagName === 'H1') out.push(node);
          if (
            sel === 'a[href*="/shopd/product/"]' &&
            node.tagName === 'A' &&
            String(node.href || '').includes('/shopd/product/')
          ) {
            out.push(node);
          }
          if (/related/i.test(sel) && /related/i.test(node.className || '')) out.push(node);
          if (/recommend/i.test(sel) && /recommend/i.test(node.className || '')) out.push(node);
          if (sel.includes('[class*="product"]') && /product/i.test(node.className || '')) {
            out.push(node);
          }
          if (sel.includes('[class*="card"]') && /card/i.test(node.className || '')) out.push(node);
          (node.children || []).forEach(walk);
        };
        walk(this);
        return out;
      },
      closest(sel) {
        let n = this;
        while (n) {
          if (sel === 'article' && n.tagName === 'ARTICLE') return n;
          if (sel === 'li' && n.tagName === 'LI') return n;
          if (sel.includes('product') && /product/i.test(n.className || '')) return n;
          if (sel.includes('card') && /card/i.test(n.className || '')) return n;
          n = n.parentElement;
        }
        return null;
      },
      cloneNode() {
        const cloneChild = (node) =>
          makeEl(
            node.tagName,
            { textContent: node._ownText || '', href: node.href, className: node.className },
            (node.children || []).map(cloneChild)
          );
        return cloneChild(this);
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        const recompute = (node) => {
          node.textContent = [node._ownText || '', ...(node.children || []).map((c) => c.textContent || '')]
            .join(' ')
            .trim();
          if (node.parentElement) recompute(node.parentElement);
        };
        recompute(this.parentElement);
        this.parentElement = null;
      }
    };
    el._ownText = props.textContent || '';
    children.forEach((child) => {
      child.parentElement = el;
      el.children.push(child);
    });
    el.textContent = [el._ownText, ...el.children.map((c) => c.textContent || '')].join(' ').trim();
    return el;
  };

  const h1 = makeEl('h1', { textContent: 'GSH MNTS Flower' });
  const chips = makeEl('div', { textContent: '26.8% THC | 1.55 Terps.' });
  const named = makeEl('div', { textContent: 'Limonene 0.46%' });
  const price = makeEl('div', { textContent: '$40.00' });
  const relatedLink = makeEl('a', {
    href: relatedSlug,
    textContent: 'Other Strain 99.9% THC | 9.99 Terps. $9.00'
  });
  const relatedCard = makeEl('article', { className: 'product-card related' }, [relatedLink]);
  const relatedSection = makeEl('div', { className: 'related-products' }, [relatedCard]);
  const main = makeEl('main', {}, [h1, chips, named, price, relatedSection]);

  // Run bridge.js shopd helpers in a sandbox (expose via temporary global for assertions).
  const bridgeCode = fs.readFileSync(path.join(ext, 'bridge.js'), 'utf8');
  const start = bridgeCode.indexOf('function parseShopdPotencyLine');
  const end = bridgeCode.indexOf('function detectStrategy');
  assert(start >= 0 && end > start, 'locate shopd helpers in bridge.js');
  const helperCtx = {
    location: {
      href: `https://www.trulieve.com${pdpSlug}`,
      hostname: 'www.trulieve.com',
      pathname: pdpSlug
    },
    document: { body: main },
    URL,
    console
  };
  // Minimal deps used by summarizeShopdFromDom
  const deps = `
    function parsePrice(text) {
      if (!text) return null;
      const m = String(text).replace(/,/g, '').match(/\\$\\s*([0-9]+(?:\\.[0-9]+)?)/);
      return m ? parseFloat(m[1]) : null;
    }
    function dutchieNamedTerpenes(text) {
      const out = [];
      const m = String(text || '').match(/limonene\\s*[:\\-]?\\s*([0-9]+(?:\\.[0-9]+)?)\\s*%/i);
      if (m) out.push({ name: 'Limonene', percentage: parseFloat(m[1]) });
      return out;
    }
  `;
  const fn = vm.runInNewContext(
    `${deps}\n${bridgeCode.slice(start, end)}\n({ parseShopdPotencyLine, shopdSummaryScope, summarizeShopdFromDom })`,
    helperCtx
  );
  const scoped = fn.shopdSummaryScope(main);
  assert(scoped, 'shopdSummaryScope returns a host');
  assert(!/99\.9%\s*THC/i.test(scoped.textContent || ''), 'shopdSummaryScope strips related-card THC');
  assert(!/\$9\.00/.test(scoped.textContent || ''), 'shopdSummaryScope strips related-card price');
  assert(/26\.8%\s*THC/i.test(scoped.textContent || ''), 'shopdSummaryScope keeps primary THC');
  const summary = fn.summarizeShopdFromDom(main);
  assert(summary, 'summarizeShopdFromDom returns summary');
  assert(summary.slug === pdpSlug, `PDP slug from location, got ${summary.slug}`);
  assert(summary.id === pdpSlug, 'PDP id from location pathname');
  assert(summary.cannabinoids?.THC === 26.8, `PDP thc ignores related, got ${summary.cannabinoids?.THC}`);
  assert(
    summary.terpenes?.['Total Terpenes'] === 1.55 ||
      (Array.isArray(summary.terpenes) &&
        summary.terpenes.some((t) => t.name === 'Total Terpenes' && t.percentage === 1.55)),
    'PDP total terps from primary product'
  );
  assert(summary.price === 40, `PDP price ignores related $9, got ${summary.price}`);
  assert(
    fn.parseShopdPotencyLine('Lot 2.81 Terpsichore').totalTerpenes == null,
    'bridge parseShopdPotencyLine rejects Terpsichore'
  );
}

// Parse sample labTests-ish HTML
const sampleHtml = `
<script>self.__next_f.push([1,"labTests\\":{\\"thc\\":{\\"value\\":[20.1,22.4],\\"unitAbbr\\":\\"%\\"},\\"cbd\\":null,\\"displayThc\\":{\\"value\\":[20.1,22.4],\\"unitAbbr\\":\\"%\\",\\"label\\":\\"THC\\"},\\"terpenes\\":{\\"value\\":[1.2,1.8],\\"unitAbbr\\":\\"%\\"},\\"tac\\":null},\\"saleType\\":\\"Both\\",\\"price\\":45,\\"promoPrice\\":32.5"])</script>
<h1>Test Flower</h1>
<p>THC : 20.1 - 22.4% TERP: 1.2 - 1.8%</p>
<p>Limonene 0.4% Myrcene 0.3%</p>
`;
const parsed = CSI.adapters.zenleaf.parseProductHtml(
  sampleHtml,
  'https://zenleafdispensaries.com/locations/malvern/recreational-menu/menu/flower-709/x-1'
);
assert(parsed.cannabinoids?.THC > 20 && parsed.cannabinoids.THC < 23, `thc ${parsed.cannabinoids?.THC}`);
assert(parsed.price === 32.5 || parsed.price === 45, `price ${parsed.price}`);
assert(parsed.onSale === true, 'sale from promoPrice');
assert(!parsed.provenance, 'zenleaf potency sample has no provenance');

// Zen Leaf mg-denominated potency (troches / edibles) — never invent %
const mgLabHtml = `
<script>self.__next_f.push([1,"labTests\\":{\\"thc\\":{\\"value\\":[100],\\"unitAbbr\\":\\"MG\\",\\"text\\":null},\\"cbd\\":{\\"value\\":[200],\\"unitAbbr\\":\\"MG\\",\\"text\\":null},\\"displayThc\\":null,\\"terpenes\\":{\\"value\\":[0.009],\\"unitAbbr\\":\\"%\\"},\\"tac\\":null},\\"saleType\\":\\"Both\\",\\"price\\":26,\\"unitSize\\":{\\"value\\":10,\\"unitAbbr\\":\\"MG\\"}"])</script>
<h1>Concord Grape RSO Troches</h1>
<p>THC: 100.00MG</p>
`;
const mgParsed = CSI.adapters.zenleaf.parseProductHtml(
  mgLabHtml,
  'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/troches-3291/verano-concord-grape-rso-troches-rso-sweet-troches-100mg-10pk-79866'
);
assert(mgParsed.cannabinoids?.THC === '100mg', `mg thc carried as string, got ${mgParsed.cannabinoids?.THC}`);
assert(mgParsed.cannabinoids?.CBD === '200mg', `mg cbd carried as string, got ${mgParsed.cannabinoids?.CBD}`);
assert(CSI.parsePercent(mgParsed.cannabinoids.THC) == null, 'parsePercent rejects mg THC');
assert(CSI.readListedThcPercent(mgParsed.cannabinoids) == null, 'listed THC% omitted for mg products');
assert(CSI.readThcMg(mgParsed.cannabinoids) === 100, 'readThcMg reads total-mg THC');
assert(
  Math.abs(CSI.dollarsPerMgThc(26, mgParsed.cannabinoids, 0.01) - 0.26) < 1e-9,
  '$/mg from total-mg THC is price/mg'
);
const mgTerravida = CSI.adapters.terravida.parseProductHtml(
  mgLabHtml,
  'https://zenleafdispensaries.com/locations/malvern/medical-menu/menu/troches-3291/x-1'
);
assert(mgTerravida.cannabinoids?.THC === '100mg', 'TerraVida alias shares mg labValue');

// Sunnyside HTML scrape — primary node only; host-labeled unit kept
const syHtml = `<html><body><div data-cy="ProductSingle"><h2 class="product-name">Widget</h2><div data-cy="PotencyDetailsCard"><h6 class="text-info-label">THC</h6><h3>25.5%</h3></div><h3>Terpenes</h3><div>Limonene 0.55% Beta-Myrcene 0.22%</div></div></body></html>`;
const syParsed = CSI.adapters.sunnyside.parseProductHtml(
  syHtml,
  'https://www.sunnyside.shop/product/1'
);
assert(String(syParsed.cannabinoids.THC) === '25.5%', 'sy thc labeled %');
assert(
  Array.isArray(syParsed.terpenes) && syParsed.terpenes.some((t) => t.name === 'Limonene'),
  'sy limonene'
);
assert(!syParsed.provenance, 'sunnyside chem html has no provenance');

// ---------------------------------------------------------------------------
// #115 — Sunnyside primary-node potency (fixtures + edge smokes)
// ---------------------------------------------------------------------------
{
  const fixturesDir = path.join(root, 'scripts/fixtures/sunnyside');
  const loadFixture = (name) => {
    const html = fs.readFileSync(path.join(fixturesDir, `${name}.html`), 'utf8');
    const meta = JSON.parse(fs.readFileSync(path.join(fixturesDir, `${name}.meta.json`), 'utf8'));
    return { html, meta, doc: miniParseHtml(html) };
  };
  const listingCards = (doc) => doc.querySelectorAll('[data-cy="ProductListItem"]');

  const listingExpectations = {
    'listing-troche': ['100mg', '100mg', '1000mg'],
    'listing-flower': ['30.03%', '29.35%', '30.83%'],
    'listing-vape': ['74.64%', '78.96%', '73.68%'],
    'listing-edible': ['100mg', '100mg', '50mg']
  };

  for (const [name, expected] of Object.entries(listingExpectations)) {
    const { doc, meta } = loadFixture(name);
    const cards = listingCards(doc);
    assert(cards.length >= expected.length, `${name}: expected >= ${expected.length} cards`);
    expected.forEach((thc, idx) => {
      const hints = CSI.adapters.sunnyside.parseListingHints(cards[idx]);
      assert(
        hints.cannabinoids?.THC === thc,
        `${name} card ${idx + 1}: expected THC ${thc}, got ${hints.cannabinoids?.THC}`
      );
    });
    assert(
      CSI.adapters.sunnyside.parseListingHints(cards[0]).cannabinoids?.THC === meta.expectedThc,
      `${name}: first card matches meta ${meta.expectedThc}`
    );
    // Shared parent must not leak card-1 Total THC onto card-2 / card-3.
    if (cards.length >= 3 && name === 'listing-flower') {
      assert(
        CSI.adapters.sunnyside.parseListingHints(cards[1]).cannabinoids?.THC === '29.35%',
        'listing-flower card 2 keeps own Total THC (not 30.03%)'
      );
      assert(
        CSI.adapters.sunnyside.parseListingHints(cards[2]).cannabinoids?.THC === '30.83%',
        'listing-flower card 3 keeps own Total THC'
      );
    }
    assert(
      CSI.adapters.sunnyside.shouldSuppressListingCannabinoidBadges(cards[0]) === true,
      `${name}: suppress duplicate host potency badge`
    );
  }

  // Host range potency also suppresses duplicate badges
  {
    const rangeCard = {
      matches: (sel) => sel.includes('ProductListItem'),
      closest: () => null,
      getAttribute: (n) => (n === 'data-cy' ? 'ProductListItem' : null),
      querySelector: () => null,
      textContent: 'Range Flower 3.5g THC: 20-25% $40.00',
      innerHTML: 'Range Flower 3.5g THC: 20-25% $40.00'
    };
    assert(
      CSI.adapters.sunnyside.shouldSuppressListingCannabinoidBadges(rangeCard) === true,
      'range-form THC suppresses duplicate listing badge'
    );
  }

  // Troche card 2 also lists CBD: 100mg
  {
    const { doc } = loadFixture('listing-troche');
    const hints = CSI.adapters.sunnyside.parseListingHints(listingCards(doc)[1]);
    assert(hints.cannabinoids?.CBD === '100mg', 'listing-troche card 2 CBD 100mg');
  }

  // Total THC beats THC 0.58% on listing card and PDP
  {
    const { doc, meta } = loadFixture('listing-total-vs-thc');
    const hints = CSI.adapters.sunnyside.parseListingHints(listingCards(doc)[0]);
    assert(
      hints.cannabinoids?.THC === meta.expectedThc,
      `listing-total-vs-thc: expected ${meta.expectedThc}, got ${hints.cannabinoids?.THC}`
    );
    assert(hints.cannabinoids?.THC !== '0.58%', 'listing-total-vs-thc: not chip delta-9');
  }

  for (const name of ['pdp-troche', 'pdp-flower', 'pdp-vape', 'pdp-edible', 'pdp-empty-h1']) {
    const { html, meta } = loadFixture(name);
    const parsed = CSI.adapters.sunnyside.parseProductHtml(html, meta.url);
    assert(
      parsed.cannabinoids?.THC === meta.expectedThc,
      `${name}: expected ${meta.expectedThc}, got ${parsed.cannabinoids?.THC}`
    );
  }

  {
    const { html, meta } = loadFixture('pdp-empty-h1');
    const parsed = CSI.adapters.sunnyside.parseProductHtml(html, meta.url);
    assert(
      parsed.name === 'Acai Embrace Soft Troches',
      `pdp-empty-h1: skips empty h1 for product-name, got ${parsed.name}`
    );
  }

  {
    const { html, meta } = loadFixture('pdp-flower');
    const parsed = CSI.adapters.sunnyside.parseProductHtml(html, meta.url);
    assert(parsed.cannabinoids?.THC !== '0.58%', 'pdp-flower: Total THC beats chip THC 0.58%');
    assert(parsed.cannabinoids?.THC !== '29.45%', 'pdp-flower: Total THC beats THCA chip');
  }

  // Serving line: THC 100mg (5mg each) → 100mg only
  {
    const { html, meta } = loadFixture('pdp-troche');
    const parsed = CSI.adapters.sunnyside.parseProductHtml(html, meta.url);
    assert(parsed.cannabinoids?.THC === '100mg', 'serving line keeps package 100mg');
    assert(parsed.cannabinoids?.THC !== '5mg', 'serving line must not show 5mg each');
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC 100mg (5mg each)', 'THC') === '100mg',
      'parseListedCannabinoid serving qualifier'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('Per serving THC: 5mg', 'THC') == null,
      'serving-only label omitted'
    );
  }

  // Related products — primary 100mg; never borrow related CBD/CBN
  {
    const { html, meta } = loadFixture('pdp-related');
    const parsed = CSI.adapters.sunnyside.parseProductHtml(html, meta.url);
    assert(parsed.cannabinoids?.THC === meta.expectedThc, `pdp-related THC ${parsed.cannabinoids?.THC}`);
    assert(parsed.cannabinoids?.CBD == null, 'pdp-related must not borrow related CBD');
    assert(parsed.cannabinoids?.CBN == null, 'pdp-related must not borrow related CBN');
    assert(parsed.cannabinoids?.THC !== '1000mg', 'pdp-related must not borrow related 1000mg');
    assert(parsed.cannabinoids?.THC !== '500mg', 'pdp-related must not borrow related 500mg');
    assert(
      parsed.name === 'Acai Embrace Soft Troches',
      `pdp-related name stays primary, got ${parsed.name}`
    );
  }

  // No primary node: product h1 beats a generic document title
  {
    const parsed = CSI.adapters.sunnyside.parseProductHtml(
      `<html><head><title>Sunnyside | Medical &amp; Recreational Cannabis Dispensaries</title></head><body><h1>Standalone Flower</h1><p>THC: 20%</p></body></html>`,
      'https://www.sunnyside.shop/product/standalone'
    );
    assert(
      parsed.name === 'Standalone Flower',
      `h1 beats generic doc.title, got ${parsed.name}`
    );
  }

  // No primary node / no title page — show nothing (no body fallback)
  {
    const unsure = CSI.adapters.sunnyside.parseProductHtml(
      `<html><body><p>Mystery item THC: 100mg $25.00</p></body></html>`,
      'https://www.sunnyside.shop/product/mystery'
    );
    assert(
      unsure.cannabinoids?.THC == null,
      `no-primary-node keeps no HTML THC, got ${unsure.cannabinoids?.THC}`
    );
  }

  // Only THC + THCA with no Total THC: show each as labeled, never sum
  {
    const html = `<html><body><div data-cy="ProductSingle"><h2 class="product-name">Chip Flower</h2><div data-cy="PotencyDetailsCard"><div data-cy="TotalPotencyCard"><span class="potency-chip">THC: 0.58%</span><span class="potency-chip">THCA: 29.45%</span></div></div></div></body></html>`;
    const parsed = CSI.adapters.sunnyside.parseProductHtml(
      html,
      'https://www.sunnyside.shop/product/chip-only'
    );
    assert(parsed.cannabinoids?.THC === '0.58%', `thc+thca THC got ${parsed.cannabinoids?.THC}`);
    assert(parsed.cannabinoids?.THCA === '29.45%', `thc+thca THCA got ${parsed.cannabinoids?.THCA}`);
    const sum = 0.58 + 29.45;
    assert(
      parsed.cannabinoids?.THC !== `${sum}%` && parsed.cannabinoids?.THC !== '30.03%',
      'thc+thca must not invent Total THC sum'
    );
  }

  // Ranges kept as labeled (no midpoint) — % and mg
  {
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 20.1–20.3%', 'THC') === '20.1–20.3%',
      'range kept as labeled en-dash'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 20.1-20.3%', 'THC') === '20.1-20.3%',
      'range kept as labeled hyphen'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 100–200mg', 'THC') === '100–200mg',
      'mg range 100–200mg preserved'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 100mg–200mg', 'THC') === '100–200mg',
      'mg range 100mg–200mg preserved'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 5mg (per serving)', 'THC') == null,
      'parenthesized (per serving) rejected'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('Per serving: THC: 5mg', 'THC') == null,
      'Per serving: punctuation keeps serving context'
    );
    // CodeRabbit r4826511018: denominators and serving-qualified mg ranges are unsure → omit.
    for (const bad of [
      'THC: 10mg/mL',
      'THC: 10 mg/ml',
      'THC: 10mg/g',
      'THC: 5mg–10mg per serving',
      'THC: 5mg-10mg per serving',
      'Total THC: 5mg–10mg per serving',
    ]) {
      assert(
        CSI.adapters.sunnyside.parseListedCannabinoid(bad, 'THC') == null,
        `denominator / serving-range rejected: ${bad}`
      );
    }
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 100mg', 'THC') === '100mg',
      'plain mg total preserved'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 100mg (5mg each)', 'THC') === '100mg',
      'mg total with (5mg each) preserved'
    );
    // Intentional: a label mixing a concentration with a package total is ambiguous host
    // text, so the label is blank (null), never a guess at either value.
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 1mg/g and THC: 50mg', 'THC') == null,
      'mixed concentration + total on one label is blank, not a guess'
    );
    // Blank is per label: a clean CBD on the same text still reads.
    {
      const mixedText = 'Example Tincture THC: 10mg/mL CBD: 20mg $30.00';
      assert(
        CSI.adapters.sunnyside.parseListedCannabinoid(mixedText, 'THC') == null,
        'THC concentration label blank on shared text'
      );
      assert(
        CSI.adapters.sunnyside.parseListedCannabinoid(mixedText, 'CBD') === '20mg',
        'clean CBD label kept on text with a THC concentration'
      );
    }
    // Wider denominators / serving units are unsure too (THC and Total THC).
    for (const bad of [
      'THC: 10mg/gram',
      'THC: 10mg/lb',
      'THC: 10mg/ 1 mL',
      'THC: 10 mg / 1mL',
      'THC: 100mg/serving',
      'Total THC: 10mg/gram',
      'THC: 10mg per mL',
      'THC: 10mg per gram',
      'THC: 10mg per 1 mL',
      'THC: 5–10mg/gram',
      'Total THC: 100mg/serving',
      'Total THC: 10 mg / 1mL',
    ]) {
      assert(
        CSI.adapters.sunnyside.parseListedCannabinoid(bad, 'THC') == null,
        `wider denominator / serving unit rejected: ${bad}`
      );
    }
    // Still read: a package total followed by a count (existing asserts cover 5mg each and ranges).
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 100mg 20ct', 'THC') === '100mg',
      'mg total followed by count still read'
    );
    // Listing card: THC concentration blank, clean CBD badge kept.
    {
      const cardDoc = miniParseHtml(
        '<div data-cy="ProductListItem"><h2>Example Tincture</h2>' +
          '<p>THC: 10mg/mL</p><p>CBD: 20mg</p><span>$30.00</span></div>'
      );
      const hints = CSI.adapters.sunnyside.parseListingHints(listingCards(cardDoc)[0]);
      assert(hints.cannabinoids?.THC == null, 'listing card: THC concentration blank');
      assert(hints.cannabinoids?.CBD === '20mg', 'listing card: clean CBD kept');
    }
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('Total THC: 20%–25%', 'THC') === '20–25%',
      'Total THC range with % on both ends'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 20%–25%', 'THC') === '20–25%',
      'THC range with % on both ends'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 20%–25mg', 'THC') == null,
      'mixed-unit 20%–25mg omitted'
    );
    assert(
      CSI.adapters.sunnyside.parseListedCannabinoid('THC: 20mg–25%', 'THC') == null,
      'mixed-unit 20mg–25% omitted'
    );
    const listedRange = CSI.readListedThcDisplay({ THC: '20.1–20.3%' });
    assert(
      listedRange?.rangeText === '20.1–20.3%',
      `readListedThcDisplay keeps range, got ${listedRange?.rangeText}`
    );
  }

  // Gram/oz guard on finalize exit
  {
    const guarded = CSI.adapters.sunnyside.finalizeSunnysideCannabinoids(
      { THC: '700mg', THCA: '29.45%', CBD: '20mg', CBDa: '1%' },
      'Example Flower 3.5g'
    );
    assert(guarded.THC == null, 'gram guard drops THC mg');
    assert(guarded.CBD == null, 'gram guard drops CBD mg');
    assert(guarded.THCA === '29.45%', 'gram guard keeps THCA %');
    assert(guarded.CBDa === '1%', 'gram guard keeps CBDa %');
  }

  // Bridge summarizeSunnyside supplies no cannabinoids / no potency
  {
    const bridgeCode = fs.readFileSync(path.join(ext, 'bridge.js'), 'utf8');
    const start = bridgeCode.indexOf('function summarizeSunnyside');
    const end = bridgeCode.indexOf('function summarizeZenleaf');
    assert(start >= 0 && end > start, 'locate summarizeSunnyside');
    const deps = `
      function parsePrice(text) {
        if (text == null || text === '') return null;
        if (typeof text === 'number' && !Number.isNaN(text) && text > 0) return text;
        const raw = String(text).replace(/,/g, '').trim();
        const withDollar = raw.match(/\\$\\s*([0-9]+(?:\\.[0-9]+)?)/);
        if (withDollar) return parseFloat(withDollar[1]);
        return null;
      }
      function provenanceRaw() { return undefined; }
    `;
    const fns = vm.runInNewContext(
      `${deps}\n${bridgeCode.slice(start, end)}\n({ summarizeSunnyside })`,
      { console }
    );
    const summary = fns.summarizeSunnyside(
      {
        id: 1,
        name: 'Bits Acai Embrace Soft Troches',
        usable_thc: 100,
        potency: { thc: 0.17 },
        price: 25,
        terpenes: { Limonene: 0.1 }
      },
      { textContent: 'Bits THC: 100mg $25.00', querySelector: () => null }
    );
    assert(summary.cannabinoids == null, 'summarizeSunnyside omits cannabinoids');
    assert(summary.potency == null, 'summarizeSunnyside omits raw potency');
    assert(summary.price === 25, 'summarizeSunnyside still returns price');
    assert(summary.terpenes?.Limonene === 0.1, 'summarizeSunnyside keeps terpenes');
    const fromPot = fns.summarizeSunnyside(
      {
        id: 2,
        name: 'Flower',
        potency: { thc: 22, terpenes: { Myrcene: 0.4 }, terps: 1.2 }
      },
      { textContent: 'Flower $40', querySelector: () => null }
    );
    assert(fromPot.cannabinoids == null, 'potency.thc not forwarded as cannabinoids');
    assert(fromPot.potency == null, 'raw potency object still omitted');
    assert(fromPot.terpenes?.Myrcene === 0.4, 'terpenes lifted from potency.terpenes only');
  }
}

// Zen Leaf golden-output fixture (works on shallow CI checkout; no git show)
{
  const golden = JSON.parse(
    fs.readFileSync(path.join(root, 'scripts/fixtures/zenleaf/golden-output.json'), 'utf8')
  );
  const zlFlower = CSI.adapters.zenleaf.parseProductHtml(golden.inputs.flowerHtml, golden.inputs.flowerUrl);
  const zlMg = CSI.adapters.zenleaf.parseProductHtml(golden.inputs.mgHtml, golden.inputs.mgUrl);
  assert(
    JSON.stringify(zlFlower.cannabinoids) === JSON.stringify(golden.flower.cannabinoids),
    `zenleaf flower cannabinoids match golden: got ${JSON.stringify(zlFlower.cannabinoids)}`
  );
  assert(zlFlower.price === golden.flower.price, 'zenleaf flower price matches golden');
  assert(zlFlower.onSale === golden.flower.onSale, 'zenleaf flower onSale matches golden');
  assert(
    JSON.stringify(zlMg.cannabinoids) === JSON.stringify(golden.mg.cannabinoids),
    `zenleaf mg cannabinoids match golden: got ${JSON.stringify(zlMg.cannabinoids)}`
  );
  assert(CSI.readThcMg(zlMg.cannabinoids) === 100, 'zenleaf golden readThcMg');
}

// iHeartJane / RISE flight-payload sample (verified shape from live KoP PDP HTML)
const janeHtml = `
<script>self.__next_f.push([1,"7:[\\"$\",\\"div\\",null,{\\"percentThc\\":28.48,\\"inventoryPotencies\\":[{\\"price_id\\":\\"quarter_ounce\\",\\"cbd_potency\\":0,\\"tac_potency\\":0,\\"thc_potency\\":28.48,\\"thca_potency\\":0}],\\"productSizes\\":[{\\"label\\":\\"7g\\",\\"name\\":\\"quarter_ounce\\",\\"value\\":2778500}],\\"productDescription\\":\\"Caryophyllene: 0.418% | Humulene: 0.123% | Limonene\\\\u00a0: 0.48% | Ocimene\\\\u00a0: 0.0% | Linalool\\\\u00a0: 0.311% | Myrcene\\\\u00a0: 0.313% | Terpinolene\\\\u00a0: 0.006% | Bisabolol\\\\u00a0: 0.061% | Pinene\\\\u00a0: 0.038% | b-Pinene\\\\u00a0: 0.07% | \\\\\\\\r\\\\\\\\n--\\\\\\\\r\\\\\\\\nAll Modern Flower Cannabis products start with flower.\\",\\"price\\":28,\\"originalPrice\\":40,\\"offerText\\":\\"30% off - Storewide!\\",\\"name\\":\\"Skunk Hero\\",\\"offerTextForSegmentEvent\\":\\"30% off - Storewide!\\",\\"productId\\":2778500,\\"storeId\\":1552}]"])</script>
<span data-testid="product-card-potency-2778500">Total THC 28.48%</span>
`;
const janeParsed = CSI.adapters.iheartjane.parseProductHtml(
  janeHtml,
  'https://risecannabis.com/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/product/2778500/modern-flower-skunk-hero/'
);
assert(janeParsed.cannabinoids?.THC === 28.48, `jane thc ${janeParsed.cannabinoids?.THC}`);
assert(janeParsed.price === 28, `jane price ${janeParsed.price}`);
assert(janeParsed.onSale === true, 'jane sale from offer/original');
assert(janeParsed.weightText === '7g', `jane weight ${janeParsed.weightText}`);
assert(janeParsed.name === 'Skunk Hero', `jane name ${janeParsed.name}`);
assert(
  Array.isArray(janeParsed.terpenes) &&
    janeParsed.terpenes.some((t) => t.name === 'Beta-Caryophyllene' && t.percentage === 0.418),
  'jane caryophyllene percent'
);
assert(
  janeParsed.terpenes.some((t) => t.name === 'Beta-Myrcene' && t.percentage === 0.313),
  'jane myrcene percent'
);
assert(
  janeParsed.terpenes.some((t) => t.name === 'Beta-Pinene' && t.percentage === 0.07),
  'jane b-pinene percent'
);
assert(
  !janeParsed.terpenes.some((t) => t.name === 'Ocimene'),
  'jane skips zero-percent ocimene'
);
assert(janeParsed.provenance?.source === '2778500', 'jane menu source is product id');
assert(jane.bridgeStrategy === 'none', 'jane bridge is none');
assert(jane.pdpChemSurface === 'floating-panel', 'jane PDP chem is floating panel');
assert(
  jane.shouldSuppressListingCannabinoidBadges({
    textContent: 'Black Maple Total THC 46.24% $45.50/ea',
    querySelector: (sel) =>
      String(sel).includes('product-card-potency')
        ? { textContent: 'Total THC 46.24%' }
        : null,
    closest: () => null
  }) === true,
  'jane suppresses duplicate THC listing badge'
);

// Beyond Hello PDP SSR fixture (og:description terps + live-style THC text)
const bhHtml = `
<meta name="og:title" content="Jawa Lemon Crunch | Double Bear | Distillate Cartridge">
<meta name="og:description" content="Caryophyllene: 0.286% | Humulene: 0.072% | Limonene&nbsp;: 0.42% | Linalool&nbsp;: 0.296% | Myrcene&nbsp;: 0.845% | Terpinolene&nbsp;: 0.006% | Bisabolol&nbsp;: 0.077% | Pinene&nbsp;: 1.17% | b-Pinene&nbsp;: 0.561% | 
--
Jawa Lemon Crunch is a hybrid cross.">
<meta name="og:url" content="https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch">
<div>THC 93.23%</div>
`;
const bhParsed = CSI.adapters.iheartjane.parseProductHtml(
  bhHtml,
  'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch'
);
assert(bhParsed.cannabinoids?.THC === 93.23, `bh thc ${bhParsed.cannabinoids?.THC}`);
assert(bhParsed.name === 'Jawa Lemon Crunch', `bh name ${bhParsed.name}`);
assert(
  Array.isArray(bhParsed.terpenes) &&
    bhParsed.terpenes.some((t) => t.name === 'Beta-Caryophyllene' && t.percentage === 0.286),
  'bh caryophyllene from og:description'
);
assert(
  bhParsed.terpenes.some((t) => t.name === 'Beta-Myrcene' && t.percentage === 0.845),
  'bh myrcene from og:description'
);
assert(
  bhParsed.terpenes.some((t) => t.name === 'Beta-Pinene' && t.percentage === 0.561),
  'bh b-pinene from og:description'
);
assert(bhParsed.provenance?.source === '1580931', 'bh menu source is product id');
assert(
  bh.shouldSuppressListingCannabinoidBadges({
    textContent: 'Jawa Lemon Crunch THC 93.23% $45',
    querySelector: () => null,
    closest: () => null
  }) === true,
  'bh suppresses duplicate THC listing badge'
);
assert(
  bh.parseListingHints({
    textContent: 'Grapefruit #3 THC 9.26% CBD 12.57% $35.00',
    querySelector: () => null,
    closest: () => null
  }).cannabinoids?.THC === 9.26,
  'bh listing hints parse THC without Total'
);
assert(
  bh.parseListingHints({
    textContent: 'Grapefruit #3 THC 9.26% CBD 12.57% $35.00',
    querySelector: () => null,
    closest: () => null
  }).cannabinoids?.CBD === 12.57,
  'bh listing hints parse CBD'
);

// v1.3.28: open shadow root listing cards (Jane Boost #shadow-host)
{
  const productHref =
    '/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa';
  const shadowLink = {
    getAttribute: (n) => (n === 'href' ? productHref : null),
    href: `https://beyond-hello.com${productHref}`,
    closest(sel) {
      if (sel === 'article' || sel === 'li' || String(sel).includes('product')) return this;
      return null;
    },
    parentElement: null,
    matches: (sel) => String(sel).includes('/menu/products/'),
    querySelector: () => null,
    textContent: 'Jawa Lemon Crunch THC 93.23% $45'
  };
  shadowLink.parentElement = shadowLink;
  const shadowRoot = {
    querySelectorAll(sel) {
      const s = String(sel);
      if (s.includes('/menu/products/') || s.includes('a[href')) return [shadowLink];
      if (s === '*') return [shadowLink];
      return [];
    },
    querySelector: () => null
  };
  const shadowHost = {
    id: 'shadow-host',
    shadowRoot,
    querySelectorAll: () => [],
    querySelector: () => null
  };
  const prevDoc = sandbox.document;
  const prevLoc = { ...sandbox.location };
  sandbox.document = {
    querySelectorAll(sel) {
      if (String(sel) === '*') return [shadowHost];
      return [];
    },
    querySelector: () => null,
    body: null
  };
  sandbox.location.href =
    'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu';
  sandbox.location.hostname = 'beyond-hello.com';
  sandbox.location.pathname = '/pennsylvania-dispensaries/west-chester/medical-menu/menu';
  const shadowCards = CSI.adapters.iheartjane.findProductCards();
  assert(shadowCards.length >= 1, `shadow listing cards found (${shadowCards.length})`);
  assert(
    shadowCards.includes(shadowLink),
    'shadow listing card is the in-shadow product link root'
  );
  assert(typeof CSI.querySelectorAllDeep === 'function', 'CSI.querySelectorAllDeep shared helper');
  assert(
    CSI.adapters._iheartjaneShared.querySelectorAllDeep === CSI.querySelectorAllDeep,
    'iheartjane reuses CSI.querySelectorAllDeep (no duplicate)'
  );
  sandbox.document = prevDoc;
  Object.assign(sandbox.location, prevLoc);
}

// v1.3.28 / #89: Sweed flex-row card — listingMount inside content column + height:auto
{
  const attrs = (el) => {
    el.attrs = el.attrs || {};
    el.setAttribute = function (k, v) {
      this.attrs[k] = v;
    };
    el.getAttribute = function (k) {
      return this.attrs[k] || null;
    };
    el.removeAttribute = function (k) {
      delete this.attrs[k];
    };
  };
  const contentCol = {
    className: 'flex flex-col grow',
    style: {},
    parentElement: null,
    _mount: null,
    querySelector(sel) {
      if (String(sel).includes('csi-listing-mount')) return this._mount || null;
      return null;
    },
    appendChild(el) {
      this._mount = el;
      el.parentElement = this;
    },
    contains(n) {
      return n === this || n === titleLink || n === this._mount;
    }
  };
  attrs(contentCol);
  const titleLink = {
    getAttribute: () =>
      '/locations/norristown/medical-menu/menu/flower-709/blue-dream-1',
    parentElement: contentCol,
    matches: () => false
  };
  const flexCard = {
    classList: {
      contains(c) {
        return c === 'flex' || c === 'relative';
      }
    },
    className: 'relative flex h-full w-full',
    style: {},
    closest(sel) {
      return String(sel).includes('product-card') ? this : null;
    },
    querySelector(sel) {
      const s = String(sel);
      if (s.includes('product-card-title-link') || s.includes('/menu/')) return titleLink;
      return null;
    },
    contains(n) {
      return n === contentCol || n === titleLink || n === contentCol._mount;
    },
    appendChild() {}
  };
  attrs(flexCard);
  contentCol.parentElement = flexCard;
  const prevCreateCol = sandbox.document.createElement;
  sandbox.document.createElement = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      style: { cssText: '' },
      parentElement: null,
      setAttribute() {},
      appendChild() {}
    };
    return el;
  };
  const mountCol = CSI.adapters.zenleaf.listingMount(flexCard);
  sandbox.document.createElement = prevCreateCol;
  assert(
    mountCol && mountCol.className === 'csi-listing-mount',
    'zenleaf listingMount returns csi-listing-mount in content column'
  );
  assert(mountCol.parentElement === contentCol, 'mount is a child of the grow content column');
  assert(/flex:\s*0 0 auto/.test(mountCol.style.cssText), 'in-column mount is flex 0 0 auto');
  assert(flexCard.style.height === 'auto', 'h-full card root gets height:auto so chrome fits');
  assert(flexCard.getAttribute('data-csi-height-auto') === '1', 'height:auto marked for teardown');
  assert(
    CSI.adapters.terravida.listingMount === CSI.adapters.zenleaf.listingMount ||
      CSI.adapters.terravida.listingMount === CSI.adapters._sweedShared.listingMount,
    'terravida shares listingMount'
  );

  const prevCreate = sandbox.document.createElement;
  sandbox.document.createElement = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      style: { cssText: '' },
      setAttribute() {},
      appendChild() {}
    };
    return el;
  };
  const flexCardNoTitle = {
    classList: {
      contains(c) {
        return c === 'flex';
      }
    },
    className: 'flex',
    style: {},
    closest() {
      return this;
    },
    querySelector(sel) {
      if (String(sel).includes('csi-listing-mount')) return this._mount || null;
      return null;
    },
    appendChild(el) {
      this._mount = el;
    },
    contains() {
      return true;
    }
  };
  attrs(flexCardNoTitle);
  const mountWrap = CSI.adapters.zenleaf.listingMount(flexCardNoTitle);
  assert(mountWrap && mountWrap.className === 'csi-listing-mount', 'fallback csi-listing-mount');
  assert(/flex-basis:\s*100%/.test(mountWrap.style.cssText), 'fallback mount is flex-basis 100%');
  assert(
    /min-width:\s*100%/.test(mountWrap.style.cssText) && /flex:\s*1 0 100%/.test(mountWrap.style.cssText),
    'fallback mount forces a new flex line (no shrink beside min-w-0 card)'
  );
  assert(flexCardNoTitle.style.flexWrap === 'wrap', 'flex-row card gets flex-wrap');
  assert(
    flexCardNoTitle.getAttribute('data-csi-flex-wrap') === '1',
    'flex-wrap patch is marked for teardown revert'
  );
  sandbox.document.createElement = prevCreate;

  // Current markup: product-card flex-row → inner flex-row wrapper → overflow-hidden
  // flex-col card → grow flex-col content. Mount INSIDE grow content; loosen h-full.
  const nestedTitle = {
    getAttribute: () =>
      '/locations/abington/medical-menu/menu/flower-709/blue-dream-1',
    parentElement: null,
    matches: () => false
  };
  const titleStack = {
    className: 'flex flex-col gap-1',
    parentElement: null,
    querySelector: () => null,
    contains(n) {
      return n === this || n === nestedTitle;
    }
  };
  const growContent = {
    className: 'flex grow flex-col p-2',
    style: {},
    parentElement: null,
    _mount: null,
    querySelector(sel) {
      if (String(sel).includes('csi-listing-mount')) return this._mount || null;
      return null;
    },
    appendChild(el) {
      this._mount = el;
      el.parentElement = this;
    },
    contains(n) {
      return n === this || n === titleStack || n === nestedTitle || n === this._mount;
    }
  };
  attrs(growContent);
  const roundedCard = {
    className:
      'rounded-card flex h-full w-full flex-1 min-w-0 cursor-pointer flex-col overflow-hidden',
    style: {},
    parentElement: null,
    nextElementSibling: null,
    querySelector: () => null,
    contains(n) {
      return (
        n === this ||
        n === growContent ||
        n === titleStack ||
        n === nestedTitle ||
        n === growContent._mount
      );
    }
  };
  attrs(roundedCard);
  const listItem = {
    role: 'listitem',
    style: {},
    className: 'h-full',
    closest(sel) {
      return String(sel).includes('listitem') ? this : null;
    }
  };
  attrs(listItem);
  const rowWrap = {
    className: 'w-full flex block h-full',
    classList: {
      contains(c) {
        return c === 'flex' || c === 'w-full';
      }
    },
    style: {},
    parentElement: null,
    querySelector() {
      return null;
    },
    contains(n) {
      return (
        n === this ||
        n === roundedCard ||
        n === growContent ||
        n === titleStack ||
        n === nestedTitle ||
        n === growContent._mount
      );
    },
    appendChild() {}
  };
  attrs(rowWrap);
  const nestedCard = {
    classList: {
      contains(c) {
        return c === 'flex' || c === 'relative';
      }
    },
    className: 'relative flex h-full w-full',
    style: {},
    closest(sel) {
      if (String(sel).includes('product-card')) return this;
      if (String(sel).includes('listitem')) return listItem;
      return null;
    },
    querySelector(sel) {
      const s = String(sel);
      if (s.includes('product-card-title-link') || s.includes('/menu/')) return nestedTitle;
      return null;
    },
    contains(n) {
      return (
        n === rowWrap ||
        n === roundedCard ||
        n === growContent ||
        n === titleStack ||
        n === nestedTitle ||
        n === growContent._mount
      );
    },
    appendChild() {}
  };
  attrs(nestedCard);
  nestedTitle.parentElement = titleStack;
  titleStack.parentElement = growContent;
  growContent.parentElement = roundedCard;
  roundedCard.parentElement = rowWrap;
  rowWrap.parentElement = nestedCard;
  nestedCard.parentElement = listItem;
  growContent.closest = (sel) => nestedCard.closest(sel);
  roundedCard.closest = (sel) => nestedCard.closest(sel);
  const prevCreateNested = sandbox.document.createElement;
  sandbox.document.createElement = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      classList: {
        contains(c) {
          return String(this.className || '')
            .split(/\s+/)
            .includes(c);
        }
      },
      style: { cssText: '' },
      parentElement: null,
      setAttribute() {},
      appendChild() {}
    };
    return el;
  };
  const mountNested = CSI.adapters.zenleaf.listingMount(nestedCard);
  sandbox.document.createElement = prevCreateNested;
  assert(
    mountNested && mountNested.className === 'csi-listing-mount',
    'nested overflow-hidden card gets csi-listing-mount'
  );
  assert(
    mountNested.parentElement === growContent,
    'mount is inside grow content (card height includes chrome)'
  );
  assert(mountNested !== rowWrap, 'nested listingMount must not use flex-row wrapper itself');
  assert(roundedCard.style.height === 'auto', 'overflow-hidden h-full card gets height:auto');
  assert(rowWrap.style.height === 'auto', 'h-full row wrap gets height:auto');
  assert(nestedCard.style.height === 'auto', 'h-full product-card root gets height:auto');
  assert(listItem.style.height === 'auto', 'listitem grid cell gets height:auto');
  assert(
    /flex:\s*0 0 auto/.test(mountNested.style.cssText),
    'in-column nested mount is not a flex-line wrap hammer'
  );
}

// Curaleaf / Sweed PDP fixture (shape verified from live KOP HTML — age-gated live fetch)
const curaleafPdpHtml = `
<script type="application/ld+json">{"@type":"ListItem","position":1,"item":{"@type":"Product","@id":"https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227","name":"Biscotti 2g BRIQ"}}</script>
<h1>Biscotti BRIQ</h1>
<div>THC: 90.17% CBD: 0%</div>
<div class="OUIWQpt">B-Caryophyllene</div><div class="zRYKXNN">1.546%</div>
<div class="OUIWQpt">Limonene</div><div class="zRYKXNN">1.36%</div>
<div class="OUIWQpt">Total Terpenes</div><div class="zRYKXNN">4.77%</div>
<script>window.__PRODUCT__={"variants":[{"id":100227,"name":"2g","labTests":{"thc":{"value":[90.165],"unitAbbr":"%"},"cbd":{"value":[0],"unitAbbr":"%"},"displayThc":null,"terpenes":{"value":[4.77],"unitAbbr":"%"},"tac":null},"saleType":"Medical","unitSize":{"value":2,"unitAbbr":"G"},"price":85,"promoPrice":35}]}</script>
`;
const clParsed = CSI.adapters.curaleaf.parseProductHtml(
  curaleafPdpHtml,
  'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
);
assert(clParsed.status === 'ok', 'curaleaf parse ok');
assert(Math.abs(clParsed.cannabinoids.THC - 90.165) < 0.01, `curaleaf THC ${clParsed.cannabinoids.THC}`);
assert(clParsed.cannabinoids.CBD === 0, 'curaleaf CBD');
assert(clParsed.price === 35, `curaleaf promoPrice ${clParsed.price}`);
assert(clParsed.onSale === true, 'curaleaf onSale from promoPrice');
assert(/2\s*G/i.test(clParsed.weightText || ''), `curaleaf unitSize ${clParsed.weightText}`);
assert(/Biscotti/i.test(clParsed.name || ''), `curaleaf name ${clParsed.name}`);
const clTerps = Array.isArray(clParsed.terpenes) ? clParsed.terpenes : [];
const clCary = clTerps.find((t) => /caryophyllene/i.test(t.name));
assert(clCary && Math.abs(clCary.percentage - 1.546) < 0.01, 'curaleaf named Caryophyllene %');
const clLim = clTerps.find((t) => /limonene/i.test(t.name));
assert(clLim && Math.abs(clLim.percentage - 1.36) < 0.01, 'curaleaf named Limonene %');
assert(
  cl.parseListingHints({
    textContent: 'Biscotti BRIQ THC: 90.17% CBD: 0% $35.00 $85.00',
    querySelector: () => null,
    closest: () => null
  }).cannabinoids?.THC === 90.17,
  'curaleaf listing hints parse THC'
);

// Manifest hosts
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
assert(manifest.version === '1.3.34', 'version bump');
{
  const listingMd = fs.readFileSync(path.join(root, 'STORE_LISTING.md'), 'utf8');
  const notesMatch = listingMd.match(
    /## Release notes \(v1\.3\.34\)\s*\n\n([\s\S]*?)\n\n## Release notes/
  );
  assert(notesMatch, 'STORE_LISTING has v1.3.34 release notes');
  const notes = notesMatch[1];
  assert(
    !/sunnyside|zen\s*leaf|zenleaf|terravida|rise|beyond\s*hello|iheartjane|dutchie|liberty|trulieve|shopd|curaleaf/i.test(
      notes
    ),
    'v1.3.34 public notes have no store names'
  );
  assert(
    !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(
      notes
    ),
    'v1.3.34 public notes have no medical claims'
  );
  assert(
    /collapsed|purchase controls|product-page panel/i.test(notes),
    'notes mention the collapsed product-page panel'
  );
  assert(
    /coming soon/i.test(notes),
    'notes mention Pro coming soon'
  );
  assert(
    /license|activate/i.test(notes),
    'notes mention license key entry / Activate'
  );
  assert(
    /no live checkout|checkout prompts/i.test(notes),
    'notes mention checkout prompts or no live checkout'
  );
}

const mockCard = {
  textContent: 'Blue Dream THC 24.5% $45',
  querySelector: () => null,
  closest: () => null,
  parentElement: null
};
assert(
  sy.shouldSuppressListingCannabinoidBadges(mockCard) === true,
  'sunnyside suppresses duplicate THC listing badge'
);
assert(
  sy.shouldSuppressListingCannabinoidBadges({ textContent: 'Mystery strain $40', querySelector: () => null, closest: () => null, parentElement: null }) === false,
  'sunnyside shows THC badge when retail omits potency'
);
assert(sy.pdpChemSurface === 'floating-panel', 'sunnyside PDP chem is floating panel only');
assert(
  manifest.host_permissions.includes('https://zenleafdispensaries.com/*'),
  'zenleaf host perm'
);
assert(
  manifest.host_permissions.includes('https://dutchie.com/*'),
  'dutchie host perm'
);
assert(
  manifest.host_permissions.includes('https://libertycannabis.com/*'),
  'liberty host perm'
);
assert(
  manifest.host_permissions.includes('https://trulieve.com/*') ||
    manifest.host_permissions.includes('https://www.trulieve.com/*'),
  'trulieve host perm'
);
const contentScripts = manifest.content_scripts || [];
const isolatedScripts = contentScripts.filter((cs) => cs.world === 'ISOLATED' || !cs.world);
const mainScripts = contentScripts.filter((cs) => cs.world === 'MAIN');
const dutchieFrameScripts = contentScripts.filter(
  (cs) =>
    cs.all_frames === true &&
    (cs.matches || []).every((m) => /dutchie\.com\/embedded-menu\//.test(m))
);
const topFrameScripts = contentScripts.filter((cs) => cs.all_frames !== true);
assert(
  isolatedScripts.some((cs) => (cs.js || []).includes('adapters/dutchie.js')),
  'dutchie content script listed'
);
assert(
  isolatedScripts.some((cs) => (cs.js || []).includes('adapters/shopd.js')),
  'shopd content script listed'
);
assert(dutchieFrameScripts.length === 2, 'exactly two all_frames blocks (MAIN + ISOLATED)');
assert(
  dutchieFrameScripts.every((cs) =>
    (cs.matches || []).every((m) => /^https:\/\/(www\.)?dutchie\.com\/embedded-menu\//.test(m))
  ),
  'all_frames only matches dutchie embedded-menu'
);
assert(
  !topFrameScripts.some((cs) => (cs.matches || []).some((m) => /dutchie\.com\/embedded-menu\//.test(m))),
  'top-frame blocks omit dutchie embedded-menu (served via all_frames blocks)'
);
assert(
  topFrameScripts.some((cs) =>
    (cs.matches || []).some((m) => /libertycannabis\.com\/shop\//.test(m))
  ),
  'Liberty shop shell is top-frame only'
);
assert(
  topFrameScripts.some((cs) => (cs.matches || []).some((m) => /trulieve\.com\/shopd\//.test(m))),
  'Trulieve shopd is top-frame only'
);
assert(
  topFrameScripts
    .filter((cs) => (cs.matches || []).some((m) => /trulieve\.com/.test(m)))
    .every((cs) => {
      const matches = cs.matches || [];
      return (
        matches.includes('https://trulieve.com/shopd') &&
        matches.includes('https://www.trulieve.com/shopd') &&
        matches.includes('https://trulieve.com/shopd/*') &&
        matches.includes('https://www.trulieve.com/shopd/*')
      );
    }),
  'Trulieve content scripts match bare /shopd and /shopd/*'
);
assert(
  !contentScripts.some(
    (cs) =>
      cs.all_frames === true &&
      (cs.matches || []).some((m) =>
        /sunnyside|zenleaf|curaleaf|risecannabis|beyond-hello|libertycannabis|trulieve/.test(m)
      )
  ),
  'Sunnyside/Zenleaf/Curaleaf/RISE/Beyond Hello/Liberty/Trulieve never use all_frames'
);
assert(
  isolatedScripts.some((cs) => (cs.js || []).includes('adapters/curaleaf.js')),
  'curaleaf content script listed'
);
assert(
  mainScripts.some((cs) => (cs.matches || []).some((m) => m.includes('dutchie.com/embedded-menu'))),
  'bridge matches dutchie embedded-menu'
);
// Packaged JSON/CSS load via CSI_FETCH_PACKAGED (SW) on every host — no
// web_accessible_resources (MV3 WAR is origin-only and exposes files to the page).
assert(
  !manifest.web_accessible_resources,
  'web_accessible_resources omitted (SW packaged fetch replaces WAR)'
);
{
  const warBlob = JSON.stringify(manifest.web_accessible_resources || []);
  assert(
    !/default-taste-map|terpene-glossary|data\/config\.json/.test(warBlob),
    'bundled JSON files are not web_accessible_resources'
  );
  const pathsSrc = fs.readFileSync(path.join(ext, 'lib/csi-packaged-paths.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(ext, 'lib/csi-core.js'), 'utf8');
  const bgSrcPackaged = fs.readFileSync(path.join(ext, 'background.js'), 'utf8');
  const storageSrc = fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8');
  const glossarySrc = fs.readFileSync(path.join(ext, 'lib/csi-glossary.js'), 'utf8');
  const entitlementSrc = fs.readFileSync(path.join(ext, 'lib/csi-entitlement.js'), 'utf8');
  const listingSrc = fs.readFileSync(path.join(ext, 'content-listing.js'), 'utf8');
  assert(
    /CSI_PACKAGED_RESOURCE_ALLOWLIST/.test(pathsSrc) &&
      /default-taste-map\.json/.test(pathsSrc) &&
      /terpene-glossary\.json/.test(pathsSrc) &&
      /config\.json/.test(pathsSrc) &&
      /content\.css/.test(pathsSrc),
    'shared packaged-path allowlist lists JSON + content.css'
  );
  assert(
    /importScripts\([^)]*['"]lib\/csi-packaged-paths\.js['"]\s*[,)]/.test(bgSrcPackaged),
    'SW importScripts shared packaged-path allowlist'
  );
  assert(
    /CSI_PACKAGED_RESOURCE_ALLOWLIST/.test(coreSrc) &&
      !/new Set\(\s*\[\s*['"]data\/default-taste-map/.test(coreSrc),
    'core uses shared allowlist (does not redefine path Set)'
  );
  assert(
    (manifest.content_scripts || []).every(
      (cs) =>
        !(cs.js || []).includes('lib/csi-core.js') ||
        (cs.js || []).includes('lib/csi-packaged-paths.js')
    ),
    'content scripts load csi-packaged-paths.js before csi-core.js'
  );
  assert(
    /CSI_FETCH_PACKAGED/.test(coreSrc) && /fetchPackaged(?:Text|Json)/.test(coreSrc),
    'core exposes SW packaged fetch helpers'
  );
  assert(
    /CSI_FETCH_PACKAGED/.test(bgSrcPackaged) &&
      /PACKAGED_RESOURCE_ALLOWLIST/.test(bgSrcPackaged),
    'SW handles CSI_FETCH_PACKAGED with allowlist'
  );
  assert(
    /sender\.id\s*!==\s*chrome\.runtime\.id/.test(bgSrcPackaged),
    'SW CSI_FETCH_PACKAGED rejects unless sender.id === chrome.runtime.id'
  );
  assert(
    /fetchPackagedJson\(\s*['"]data\/default-taste-map\.json['"]\s*\)/.test(storageSrc),
    'taste-map loader uses CSI.fetchPackagedJson (no page WAR)'
  );
  assert(
    /fetchPackagedJson\(\s*['"]data\/terpene-glossary\.json['"]\s*\)/.test(glossarySrc),
    'glossary loader uses CSI.fetchPackagedJson (no page WAR)'
  );
  assert(
    /fetchPackagedJson\(CONFIG_URL\)/.test(entitlementSrc),
    'config loader uses CSI.fetchPackagedJson (no page WAR)'
  );
  assert(
    /fetchPackagedText\(\s*['"]content\.css['"]\s*\)/.test(listingSrc),
    'listing CSS loader uses CSI.fetchPackagedText (no page WAR)'
  );
  assert(
    !/chrome\.runtime\.getURL\(\s*['"]data\/terpene-glossary\.json['"]\s*\)/.test(glossarySrc),
    'glossary no longer page-fetches getURL (would need WAR)'
  );
  // shopd adapter + content scripts still match Trulieve listing/PDP without WAR
  // (explicit store_id so resolve does not depend on sandbox location / localStorage).
  assert(
    CSI.registry.resolveAdapter(
      'https://www.trulieve.com/shopd/category/flower?store_id=109'
    )?.id === 'shopd',
    'shopd listing resolves without Trulieve WAR'
  );
  assert(
    CSI.registry.resolveAdapter(
      'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-whole-flower-132538?store_id=109'
    )?.id === 'shopd',
    'shopd PDP resolves without Trulieve WAR'
  );
}
assert(
  manifest.host_permissions.includes('https://cannabissage.app/*'),
  'prod API host perm (custom domain)'
);
assert(
  manifest.host_permissions.includes('https://cannabissage.vercel.app/*'),
  'prod API host perm (vercel fallback)'
);
assert(
  !manifest.host_permissions.some((h) => /terravidahc|terravida\.com/.test(h)),
  'no bogus TerraVida ecommerce host'
);

// Denylist wiring (v1.3.6)
assert(
  fs.existsSync(path.join(ext, 'lib/csi-denylist.js')),
  'csi-denylist.js present'
);
assert(
  (manifest.content_scripts || []).some(
    (cs) => (cs.world === 'ISOLATED' || !cs.world) && (cs.js || []).includes('lib/csi-denylist.js')
  ),
  'denylist content script listed'
);
const cfg = JSON.parse(fs.readFileSync(path.join(ext, 'data/config.json'), 'utf8'));
assert(cfg.denylistPath === '/denylist.json', 'denylistPath in config');
assert(cfg.partnersPath === '/partners.json', 'partnersPath in config');
const denylistPublic = path.join(root, 'web', 'public', 'denylist.json');
assert(fs.existsSync(denylistPublic), 'web/public/denylist.json');
const denyDoc = JSON.parse(fs.readFileSync(denylistPublic, 'utf8'));
assert(Array.isArray(denyDoc.hosts), 'denylist hosts array');
assert(denyDoc.hosts.length === 0, 'default denylist empty (fail-open)');
const partnersPublic = path.join(root, 'web', 'public', 'partners.json');
assert(fs.existsSync(partnersPublic), 'web/public/partners.json');
const partnersDoc = JSON.parse(fs.readFileSync(partnersPublic, 'utf8'));
assert(Array.isArray(partnersDoc.partners), 'partners array');
assert(
  partnersDoc.partners.every((p) => p.status === 'community'),
  'seed partners community (not verified)'
);
assert(
  fs.existsSync(path.join(ext, 'lib/csi-partners.js')),
  'csi-partners.js present'
);
assert(
  (manifest.content_scripts || []).some(
    (cs) => (cs.world === 'ISOLATED' || !cs.world) && (cs.js || []).includes('lib/csi-partners.js')
  ),
  'partners content script listed'
);

// What CannabisSage adds chip (v1.3.7) — listing chrome + PDP header, not per-card
loadScripts(['lib/csi-ui.js'], sandbox);
assert(CSI.VERSION === '1.3.34', 'core version 1.3.34');
const adds = CSI.ui.WHAT_SAGE_ADDS;
const addsCopy = `${adds.summary} ${adds.detail}`;
assert(/chem badges/i.test(addsCopy) && /compare/i.test(addsCopy), 'chip mentions badges and compare');
assert(/cannabinoids/i.test(addsCopy) && /primary terps/i.test(addsCopy), 'chip prefers chem labels');
assert(!/\bstrain\b/i.test(addsCopy), 'chip does not frame by strain name');
assert(!/hover profile/i.test(addsCopy), 'chip does not call hover a product profile');
assert(/Pro tools/i.test(adds.detail), 'expand mentions Pro tools');
assert(
  !/sunnyside|zen\s*leaf|zenleaf|terravida|rise|beyond\s*hello|iheartjane|dutchie|liberty|trulieve|shopd/i.test(
    addsCopy
  ),
  'no retailer brand in chip copy'
);
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(addsCopy),
  'no medical or effects claims in chip copy'
);
const chipHtml = CSI.ui.buildWhatSageAddsChip();
assert(chipHtml.includes('data-csi-adds="1"'), 'chip marker');
assert(chipHtml.includes('<summary>'), 'one-line summary');
assert(chipHtml.includes('csi-adds-detail'), 'optional expand');
assert(!/<button|openUpgrade|Upgrade/i.test(chipHtml), 'chip has no Pro CTA button');
const headerHtml = CSI.ui.buildPdpHeader({ showClose: true, showCollapse: true });
assert(headerHtml.includes('csi-pdp-header') && headerHtml.includes('data-csi-adds="1"'), 'chip in PDP header');
assert(headerHtml.includes('csi-pdp-close'), 'PDP close stays in header');
assert(headerHtml.includes('csi-pdp-collapse') && headerHtml.includes('aria-expanded="true"'), 'PDP collapse in expanded header');
const cardBadges = CSI.ui.buildListingBadgeChips({ product: { cannabinoids: { THC: 20 } }, status: 'ok' });
assert(!cardBadges.join('').includes('data-csi-adds'), 'chip is not a per-card badge');
assert(!cardBadges.join('').includes('data-csi-partner'), 'partner chrome is not a per-card badge');

const partnerCommunity = CSI.ui.buildPartnerChip({
  status: 'community',
  displayName: 'Sunnyside'
});
assert(partnerCommunity.includes('data-csi-partner="1"'), 'partner chip marker');
assert(partnerCommunity.includes('Community adapter'), 'community label');
assert(partnerCommunity.includes('Sunnyside'), 'registry displayName in chip');
assert(!/Verified/.test(partnerCommunity), 'community is not verified');
const partnerVerified = CSI.ui.buildPartnerChip({
  status: 'verified',
  displayName: 'Partner Co'
});
assert(partnerVerified.includes('Verified') && partnerVerified.includes('Partner Co'), 'verified uses registry name');
assert(CSI.ui.buildPartnerChip({ status: 'community', displayName: '  ' }) === '', 'blank displayName — no chip');
assert(CSI.ui.buildPartnerChip({ status: 'denied', displayName: 'Nope' }) === '', 'denied status — no chip');
assert(CSI.ui.buildPartnerChip({ status: 'community' }) === '', 'missing displayName — no chip');
assert(CSI.ui.buildPartnerChip(null) === '', 'null chrome — no chip');

const listingSrc = fs.readFileSync(path.join(ext, 'content-listing.js'), 'utf8');
const pdpSrc = fs.readFileSync(path.join(ext, 'content-pdp.js'), 'utf8');
assert(listingSrc.includes('${CSI.ui.buildWhatSageAddsChip()}'), 'listing filter bar mounts chip');
assert(listingSrc.includes('CSI.partners?.mountChip?.(filterBar)'), 'listing mounts partner chip on filter bar');
const renderBadgesFn = listingSrc.slice(
  listingSrc.indexOf('function renderBadges'),
  listingSrc.indexOf('async function enrichCard')
);
assert(!renderBadgesFn.includes('buildWhatSageAddsChip'), 'listing badges stay chem-only');
assert(pdpSrc.includes('CSI.ui.buildPdpHeader({ showClose: true, showCollapse: true })'), 'loaded PDP uses header helper with collapse');
assert(
  (pdpSrc.match(/buildPdpHeader\(\{\s*showClose:\s*true,\s*showCollapse:\s*true\s*\}\)/g) || []).length >= 2,
  'loading + loaded expanded headers include collapse and close'
);
assert(pdpSrc.includes('clearPdpBuyboxChemInject'), 'PDP still refuses buy-column chem');

// PDP panel collapsed-by-default (#99) — tab peek, toggle, persisted preference, no auto-expand
{
  assert(typeof CSI.ui.buildPdpPanelPeek === 'function', 'peek helper exported');
  assert(typeof CSI.ui.buildPdpCollapsedTab === 'function', 'collapsed tab helper exported');
  assert(
    CSI.ui.buildPdpPanelPeek({ status: 'loading' }) === CSI.ui.STATUS_COPY.loading,
    'peek uses loading STATUS_COPY'
  );
  assert(
    CSI.ui.buildPdpPanelPeek({ status: 'empty' }) === CSI.ui.STATUS_COPY.empty,
    'peek uses empty STATUS_COPY'
  );
  assert(
    CSI.ui.buildPdpPanelPeek({ status: 'error', error: 'boom' }) === CSI.ui.STATUS_COPY.loadError,
    'peek uses loadError STATUS_COPY'
  );
  assert(
    CSI.ui.buildPdpPanelPeek({
      status: 'ok',
      cannabinoids: { THC: 22.5 },
      terpenes: [{ name: 'Limonene', percentage: 0.4 }]
    }) === 'THC 22.5% · Limonene 0.4%',
    'peek puts cannabinoid lead first with percent unit'
  );
  assert(
    CSI.ui.buildPdpPanelPeek({
      status: 'ok',
      cannabinoids: { THC: '100mg' },
      terpenes: [{ name: 'Limonene', percentage: 0.5 }]
    }) === 'THC 100.0mg · Limonene 0.5%',
    'peek puts cannabinoid lead first with mg unit'
  );
  assert(
    /THC 100\.0mg/.test(
      CSI.ui.buildPdpPanelPeek({ status: 'ok', cannabinoids: { THC: '100mg' } })
    ) &&
      !/THC [^·]*%/.test(
        CSI.ui.buildPdpPanelPeek({ status: 'ok', cannabinoids: { THC: '100mg' } })
      ),
    'mg-only THC peek never invents a percent'
  );
  assert(
    CSI.ui.buildPdpPanelPeek({
      status: 'ok',
      terpenes: [{ name: 'Limonene', percentage: 0.53 }]
    }) === 'Limonene 0.53%',
    'terpene-only peek is fine when no cannabinoid lead is published'
  );
  const chemTabHtml = CSI.ui.buildPdpCollapsedTab({
    status: 'ok',
    cannabinoids: { THC: '100mg' },
    terpenes: [{ name: 'Limonene', percentage: 0.5 }]
  });
  assert(chemTabHtml.includes('csi-pdp-tab-lead') && chemTabHtml.includes('THC 100.0mg'), 'tab lead span keeps mg unit');
  assert(chemTabHtml.includes('csi-pdp-tab-terp') && chemTabHtml.includes('Limonene'), 'tab terp is a separate truncatable span');
  assert(
    chemTabHtml.indexOf('csi-pdp-tab-lead') < chemTabHtml.indexOf('csi-pdp-tab-terp'),
    'tab markup places lead before terpene'
  );
  const tabHtml = CSI.ui.buildPdpCollapsedTab({ status: 'loading' });
  assert(tabHtml.includes('csi-pdp-tab-brand') && tabHtml.includes('CannabisSage'), 'tab shows brand');
  assert(tabHtml.includes('csi-pdp-tab-status') && tabHtml.includes(CSI.ui.STATUS_COPY.loading), 'tab status uses truncatable status span');
  assert(tabHtml.includes('csi-pdp-tab-show') && /Show/.test(tabHtml), 'tab has Show affordance');
  assert(!tabHtml.includes('csi-pdp-tab-lead'), 'loading status is not forced into the non-truncating lead span');
  assert(
    !/sunnyside|zen\s*leaf|dutchie|liberty|trulieve|beyond\s*hello/i.test(tabHtml + CSI.ui.buildPdpPanelPeek({ status: 'loading' })),
    'collapsed tab copy has no retailer names'
  );

  // Collapsed-tab placement: stack of ATC buttons over the default bottom-right slot → 0 overlap elsewhere
  {
    assert(typeof CSI.ui.pickCollapsedTabSlot === 'function', 'slot picker exported');
    assert(typeof CSI.ui.rectIntersectionArea === 'function', 'rect intersection exported');
    const viewport = { width: 1280, height: 800 };
    const tabW = 320;
    const tabH = 44;
    const margin = 12;
    const bottomInset = 16;
    const br = {
      left: viewport.width - margin - tabW,
      top: viewport.height - bottomInset - tabH,
      right: viewport.width - margin,
      bottom: viewport.height - bottomInset
    };
    // Stack of Add to Cart / price / title rects covering the default bottom-right corner.
    const obstacles = [
      { left: 900, top: 700, right: 1260, bottom: 790 }, // ATC stack
      { left: 920, top: 660, right: 1100, bottom: 690 }, // price
      { left: 900, top: 120, right: 1180, bottom: 170 } // title (not overlapping BR)
    ];
    assert(CSI.ui.rectIntersectionArea(br, obstacles[0]) > 0, 'fixture ATC overlaps default bottom-right');
    const picked = CSI.ui.pickCollapsedTabSlot({
      tabW,
      tabH,
      viewport,
      obstacles,
      margin,
      bottomInset,
      headerClear: 72
    });
    assert(picked.name === 'bottom-left', `ATC stack moves tab off bottom-right, got ${picked.name}`);
    const placed = {
      left: picked.left,
      top: picked.top,
      right: picked.left + tabW,
      bottom: picked.top + tabH
    };
    const overlap = obstacles.reduce((sum, o) => sum + CSI.ui.rectIntersectionArea(placed, o), 0);
    assert(overlap === 0, `chosen slot must clear host controls, overlap=${overlap}`);

    // Bottoms blocked + top-right title blocked → clear top-left (not min-overlap onto title).
    const crowded = CSI.ui.pickCollapsedTabSlot({
      tabW,
      tabH,
      viewport,
      obstacles: [
        { left: 0, top: 700, right: 1280, bottom: 800 },
        { left: 1000, top: 72, right: 1200, bottom: 116 }
      ],
      margin,
      bottomInset,
      headerClear: 72
    });
    assert(crowded.name === 'top-left', `crowded viewport prefers top-left, got ${crowded.name}`);
    assert(
      CSI.ui.rectIntersectionArea(
        {
          left: crowded.left,
          top: crowded.top,
          right: crowded.left + tabW,
          bottom: crowded.top + tabH
        },
        { left: 1000, top: 72, right: 1200, bottom: 116 }
      ) === 0,
      'top-left clears the top-right title'
    );

    // Short viewport: top slots (headerClear + tabH) fall outside vh → skipped.
    {
      const shortVh = 100;
      const shortTabH = 44;
      const shortHeader = 72;
      assert(shortHeader + shortTabH > shortVh, 'fixture: top slots exceed short viewport');
      const shortPick = CSI.ui.pickCollapsedTabSlot({
        tabW,
        tabH: shortTabH,
        viewport: { width: 1280, height: shortVh },
        obstacles: [
          // Block bottom-right so we would otherwise prefer a top slot.
          {
            left: 900,
            top: shortVh - bottomInset - shortTabH,
            right: 1260,
            bottom: shortVh - bottomInset
          }
        ],
        margin,
        bottomInset,
        headerClear: shortHeader
      });
      assert(
        shortPick.name === 'bottom-left',
        `short viewport skips clipped top slots, got ${shortPick.name}`
      );
      assert(
        shortPick.top >= 0 && shortPick.top + shortTabH <= shortVh,
        'short-viewport pick stays inside the viewport'
      );
    }

    // Bottom-right <select> size picker forces a different slot (issue #99).
    {
      const selectObstacle = {
        left: viewport.width - margin - tabW,
        top: viewport.height - bottomInset - tabH,
        right: viewport.width - margin,
        bottom: viewport.height - bottomInset
      };
      assert(
        CSI.ui.rectIntersectionArea(br, selectObstacle) > 0,
        'fixture size select overlaps default bottom-right'
      );
      const selectPick = CSI.ui.pickCollapsedTabSlot({
        tabW,
        tabH,
        viewport,
        obstacles: [selectObstacle],
        margin,
        bottomInset,
        headerClear: 72,
        clearance: 8
      });
      assert(
        selectPick.name !== 'bottom-right',
        `BR size select forces a different slot, got ${selectPick.name}`
      );
      const selectPlaced = {
        left: selectPick.left,
        top: selectPick.top,
        right: selectPick.left + tabW,
        bottom: selectPick.top + tabH
      };
      assert(
        CSI.ui.rectIntersectionArea(selectPlaced, CSI.ui.inflateRect(selectObstacle, 8)) === 0,
        'chosen slot clears the size select with 8px clearance'
      );
    }

    assert(pdpSrc.includes('collectHostObstacleRects'), 'PDP collects generic host CTA/title/price rects');
    assert(
      pdpSrc.includes('select, [role="listbox"], [role="combobox"]') ||
        (pdpSrc.includes('select') &&
          pdpSrc.includes('[role="listbox"]') &&
          pdpSrc.includes('[role="combobox"]')),
      'PDP collects native select and listbox/combobox size pickers as obstacles'
    );
    assert(pdpSrc.includes('insideSeenAncestor'), 'size pickers skip ancestors already collected as CTA/price');
    assert(pdpSrc.includes('watchCollapsedTabPlacement'), 'PDP rechecks placement on resize/DOM');
    assert(
      /addEventListener\(\s*['"]scroll['"]\s*,\s*tabScrollHandler/.test(pdpSrc),
      'PDP registers scroll listener for tab placement'
    );
    assert(pdpSrc.includes('bottomInset: 16'), 'placement uses CSS-matching bottom inset');
    assert(pdpSrc.includes('clearance: 8'), 'placement keeps an 8px clearance around obstacles');
    assert(pdpSrc.includes('input[type="submit"]'), 'CTA scan includes submit inputs');
    assert(pdpSrc.includes('isPurchaseControlText'), 'CTA scan uses shared purchase-text helper');
    assert(pdpSrc.includes('hostControlMatchText'), 'CTA scan joins child text with boundary spaces');
    assert(pdpSrc.includes('requestAnimationFrame'), 'placement recomputes after layout');
    assert(pdpSrc.includes('querySelectorAllDeep'), 'PDP obstacle scan pierces open shadow roots');
    assert(pdpSrc.includes('queryHostAll'), 'PDP uses deep host query helper');
    assert(pdpSrc.includes('iframe#launcher'), 'PDP treats Zendesk launcher as obstacle');
    assert(pdpSrc.includes('pushCornerChat'), 'chat/help obstacles require fixed corner placement');
    assert(pdpSrc.includes('elementIsFixedOrSticky'), 'chat launchers must be fixed/sticky');
    assert(pdpSrc.includes('observePlacementRoots'), 'PDP observes open shadow roots for late ATC');
    assert(pdpSrc.includes('startLateShadowRootScan'), 'PDP scans for late attachShadow on existing hosts');
    assert(pdpSrc.includes('tabShadowScanTimer'), 'late shadow scan is cleaned up with placement watchers');
    assert(pdpSrc.includes('full: true'), 'full shadow discovery is limited to initial/late scans');
    assert(pdpSrc.includes('fromNodes'), 'mutation path only walks newly added hosts for shadow roots');
    assert(
      pdpSrc.includes('observePlacementRoots({ full: true })'),
      'new shadow roots from the late scan trigger re-place'
    );
    assert(
      !/placeCollapsedTab[\s\S]{0,200}observePlacementRoots\(\{\s*full:\s*true/.test(pdpSrc),
      'placeCollapsedTab does not full-scan shadows on every scroll/resize'
    );
    assert(
      /ticks\s*>\s*20\s*&&\s*ticks\s*%\s*4/.test(pdpSrc) && !/ticks\s*>\s*40/.test(pdpSrc),
      'late attachShadow poll continues (throttled) for the whole watch, not a 20s cutoff'
    );
    assert(pdpSrc.includes('nodeLooksLikePlacementChrome'), 'shadow churn ignores non-CTA mutations');
    assert(
      pdpSrc.includes('nodeLooksLikePriceLeaf') && pdpSrc.includes('[class*="price" i]'),
      'shadow mutation filter includes price leaves used as obstacles'
    );
    assert(
      pdpSrc.includes('collectOpenShadowRootsFrom') &&
        /shadowRoot\.querySelectorAll\('\*'\)/.test(pdpSrc),
      'added-host walk discovers nested open shadow roots'
    );
    assert(
      /function collectOpenShadowRootsFrom\([^)]*depth\s*=\s*0/.test(pdpSrc) &&
        /depth\s*>\s*6/.test(pdpSrc) &&
        /collectOpenShadowRootsFrom\(\s*nested\s*,\s*out\s*,\s*depth\s*\+\s*1\s*\)/.test(pdpSrc),
      'collectOpenShadowRootsFrom depth-caps nested shadows at 6 (matches chrome predicate)'
    );
    assert(
      pdpSrc.includes('newlyObserved') && pdpSrc.includes('newlyObserved > 0'),
      'newly observed nested shadow roots trigger re-place (not discarded)'
    );
    assert(
      pdpSrc.includes('rootLooksLikePlacementChrome') && pdpSrc.includes('el.shadowRoot'),
      'placement chrome check pierces open shadow roots'
    );
    assert(
      pdpSrc.includes('rootLooksLikePlacementChrome(hosts[i].shadowRoot, depth + 1)'),
      'placement chrome check recurses nested open shadow roots'
    );
    assert(
      !/function rootLooksLikePlacementChrome\([^)]*\)\s*\{[^}]*return false;\s*\}/.test(
        pdpSrc.replace(/\s+/g, ' ')
      ),
      'rootLooksLikePlacementChrome is not a non-recursive stub'
    );

    // Regression: pre-existing host that attaches an open shadow root after watch starts.
    // attachShadow emits no childList — discovery must come from the late scan / re-place path.
    {
      const seen = new WeakSet();
      const discoverNew = (hosts) => {
        const neu = [];
        for (const el of hosts || []) {
          if (el?.shadowRoot && !seen.has(el.shadowRoot)) neu.push(el.shadowRoot);
        }
        return neu;
      };
      const host = { id: 'shadow-host', shadowRoot: null };
      assert(discoverNew([host]).length === 0, 'no shadow yet → nothing to observe');
      const root = { host, querySelectorAll: () => [] };
      host.shadowRoot = root;
      const first = discoverNew([host]);
      assert(first.length === 1 && first[0] === root, 'late attachShadow is discovered on next scan');
      seen.add(root);
      assert(discoverNew([host]).length === 0, 'already-observed root is not rediscovered');
    }

    // Purchase CTA text: nested spans / nbsp / bag (Beyond Hello style).
    assert(typeof CSI.ui.hostControlMatchText === 'function', 'hostControlMatchText exported');
    assert(CSI.ui.isPurchaseControlText('Add to Bag'), 'plain Add to Bag');
    assert(CSI.ui.isPurchaseControlText('ADD TO BAG'), 'cased Add to Bag');
    assert(CSI.ui.isPurchaseControlText('Add\u00a0to\u00a0Bag'), 'nbsp Add to Bag');
    assert(
      CSI.ui.isPurchaseControlText('  Add   to   Bag  — 3.5g '),
      'nested/odd whitespace Add to Bag still matches'
    );
    assert(CSI.ui.isPurchaseControlText('Add to Cart'), 'Add to Cart still matches');
    assert(!CSI.ui.isPurchaseControlText('Added to wishlist'), 'non-purchase copy is ignored');
    // Split across element boundaries: textContent glues "Add to"+"Bag" → "Add toBag".
    {
      const splitEl = {
        textContent: 'Add toBag',
        childNodes: [
          { nodeType: 1, textContent: 'Add to', childNodes: [] },
          { nodeType: 1, textContent: 'Bag', childNodes: [] }
        ]
      };
      const joined = CSI.ui.hostControlMatchText(splitEl);
      assert(joined.includes('Add to') && joined.includes('Bag'), 'boundary join keeps both halves');
      assert(/\badd\s+to\s+bag\b/i.test(joined) || CSI.ui.isPurchaseControlText(joined), 'Add to+Bag across elements matches');
      assert(
        !CSI.ui.isPurchaseControlText(splitEl.textContent),
        'raw glued AddtoBag without boundary spaces would miss (documents the bug)'
      );
    }

    // BH-like: Add to Bag near bottom-right of the 1280×800 viewport (+ chat launcher).
    {
      const bhViewport = { width: 1280, height: 800 };
      const bhTabW = 264;
      const bhTabH = 44;
      const bhBrTop = bhViewport.height - bottomInset - bhTabH; // 740
      // Live Flashbang @1280: button ≈ (986,693)-(1201,741); tab BR top ~740 → ~9×197 sliver.
      const bhCta = {
        left: 986,
        top: 693,
        right: 1201,
        bottom: 741
      };
      const bhChat = {
        left: 1185,
        top: 721,
        right: 1249,
        bottom: 785
      };
      const brRect = {
        left: bhViewport.width - margin - bhTabW,
        top: bhBrTop,
        right: bhViewport.width - margin,
        bottom: bhViewport.height - bottomInset
      };
      assert(
        CSI.ui.rectIntersectionArea(brRect, bhCta) > 0,
        'BH fixture Add to Bag overlaps default bottom-right'
      );
      assert(
        CSI.ui.rectIntersectionArea(brRect, bhChat) > 0,
        'BH fixture chat launcher overlaps default bottom-right'
      );
      const bhPick = CSI.ui.pickCollapsedTabSlot({
        tabW: bhTabW,
        tabH: bhTabH,
        viewport: bhViewport,
        obstacles: [bhCta, bhChat],
        margin,
        bottomInset,
        headerClear: 72,
        clearance: 8
      });
      assert(bhPick.name === 'bottom-left', `BH near-BR Add to Bag falls back, got ${bhPick.name}`);
      const bhPlaced = {
        left: bhPick.left,
        top: bhPick.top,
        right: bhPick.left + bhTabW,
        bottom: bhPick.top + bhTabH
      };
      assert(
        CSI.ui.rectIntersectionArea(bhPlaced, CSI.ui.inflateRect(bhCta, 8)) === 0,
        'BH fixture chosen slot clears Add to Bag with 8px clearance'
      );
      assert(
        CSI.ui.rectIntersectionArea(bhPlaced, CSI.ui.inflateRect(bhChat, 8)) === 0,
        'BH fixture chosen slot clears chat launcher'
      );
    }

    // Deep query reaches a shadow-hosted Add to Bag (Beyond Hello #shadow-host shape).
    {
      const shadowBtn = {
        matches: (sel) => sel === 'button' || String(sel).includes('button'),
        tagName: 'BUTTON',
        textContent: 'Add to Bag',
        getAttribute: () => null
      };
      const shadowRoot = {
        querySelectorAll: (sel) => (String(sel).includes('button') ? [shadowBtn] : [])
      };
      const host = {
        shadowRoot,
        querySelectorAll: () => [],
        matches: () => false,
        tagName: 'DIV',
        id: 'shadow-host'
      };
      const fakeDoc = {
        querySelectorAll: (sel) => {
          if (sel === '*') return [host];
          return [];
        }
      };
      const found = CSI.querySelectorAllDeep('button', fakeDoc);
      assert(found.includes(shadowBtn), 'deep query finds Add to Bag inside open shadow root');
    }
  }

  const storageSrcPanel = fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8');
  assert(
    storageSrcPanel.includes("PDP_PANEL_EXPANDED: 'csi_pdp_panel_expanded'"),
    'single boolean storage key for panel expand pref'
  );
  assert(storageSrcPanel.includes('loadPdpPanelExpanded'), 'storage load expand pref');
  assert(storageSrcPanel.includes('savePdpPanelExpanded'), 'storage save expand pref');
  assert(pdpSrc.includes('loadPdpPanelExpanded'), 'PDP reads expand preference');
  assert(pdpSrc.includes('savePdpPanelExpanded'), 'PDP writes expand preference');
  assert(pdpSrc.includes('panelExpanded'), 'PDP keeps in-memory expand state');
  assert(pdpSrc.includes("aria-expanded', 'false'") || pdpSrc.includes('aria-expanded="false"') || pdpSrc.includes("aria-expanded\", \"false\""), 'collapsed tab sets aria-expanded false');
  assert(pdpSrc.includes('renderCollapsedTab') && pdpSrc.includes('renderExpandedPanel'), 'PDP has collapsed and expanded painters');
  assert(pdpSrc.includes('data-csi-pdp-tab'), 'collapsed tab marker');
  assert(pdpSrc.includes('csi-pdp-collapse'), 'collapse control wired');
  assert(pdpSrc.includes('max-width:min(360px, calc(100vw - 24px))'), 'collapsed tab may grow for chem lead');
  assert(pdpSrc.includes('max-height:calc(100vh - 96px)'), 'expanded panel capped to viewport under top offset');
  assert(pdpSrc.includes('panelDismissed'), 'close dismissal blocks remount after load');
  assert(pdpSrc.includes('renderPanel(panelProduct)'), 'expand/collapse re-renders latest panelProduct');
  assert(pdpSrc.includes('!panelProduct'), 'expand/collapse skips when panelProduct is cleared');
  assert(pdpSrc.includes('focusReplacementToggle'), 'Show/Hide remount restores keyboard focus');
  assert(pdpSrc.includes('shouldTransferToggleFocus'), 'Show/Hide re-checks focus after storage wait');
  assert(
    pdpSrc.includes('activeElementIsBodyOrGone') &&
      pdpSrc.includes('shouldTransferToggleFocus(toggle, hadFocus)'),
    'focus transfers when toggle had focus or remount dropped focus to body; not when user moved elsewhere'
  );
  assert(
    (pdpSrc.match(/focusReplacementToggle\(transfer\)/g) || []).length >= 2,
    'both Show and Hide paths restore focus on the replacement toggle'
  );
  assert(pdpSrc.includes('panelToggleHeldFocus'), 'loading→loaded remount checks whether the toggle held focus');
  assert(
    /function renderPanel\(product\)[\s\S]*?focusReplacementToggle\(restoreToggleFocus\)/.test(pdpSrc),
    'renderPanel restores focus on the replacement toggle only when the removed toggle held focus'
  );
  // Loading → loaded must reuse panelExpanded; never force true on product paint.
  const startPdpSrc = pdpSrc.slice(pdpSrc.indexOf('async function startPdp'), pdpSrc.indexOf('CSI.routes = CSI.routes'));
  assert(startPdpSrc.includes("renderPanel({ status: 'loading' })"), 'start paints loading via renderPanel');
  assert(startPdpSrc.includes('loadPdpPanelExpanded'), 'pref loaded before first paint');
  assert(startPdpSrc.includes('panelDismissed = false'), 'startPdp clears close dismissal');
  {
    const loadThenIdx = startPdpSrc.indexOf('loadProfile()');
    const catchIdx = startPdpSrc.indexOf('.catch', loadThenIdx);
    const loadThenSrc =
      loadThenIdx >= 0 && catchIdx > loadThenIdx ? startPdpSrc.slice(loadThenIdx, catchIdx) : '';
    assert(loadThenSrc.includes('notePdpSavedObservation'), 'load fulfillment records saved observations');
    assert(/if\s*\(\s*!active\s*\)\s*return;/.test(loadThenSrc), 'load fulfillment checks active only');
    assert(
      !/if\s*\([^)]*panelDismissed[^)]*\)\s*return/.test(loadThenSrc),
      'saved observations are not gated on panelDismissed'
    );
  }
  assert(!/panelExpanded\s*=\s*true/.test(startPdpSrc), 'startPdp never force-expands');
  const renderPanelSrc = pdpSrc.slice(pdpSrc.indexOf('function renderPanel(product)'), pdpSrc.indexOf('function teardownPdp'));
  assert(!/panelExpanded\s*=\s*true/.test(renderPanelSrc), 'renderPanel never auto-expands on load');
  assert(renderPanelSrc.includes('panelExpanded'), 'renderPanel branches on remembered expand state');
  assert(renderPanelSrc.includes('panelDismissed'), 'renderPanel skips after close');
  const cssSrc = fs.readFileSync(path.join(ext, 'content.css'), 'utf8');
  assert(cssSrc.includes('#csi-pdp-panel.csi-pdp-tab') || cssSrc.includes("[data-csi-pdp-tab='1']"), 'CSS styles collapsed tab');
  assert(cssSrc.includes("data-csi-tab-slot='bottom-left'"), 'CSS supports bottom-left slot');
  assert(cssSrc.includes("data-csi-tab-slot='top-right'"), 'CSS supports top-right slot');
  assert(cssSrc.includes("data-csi-tab-slot='top-left'"), 'CSS supports top-left slot');
  assert(cssSrc.includes('.csi-pdp-tab-lead'), 'CSS keeps lead untruncated');
  assert(cssSrc.includes('.csi-pdp-tab-status'), 'CSS allows status ellipsis');
  assert(cssSrc.includes('.csi-pdp-tab-terp'), 'CSS allows terpene ellipsis');
  assert(cssSrc.includes('max-height: calc(100vh - 96px)'), 'CSS caps expanded height under top offset');
  assert(pdpSrc.includes('mutationTouchesHostChrome') || pdpSrc.includes('childList: true'), 'mutation watch stays childList-scoped');
  assert(!/characterData:\s*true/.test(pdpSrc), 'placement observer does not watch characterData');
}

// Compare tray terpene overlap (v1.3.8) — free, quiet empty/error, no brand or effects copy
const COPY = CSI.ui.TERP_OVERLAP_COPY;
const overlapCopy = Object.values(COPY).join(' ');
assert(COPY.title === 'Terpene overlap', 'overlap title');
assert(!/sunnyside|zen\s*leaf|zenleaf|terravida/i.test(overlapCopy), 'no retailer brand in overlap copy');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(overlapCopy),
  'no medical or effects claims in overlap copy'
);
const uiSrc = fs.readFileSync(path.join(ext, 'lib/csi-ui.js'), 'utf8');
const overlapSrc = uiSrc.slice(uiSrc.indexOf('const TERP_OVERLAP_COPY'), uiSrc.indexOf('async function copyText'));
assert(overlapSrc.includes('function summarizeTerpeneOverlap'), 'overlap summary lives in ui');
assert(!/openUpgrade|features\?\s*\.\s*can|hasPro\(/.test(overlapSrc), 'overlap is not a Pro gate');
assert(!overlapSrc.includes('csi-status-error'), 'overlap does not use the error banner');
assert(uiSrc.includes('renderTerpeneOverlap(container, productData)'), 'sidebar renders overlap above the table');
const featuresSrc = fs.readFileSync(path.join(ext, 'lib/csi-features.js'), 'utf8');
assert(/compareTray:\s*true/.test(featuresSrc), 'compare stays free');

const sharedPair = CSI.ui.summarizeTerpeneOverlap([
  {
    name: 'Alpha',
    status: 'ok',
    terpenes: [
      { name: 'Limonene', percentage: 0.4 },
      { name: 'Myrcene', percentage: 0.2 }
    ]
  },
  { name: 'Beta', status: 'ok', terpenes: { limonene: '0.5%', Pinene: 0.1 } }
]);
assert(sharedPair.shared.length === 1 && sharedPair.shared[0] === 'Limonene', `shared ${sharedPair.shared}`);
assert(
  sharedPair.unique.some((u) => u.name === 'Beta-Myrcene' && u.label === 'Limonene 0.4% · Alpha'),
  'unique myrcene on first pick uses chem lead plus name'
);
assert(
  sharedPair.unique.some((u) => u.name === 'Alpha-Pinene' && u.label === 'Limonene 0.5% · Beta'),
  'unique pinene on second pick uses chem lead plus name'
);
assert(sharedPair.note === '', 'no empty note when a terpene is shared');

const partial = CSI.ui.summarizeTerpeneOverlap([
  { name: 'A', status: 'ok', terpenes: { Limonene: 1, Myrcene: 0.2, Pinene: 0.1 } },
  { name: 'B', status: 'ok', terpenes: { Limonene: 0.4, Myrcene: 0.3 } },
  { name: 'C', status: 'ok', terpenes: { Limonene: 0.2 } }
]);
assert(partial.shared.join(',') === 'Limonene', 'three-pick shared is limonene only');
assert(
  partial.partial.some((p) => p.name === 'Beta-Myrcene' && p.count === 2 && p.total === 3),
  'myrcene is on some, not shared'
);
assert(partial.unique.some((u) => u.name === 'Alpha-Pinene' && u.label === 'Limonene 1% · A'), 'pinene only on one uses chem lead plus name');

const totalsOnly = CSI.ui.summarizeTerpeneOverlap([
  { name: 'A', status: 'ok', terpenes: { 'Total Terpenes': 1.2 } },
  { name: 'B', status: 'empty', terpenes: { 'Total Terpenes': 0 } }
]);
assert(totalsOnly.shared.length === 0 && totalsOnly.unique.length === 0, 'total-only is not a named terpene');
assert(totalsOnly.note === COPY.noneNamed, 'quiet note when nothing named is listed');

assert(
  CSI.ui.summarizeTerpeneOverlap([{ name: 'A', status: 'ok', terpenes: { Limonene: 1 } }]).note ===
    COPY.needAnother,
  'one pick asks for another, quietly'
);
assert(
  CSI.ui.summarizeTerpeneOverlap([
    { name: 'A', status: 'error', terpenes: { Limonene: 1 }, url: 'https://www.sunnyside.shop/product/1' },
    { name: 'B', status: 'error', fetchError: 'Fetch failed https://zenleafdispensaries.com/x' }
  ]).note === COPY.allFailed,
  'all failed stays a calm note and does not echo urls'
);

const mixed = CSI.ui.summarizeTerpeneOverlap([
  { name: 'A', status: 'ok', terpenes: { Limonene: 1, Myrcene: 0.2 } },
  { name: 'B', status: 'ok', terpenes: { Limonene: 0.4 } },
  { name: 'C', status: 'error', url: 'https://www.sunnyside.shop/product/9', terpenes: { Pinene: 1 } }
]);
assert(mixed.shared.includes('Limonene'), 'shared ignores the failed pick');
assert(!mixed.unique.some((u) => u.name === 'Alpha-Pinene'), 'failed pick terpenes are not unique');
assert(mixed.unique.some((u) => u.name === 'Beta-Myrcene' && u.label === 'Limonene 1% · A'), 'unique among loaded picks uses chem lead plus name');
assert(mixed.note === COPY.oneFailed, 'quiet note that overlap uses loaded picks');
assert(!/sunnyside|zenleaf/i.test(mixed.note), 'failed note has no retailer host');

const noCommon = CSI.ui.summarizeTerpeneOverlap([
  { name: 'A', status: 'ok', terpenes: { Limonene: 0 } },
  { name: 'B', status: 'ok', terpenes: { Limonene: 0.4, Myrcene: 0.2 } }
]);
assert(!noCommon.shared.includes('Limonene'), 'zero percent is not shared');
assert(noCommon.note === COPY.noneShared, 'quiet note when nothing is in common');

// Deal vs category median (v1.3.9) — real price + real median only; dealBadges stays Pro
assert(CSI.MIN_CATEGORY_PRICE_SAMPLE === 3, 'median needs at least 3 listed prices');
assert(CSI.categoryKeyFromPath('/products/flower') === 'flower', 'sunnyside category path');
assert(CSI.categoryKeyFromPath('/product/abc') === null, 'pdp url is not a category');
assert(CSI.categoryKeyFromPath('/locations/abington/medical-menu/menu') === null, 'mixed menu is not one category');
assert(
  CSI.categoryKeyFromPath('/locations/malvern/recreational-menu/menu/flower-709/savvy-x') === 'flower',
  'menu product path yields flower'
);
assert(CSI.categoryKeyFromPath('/products/all') === null, 'all is not a category bucket');
assert(CSI.positivePrice(null) === null && CSI.positivePrice(0) === null && CSI.positivePrice('nope') === null, 'missing price stays missing');
assert(CSI.positivePrice('32.50') === 32.5, 'numeric string price is accepted');

const thin = CSI.summarizeCategoryPriceMedians([
  { categoryKey: 'flower', price: 40, url: 'https://example.test/a' },
  { categoryKey: 'flower', price: 50, url: 'https://example.test/b' }
]);
assert(Object.keys(thin).length === 0, 'two prices is not a median');
assert(CSI.dealVsCategoryMedian(40, 50, 2) === null, 'short sample does not flag');
assert(CSI.dealVsCategoryMedian(null, 50, 5) === null, 'missing price does not flag');
assert(CSI.dealVsCategoryMedian(40, null, 5) === null, 'missing median does not flag');
assert(CSI.dealVsCategoryMedian(40, 40, 5) === null, 'price equal to median is not a deal');
assert(CSI.dealVsCategoryMedian(55, 40, 5) === null, 'price above median is not a deal');

const medians = CSI.summarizeCategoryPriceMedians([
  { categoryKey: 'flower', price: 10, url: 'https://example.test/1' },
  { categoryKey: 'flower', price: 10, url: 'https://example.test/1' },
  { categoryKey: 'flower', price: 30, url: 'https://example.test/2' },
  { categoryKey: 'flower', price: 50, url: 'https://example.test/3' },
  { categoryKey: 'vapes', price: 20 },
  { categoryKey: '', price: 5 },
  { categoryKey: 'edibles', price: null }
]);
assert(medians.flower.sampleCount === 3, 'duplicate url counts once');
assert(medians.flower.median === 30, `flower median ${medians.flower && medians.flower.median}`);
assert(!medians.vapes, 'one vape price is omitted');
assert(!medians.edibles, 'missing edible price is omitted');
const below = CSI.dealVsCategoryMedian(10, medians.flower.median, medians.flower.sampleCount);
assert(below && below.price === 10 && below.categoryMedian === 30 && below.sampleCount === 3, 'below median flag uses the scraped numbers');
const even = CSI.medianOfPrices([10, 20, 30, 40]);
assert(even === 25, `even median ${even}`);

const dealCopy = Object.values(CSI.ui.DEAL_VS_MEDIAN_COPY).join(' ');
assert(CSI.ui.DEAL_VS_MEDIAN_COPY.badge === 'Below median', 'badge label');
assert(!/sunnyside|zen\s*leaf|zenleaf|terravida/i.test(dealCopy), 'no retailer brand in median copy');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(dealCopy),
  'no medical or effects claims in median copy'
);
assert(!/%/.test(dealCopy), 'copy does not invent a percent off');
assert(CSI.ui.buildDealVsMedianBadge(null) === '', 'no badge without a flag');
assert(CSI.ui.buildDealVsMedianBadge({ price: 10, categoryMedian: 30, sampleCount: 2 }) === '', 'no badge on a short sample');
assert(CSI.ui.buildDealVsMedianStrip(null) === '', 'no strip without a flag');
const badgeHtml = CSI.ui.buildDealVsMedianBadge(below);
assert(badgeHtml.includes('data-csi-deal-median="1"'), 'median badge marker');
assert(badgeHtml.includes('Below median'), 'median badge text');
assert(badgeHtml.includes('Listed $10.00') && badgeHtml.includes('median $30.00') && badgeHtml.includes('3 listed prices'), 'title repeats real figures only');
assert(!/% off|save \$/i.test(badgeHtml), 'badge does not invent savings');
const stripHtml = CSI.ui.buildDealVsMedianStrip(below);
assert(stripHtml.includes('csi-deal-median') && stripHtml.includes(CSI.ui.DEAL_VS_MEDIAN_COPY.strip), 'pdp strip');

const medianProduct = {
  cannabinoids: { THC: 22 },
  belowCategoryMedian: below,
  onSale: true,
  dollarsPerMg: 0.12
};
sandbox.CSI.features = { can: (id) => id === 'dealBadges' };
const proChips = CSI.ui.buildListingBadgeChips({ product: medianProduct, status: 'ok' });
assert(proChips.join('').includes('data-csi-deal-median="1"'), 'pro listing shows median badge');
assert(proChips.join('').includes('THC'), 'pro chem badge still renders');
sandbox.CSI.features = { can: () => false };
const freeChips = CSI.ui.buildListingBadgeChips({ product: medianProduct, status: 'ok' });
assert(!freeChips.join('').includes('data-csi-deal-median'), 'free omits median badge');
assert(!freeChips.join('').includes('>Sale<'), 'free still omits sale badge');
assert(freeChips.join('').includes('THC 22.0%'), 'free chem badge is not gated by deals');
delete sandbox.CSI.features;

const refreshSrc = listingSrc.slice(
  listingSrc.indexOf('async function refreshCategoryDealFlags'),
  listingSrc.indexOf('function normalizeCompareUrl')
);
assert(refreshSrc.includes('summarizeCategoryPriceMedians'), 'listing median is computed from card prices');
assert(refreshSrc.includes("can?.('dealBadges')"), 'median flag stays behind dealBadges');
assert(refreshSrc.includes('csiEnriching'), 'in-flight cards keep their loading badges');
assert(refreshSrc.includes('stillEnriching'), 'menu median is saved after listing prices settle');
assert(!/openUpgrade/.test(refreshSrc), 'missing median does not nag to upgrade');
assert(pdpSrc.includes('buildDealVsMedianBadge'), 'pdp uses the shared badge');
assert(pdpSrc.includes('buildDealVsMedianStrip'), 'pdp strip');
assert(pdpSrc.includes("can?.('dealBadges')"), 'pdp median stays behind dealBadges');
const attachSrc = pdpSrc.slice(pdpSrc.indexOf('async function attachDealVsMedian'), pdpSrc.indexOf('function clearPdpBuyboxChemInject'));
assert(attachSrc.includes('loadCategoryMedians'), 'pdp reads a saved menu median');
assert(!/openUpgrade/.test(attachSrc), 'pdp omit path has no upgrade wall');
const featuresSrcDeal = fs.readFileSync(path.join(ext, 'lib/csi-features.js'), 'utf8');
assert(/dealBadges:\s*true/.test(featuresSrcDeal), 'dealBadges remains a pro feature');
assert(/basicBadges:\s*true/.test(featuresSrcDeal), 'basic chem badges remain free');
const gatesSrc = fs.readFileSync(path.join(root, 'web', 'lib', 'feature-gates.ts'), 'utf8');
assert(gatesSrc.includes("'dealBadges'"), 'landing gates still list dealBadges');
assert(gatesSrc.includes('basicBadges'), 'landing gates still list basicBadges as free');

// Provenance strip (v1.3.10) — only fields the adapter payload actually has
assert(CSI.readProvenance(null) === null, 'missing payload is not provenance');
assert(
  CSI.readProvenance({
    labTests: { displayThc: { label: 'THC', value: [20.1, 22.4] }, thc: { label: 'THCA' } },
    sourceUrl: 'https://cdn.example/photo.png',
    brand: { name: 'Savvy' },
    startDate: '2024-01-01',
    endDate: '2024-02-01',
    updated_ago: '2 days ago',
    created_ago: '1 hour ago',
    exp_date: '2027-01-01'
  }) === null,
  'potency label, image url, brand, promo date, relative time, and expiration are not provenance'
);
assert(CSI.readProvenance({ source_sku: '   ' }) === null, 'blank menu source is omitted');
assert(CSI.readProvenance({ source_sku: 'Sunnyside' }) === null, 'retailer name is not a menu source');
assert(CSI.readProvenance({ labName: 'Zen Leaf' }) === null, 'retailer name is not a lab');
assert(CSI.readProvenance({ mfg_date: 'not-a-date' }) === null, 'unparseable date is omitted');
assert(CSI.readProvenance({ mfg_date: '2025-02-31' }) === null, 'impossible calendar date is omitted');
assert(CSI.scrapeProvenanceFromHtml('displayThc\\":{\\"label\\":\\"THC\\"}') === null, 'scraped potency label is not a lab');
assert(
  CSI.scrapeProvenanceFromHtml('sourceUrl\\":\\"https://cdn.example/a.png\\"') === null,
  'scraped image sourceUrl is not a menu source'
);
assert(CSI.scrapeProvenanceFromHtml('startDate\\":\\"2024-01-01\\"') === null, 'scraped promo start is not a timestamp');

const packaged = CSI.readProvenance({
  source_sku: 'SKU-9',
  mfg_date: '2026-03-04',
  labTests: { displayThc: { label: 'THC', value: [80] } }
});
assert(packaged && packaged.source === 'SKU-9', 'sunnyside source_sku is the menu source');
assert(packaged.timestamp === '2026-03-04' && packaged.timestampKind === 'packaged', 'mfg_date is packaged, not tested');
assert(!packaged.lab, 'potency label did not become a lab');

const tested = CSI.readProvenance({
  labTests: {
    displayThc: { label: 'THCA', value: [22] },
    testedAt: '2025-12-01T15:04:00Z',
    labName: 'Keystone Lab'
  },
  startDate: '2020-01-01',
  sourceUrl: 'https://cdn.example/a.png',
  brand: { name: 'Savvy' }
});
assert(tested && tested.lab === 'Keystone Lab', 'lab name comes from labTests.labName');
assert(tested.timestamp === '2025-12-01' && tested.timestampKind === 'tested', 'testedAt keeps the calendar date');
assert(!tested.source, 'image sourceUrl and brand are not a menu source');

const preferTested = CSI.mergeProvenance(
  { source_sku: 'SKU-9', mfg_date: '2026-03-04' },
  { testedAt: '2025-11-02', labName: 'Keystone Lab' }
);
assert(preferTested.source === 'SKU-9' && preferTested.lab === 'Keystone Lab', 'merge keeps source and lab');
assert(preferTested.timestamp === '2025-11-02' && preferTested.timestampKind === 'tested', 'a real test date wins over packaged');
assert(CSI.mergeProvenance(null, null) === null, 'merge of nothing is nothing');

const embedded = CSI.scrapeProvenanceFromHtml(
  'prefix labTests\\":{\\"labName\\":\\"Keystone Lab\\",\\"testedAt\\":\\"2025-11-02\\",\\"label\\":\\"THC\\"} tail'
);
assert(embedded && embedded.lab === 'Keystone Lab' && embedded.timestampKind === 'tested', 'escaped payload lab and test date');
const syEmbedded = CSI.adapters.sunnyside.parseProductHtml(
  '<html><body><h1>Widget</h1><script>{"source_sku":"SKU-9","mfg_date":"2026-03-04"}</script><p>THC: 1%</p></body></html>',
  'https://www.sunnyside.shop/product/1'
);
assert(syEmbedded.provenance && syEmbedded.provenance.source === 'SKU-9', 'sunnyside html keeps source_sku when present');
assert(syEmbedded.provenance.timestampKind === 'packaged', 'sunnyside html mfg_date is packaged');
const zlEmbedded = CSI.adapters.zenleaf.parseProductHtml(
  '<script>labTests\\":{\\"thc\\":{\\"value\\":[10],\\"unitAbbr\\":\\"%\\"},\\"labName\\":\\"Keystone Lab\\",\\"testedAt\\":\\"2025-11-02\\"},\\"saleType\\":\\"Both\\"</script>',
  'https://zenleafdispensaries.com/locations/malvern/recreational-menu/menu/flower-709/x-1'
);
assert(zlEmbedded.provenance && zlEmbedded.provenance.lab === 'Keystone Lab', 'zenleaf html lab name when the key exists');
assert(zlEmbedded.provenance.timestamp === '2025-11-02', 'zenleaf html testedAt when the key exists');

const provCopy = Object.values(CSI.ui.PROVENANCE_COPY).join(' ');
assert(CSI.ui.PROVENANCE_COPY.source === 'Menu source', 'generic menu source label');
assert(CSI.ui.PROVENANCE_COPY.lab === 'Lab', 'generic lab label');
assert(!/sunnyside|zen\s*leaf|zenleaf|terravida|savvy/i.test(provCopy), 'no retailer or product brand in provenance copy');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(provCopy),
  'no medical or effects claims in provenance copy'
);
assert(CSI.ui.buildProvenanceStrip(null) === '', 'no strip when provenance is missing');
assert(CSI.ui.buildProvenanceStrip({ source_sku: '   ' }) === '', 'no strip for a blank source');
const sourceOnly = CSI.ui.buildProvenanceStrip({ source_sku: 'SKU-9' });
assert(sourceOnly.includes('data-csi-provenance="1"') && sourceOnly.includes('Menu source SKU-9'), 'pdp shows menu source');
assert(!sourceOnly.includes('Lab') && !sourceOnly.includes('Tested') && !sourceOnly.includes('Packaged'), 'absent lab and date are omitted');
assert(CSI.ui.buildProvenanceListingNote({ source_sku: 'SKU-9' }) === '', 'listing stays quiet for source id alone');
const listingNote = CSI.ui.buildProvenanceListingNote(packaged);
assert(listingNote.includes('csi-provenance-listing'), 'listing note when a date is present');
assert(listingNote.includes('Menu source SKU-9') && listingNote.includes('Packaged 2026-03-04'), 'quiet line can include source with the date');
assert(!listingNote.includes('Tested'), 'packaged date is not called a test');
const labStrip = CSI.ui.buildProvenanceStrip(tested);
assert(labStrip.includes('Lab Keystone Lab') && labStrip.includes('Tested 2025-12-01'), 'lab and test date on the strip');
assert(!/sunnyside|zenleaf|savvy|https?:/i.test(labStrip), 'strip does not echo a brand or image url');
assert(!/>Sale</.test(labStrip) && !/badge/.test(labStrip), 'provenance is not a deal badge');

const provUi = uiSrc.slice(uiSrc.indexOf('const PROVENANCE_COPY'), uiSrc.indexOf('let tooltipEl'));
assert(!/features\?\s*\.\s*can|hasPro\(|openUpgrade|dealBadges/.test(provUi), 'provenance is not a Pro gate');
assert(pdpSrc.includes('buildProvenanceStrip(product.provenance)'), 'pdp panel renders the strip');
assert(pdpSrc.includes('clearPdpBuyboxChemInject'), 'provenance does not move chem into the buy column');
const renderBadgesNow = listingSrc.slice(
  listingSrc.indexOf('function renderBadges'),
  listingSrc.indexOf('async function enrichCard')
);
assert(renderBadgesNow.includes('buildProvenanceListingNote'), 'listing note is separate from chem chips');
assert(!renderBadgesNow.includes('buildWhatSageAddsChip'), 'listing badges stay chem-only plus quiet provenance');
const badgeFn = uiSrc.slice(uiSrc.indexOf('function buildListingBadgeChips'), uiSrc.indexOf('function buildTooltipContent'));
assert(!badgeFn.includes('buildProvenance') && !badgeFn.includes('data-csi-provenance'), 'provenance is not a colored card badge');

const bridgeSrc = fs.readFileSync(path.join(ext, 'bridge.js'), 'utf8');
const bridgeProv = bridgeSrc.slice(bridgeSrc.indexOf('function provenanceRaw'), bridgeSrc.indexOf('function summarizeSunnyside'));
assert(bridgeProv.includes('source_sku') && bridgeProv.includes('mfg_date'), 'bridge forwards sunnyside source and packaged date');
assert(bridgeProv.includes('labName') && bridgeProv.includes('testedAt'), 'bridge forwards lab name and test date when present');
assert(!bridgeProv.includes('displayThc') && !bridgeProv.includes('sourceUrl'), 'bridge does not treat potency or image urls as provenance');
assert(!/startDate|updated_ago|exp_date|brand/.test(bridgeProv), 'bridge does not forward promo, relative, expiry, or brand fields');

// Preference match on the floating PDP (v1.3.11) — same tasteMap gate, quiet when empty
const prefCopy = Object.values(CSI.ui.PREFERENCE_MATCH_COPY).join(' ');
assert(CSI.ui.PREFERENCE_MATCH_COPY.chip === 'Preference match', 'chip label');
assert(!/sunnyside|zen\s*leaf|zenleaf|terravida|savvy/i.test(prefCopy), 'no retailer brand in preference copy');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(prefCopy),
  'no medical or effects claims in preference copy'
);
const prefUi = uiSrc.slice(uiSrc.indexOf('const PREFERENCE_MATCH_COPY'), uiSrc.indexOf('function exportCompareJson'));
assert(prefUi.includes("can?.('tasteMap')"), 'preference panel uses the tasteMap gate');
assert(!/openUpgrade/.test(prefUi), 'preference panel has no upgrade control');
assert(prefUi.includes('function summarizePreferenceMatch'), 'quiet summary lives with the panel');

const seed = JSON.parse(fs.readFileSync(path.join(ext, 'data/default-taste-map.json'), 'utf8'));
assert(seed.preferredTerpenes && seed.preferredTerpenes.Limonene > 0, 'seed prefs include limonene');
assert(CSI.ui.summarizePreferenceMatch({ terpenes: { Limonene: 0.4 } }, { preferredTerpenes: {} }) === null, 'no prefs stays quiet');
assert(
  CSI.ui.summarizePreferenceMatch(
    { terpenes: { 'Total Terpenes': 2.4 } },
    { preferredTerpenes: { Limonene: 0.9 }, minMatchScore: 0 }
  ) === null,
  'total terpenes alone is not overlap'
);
assert(
  CSI.ui.summarizePreferenceMatch(
    { terpenes: { Limonene: 0.1 } },
    { preferredTerpenes: { Limonene: 1 }, minMatchScore: 0.9, preferHighTotalTerps: false }
  ) === null,
  'score under the saved minimum stays quiet'
);
const matched = CSI.ui.summarizePreferenceMatch(
  { terpenes: [{ name: 'Limonene', percentage: 0.55 }, { name: 'Myrcene', percentage: 0.2 }] },
  {
    preferredTerpenes: { Limonene: 0.95, 'Beta-Myrcene': 0.4, Linalool: 0.8 },
    avoidTerpenes: ['myrcene'],
    minMatchScore: 0.2,
    preferHighTotalTerps: false
  }
);
assert(matched && matched.overlaps[0].name === 'Limonene', 'overlap lists a preferred terpene that is present');
assert(matched.overlaps.some((row) => row.name === 'Beta-Myrcene'), 'myrcene alias counts as overlap');
assert(!matched.overlaps.some((row) => row.name === 'Linalool'), 'a preferred terpene that is absent is omitted');
assert(matched.avoid.some((row) => row.name === 'Beta-Myrcene'), 'avoid list only names a terpene that is listed');

sandbox.CSI.features = { can: () => false };
assert(CSI.ui.buildPreferenceMatchPanel({ terpenes: { Limonene: 0.55 } }, seed) === '', 'gate off renders nothing');
sandbox.CSI.features = { can: (id) => id === 'tasteMap' };
const prefHtml = CSI.ui.buildPreferenceMatchPanel(
  { terpenes: { Limonene: 0.55, Myrcene: 0.2 } },
  {
    preferredTerpenes: { Limonene: 0.95, Linalool: 0.2 },
    avoidTerpenes: ['Myrcene'],
    minMatchScore: 0.2,
    preferHighTotalTerps: false
  }
);
assert(prefHtml.includes('data-csi-pref-match="1"'), 'panel marker');
assert(prefHtml.includes('Preference match'), 'chip copy');
assert(prefHtml.includes('data-csi-terp="Limonene"'), 'overlapping terpene is tappable');
assert(prefHtml.includes('Also on your avoid list'), 'avoid line only when that terpene is listed');
assert(!/sunnyside|zenleaf|terravida|Upgrade/i.test(prefHtml), 'panel has no retailer name or upgrade control');
assert(
  CSI.ui.buildPreferenceMatchPanel({ terpenes: { Pinene: 0.2 } }, { preferredTerpenes: { Linalool: 1 }, minMatchScore: 0 }) === '',
  'no chem overlap renders nothing'
);
delete sandbox.CSI.features;

const prefAttach = pdpSrc.slice(pdpSrc.indexOf('async function attachPreferenceMatch'), pdpSrc.indexOf('async function attachDealVsMedian'));
assert(prefAttach.includes("can?.('tasteMap')"), 'pdp match uses tasteMap');
assert(prefAttach.includes('loadTasteMap'), 'pdp reads saved taste map');
assert(!/openUpgrade/.test(prefAttach), 'missing match does not nag to upgrade');
assert(pdpSrc.includes('buildPreferenceMatchPanel(product, product.tasteMap)'), 'floating panel mounts the match');
assert(!pdpSrc.includes('Map match ${'), 'pdp no longer uses the ungated percent badge');
assert(pdpSrc.includes('clearPdpBuyboxChemInject'), 'preference match stays out of the buy column');
const featuresSrcPref = fs.readFileSync(path.join(ext, 'lib/csi-features.js'), 'utf8');
const storageSrc = fs.readFileSync(path.join(ext, 'lib/csi-storage.js'), 'utf8');
assert(/tasteMap:\s*true/.test(featuresSrcPref), 'tasteMap stays the existing gate');
assert(!/preferenceMatch:/.test(featuresSrcPref), 'no second gate for the product-page match');

// Similar-by-chem same menu (v1.3.15) — cosine of listed chem, cached neighbors, Free
assert(CSI.SIMILAR_CHEM_MAX_NEIGHBORS === 3, 'at most three neighbors');
assert(CSI.SIMILAR_CHEM_MIN_SCORE === 0.4, 'cosine floor');
const similarCopy = Object.values(CSI.ui.SIMILAR_CHEM_COPY).join(' ');
assert(CSI.ui.SIMILAR_CHEM_COPY.title === 'Nearby chem on this menu', 'similar title');
assert(/cannabinoids and terpenes/.test(CSI.ui.SIMILAR_CHEM_COPY.lead), 'lead names listed chem');
assert(!/sunnyside|zen\s*leaf|zenleaf|terravida|savvy/i.test(similarCopy), 'no retailer brand in similar copy');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria|strain)\b/i.test(
    similarCopy
  ),
  'no medical, effects, or strain-name framing in similar copy'
);

const flowerA = {
  url: 'https://www.sunnyside.shop/product/a',
  name: 'Alpha Label',
  cannabinoids: { THC: 22 },
  terpenes: [
    { name: 'Limonene', percentage: 0.55 },
    { name: 'Myrcene', percentage: 0.2 }
  ]
};
const flowerB = {
  url: 'https://www.sunnyside.shop/product/b',
  name: 'Beta Label',
  cannabinoids: { THC: 21 },
  terpenes: { Limonene: 0.5, Myrcene: 0.18, Pinene: 0.05 }
};
const flowerFar = {
  url: 'https://www.sunnyside.shop/product/c',
  name: 'Far',
  cannabinoids: { THC: 8 },
  terpenes: { Linalool: 0.9 }
};
const otherHost = {
  url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-1/x',
  cannabinoids: { THC: 22 },
  terpenes: { Limonene: 0.55, Myrcene: 0.2 }
};
const rankedNear = CSI.rankSimilarByChem(flowerA, [flowerB, flowerFar, otherHost, flowerA], {
  host: 'www.sunnyside.shop',
  origin: 'https://www.sunnyside.shop'
});
assert(rankedNear.neighbors.length === 1, `one same-menu neighbor ${rankedNear.neighbors.length}`);
assert(rankedNear.neighbors[0].url.endsWith('/product/b'), 'closest chem wins');
assert(rankedNear.neighbors[0].sharedTerpenes.includes('Limonene'), 'shared named terp');
assert(rankedNear.neighbors[0].score >= CSI.SIMILAR_CHEM_MIN_SCORE, 'score at or above floor');
assert(!rankedNear.neighbors.some((n) => /zenleaf/i.test(n.url)), 'other host excluded');

const noShared = CSI.rankSimilarByChem(flowerA, [flowerFar], {
  host: 'www.sunnyside.shop'
});
assert(noShared.neighbors.length === 0, 'no shared named terp is not a neighbor');

const cannOnly = CSI.rankSimilarByChem(
  { url: 'https://www.sunnyside.shop/product/t1', cannabinoids: { THC: 20 } },
  [
    { url: 'https://www.sunnyside.shop/product/t2', cannabinoids: { THC: 21 } },
    { url: 'https://www.sunnyside.shop/product/t3', cannabinoids: { THC: 40 } }
  ],
  { host: 'www.sunnyside.shop' }
);
assert(cannOnly.neighbors.length === 1 && cannOnly.neighbors[0].url.endsWith('/t2'), 'THC-near cannabinoid-only neighbor');

const cannTotals = CSI.rankSimilarByChem(
  { url: 'https://www.sunnyside.shop/product/u1', terpenes: { 'Total Terpenes': 2.1 }, cannabinoids: { THC: 20 } },
  [{ url: 'https://www.sunnyside.shop/product/u2', terpenes: { 'Total Terpenes': 2.0 }, cannabinoids: { THC: 21 } }],
  { host: 'www.sunnyside.shop' }
);
assert(cannTotals.neighbors.length === 1, 'total-only terps fall back to THC nearness');

assert(
  CSI.readThcPercent({ THCA: 30, THC: 22, totalTHC: 26 }) === 30,
  'listing readThcPercent still prefers THCA'
);
assert(
  CSI.readListedThcPercent({ THCA: 30, THC: 22, totalTHC: 26 }) === 22,
  'similar-by-chem prefers listed THC over THCA'
);
const mixedVec = CSI.chemSimilarityVector({ cannabinoids: { THCA: 30, THC: 22 } });
assert(Math.abs(mixedVec.THC - 0.22) < 1e-9, 'vector uses listed THC when THCA is also present');
assert(
  Math.abs(CSI.chemSimilarityVector({ cannabinoids: { THCA: 30, totalTHC: 26 } }).THC - 0.26) < 1e-9,
  'vector uses totalTHC when THC is absent'
);
assert(
  Math.abs(CSI.chemSimilarityVector({ cannabinoids: { THCA: 30 } }).THC - 0.3) < 1e-9,
  'THCA-only menus still get a THC dimension'
);
const thcNotThca = CSI.rankSimilarByChem(
  { url: 'https://www.sunnyside.shop/product/m1', cannabinoids: { THC: 22, THCA: 8 } },
  [
    { url: 'https://www.sunnyside.shop/product/m2', cannabinoids: { THC: 21, THCA: 40 } },
    { url: 'https://www.sunnyside.shop/product/m3', cannabinoids: { THC: 8, THCA: 8 } }
  ],
  { host: 'www.sunnyside.shop' }
);
assert(
  thcNotThca.neighbors.length === 1 && thcNotThca.neighbors[0].url.endsWith('/m2'),
  'cannabinoid-only nearness uses listed THC, not THCA'
);

const invent = CSI.chemSimilarityVector({ cannabinoids: {}, terpenes: {} });
assert(Object.keys(invent).length === 0, 'missing chem is not a guessed vector');

assert(
  CSI.rankSimilarByChem({ status: 'empty', ...flowerA }, [flowerB]).neighbors.length === 0,
  'empty anchor has no neighbors'
);

sandbox.CSI.features = { can: () => false };
assert(CSI.ui.buildSimilarByChemPanel({ similarByChem: rankedNear }) === '', 'gate off renders nothing');
sandbox.CSI.features = { can: (id) => id === 'similarByChem' };
const similarHtml = CSI.ui.buildSimilarByChemPanel({ similarByChem: rankedNear });
assert(similarHtml.includes('data-csi-similar-chem="1"'), 'similar panel marker');
assert(similarHtml.includes('Nearby chem on this menu'), 'title copy');
assert(similarHtml.includes('Limonene'), 'chem label in row');
assert(similarHtml.includes('Beta Label'), 'name is secondary');
assert(similarHtml.indexOf('Limonene') < similarHtml.indexOf('Beta Label'), 'chem before name');
assert(!/Upgrade|openUpgrade/i.test(similarHtml), 'similar panel has no upgrade control');
assert(
  CSI.ui.buildSimilarByChemPanel({ similarByChem: { neighbors: [], note: CSI.ui.SIMILAR_CHEM_COPY.tooFew } }).includes(
    'csi-similar-chem-note'
  ),
  'too few is a calm note'
);
assert(CSI.ui.buildSimilarByChemPanel({ similarByChem: { neighbors: [] } }) === '', 'empty without note is omitted');
delete sandbox.CSI.features;

assert(/similarByChem:\s*true/.test(featuresSrcPref), 'similarByChem is free');
assert(!/const PRO_FEATURES = \{[^}]*similarByChem/s.test(featuresSrcPref), 'similarByChem is not Pro');
assert(gatesSrc.includes("'similarByChem'"), 'landing free gates list similarByChem');
assert(pdpSrc.includes('buildSimilarByChemPanel(product)'), 'floating panel mounts similar chem');
assert(pdpSrc.includes('attachSimilarByChem'), 'pdp attaches neighbors');
assert(pdpSrc.includes('listPdpCache'), 'pdp reads existing product cache');
const similarAttach = pdpSrc.slice(
  pdpSrc.indexOf('async function attachSimilarByChem'),
  pdpSrc.indexOf('async function attachCrossStoreSoftMatch')
);
assert(similarAttach.length > 0, 'attach exists');
assert(!/fetchProductDetails/.test(similarAttach), 'neighbors do not call fetchProductDetails');
assert(!/openUpgrade/.test(similarAttach), 'missing neighbors do not nag to upgrade');
assert(!/FETCH_PRODUCT_HTML|sendMessage/.test(similarAttach), 'neighbors do not fetch extra product HTML');
assert(listingSrc.includes('setPdpCache'), 'listing writes chem into the existing TTL cache');
assert(!listingSrc.includes('buildSimilarByChemPanel'), 'listing does not spam neighbor cards');
assert(storageSrc.includes('function listPdpCache'), 'storage lists cache by host');
assert(storageSrc.includes('CACHE_PREFIX'), 'neighbors reuse pdp cache keys');
const loadMediansSrc = storageSrc.slice(
  storageSrc.indexOf('async function loadCategoryMedians'),
  storageSrc.indexOf('async function saveCategoryMedians')
);
assert(/normalizeHostName\(snap\.host\)/.test(loadMediansSrc), 'category medians host is www-insensitive');
assert(storageSrc.includes('byHost'), 'category medians still migrate legacy byHost blobs');
assert(storageSrc.includes("KEYS.CATEGORY_MEDIANS + ':'"), 'category medians use a per-host storage key');
assert(storageSrc.includes('readMedianStore'), 'category medians migrate legacy flat snapshots');

// Chem-over-strain (v1.3.16) — Sage labels lead with listed chem; names stay secondary
assert(CSI.ui.STATUS_COPY.loading === 'Loading listed chemistry…', 'loading is chem, not profile');
assert(CSI.ui.STATUS_COPY.loadError === 'Could not load listed chemistry.', 'error is chem, not profile');
assert(CSI.ui.COMPARE_COPY.title === 'Chem comparison', 'compare title is chem-first');
assert(!/\bstrain\b/i.test(Object.values(CSI.ui.STATUS_COPY).join(' ')), 'status copy has no strain framing');
assert(!/\bstrain\b/i.test(Object.values(CSI.ui.COMPARE_COPY).join(' ')), 'compare copy has no strain framing');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(
    `${CSI.ui.STATUS_COPY.loading} ${CSI.ui.COMPARE_COPY.title}`
  ),
  'chem-over-strain copy has no medical or effects claims'
);
assert(CSI.ui.formatChemLead({}) === '', 'missing chem is omitted, not invented');
assert(CSI.ui.formatChemLead({ cannabinoids: { THC: 0 }, terpenes: { Limonene: 0 } }) === '', 'zero chem is omitted');
assert(
  CSI.ui.formatChemLead({
    name: 'Blue Dream',
    cannabinoids: { THC: 22 },
    terpenes: { Limonene: 0.55, Myrcene: 0.2 }
  }) === 'Limonene 0.55% · THC 22.0%',
  'chem lead is terp then THC'
);
assert(!/Blue Dream/.test(CSI.ui.formatChemLead({ name: 'Blue Dream', cannabinoids: { THC: 22 } })), 'lead excludes strain name');
const chemHeaderHtml = CSI.ui.buildChemOverStrainHeaderHtml({
  name: 'Beta Label',
  cannabinoids: { THC: 21 },
  terpenes: { Limonene: 0.5 }
});
assert(chemHeaderHtml.includes('csi-chem-lead') && chemHeaderHtml.includes('csi-chem-secondary'), 'header has chem then name');
assert(chemHeaderHtml.indexOf('Limonene') < chemHeaderHtml.indexOf('Beta Label'), 'compare header chem before name');
assert(CSI.ui.buildChemOverStrainHeaderHtml({ name: 'Only Name' }).includes('csi-chem-secondary'), 'name only is secondary');
assert(!CSI.ui.buildChemOverStrainHeaderHtml({ name: 'Only Name' }).includes('csi-chem-lead'), 'no invented chem lead');
assert(CSI.ui.buildTooltipContent({ status: 'loading' }).includes('Loading listed chemistry'), 'hover loading is listed chem');
assert(
  CSI.ui.formatChemLead({ cannabinoids: { THCA: 30 } }) === 'THCA 30.0%',
  'THCA-only lead is labeled THCA, not THC'
);
assert(
  CSI.ui.formatChemLead({ cannabinoids: { THC: 22, THCA: 30 } }) === 'THC 22.0%',
  'mixed listing prefers listed THC and does not rename THCA'
);
assert(
  CSI.ui.formatChemLead({ cannabinoids: { totalTHC: 26 } }) === 'Total THC 26.0%',
  'totalTHC-only lead keeps the total label'
);
assert(
  CSI.readListedThcDisplay({ THCA: 30, THC: 22 }).label === 'THC' &&
    CSI.readListedThcDisplay({ THCA: 30 }).label === 'THCA',
  'listed display labels match the published cannabinoid'
);

// Potency unit parse/format (#90) — mg stays mg; % stays %; never invent %
{
  const potMgUpper = CSI.parsePotency('100.00MG');
  assert(potMgUpper && potMgUpper.unit === 'mg' && potMgUpper.value === 100, 'parse 100.00MG');
  const potMgLower = CSI.parsePotency('250mg');
  assert(potMgLower && potMgLower.unit === 'mg' && potMgLower.value === 250, 'parse 250mg');
  const potPct = CSI.parsePotency('22.5%');
  assert(potPct && potPct.unit === 'percent' && potPct.value === 22.5, 'parse 22.5%');
  assert(CSI.parsePercent('100.00MG') == null, 'parsePercent drops mg (100.00MG)');
  assert(CSI.parsePercent('250mg') == null, 'parsePercent drops mg (250mg)');
  assert(CSI.parsePercent('22.5%') === 22.5, 'parsePercent keeps percent');
  assert(CSI.parsePercent(22.5) === 22.5, 'parsePercent keeps bare number as percent');
  const mixedStr = CSI.parsePotency('22.5% · pack 100mg');
  assert(
    mixedStr && mixedStr.unit === 'percent' && mixedStr.value === 22.5,
    'first unit wins when % and mg both appear'
  );
  const mixed = { THC: '100.00MG', CBD: '1.5%', CBN: '250mg', CBG: 0.4 };
  assert(CSI.parsePercent(mixed.THC) == null && CSI.parsePotency(mixed.THC).unit === 'mg', 'mixed THC is mg');
  assert(CSI.parsePercent(mixed.CBD) === 1.5, 'mixed CBD stays percent');
  assert(CSI.parsePotency(mixed.CBN).unit === 'mg' && CSI.parsePotency(mixed.CBN).value === 250, 'mixed CBN is mg');
  assert(CSI.parsePercent(mixed.CBG) === 0.4, 'mixed bare CBG is percent');
  const csvMg = CSI.ui.exportCompareCsv([{ name: 'T', cannabinoids: { THC: '100mg', CBD: '200mg' } }]);
  assert(/100mg/.test(csvMg) && /200mg/.test(csvMg), 'compare CSV keeps mg potency');
  const csvPct = CSI.ui.exportCompareCsv([{ name: 'F', cannabinoids: { THC: 22.5, CBD: 1.2 } }]);
  assert(/,22\.5,/.test(csvPct) && /,1\.2,/.test(csvPct), 'compare CSV keeps percent numbers');
  const csvRange = CSI.ui.exportCompareCsv([{ name: 'R', cannabinoids: { THC: '20.1–20.3%' } }]);
  assert(/20\.1–20\.3%/.test(csvRange), 'CSV export keeps THC rangeText');
  assert(CSI.parsePotency('20%–25%')?.rangeText === '20–25%', 'parsePotency dual-% range');
  assert(CSI.parsePotency('20%–25mg') == null, 'parsePotency rejects mixed-unit range');
  assert(
    CSI.dollarsPerMgThc(25, { THC: '100–200mg', THCA: 1 }, 1) == null,
    'mg-range THC does not fall back to percent $/mg'
  );
  assert(
    CSI.readThcMg({ THC: '100–200mg', THCA: '5mg' }) == null,
    'mg-range THC does not fall through to THCA mg'
  );
  assert(
    CSI.dollarsPerMgThc(20, { THC: '100–200mg', THCA: '5mg' }, 1) == null,
    'mg-range THC does not use THCA for $/mg'
  );
  assert(
    CSI.dollarsPerMgThc(40, { THC: '20–25%', THCA: '22%' }, 3.5) == null,
    'percent-range THC does not fall back to THCA $/mg'
  );
  assert(
    CSI.dollarsPerMgThc(40, { THC: '20–25%', THCA: '500mg' }, 3.5) == null,
    'percent-range THC does not fall through to THCA mg for $/mg'
  );
  assert(
    CSI.dollarsPerMgThc(40, { THC: '20–25%', totalTHC: '700mg' }, 3.5) == null,
    'percent-range THC does not fall through to totalTHC mg for $/mg'
  );
  assert(
    CSI.dollarsPerMgThc(40, { THC: '22%', totalTHC: '20–25%' }, 3.5) != null,
    'scalar preferred THC still allows $/mg despite lower-priority range'
  );
  assert(
    CSI.dollarsPerMgThc(25, { THC: '100mg' }, 1) === 0.25,
    'scalar mg THC still drives $/mg'
  );
  const fmtMg = CSI.ui.formatCannabinoids({ THC: '100.00MG', CBD: '200mg' });
  assert(/THC:\s*100\.00mg/.test(fmtMg) && !/THC:[^<]*%/.test(fmtMg), 'formatCannabinoids shows mg not %');
  assert(/CBD:\s*200\.00mg/.test(fmtMg), 'formatCannabinoids CBD mg');
  const fmtPct = CSI.ui.formatCannabinoids({ THC: '22.5%', CBD: 1.2 });
  assert(/THC:\s*22\.50%/.test(fmtPct) && /CBD:\s*1\.20%/.test(fmtPct), 'formatCannabinoids keeps percent');
  assert(
    CSI.ui.formatChemLead({ cannabinoids: { THC: '20.1–20.3%' } }) === 'THC 20.1–20.3%',
    'formatChemLead keeps labeled % range'
  );
  assert(
    CSI.ui.formatChemLead({ cannabinoids: { THC: '100mg' } }) === 'THC 100.0mg',
    'chem lead shows mg unit'
  );
  assert(
    CSI.ui.formatChemLead({ cannabinoids: { THC: 22.5 } }) === 'THC 22.5%',
    'chem lead keeps percent'
  );
  const mgBadge = CSI.ui
    .buildListingBadgeChips({ product: { cannabinoids: { THC: '100mg', CBD: '200mg' } }, status: 'ok' })
    .join('');
  assert(mgBadge.includes('THC 100.0mg') && !mgBadge.includes('100.0%'), 'listing badge uses mg not %');
  assert(mgBadge.includes('CBD 200.0mg') && !mgBadge.includes('200.0%'), 'listing CBD badge uses mg');
  const mgVec = CSI.chemSimilarityVector({ cannabinoids: { THC: '100mg', CBD: '200mg' } });
  assert(!('THC' in mgVec) && !('CBD' in mgVec), 'mg potency omitted from percent similarity vector');
}

const thcaBadge = CSI.ui.buildListingBadgeChips({ product: { cannabinoids: { THCA: 28 } }, status: 'ok' }).join('');
assert(thcaBadge.includes('THCA 28.0%') && !thcaBadge.includes('THC 28.0%'), 'listing badge does not label THCA as THC');
const mixedBadge = CSI.ui.buildListingBadgeChips({
  product: { cannabinoids: { THC: 22, THCA: 30 } },
  status: 'ok'
}).join('');
assert(mixedBadge.includes('THC 22.0%') && !mixedBadge.includes('THCA 30'), 'listing badge uses listed THC when both exist');
{
  const suppressAdapter = {
    shouldSuppressListingCannabinoidBadges: () => true
  };
  const suppressed = CSI.ui
    .buildListingBadgeChips({
      product: { cannabinoids: { THC: '100mg' } },
      status: 'ok',
      adapter: suppressAdapter,
      cardEl: { textContent: 'THC: 100mg' }
    })
    .join('');
  assert(
    !/No chem data/i.test(suppressed),
    'host-suppressed potency does not show No chem data'
  );
  assert(!/THC 100/.test(suppressed), 'host-suppressed potency omits duplicate THC chip');
}
assert(
  CSI.ui.buildTooltipContent({ status: 'error', error: 'Fetch failed' }).includes(
    'Could not load listed chemistry. Fetch failed'
  ),
  'hover error shows listed-chemistry status before the detail'
);
assert(
  CSI.ui.formatStatusError('Fetch failed') === 'Could not load listed chemistry. Fetch failed',
  'status error helper prefixes details'
);
assert(
  CSI.ui.formatStatusError(CSI.ui.STATUS_COPY.loadError) === CSI.ui.STATUS_COPY.loadError,
  'status error helper does not duplicate the status copy'
);
assert(pdpSrc.includes('CSI.ui.formatStatusError(product.error)'), 'PDP error uses shared status-then-detail copy');
assert(pdpSrc.includes('CSI.ui.STATUS_COPY.loading'), 'PDP loading uses shared chem status copy');
const cssSrc = fs.readFileSync(path.join(ext, 'content.css'), 'utf8');
assert(
  /#cannabis-sage-comparison-sidebar th \.csi-chem-secondary[\s\S]*?color:\s*rgba\(255,\s*255,\s*255/.test(cssSrc),
  'compare header secondary name contrasts on orange'
);
const landingSrc = fs.readFileSync(path.join(root, 'web/app/page.tsx'), 'utf8');
assert(
  landingSrc.includes('floating chemistry panel') && !landingSrc.includes('inline chemistry panel'),
  'landing PDP screenshot alt matches floating caption'
);
assert(landingSrc.includes('id="roadmap"'), 'landing has a Roadmap section');
assert(
  landingSrc.includes(
    'Listed cannabinoids and primary terpenes on supported menus, side-by-side'
  ) &&
    landingSrc.includes('close matches at your other supported') &&
    landingSrc.includes('optional on-device taste profile') &&
    landingSrc.includes('Pro picks across nearby'),
  'landing Roadmap Now copy includes cross-store match, local profile, and Pro picks'
);
assert(
  landingSrc.includes('once-a-day restock and deal digest') &&
    landingSrc.includes('listed batch chemistry shifts') &&
    !landingSrc.includes('Picks that match that profile across nearby supported menus, and restock'),
  'landing Roadmap Now includes the digest; Next is batch chemistry and menu age'
);
assert(
  landingSrc.includes('Ask Sage, a chat guide that') &&
    landingSrc.includes('explains listed chemistry in plain words'),
  'landing Roadmap Later copy'
);
assert(
  landingSrc.includes("Plans can change. We ship each piece when it&apos;s solid."),
  'landing Roadmap footer copy'
);
assert(!/AI budtender|Taylor/i.test(landingSrc), 'landing does not name an AI budtender or Taylor');
assert(
  !landingSrc.includes('docs/ROADMAP.md') && !landingSrc.includes('Full roadmap'),
  'landing does not link to docs/ROADMAP.md or say Full roadmap'
);
const roadmapSrc = fs.readFileSync(path.join(root, 'docs/ROADMAP.md'), 'utf8');
const roadmapForbidden = [
  'Stripe',
  'acct_',
  'StrainChain',
  'Taylor',
  'Assay',
  'Cheech',
  'Web3',
  'Avalanche',
  'Blockticity',
  'Sunnyside',
  'Zen Leaf',
  'TerraVida'
];
for (const needle of roadmapForbidden) {
  assert(
    !new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(roadmapSrc),
    `docs/ROADMAP.md must not contain ${needle}`
  );
}
const sameChemUnique = CSI.ui.summarizeTerpeneOverlap([
  { name: 'Alpha', status: 'ok', cannabinoids: { THC: 22 }, terpenes: { Limonene: 0.5, Myrcene: 0.2 } },
  { name: 'Beta', status: 'ok', cannabinoids: { THC: 22 }, terpenes: { Limonene: 0.5, Pinene: 0.1 } }
]);
assert(
  sameChemUnique.unique.some((u) => u.name === 'Beta-Myrcene' && u.label === 'Limonene 0.5% · THC 22.0% · Alpha') &&
    sameChemUnique.unique.some((u) => u.name === 'Alpha-Pinene' && u.label === 'Limonene 0.5% · THC 22.0% · Beta'),
  'matching chem leads stay tied to a named pick'
);
const twinNameUnique = CSI.ui.summarizeTerpeneOverlap([
  { name: 'House', status: 'ok', cannabinoids: { THC: 22 }, terpenes: { Limonene: 0.5, Myrcene: 0.2 } },
  { name: 'House', status: 'ok', cannabinoids: { THC: 22 }, terpenes: { Limonene: 0.5, Pinene: 0.1 } }
]);
assert(
  twinNameUnique.unique.some((u) => u.name === 'Beta-Myrcene' && /Pick 1/.test(u.label)) &&
    twinNameUnique.unique.some((u) => u.name === 'Alpha-Pinene' && /Pick 2/.test(u.label)),
  'identical name plus chem still gets a distinct pick number'
);
assert(uiSrc.includes('fillChemOverStrainHeader(th, p)'), 'compare columns use chem-over-strain headers');
assert(!uiSrc.includes('Product Comparison'), 'compare sidebar dropped product-title framing');
assert(!/\bstrain\b/i.test(CSI.ui.PREFERENCE_MATCH_COPY.lead), 'preference lead is not strain-framed');
assert(/listed chem/.test(CSI.ui.PREFERENCE_MATCH_COPY.lead), 'preference lead names listed chem');

// Soft Pro unlock mid-browse (v1.3.12) — after chem is visible, not a wall
const softCopy = Object.values(CSI.ui.SOFT_UNLOCK_COPY).join(' ');
assert(CSI.ui.SOFT_UNLOCK_MIN_CARDS === 3, 'soft unlock waits for three cards');
assert(
  /taste-map match/.test(CSI.ui.SOFT_UNLOCK_COPY.line) && /\$\/mg/.test(CSI.ui.SOFT_UNLOCK_COPY.line),
  'line names match and $/mg'
);
assert(/Chemistry and compare stay/.test(CSI.ui.SOFT_UNLOCK_COPY.line), 'line keeps chem and compare');
assert(CSI.ui.SOFT_UNLOCK_COPY.upgrade === 'Pro is coming soon', 'soft unlock says Pro is coming soon');
assert(!/sunnyside|zen\s*leaf|zenleaf|terravida/i.test(softCopy), 'no retailer brand in soft unlock copy');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria)\b/i.test(softCopy),
  'no medical or effects claims in soft unlock copy'
);
assert(!/\b(stripe|checkout|\$\d)\b/i.test(softCopy), 'soft unlock names no payment provider, price, or checkout');
const readyOffer = {
  hasPro: false,
  storeAllowed: true,
  enrichedCount: 3,
  engaged: true,
  dismissed: false
};
assert(CSI.ui.shouldOfferSoftUnlock(readyOffer) === true, 'offers after browse and three cards');
assert(CSI.ui.shouldOfferSoftUnlock({ ...readyOffer, engaged: false }) === false, 'quiet before scroll or hover');
assert(
  CSI.ui.shouldOfferSoftUnlock({ ...readyOffer, enrichedCount: 2 }) === false,
  'quiet before three chem-ready cards'
);
assert(CSI.ui.shouldOfferSoftUnlock({ ...readyOffer, hasPro: true }) === false, 'pro does not see the prompt');
assert(
  CSI.ui.shouldOfferSoftUnlock({ ...readyOffer, storeAllowed: false }) === false,
  'unsupported store does not add the prompt'
);
assert(CSI.ui.shouldOfferSoftUnlock({ ...readyOffer, dismissed: true }) === false, 'dismiss stays quiet');
const softHtml = CSI.ui.buildSoftUnlockPrompt();
assert(softHtml.includes('data-csi-soft-unlock="1"'), 'prompt marker');
assert(softHtml.includes('data-csi-soft-unlock-upgrade="1"'), 'coming-soon control marker');
assert(softHtml.includes('data-csi-pro-coming-soon="1"'), 'soft unlock marks coming soon');
assert(softHtml.includes('Pro is coming soon'), 'soft unlock copy');
assert(!/<button[^>]*data-csi-soft-unlock-upgrade/i.test(softHtml), 'soft unlock coming soon is not a purchase button');
assert(softHtml.includes('data-csi-soft-unlock-dismiss="1"'), 'dismiss control');
assert(softHtml.includes('role="note"'), 'prompt is a note');
assert(!/role="dialog"|aria-modal/i.test(softHtml), 'prompt is not a modal wall');
assert(!/sunnyside|zenleaf|terravida/i.test(softHtml), 'prompt html has no retailer name');

const softSrc = listingSrc.slice(
  listingSrc.indexOf('function countChemReadyCards'),
  listingSrc.indexOf('async function startListing')
);
assert(softSrc.includes('shouldOfferSoftUnlock'), 'listing asks before showing');
assert(!softSrc.includes('openUpgrade'), 'soft unlock does not open checkout');
assert(softSrc.includes('saveSoftUnlockDismissed'), 'dismiss is remembered');
assert(!softSrc.includes('csi-filtered-out'), 'prompt does not hide cards');
assert(!/stripe\.elements|PaymentElement|cardNumber/i.test(softSrc), 'no card collection in the prompt');
const enrichSrc = listingSrc.slice(
  listingSrc.indexOf('async function enrichCard'),
  listingSrc.indexOf('function cardCategoryKey')
);
assert(!/openUpgrade|buildSoftUnlockPrompt|csi-soft-unlock/.test(enrichSrc), 'chem enrich is not an upgrade wall');
assert(enrichSrc.includes('hasListingChem'), 'listing enrich preserves on-card chem when PDP fetch fails');
assert(
  enrichSrc.includes("data.status === 'empty' && hasListingChem") ||
    enrichSrc.includes("data.status === 'empty' && hasListingChem ? 'ok'"),
  'empty PDP fetch does not mark card empty when listing chem exists'
);
assert(
  pdpSrc.includes('Keep bridge / listing chem') || pdpSrc.includes('hasChem'),
  'PDP keeps bridge chem when HTML fetch fails'
);
assert(!pdpSrc.includes('buildSoftUnlockPrompt'), 'product page does not mount the mid-browse prompt');
assert(!listingSrc.includes('showStoreGateBanner'), 'no per-store Pro gate banner on listings');
assert(!listingSrc.includes('Multi-store coverage requires Pro'), 'no multi-store coverage gate copy');
assert(
  listingSrc.includes('tray?.updateTrayButton()') || listingSrc.includes('tray && tray.updateTrayButton'),
  'listing enhance null-guards the compare tray'
);
const routerSrc = fs.readFileSync(path.join(ext, 'content-router.js'), 'utf8');
assert(!routerSrc.includes('canUseActiveStore'), 'router does not gate PDP on per-store Pro');
assert(routerSrc.includes('startPdp'), 'router still starts PDP');
assert(!featuresSrcPref.includes('canUseActiveStore'), 'canUseActiveStore removed (no per-store gate)');
assert(!featuresSrcPref.includes('sunnysideStore'), 'sunnysideStore flag removed');
assert(!listingSrc.includes('canUseActiveStore'), 'listing soft-unlock does not call canUseActiveStore');
assert(/hoverTooltip:\s*true/.test(featuresSrcPref), 'hover stays free');
assert(/compareTray:\s*true/.test(featuresSrcPref), 'compare stays free');
assert(/pdpPanel:\s*true/.test(featuresSrcPref), 'product panel stays free');
assert(/basicBadges:\s*true/.test(featuresSrcPref), 'chem badges stay free');
assert(storageSrc.includes("SOFT_UNLOCK_DISMISS: 'csi_soft_unlock_dismissed'"), 'dismiss key');
assert(storageSrc.includes('function loadSoftUnlockDismissed'), 'dismiss load');
assert(storageSrc.includes('function saveSoftUnlockDismissed'), 'dismiss save');
assert(listingSrc.includes("addEventListener('scroll', onSoftUnlockScroll"), 'scroll can count as mid-browse');
assert(listingSrc.includes('noteBrowseEngagement();'), 'hover counts as mid-browse');
const configSoft = JSON.parse(fs.readFileSync(path.join(ext, 'data/config.json'), 'utf8'));
assert(configSoft.upgradeUrl === 'https://cannabissage.app/#pricing', 'upgradeUrl retained for account config');
const entitlementSrcSoft = fs.readFileSync(path.join(ext, 'lib/csi-entitlement.js'), 'utf8');
assert(/async function openUpgrade\(\)\s*\{\s*return;\s*\}/.test(entitlementSrcSoft), 'openUpgrade is a no-op');
assert(!/tabs\?\.create[\s\S]{0,80}upgradeUrl|window\.open\([\s\S]{0,40}upgradeUrl/.test(entitlementSrcSoft), 'openUpgrade does not navigate to checkout');

// Cross-store soft match (v1.3.17) + store switcher (v1.3.18) — other adapters, cached only, multiStore Pro
assert(CSI.CROSS_STORE_MAX_MATCHES === 3, 'at most three other-store rows');
assert(CSI.CROSS_STORE_MIN_SCORE === 0.38, 'soft-match floor');
const crossCopy = Object.values(CSI.ui.CROSS_STORE_COPY).join(' ');
assert(CSI.ui.CROSS_STORE_COPY.title === 'At other stores you shop', 'cross-store title');
assert(/already opened|already shop/.test(crossCopy), 'cache-only framing');
assert(/Open a match to jump stores|Open on|Cached stores for this item/.test(crossCopy), 'switcher framing in copy');
assert(!/switcher/i.test(CSI.ui.CROSS_STORE_COPY.tooFew), 'empty state is not a switcher');
assert(
  !/\b(medical|effects?|cure|cures|treat|treats|treatment|relief|pain|anxiety|euphoria|strain)\b/i.test(
    crossCopy
  ),
  'no medical, effects, or strain-name framing in cross-store copy'
);
const hostPerms = JSON.stringify(manifest.host_permissions);
assert(
  hostPerms ===
    JSON.stringify([
      'https://www.sunnyside.shop/*',
      'https://sunnyside.shop/*',
      'https://zenleafdispensaries.com/*',
      'https://www.zenleafdispensaries.com/*',
      'https://curaleaf.com/*',
      'https://www.curaleaf.com/*',
      'https://risecannabis.com/*',
      'https://www.risecannabis.com/*',
      'https://beyond-hello.com/*',
      'https://www.beyond-hello.com/*',
      'https://dutchie.com/*',
      'https://www.dutchie.com/*',
      'https://libertycannabis.com/*',
      'https://www.libertycannabis.com/*',
      'https://trulieve.com/*',
      'https://www.trulieve.com/*',
      'https://cannabissage.app/*',
      'https://cannabissage.vercel.app/*'
    ]),
  'host permissions include Curaleaf + RISE + Beyond Hello + Dutchie + Liberty + Trulieve + prior retailers + API hosts'
);
const loopbackChecker = path.join(root, 'scripts/lib/loopback_manifest.py');
function checkManifestLoopback(manifestObj) {
  const result = spawnSync(
    'python3',
    [loopbackChecker, '--manifest', '-', '--json'],
    { input: JSON.stringify(manifestObj), encoding: 'utf8' }
  );
  if (result.error) throw result.error;
  const parsed = JSON.parse(result.stdout || '{}');
  return {
    ok: result.status === 0 && parsed.ok === true,
    status: result.status,
    errors: parsed.errors || [],
    stderr: result.stderr || ''
  };
}
function injectLoopback(base, field, pattern) {
  const next = JSON.parse(JSON.stringify(base));
  if (field === 'host_permissions') {
    next.host_permissions = [...(next.host_permissions || []), pattern];
  } else if (field === 'optional_host_permissions') {
    next.optional_host_permissions = [...(next.optional_host_permissions || []), pattern];
  } else if (field === 'content_scripts.matches') {
    const scripts = next.content_scripts && next.content_scripts.length
      ? next.content_scripts
      : [{ matches: [] }];
    scripts[0] = { ...scripts[0], matches: [...(scripts[0].matches || []), pattern] };
    next.content_scripts = scripts;
  } else if (field === 'externally_connectable.matches') {
    const connectable =
      next.externally_connectable && typeof next.externally_connectable === 'object'
        ? next.externally_connectable
        : {};
    next.externally_connectable = {
      ...connectable,
      matches: [...(connectable.matches || []), pattern]
    };
  } else {
    throw new Error(`unknown field ${field}`);
  }
  return next;
}

const publishedLoopback = checkManifestLoopback(manifest);
assert(publishedLoopback.ok, 'published 18-host manifest has no loopback hosts');

execFileSync('bash', [path.join(root, 'scripts/pack-extension.sh')], {
  cwd: root,
  stdio: 'pipe'
});
const packedZip = path.join(root, 'dist', `cannabis-sage-${manifest.version}.zip`);
assert(fs.existsSync(packedZip), 'pack-extension.sh wrote the versioned zip');
const packedManifest = JSON.parse(
  execFileSync('unzip', ['-p', packedZip, 'manifest.json'], { encoding: 'utf8' })
);
assert(
  JSON.stringify(packedManifest.host_permissions) === JSON.stringify(manifest.host_permissions),
  'packed zip host_permissions match the published manifest'
);
const packedLoopback = spawnSync(
  'python3',
  [loopbackChecker, '--zip', packedZip, '--json'],
  { encoding: 'utf8' }
);
assert(!packedLoopback.error, 'loopback zip check ran');
const packedLoopbackResult = JSON.parse(packedLoopback.stdout || '{}');
assert(
  packedLoopback.status === 0 && packedLoopbackResult.ok === true,
  'packed manifest.json has no loopback hosts'
);

// Pack script must use the shared checker (same predicate the cases below exercise).
assert(
  fs.readFileSync(path.join(root, 'scripts/pack-extension.sh'), 'utf8').includes(
    'scripts/lib/loopback_manifest.py'
  ),
  'pack-extension.sh invokes the shared loopback checker'
);

const loopbackPatterns = [
  'http://localhost:3000/*',
  'https://localhost:3000/*',
  'HTTPS://LOCALHOST:3000/*',
  'http://foo.localhost/*',
  'http://bar.foo.localhost:3000/*',
  'http://127.0.0.1:3000/*',
  'http://127.0.0.2/*',
  'http://127.255.255.255/*',
  'http://0.0.0.0:3000/*',
  'http://[::1]:3000/*',
  'http://::1/*',
  'https://[0:0:0:0:0:0:0:1]/*'
];
const loopbackFields = [
  'host_permissions',
  'optional_host_permissions',
  'content_scripts.matches',
  'externally_connectable.matches'
];
for (const field of loopbackFields) {
  for (const pattern of loopbackPatterns) {
    const injected = checkManifestLoopback(injectLoopback(manifest, field, pattern));
    assert(
      !injected.ok && injected.errors.length > 0,
      `${pattern} in ${field} must fail the loopback check`
    );
  }
}
const allowedControl = checkManifestLoopback({
  ...manifest,
  host_permissions: [
    ...(manifest.host_permissions || []),
    'https://example.com/127.0.0.1/*',
    'https://notlocalhost.com/*'
  ]
});
assert(allowedControl.ok, 'path or hostname lookalikes are not treated as loopback');
assert(
  (manifest.content_scripts || []).some(
    (cs) => (cs.world === 'ISOLATED' || !cs.world) && (cs.js || []).includes('adapters/iheartjane.js')
  ),
  'iheartjane content script listed'
);
assert(
  (manifest.content_scripts || []).some(
    (cs) => (cs.world === 'ISOLATED' || !cs.world) && (cs.js || []).includes('adapters/shopd.js')
  ),
  'shopd content script listed in isolated world'
);
const bgSrc = fs.readFileSync(path.join(ext, 'background.js'), 'utf8');
assert(bgSrc.includes("hosts: ['trulieve.com', 'www.trulieve.com']"), 'SW fetch allowlists trulieve');
assert(/shopd\\\/product\\\//.test(bgSrc), 'SW fetch path allows shopd PDPs');
assert(bgSrc.includes("requireStoreId: '109'"), 'SW fetch requires store_id 109 for shopd');
assert(
  bgSrc.includes('url.search === `?store_id=${rule.requireStoreId}`'),
  'SW fetch requires exact store_id query (no extra params)'
);
// Behavioral SW gate (eval rules + isAllowedProductUrl without chrome APIs)
{
  const rulesStart = bgSrc.indexOf('const ALLOWED_FETCH_RULES');
  const fnStart = bgSrc.indexOf('function isAllowedProductUrl');
  const fnEnd = bgSrc.indexOf('\nfunction normalizeHost');
  assert(rulesStart >= 0 && fnStart > rulesStart && fnEnd > fnStart, 'locate SW fetch gate helpers');
  const swGate = vm.runInNewContext(
    `${bgSrc.slice(rulesStart, fnStart)}${bgSrc.slice(fnStart, fnEnd)}\n({ isAllowedProductUrl })`,
    { URL }
  );
  const shopdSwPdp =
    'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-whole-flower-132538';
  assert(
    swGate.isAllowedProductUrl(`${shopdSwPdp}?store_id=109`),
    'SW allows shopd PDP with exact store_id=109'
  );
  assert(
    !swGate.isAllowedProductUrl(`${shopdSwPdp}?store_id=109&x=1`),
    'SW blocks shopd PDP with extra query params'
  );
  assert(
    !swGate.isAllowedProductUrl(`${shopdSwPdp}?store_id=109&store_id=999`),
    'SW blocks shopd PDP with duplicate store_id'
  );
  assert(
    !swGate.isAllowedProductUrl(`${shopdSwPdp}?store_id=999`),
    'SW blocks shopd PDP with non-109 store_id'
  );
  assert(!swGate.isAllowedProductUrl(shopdSwPdp), 'SW blocks shopd PDP without store_id');
  assert(
    swGate.isAllowedProductUrl('https://www.sunnyside.shop/product/blue-dream'),
    'SW still allows Sunnyside PDP without store query'
  );
}
assert(
  (manifest.content_scripts || []).some(
    (cs) =>
      cs.world === 'MAIN' &&
      cs.all_frames !== true &&
      (cs.matches || []).some((m) => /risecannabis\.com\/dispensaries\//.test(m))
  ),
  'bridge matches RISE dispensaries (top-frame)'
);
assert(
  (manifest.content_scripts || []).some(
    (cs) =>
      cs.all_frames !== true &&
      (cs.matches || []).some((m) =>
        /beyond-hello\.com\/pennsylvania-dispensaries\/west-chester\//.test(m)
      )
  ),
  'content scripts path-scoped to Beyond Hello West Chester (top-frame)'
);
assert(
  !(manifest.content_scripts || []).some((cs) =>
    (cs.matches || []).some((m) => /beyond-hello\.com\/\*$/.test(m) || /beyond-hello\.com\/pennsylvania-dispensaries\/\*$/.test(m))
  ),
  'Beyond Hello content scripts are not broad host wildcards'
);
assert(
  (manifest.content_scripts || []).some(
    (cs) =>
      cs.all_frames !== true &&
      (cs.matches || []).some((m) =>
        /curaleaf\.com\/shop\/pennsylvania\/curaleaf-pa-king-of-prussia\//.test(m)
      )
  ),
  'content scripts path-scoped to Curaleaf King of Prussia (top-frame)'
);
assert(
  !(manifest.content_scripts || []).some((cs) =>
    (cs.matches || []).some(
      (m) =>
        /curaleaf\.com\/\*$/.test(m) ||
        /curaleaf\.com\/shop\/\*$/.test(m) ||
        /curaleaf\.com\/shop\/pennsylvania\/\*$/.test(m)
    )
  ),
  'Curaleaf content scripts are not broad host/path wildcards'
);
assert(
  (manifest.content_scripts || []).some((cs) =>
    (cs.matches || []).some((m) => m.includes('curaleaf.com'))
  ),
  'content scripts match Curaleaf (packaged assets via SW, not WAR)'
);
assert(
  bgSrc.includes("hosts: ['curaleaf.com', 'www.curaleaf.com']"),
  'SW fetch allowlists curaleaf'
);
assert(
  /curaleaf-pa-king-of-prussia\\\/menu\\\//.test(bgSrc),
  'SW fetch path allows Curaleaf KOP PDPs only'
);
{
  const rulesStart = bgSrc.indexOf('const ALLOWED_FETCH_RULES');
  const fnStart = bgSrc.indexOf('function isAllowedProductUrl');
  const fnEnd = bgSrc.indexOf('\nfunction normalizeHost');
  const swGate = vm.runInNewContext(
    `${bgSrc.slice(rulesStart, fnStart)}${bgSrc.slice(fnStart, fnEnd)}\n({ isAllowedProductUrl })`,
    { URL }
  );
  assert(
    swGate.isAllowedProductUrl(
      'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu/vape-1296/briq-hybrid-biscotti-briq-2g-100227'
    ),
    'SW allows Curaleaf KOP PDP'
  );
  assert(
    !swGate.isAllowedProductUrl(
      'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-philadelphia-city-ave/menu/vape-1/foo-2'
    ),
    'SW blocks Curaleaf unverified slug PDP'
  );
  assert(
    !swGate.isAllowedProductUrl(
      'https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu'
    ),
    'SW blocks Curaleaf listing URL'
  );
}
assert(
  (manifest.content_scripts || []).some((cs) =>
    (cs.matches || []).some((m) => m.includes('risecannabis.com'))
  ),
  'content scripts match RISE (packaged assets via SW, not WAR)'
);
assert(
  (manifest.content_scripts || []).some((cs) =>
    (cs.matches || []).some((m) => m.includes('beyond-hello.com'))
  ),
  'content scripts match Beyond Hello (packaged assets via SW, not WAR)'
);
assert(
  bgSrc.includes("hosts: ['beyond-hello.com', 'www.beyond-hello.com']"),
  'SW fetch allowlists beyond-hello'
);
assert(
  /west-chester\\\/medical-menu\\\/menu\\\/products\\\//.test(bgSrc),
  'SW fetch path allows Beyond Hello West Chester PDPs only'
);
{
  const rulesStart = bgSrc.indexOf('const ALLOWED_FETCH_RULES');
  const fnStart = bgSrc.indexOf('function isAllowedProductUrl');
  const fnEnd = bgSrc.indexOf('\nfunction normalizeHost');
  assert(rulesStart >= 0 && fnStart > rulesStart && fnEnd > fnStart, 'locate SW fetch gate for BH checks');
  const swGate = vm.runInNewContext(
    `${bgSrc.slice(rulesStart, fnStart)}${bgSrc.slice(fnStart, fnEnd)}\n({ isAllowedProductUrl })`,
    { URL }
  );
  assert(
    swGate.isAllowedProductUrl(
      'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/menu/products/1580931/double-bear-jawa-lemon-crunch'
    ),
    'SW allows Beyond Hello West Chester PDP'
  );
  assert(
    !swGate.isAllowedProductUrl(
      'https://beyond-hello.com/pennsylvania-dispensaries/pittsburgh/medical-menu/menu/products/1/foo'
    ),
    'SW blocks Beyond Hello unverified slug PDP'
  );
  assert(
    !swGate.isAllowedProductUrl(
      'https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/'
    ),
    'SW blocks Beyond Hello listing URL'
  );
}

const zlFlower = {
  url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/blue-dream-1',
  name: 'Blue Dream 3.5g Flower',
  adapterId: 'zenleaf',
  categoryKey: 'flower',
  weightText: '3.5g',
  price: 42,
  cannabinoids: { THC: 22 },
  terpenes: { Limonene: 0.55, Myrcene: 0.2 }
};
const syNear = {
  url: 'https://www.sunnyside.shop/product/blue-dream',
  name: 'Blue Dream',
  adapterId: 'sunnyside',
  categoryKey: 'flower',
  weightText: '3.5 g',
  price: 40,
  cannabinoids: { THC: 21.5 },
  terpenes: { Limonene: 0.5, Myrcene: 0.18 }
};
const syFar = {
  url: 'https://www.sunnyside.shop/product/linalool-only',
  name: 'Night Cap',
  adapterId: 'sunnyside',
  categoryKey: 'flower',
  weightText: '3.5g',
  price: 50,
  cannabinoids: { THC: 8 },
  terpenes: { Linalool: 0.9 }
};
const tvMalvern = {
  url: 'https://zenleafdispensaries.com/locations/malvern/medical-menu/menu/flower-709/blue-dream-9',
  name: 'Blue Dream',
  adapterId: 'terravida',
  categoryKey: 'flower',
  weightText: '3.5g',
  price: 38,
  cannabinoids: { THC: 22 },
  terpenes: { Limonene: 0.55, Myrcene: 0.2 }
};
const sameStore = {
  url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/other',
  name: 'Blue Dream',
  adapterId: 'zenleaf',
  categoryKey: 'flower',
  cannabinoids: { THC: 22 },
  terpenes: { Limonene: 0.55, Myrcene: 0.2 }
};

assert(CSI.normalizeProductName('Blue Dream 3.5g Flower') === 'blue dream', 'name drops size and form');
assert(CSI.nameSimilarity('Blue Dream 3.5g', 'Blue Dream') === 1, 'same listed name after normalize');
assert(CSI.adapterIdFromUrl(tvMalvern.url) === 'terravida', 'malvern url is terravida');
assert(CSI.adapterIdFromUrl(zlFlower.url) === 'zenleaf', 'abington url is zenleaf');
assert(CSI.adapterIdFromUrl(syNear.url) === 'sunnyside', 'sunnyside url');

const rankedCross = CSI.rankCrossStoreSoftMatch(zlFlower, [syNear, syFar, tvMalvern, sameStore, zlFlower], {
  excludeAdapterId: 'zenleaf'
});
assert(rankedCross.matches.length >= 1, 'other-store matches exist');
assert(
  rankedCross.matches.every((m) => m.adapterId !== 'zenleaf'),
  'same adapter excluded'
);
assert(
  rankedCross.matches.some((m) => m.adapterId === 'sunnyside' && /sunnyside/i.test(m.url)),
  'sunnyside neighbor included'
);
assert(
  rankedCross.matches.some((m) => m.adapterId === 'terravida'),
  'terra vida malvern is another store on the same host'
);
assert(!rankedCross.matches.some((m) => m.url === syFar.url), 'far chem is not a match');
assert(rankedCross.matches[0].reason, 'each match has a reason');
assert(!/identical/i.test(rankedCross.matches[0].reason) || rankedCross.matches[0].identical, 'identical only when flagged');
assert(rankedCross.matches[0].price != null, 'cached price carried');
assert(rankedCross.matches[0].dollarsPerMg > 0, '$/mg from cached price and weight');

const identicalPair = CSI.rankCrossStoreSoftMatch(
  {
    url: 'https://www.sunnyside.shop/product/id-a',
    name: 'House Blend',
    adapterId: 'sunnyside',
    categoryKey: 'flower',
    weightText: '3.5g',
    cannabinoids: { THC: 22, THCA: 8 },
    terpenes: { Limonene: 0.5, Myrcene: 0.2 }
  },
  [
    {
      url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/house-blend',
      name: 'House Blend 3.5g Flower',
      adapterId: 'zenleaf',
      categoryKey: 'flower',
      weightText: '3.5g',
      price: 41,
      cannabinoids: { THC: 22, THCA: 8 },
      terpenes: { Limonene: 0.5, Myrcene: 0.2 }
    }
  ]
);
assert(identicalPair.matches.length === 1, 'identical candidate kept');
assert(identicalPair.matches[0].identical === true, 'same name size and chem is identical');
assert(/same listed/i.test(identicalPair.matches[0].reason), 'identical reason is explicit');

const thcaMismatch = CSI.rankCrossStoreSoftMatch(
  {
    url: 'https://www.sunnyside.shop/product/id-a-thca',
    name: 'House Blend',
    adapterId: 'sunnyside',
    categoryKey: 'flower',
    weightText: '3.5g',
    cannabinoids: { THC: 22, THCA: 8 },
    terpenes: { Limonene: 0.5, Myrcene: 0.2 }
  },
  [
    {
      url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/house-blend-thca',
      name: 'House Blend 3.5g Flower',
      adapterId: 'zenleaf',
      categoryKey: 'flower',
      weightText: '3.5g',
      price: 41,
      cannabinoids: { THC: 22, THCA: 40 },
      terpenes: { Limonene: 0.5, Myrcene: 0.2 }
    }
  ]
);
assert(thcaMismatch.matches.length === 1, 'THCA-mismatch candidate still ranks as near match');
assert(thcaMismatch.matches[0].identical !== true, 'THCA mismatch is not identical');
assert(!/same listed/i.test(thcaMismatch.matches[0].reason), 'THCA mismatch keeps near-match reason');

const zeroVsPositiveCbn = CSI.rankCrossStoreSoftMatch(
  {
    url: 'https://www.sunnyside.shop/product/id-a-cbn0',
    name: 'House Blend',
    adapterId: 'sunnyside',
    categoryKey: 'flower',
    weightText: '3.5g',
    cannabinoids: { THC: 22, THCA: 8, CBN: 0 },
    terpenes: { Limonene: 0.5, Myrcene: 0.2 }
  },
  [
    {
      url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/house-blend-cbn5',
      name: 'House Blend 3.5g Flower',
      adapterId: 'zenleaf',
      categoryKey: 'flower',
      weightText: '3.5g',
      price: 41,
      cannabinoids: { THC: 22, THCA: 8, CBN: 5 },
      terpenes: { Limonene: 0.5, Myrcene: 0.2 }
    }
  ]
);
assert(zeroVsPositiveCbn.matches.length === 1, 'CBN 0 vs 5 still ranks as near match');
assert(zeroVsPositiveCbn.matches[0].identical !== true, 'CBN 0 vs positive is not identical');
assert(!/same listed/i.test(zeroVsPositiveCbn.matches[0].reason), 'CBN 0 vs positive keeps near-match reason');
assert(
  CSI.listedCannabinoidsAgree({ THC: 22, CBN: 0 }, { THC: 22, CBN: 5 }) === false,
  'shared CBN 0 vs 5 fails listedCannabinoidsAgree'
);
assert(
  CSI.listedCannabinoidsAgree(
    { THC: '0.58%', THCA: '20–22%' },
    { THC: 0.58, THCA: 29.45 }
  ) === false,
  'range THCA vs scalar THCA is not identical chemistry'
);
assert(
  CSI.listedCannabinoidsAgree(
    { THC: '0.58%', THCA: '20–22%' },
    { THC: 0.58, THCA: '20–22%' }
  ) === true,
  'matching THCA rangeText still agrees'
);
assert(
  CSI.listedCannabinoidsAgree({ THCA: '20-25%' }, { THCA: '20–25%' }) === true,
  'hyphen and en-dash percent ranges agree'
);
assert(
  CSI.listedCannabinoidsAgree({ THCA: '20–25%' }, { THCA: '21–25%' }) === false,
  'different percent range endpoints disagree'
);

const absentCbnNotDisqualifying = CSI.rankCrossStoreSoftMatch(
  {
    url: 'https://www.sunnyside.shop/product/id-a-nocbn',
    name: 'House Blend',
    adapterId: 'sunnyside',
    categoryKey: 'flower',
    weightText: '3.5g',
    cannabinoids: { THC: 22, THCA: 8 },
    terpenes: { Limonene: 0.5, Myrcene: 0.2 }
  },
  [
    {
      url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/house-blend-with-cbn',
      name: 'House Blend 3.5g Flower',
      adapterId: 'zenleaf',
      categoryKey: 'flower',
      weightText: '3.5g',
      price: 41,
      cannabinoids: { THC: 22, THCA: 8, CBN: 5 },
      terpenes: { Limonene: 0.5, Myrcene: 0.2 }
    }
  ]
);
assert(absentCbnNotDisqualifying.matches.length === 1, 'absent CBN candidate still ranks');
assert(
  absentCbnNotDisqualifying.matches[0].identical === true,
  'CBN present on only one side does not block identical'
);
assert(
  CSI.listedCannabinoidsAgree({ THC: 22, THCA: 8 }, { THC: 22, THCA: 8, CBN: 5 }) === true,
  'one-sided CBN is ignored by listedCannabinoidsAgree'
);
assert(
  CSI.listedCannabinoidsAgree({ THC: 22, CBN: 0 }, { THC: 22, CBN: 0 }) === true,
  'shared CBN 0 vs 0 still agrees'
);
assert(
  CSI.listedCannabinoidsAgree({ THC: 22, CBN: null }, { THC: 22, CBN: 5 }) === true,
  'null CBN is not treated as listed 0'
);

const unknownSizePair = CSI.rankCrossStoreSoftMatch(
  {
    url: 'https://www.sunnyside.shop/product/id-a-nosize',
    name: 'House Blend',
    adapterId: 'sunnyside',
    categoryKey: 'flower',
    cannabinoids: { THC: 22, THCA: 8 },
    terpenes: { Limonene: 0.5, Myrcene: 0.2 }
  },
  [
    {
      url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/house-blend-nosize',
      name: 'House Blend Flower',
      adapterId: 'zenleaf',
      categoryKey: 'flower',
      price: 41,
      cannabinoids: { THC: 22, THCA: 8 },
      terpenes: { Limonene: 0.5, Myrcene: 0.2 }
    }
  ]
);
assert(
  unknownSizePair.matches.length === 0 || unknownSizePair.matches[0].identical !== true,
  'unknown package size is not identical'
);

const nameOnlyFarChem = CSI.rankCrossStoreSoftMatch(
  {
    url: 'https://www.sunnyside.shop/product/id-b',
    name: 'House Blend',
    adapterId: 'sunnyside',
    categoryKey: 'flower',
    cannabinoids: { THC: 22 },
    terpenes: { Limonene: 0.5 }
  },
  [
    {
      url: 'https://zenleafdispensaries.com/locations/abington/medical-menu/menu/flower-709/house-blend-far',
      name: 'House Blend',
      adapterId: 'zenleaf',
      categoryKey: 'edibles',
      cannabinoids: { THC: 5 },
      terpenes: { Linalool: 1.2 }
    }
  ]
);
assert(
  nameOnlyFarChem.matches.length === 0 || nameOnlyFarChem.matches[0].identical !== true,
  'divergent chem is not claimed identical'
);

const noOther = CSI.rankCrossStoreSoftMatch(zlFlower, [sameStore], { excludeAdapterId: 'zenleaf' });
assert(noOther.matches.length === 0, 'only same-store cache is empty for cross-store');

const thcaLead = CSI.ui.formatChemLead({ cannabinoids: { THCA: 30 } });
assert(thcaLead === 'THCA 30.0%', 'cross-store chem lead still labels THCA');

sandbox.CSI.features = { can: () => false };
assert(
  CSI.ui.buildCrossStoreMatchPanel({ crossStoreMatch: rankedCross }).includes('data-csi-cross-store-locked'),
  'multiStore off is a soft lock'
);
assert(
  CSI.ui.buildCrossStoreMatchPanel({ crossStoreMatch: rankedCross }).includes('Pro is coming soon'),
  'locked panel says Pro is coming soon'
);
assert(
  !/<button[^>]*data-csi-cross-store-upgrade/i.test(
    CSI.ui.buildCrossStoreMatchPanel({ crossStoreMatch: rankedCross })
  ),
  'locked cross-store note is not a purchase button'
);
const freeCrossHtml = CSI.ui.buildCrossStoreMatchPanel({ crossStoreMatch: rankedCross });
assert(!freeCrossHtml.includes('data-csi-store-switcher'), 'switcher hidden for free');
assert(!freeCrossHtml.includes('data-csi-cross-store-open'), 'Open-on links hidden for free');
sandbox.CSI.features = { can: (id) => id === 'multiStore' };
const crossHtml = CSI.ui.buildCrossStoreMatchPanel({ crossStoreMatch: rankedCross });
assert(crossHtml.includes('data-csi-cross-store="1"'), 'cross-store panel marker');
assert(crossHtml.includes('At other stores you shop'), 'title copy');
assert(/Limonene|THC/.test(crossHtml), 'chem lead in row');
assert(crossHtml.includes('csi-chem-secondary'), 'name and store are secondary');
assert(crossHtml.includes('data-csi-cross-store-open'), 'Open-on jump link for Pro');
assert(crossHtml.includes('target="_blank"'), 'Open-on uses new tab');
assert(crossHtml.includes('rel="noopener noreferrer"'), 'Open-on is noopener');
assert(
  rankedCross.matches.filter((m) => CSI.ui.crossStoreHref(m.url)).length >= 2
    ? crossHtml.includes('data-csi-store-switcher="1"')
    : !crossHtml.includes('data-csi-store-switcher'),
  'switcher strip when ≥2 allowlisted destinations'
);
assert(!/cardNumber|PaymentElement|stripe\.elements/i.test(crossHtml), 'no card collection');
assert(
  CSI.ui.buildCrossStoreMatchPanel({
    crossStoreMatch: { matches: [], note: CSI.ui.CROSS_STORE_COPY.tooFew }
  }).includes('csi-cross-store-note'),
  'too few is a calm note'
);
assert(CSI.ui.buildCrossStoreMatchPanel({ crossStoreMatch: { matches: [] } }) === '', 'empty without note is omitted');
assert(
  CSI.ui.buildCrossStoreMatchPanel({
    crossStoreMatch: {
      matches: [
        {
          url: 'https://evil.example/p',
          name: 'Nope',
          cannabinoids: { THC: 22 },
          storeLabel: 'Sunnyside',
          reason: 'Close listed chem.',
          identical: false
        }
      ]
    }
  }).includes('<span class="csi-cross-store-line'),
  'unsupported host is not a link'
);
assert(
  !CSI.ui
    .buildCrossStoreMatchPanel({
      crossStoreMatch: {
        matches: [
          {
            url: 'https://evil.example/p',
            name: 'Nope',
            cannabinoids: { THC: 22 },
            storeLabel: 'Sunnyside',
            adapterId: 'sunnyside',
            reason: 'Close listed chem.',
            identical: false
          }
        ]
      }
    })
    .includes('data-csi-cross-store-open'),
  'unsupported host has no Open-on link'
);
assert(CSI.ui.crossStoreHref('https://evil.example/p') === '', 'crossStoreHref drops unknown host');
assert(CSI.ui.crossStoreHref('javascript:alert(1)') === '', 'crossStoreHref drops non-http(s)');
assert(
  CSI.ui.crossStoreHref('https://www.sunnyside.shop/product/blue-dream').includes('sunnyside.shop'),
  'crossStoreHref keeps built-in adapter URL'
);
assert(
  CSI.ui.listCrossStoreDestinations([
    { url: 'https://evil.example/p', adapterId: 'evil', storeLabel: 'Evil' },
    { url: 'ftp://www.sunnyside.shop/product/x', adapterId: 'sunnyside', storeLabel: 'Sunnyside' }
  ]).length === 0,
  'destinations drop non-allowlisted URLs'
);

const singleStoreHtml = CSI.ui.buildCrossStoreMatchPanel({
  crossStoreMatch: {
    matches: [
      {
        url: syNear.url,
        name: syNear.name,
        cannabinoids: syNear.cannabinoids,
        terpenes: syNear.terpenes,
        storeLabel: 'Sunnyside',
        adapterId: 'sunnyside',
        reason: 'Close listed chem.',
        identical: false,
        price: 40
      }
    ]
  }
});
assert(singleStoreHtml.includes('data-csi-cross-store-open'), 'single other store still has Open-on');
assert(!singleStoreHtml.includes('data-csi-store-switcher'), 'switcher hidden when only one store has cache');
assert(CSI.ui.buildCrossStoreSwitcher(CSI.ui.listCrossStoreDestinations([{ url: syNear.url, adapterId: 'sunnyside', storeLabel: 'Sunnyside' }])) === '', 'switcher builder empty for one destination');

const twoDestHtml = CSI.ui.buildCrossStoreMatchPanel({
  crossStoreMatch: {
    matches: [
      {
        url: syNear.url,
        name: syNear.name,
        cannabinoids: syNear.cannabinoids,
        storeLabel: 'Sunnyside',
        adapterId: 'sunnyside',
        reason: 'Close listed chem.',
        identical: false
      },
      {
        url: tvMalvern.url,
        name: tvMalvern.name,
        cannabinoids: tvMalvern.cannabinoids,
        storeLabel: 'TerraVida (Zen Leaf Malvern)',
        adapterId: 'terravida',
        reason: 'Close listed chem.',
        identical: false
      }
    ]
  }
});
assert(twoDestHtml.includes('data-csi-store-switcher="1"'), 'switcher shown for two cached stores');
assert(twoDestHtml.includes('Cached stores for this item'), 'switcher lead copy');
assert((twoDestHtml.match(/data-csi-store-switcher-chip=/g) || []).length >= 2, 'one chip per store');

delete sandbox.CSI.features;

assert(/multiStore:\s*true/.test(featuresSrcPref), 'cross-store reuses multiStore');
assert(!/crossStore/.test(featuresSrcPref), 'no second gate id');
assert(pdpSrc.includes('buildCrossStoreMatchPanel(product)'), 'floating panel mounts cross-store');
assert(pdpSrc.includes('attachCrossStoreSoftMatch'), 'pdp attaches other-store matches');
assert(pdpSrc.includes("listPdpCache?.({ excludeAdapterId"), 'pdp lists cache excluding this adapter');
assert(pdpSrc.includes("can?.('multiStore')"), 'pdp uses existing multiStore gate');
assert(uiSrc.includes('data-csi-cross-store-upgrade'), 'locked cross-store marker remains in UI builder');
assert(pdpSrc.includes('buildCrossStoreMatchPanel'), 'pdp still mounts cross-store panel');
assert(!pdpSrc.includes('openUpgrade'), 'cross-store locked note does not open checkout');
const crossAttach = pdpSrc.slice(
  pdpSrc.indexOf('async function attachCrossStoreSoftMatch'),
  pdpSrc.indexOf('function clearPdpBuyboxChemInject')
);
assert(crossAttach.length > 0, 'cross-store attach exists');
assert(!/fetchProductDetails/.test(crossAttach), 'other-store rows do not call fetchProductDetails');
assert(!/FETCH_PRODUCT_HTML|sendMessage/.test(crossAttach), 'other-store rows do not fetch extra HTML');
assert(!/fetch\(|XMLHttpRequest|chrome\.runtime\.sendMessage/.test(uiSrc.match(/function buildCrossStoreMatchPanel[\s\S]*?function buildPreferenceMatchPanel/)?.[0] || ''), 'switcher UI does not fetch');
assert(listingSrc.includes('buildPdpCacheRecord') && listingSrc.includes('merge: true'), 'listing merges price/size into TTL cache');
assert(!listingSrc.includes('buildCrossStoreMatchPanel'), 'listing does not spam other-store cards');
assert(storageSrc.includes('excludeAdapterId'), 'storage can list cache minus this adapter');
assert(storageSrc.includes('opts.merge') || storageSrc.includes('opts && opts.merge'), 'cache merge keeps TTL');
assert(!/new Function|eval\(/.test(pdpSrc + listingSrc), 'no eval loaders on listing/pdp');

// Local taste profile (v1.3.19) — Free, opt-in, chrome.storage.local only
assert(fs.existsSync(path.join(ext, 'lib/csi-profile.js')), 'csi-profile.js present');
assert(
  (manifest.content_scripts || []).some(
    (cs) => (cs.world === 'ISOLATED' || !cs.world) && (cs.js || []).includes('lib/csi-profile.js')
  ),
  'profile in content scripts'
);
assert(storageSrc.includes("PROFILE: 'csi_taste_profile'"), 'profile storage key');
assert(storageSrc.includes('loadTasteProfile') && storageSrc.includes('deleteTasteProfile'), 'profile load/delete');
assert(listingSrc.includes('setBoughtBeforeFlag') && pdpSrc.includes('setBoughtBeforeFlag'), 'bought-before flags on listing and PDP');
assert(pdpSrc.includes('buildBoughtBeforePanel'), 'PDP mounts bought-before');
assert(featuresSrcPref.includes('tasteProfile: true'), 'tasteProfile is Free');
assert(/tasteMap:\s*true/.test(featuresSrcPref), 'taste-map remains Pro');
assert(pdpSrc.includes('applyToTasteMap'), 'enabled profile can feed Pro taste-map scoring');
assert(!/chrome\.storage\.sync/.test(storageSrc), 'profile uses local storage only');
assert(!/p\.tasteProfile\s*=/.test(listingSrc) && !/product\.tasteProfile\s*=/.test(listingSrc), 'listing does not copy profile onto cards');
assert(!/product\.tasteProfile/.test(pdpSrc), 'pdp keeps profile in content-script state');
const fetchSrcPref = fs.readFileSync(path.join(ext, 'lib/csi-fetch.js'), 'utf8');
assert(fetchSrcPref.includes('delete out.tasteProfile') && fetchSrcPref.includes('delete out.tasteMap'), 'host product cache strips prefs');
assert(fetchSrcPref.includes('omitSensitivePrefs'), 'host cache sanitizes data-csi-product-data');
const authIdx = fetchSrcPref.indexOf('authorizeFetchUrl');
const cacheIdx = fetchSrcPref.indexOf('getPdpCache');
assert(authIdx !== -1 && cacheIdx !== -1 && authIdx < cacheIdx, 'authorizeFetchUrl runs before PDP cache read');

// Behavioral: bare shopd cache must not bypass store-109 authorize gate
loadScripts(['lib/csi-fetch.js'], sandbox);
const bareShopdCacheUrl =
  'https://www.trulieve.com/shopd/product/avenue-gsh-mnts-whole-flower-132538';
let fetchMessages = 0;
sandbox.chrome = {
  runtime: {
    lastError: null,
    sendMessage: (_msg, cb) => {
      fetchMessages += 1;
      cb && cb({ ok: false, error: 'unexpected network fetch in cache-gate smoke' });
    }
  }
};
CSI.storage = {
  getPdpCache: async (u) =>
    u === bareShopdCacheUrl
      ? { name: 'Stale bare cache', cannabinoids: { THC: 22 }, status: 'ok', url: bareShopdCacheUrl }
      : null,
  setPdpCache: async () => {}
};
Object.assign(sandbox.location, {
  href: 'https://www.trulieve.com/shopd/category/flower',
  hostname: 'www.trulieve.com',
  pathname: '/shopd/category/flower',
  search: ''
});
// Active shopd + unverified store: authorize must fail closed before cache read.
sandbox.localStorage.getItem = (k) => (k === 'store_id' ? '999' : null);
CSI.registry.setActiveAdapter(CSI.adapters.shopd);
const blockedCached = await CSI.fetchProductDetails(bareShopdCacheUrl);
assert(blockedCached.status === 'error', 'bare shopd cache blocked without store-109 proof');
assert(!blockedCached.fromCache, 'unauthorized bare shopd does not return fromCache');
assert(/Blocked/i.test(blockedCached.error || ''), 'unauthorized bare shopd reports blocked');
assert(fetchMessages === 0, 'unauthorized bare shopd does not hit network');

sandbox.localStorage.getItem = (k) => (k === 'store_id' ? '109' : null);
CSI.registry.setActiveAdapter(CSI.adapters.shopd);
const allowedCached = await CSI.fetchProductDetails(bareShopdCacheUrl);
assert(allowedCached.fromCache === true, 'authorized store-109 page may use bare PDP cache');
assert(allowedCached.name === 'Stale bare cache', 'authorized cache hit returns cached product');
assert(fetchMessages === 0, 'authorized cache hit does not hit network');

// Picks for you (v1.3.20) — Pro, popup-only, cached menus
assert(fs.existsSync(path.join(ext, 'lib/csi-picks.js')), 'csi-picks.js present');
assert(featuresSrcPref.includes('picksForYou: true'), 'picksForYou is Pro');
assert(
  !(manifest.content_scripts || []).some((cs) => (cs.js || []).includes('lib/csi-picks.js')),
  'picks not in content scripts'
);
assert(fs.readFileSync(path.join(ext, 'lib/csi-core.js'), 'utf8').includes("onSale: !!product.onSale") || fs.readFileSync(path.join(ext, 'lib/csi-core.js'), 'utf8').includes('rec.onSale'), 'cache record can keep onSale');

// #89 layout fixture: mount.bottom <= card.bottom (real Chromium geometry).
// Optional — script header is still "no Chrome required"; skip when no browser.
{
  const fixture = path.join(__dirname, 'fixtures/zenleaf-card-mount-layout.html');
  assert(fs.existsSync(fixture), 'zenleaf card mount layout fixture present');
  const chromeCandidates = [
    process.env.CHROME_PATH,
    'google-chrome-stable',
    'google-chrome',
    'chromium',
    'chromium-browser'
  ].filter(Boolean);
  let chromeBin = null;
  for (const c of chromeCandidates) {
    try {
      if (c.includes('/') && fs.existsSync(c)) {
        chromeBin = c;
        break;
      }
      execFileSync('which', [c], { stdio: 'pipe' });
      chromeBin = c;
      break;
    } catch {
      /* try next */
    }
  }
  if (!chromeBin) {
    console.warn('smoke-adapters: skip zenleaf mount layout fixture (no Chrome/Chromium)');
  } else {
    const dumped = spawnSync(
      chromeBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--allow-file-access-from-files',
        '--dump-dom',
        'file://' + fixture
      ],
      { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 }
    );
    assert(dumped.status === 0, `layout fixture chrome exit ${dumped.status}: ${dumped.stderr || ''}`);
    const marker = (dumped.stdout || '').match(/data-csi-layout="([^"]+)"/);
    assert(marker, 'layout fixture did not emit data-csi-layout');
    assert(marker[1] === 'PASS', `layout fixture failed: ${marker[1]}`);
  }
}

console.log('smoke-adapters: OK');
