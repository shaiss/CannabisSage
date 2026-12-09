/**
 * Sunnyside store adapter (primary).
 *
 * Potency (#115): read only from the primary product DOM node in this adapter.
 * Listing primary = the selected button[data-cy="ProductListItem"] itself (never its
 * shared parent). PDP primary = [data-cy="ProductSingle"] / [data-cy="PotencyDetailsCard"]
 * only — no main/body/title-sliced fallback; related products are excluded.
 * Host labels win in the printed unit; Total THC beats THC/THCA; never convert mg↔%;
 * keep ranges as labeled. finalizeSunnysideCannabinoids is the only display exit.
 */
(function (global) {
  'use strict';
  const CSI = global.CSI;
  if (!CSI) throw new Error('CSI core missing');

  const HOSTS = ['www.sunnyside.shop', 'sunnyside.shop'];
  const CANNABINOID_KEYS = ['THC', 'THCA', 'CBD', 'CBDa'];

  function matchesUrl(urlLike) {
    const host = CSI.adapterInterface.hostOf(urlLike);
    return HOSTS.includes(host);
  }

  function routeMode(pathname) {
    const path = pathname || '';
    if (/^\/product\//.test(path)) return 'pdp';
    if (/^\/products\//.test(path)) return 'listing';
    return null;
  }

  function buildProductUrl(idOrSlug) {
    if (!idOrSlug) return null;
    const cleaned = String(idOrSlug).replace(/^\/product\//, '').replace(/^\//, '');
    if (!cleaned) return null;
    return `https://www.sunnyside.shop/product/${cleaned}`;
  }

  function isAllowedFetchUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== 'https:') return false;
      if (!HOSTS.includes(url.hostname)) return false;
      return /^\/product\/[^/]+\/?$/.test(url.pathname);
    } catch {
      return false;
    }
  }

  function findProductCards() {
    const primary = Array.from(document.querySelectorAll('[data-cy="ProductListItem"]'));
    if (primary.length) return primary;
    const fallbacks = [
      'main .cursor-pointer.border-radius-6',
      'main [class*="Product"]',
      'ul[role="list"] li button',
      'main ul li button'
    ];
    for (const selector of fallbacks) {
      try {
        const nodes = Array.from(document.querySelectorAll(selector)).filter(isLikelyProductCard);
        if (nodes.length) return nodes;
      } catch {
        /* ignore */
      }
    }
    return [];
  }

  function isLikelyProductCard(element) {
    if (!element) return false;
    if (element.matches?.('[data-cy="ProductListItem"]')) return true;
    if (element.closest?.('[data-cy="ProductListItem"]')) return true;
    const isInFilter = !!element.closest?.(
      'aside, [aria-label*="Filter" i], [class*="filter" i], [id*="filter" i], #csi-filter-bar'
    );
    if (isInFilter) return false;
    const root = element.closest?.('li') || element;
    const hasImage = !!root.querySelector?.('img');
    const hasPrice = /\$\s*\d/.test(root.textContent || '');
    return hasImage && hasPrice;
  }

  /** Mount host for badges/price — may be a shared parent of several cards. */
  function cardHost(cardEl) {
    return (
      cardEl.closest('[data-cy="ProductListItem"]')?.parentElement ||
      cardEl.closest('li') ||
      cardEl.parentElement ||
      cardEl
    );
  }

  /** Listing potency must come from this card button, never the shared parent. */
  function listingPrimaryNode(cardEl) {
    if (!cardEl) return null;
    if (cardEl.matches?.('[data-cy="ProductListItem"]')) return cardEl;
    const viaClosest = cardEl.closest?.('[data-cy="ProductListItem"]');
    if (viaClosest) return viaClosest;
    if (cardEl.getAttribute?.('data-cy') === 'ProductListItem') return cardEl;
    return null;
  }

  function resolveProductUrlFromDom(cardEl) {
    const root =
      cardEl.closest('[data-cy="ProductListItem"]') ||
      cardEl.closest('li') ||
      cardEl.parentElement ||
      cardEl;
    for (const selector of ['a[href*="/product/"]', '[href*="/product/"]']) {
      const link = root.querySelector?.(selector);
      if (!link) continue;
      const href = link.getAttribute('href') || link.href;
      if (href && href.includes('/product/')) {
        return href.startsWith('http')
          ? href.split(/[?#]/)[0]
          : `https://www.sunnyside.shop${href.split(/[?#]/)[0]}`;
      }
    }
    return null;
  }

  /**
   * Join element boundaries with spaces so label/value pairs like
   * <h6>Total THC</h6><h3>30.03%</h3> become "Total THC 30.03%" (not "Total THC30.03%").
   */
  function spacedText(root) {
    if (!root) return '';
    if (typeof root.innerHTML === 'string' && root.innerHTML) {
      return String(root.innerHTML)
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return String(root.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** PDP primary node: ProductSingle, else PotencyDetailsCard. Never main/body. */
  function pdpPrimaryNode(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return (
      doc.querySelector('[data-cy="ProductSingle"]') ||
      doc.querySelector('[data-cy="PotencyDetailsCard"]') ||
      null
    );
  }

  function looksGramOrOz(text) {
    return /\b\d+(?:\.\d+)?\s*(?:g|oz)\b/i.test(String(text || ''));
  }

  /**
   * Host-visible potency for a label. Prefers "Total <label>" over bare label.
   * Keeps ranges as labeled. Never converts mg↔%. Rejects serving/dose qualifiers.
   */
  function parseListedCannabinoid(text, label) {
    const src = String(text || '');
    const esc = String(label || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!esc) return null;
    const num = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
    const toNum = (raw) => {
      const n = parseFloat(String(raw).replace(/,/g, ''));
      return Number.isNaN(n) ? null : n;
    };
    // Reject "5mg each" and parenthesized serving-only "(per serving)"; keep "100mg (5mg each)".
    const servingAfter =
      '(?!\\s*(?:\\(\\s*)?(?:each|per\\s+(?:piece|serving|unit|dose|gummy|troche|softgel|capsule|pill|tablet))\\b)';

    const isServingContext = (index) => {
      const before = src.slice(Math.max(0, index - 48), index);
      // Allow label punctuation: "Per serving: THC: 5mg" / "serving — THC 5mg".
      return /(?:per\s+serving|serving|per\s+piece|per\s+dose|per\s+unit)\s*[:\-–,]?\s*$/i.test(
        before
      );
    };
    const isMgKind = (kind) => /mg/.test(String(kind));

    const candidates = [];
    const pushMatches = (re, kind) => {
      const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
      const globalRe = new RegExp(re.source, flags);
      let m;
      while ((m = globalRe.exec(src)) !== null) {
        if (isMgKind(kind) && isServingContext(m.index)) continue;
        candidates.push({ index: m.index, match: m, kind });
      }
    };

    const dash = '(?:-|–|to)';
    // Mixed-unit ranges (20%–25mg / 20mg–25%) are unsure — omit the whole label.
    {
      const mixedRe = new RegExp(
        `(?:Total\\s+)?${esc}\\s*:?\\s*${num}\\s*(%|mg)\\s*${dash}\\s*${num}\\s*(%|mg\\b)`,
        'gi'
      );
      let mm;
      while ((mm = mixedRe.exec(src)) !== null) {
        if (String(mm[2]).toLowerCase() !== String(mm[4]).toLowerCase()) return null;
      }
    }
    // Unsure = blank: a per-volume/weight/serving denominator ("10mg/mL", "10mg/gram",
    // "100mg/serving") or a serving-qualified mg range ("5mg–10mg per serving") on this label
    // omits the whole label, never a partial "5mg".
    {
      // "/mL", "/ 1 mL", "/gram", "/lb", "/serving", "per mL", "per gram" (optional quantity).
      const qty = '(?:\\d+(?:\\.\\d+)?\\s*)?';
      const unit =
        '(?:millilit(?:er|re)s?|ml|lit(?:er|re)s?|l|grams?|g|ounces?|oz|pounds?|lbs?)';
      const perUnit = `(?:\\/\\s*${qty}(?:${unit}|servings?|pieces?|units?|doses?)|per\\s+${qty}${unit})\\b`;
      const denomRe = new RegExp(
        `\\b${esc}\\s*:?\\s*${num}\\s*(?:mg\\s*)?(?:${dash}\\s*${num}\\s*)?mg\\s*${perUnit}`,
        'i'
      );
      if (denomRe.test(src)) return null;
      const servingTailOk = new RegExp(`^${servingAfter}`, 'i');
      const mgRangeRe = new RegExp(
        `\\b${esc}\\s*:?\\s*${num}\\s*(?:mg\\s*)?${dash}\\s*${num}\\s*mg\\b`,
        'gi'
      );
      let rm;
      while ((rm = mgRangeRe.exec(src)) !== null) {
        if (!servingTailOk.test(src.slice(rm.index + rm[0].length))) return null;
      }
    }
    // Optional % on the first endpoint covers "20%–25%" as well as "20–25%".
    pushMatches(
      new RegExp(`Total\\s+${esc}\\s*:?\\s*${num}\\s*%?\\s*${dash}\\s*${num}\\s*%`, 'gi'),
      'total-range'
    );
    pushMatches(new RegExp(`Total\\s+${esc}\\s*:?\\s*${num}\\s*%`, 'gi'), 'total-pct');
    // Mg ranges before single mg so "100mg–200mg" is not truncated to "100mg".
    pushMatches(
      new RegExp(
        `Total\\s+${esc}\\s*:?\\s*${num}\\s*(?:mg\\s*)?${dash}\\s*${num}\\s*mg\\b${servingAfter}`,
        'gi'
      ),
      'total-mg-range'
    );
    pushMatches(
      new RegExp(`Total\\s+${esc}\\s*:?\\s*${num}\\s*mg\\b${servingAfter}`, 'gi'),
      'total-mg'
    );
    // Bare label — Total preference is applied when sorting candidates.
    pushMatches(
      new RegExp(`(?<!Total\\s)\\b${esc}\\s*:?\\s*${num}\\s*%?\\s*${dash}\\s*${num}\\s*%`, 'gi'),
      'range'
    );
    pushMatches(new RegExp(`(?<!Total\\s)\\b${esc}\\s*:?\\s*${num}\\s*%`, 'gi'), 'pct');
    pushMatches(
      new RegExp(
        `(?<!Total\\s)\\b${esc}\\s*:?\\s*${num}\\s*(?:mg\\s*)?${dash}\\s*${num}\\s*mg\\b${servingAfter}`,
        'gi'
      ),
      'mg-range'
    );
    pushMatches(
      new RegExp(`(?<!Total\\s)\\b${esc}\\s*:?\\s*${num}\\s*mg\\b${servingAfter}`, 'gi'),
      'mg'
    );

    if (!candidates.length) return null;

    const isTotal = (c) => String(c.kind).startsWith('total');
    candidates.sort((a, b) => {
      const ta = isTotal(a) ? 0 : 1;
      const tb = isTotal(b) ? 0 : 1;
      if (ta !== tb) return ta - tb;
      return a.index - b.index;
    });

    const best = candidates[0];
    const m = best.match;
    const pickDash = (raw) => (/–/.test(raw) ? '–' : '-');
    if (
      best.kind === 'total-range' ||
      best.kind === 'range' ||
      best.kind === 'total-mg-range' ||
      best.kind === 'mg-range'
    ) {
      const a = toNum(m[1]);
      const b = toNum(m[2]);
      if (a == null || b == null) return null;
      const unit = /mg/.test(best.kind) ? 'mg' : '%';
      return `${a}${pickDash(m[0])}${b}${unit}`;
    }
    const n = toNum(m[1]);
    if (n == null) return null;
    if (best.kind === 'total-mg' || best.kind === 'mg') return `${n}mg`;
    return `${n}%`;
  }

  /**
   * Single display exit for listing hints and PDP HTML. Applies gram/oz guard to
   * THC/THCA/CBD/CBDa (no package-mg totals on gram-labeled products). Unsure → omit.
   */
  function finalizeSunnysideCannabinoids(raw, scopeText) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    const gram = looksGramOrOz(scopeText);
    for (const key of CANNABINOID_KEYS) {
      const v = raw[key];
      if (v == null || v === '') continue;
      if (gram && /mg$/i.test(String(v))) continue;
      out[key] = v;
    }
    for (const [key, v] of Object.entries(raw)) {
      if (CANNABINOID_KEYS.includes(key)) continue;
      if (v == null || v === '') continue;
      out[key] = v;
    }
    return out;
  }

  function collectHostCannabinoids(scopeText) {
    const raw = {};
    if (!scopeText) return raw;
    const thc = parseListedCannabinoid(scopeText, 'THC');
    if (thc != null) raw.THC = thc;
    const thca = parseListedCannabinoid(scopeText, 'THCA');
    if (thca != null) raw.THCA = thca;
    const cbd = parseListedCannabinoid(scopeText, 'CBD');
    if (cbd != null) raw.CBD = cbd;
    const cbda = parseListedCannabinoid(scopeText, 'CBDa');
    if (cbda != null) raw.CBDa = cbda;
    const cbn = parseListedCannabinoid(scopeText, 'CBN');
    if (cbn != null) raw.CBN = cbn;
    const cbg = parseListedCannabinoid(scopeText, 'CBG');
    if (cbg != null) raw.CBG = cbg;
    return raw;
  }

  function parseListingHints(cardEl) {
    const host = cardHost(cardEl);
    const hostText = host?.textContent || '';
    const primary = listingPrimaryNode(cardEl);
    // Potency: selected ProductListItem only. Price/sale/weight may use mount host.
    const potencyText = primary ? spacedText(primary) : '';
    const cannabinoids = finalizeSunnysideCannabinoids(
      collectHostCannabinoids(potencyText),
      potencyText
    );
    return {
      price: CSI.parsePrice(hostText),
      onSale: CSI.detectSale(host),
      weightText: (hostText.match(/(\d+(?:\.\d+)?\s*(?:g|mg|oz)\b)/i) || [])[1] || null,
      cannabinoids: Object.keys(cannabinoids).length ? cannabinoids : undefined
    };
  }

  /** Sunnyside cards already show THC/CBD potency in retail UI — avoid duplicate badges. */
  function shouldSuppressListingCannabinoidBadges(cardEl) {
    const root = listingPrimaryNode(cardEl) || cardEl;
    if (!root) return false;
    if (
      root.querySelector?.(
        '[data-cy="ProductCardPotency"], [data-cy="product-potency"], [data-testid="product-potency"], .product-potency'
      )
    ) {
      return true;
    }
    const text = spacedText(root);
    // Single values and ranges (20-25% / 20–25%) both count as host-visible potency.
    const hostPctOrMg =
      '\\d+(?:\\.\\d+)?\\s*(?:(?:-|–|to)\\s*\\d+(?:\\.\\d+)?)?\\s*(?:%|mg\\b)';
    if (new RegExp(`\\b(?:Total\\s+)?THC\\b[^0-9%]{0,24}${hostPctOrMg}`, 'i').test(text)) {
      return true;
    }
    if (new RegExp(`\\b(?:Total\\s+)?CBD\\b[^0-9%]{0,24}${hostPctOrMg}`, 'i').test(text)) {
      return true;
    }
    return false;
  }

  /** Generic HTML chem scrape used when React bridge lacks detail. */
  function parseProductHtml(html, url) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const primary = pdpPrimaryNode(doc);
    const potencyText = primary ? spacedText(primary) : '';
    const cannabinoids = finalizeSunnysideCannabinoids(
      collectHostCannabinoids(potencyText),
      potencyText
    );

    const terpenes = [];
    // Terpenes stay scoped to the primary product when present.
    const terpeneRoot = primary || doc;
    const terpeneHeading = Array.from(terpeneRoot.querySelectorAll?.('h6, h5, h4, h3') || []).find(
      (h) => String(h.textContent || '').trim().toLowerCase() === 'terpenes'
    );
    const terpeneSection = terpeneHeading ? terpeneHeading.closest('section, div, article') : null;
    const sectionText = (
      terpeneSection
        ? spacedText(terpeneSection)
        : primary
          ? spacedText(primary)
          : ''
    ).trim();

    CSI.TERPENE_CANON.forEach(({ name, keys }) => {
      const synPattern = keys.map((s) => CSI.escapeRegExp(s)).join('|');
      const re = new RegExp(`(?:${synPattern})[\\n\\r\\t\\s:]*([0-9]+(?:\\.[0-9]+)?)%`, 'gi');
      let m;
      while ((m = re.exec(sectionText)) !== null) {
        const pct = parseFloat(m[1]);
        if (Number.isNaN(pct)) continue;
        const existing = terpenes.find((t) => t.name === name);
        if (!existing) terpenes.push({ name, percentage: pct });
        else if (pct > existing.percentage) existing.percentage = pct;
      }
    });

    let terpeneResult;
    if (terpenes.length > 0) {
      terpeneResult = terpenes;
    } else {
      const totalTerpsMatch = sectionText.match(/Total\s*Terpenes\s*:?[\s]*([0-9]+(?:\.[0-9]+)?)%/i);
      if (totalTerpsMatch) {
        const totalVal = parseFloat(totalTerpsMatch[1]);
        if (!Number.isNaN(totalVal)) terpeneResult = { 'Total Terpenes': totalVal };
      }
    }

    // Prefer a non-empty product-name inside the primary node; skip empty h1.
    // Never take related-product `.product-name` from the whole document.
    const titleFromPrimary = (root) => {
      if (!root?.querySelectorAll) return '';
      const nodes = root.querySelectorAll('h2.product-name, .product-name, h1');
      for (const el of nodes) {
        const t = String(el.textContent || '').trim();
        if (t) return t;
      }
      return '';
    };
    const h1Only = (root) => {
      if (!root?.querySelector) return '';
      return String(root.querySelector('h1')?.textContent || '').trim();
    };
    // Primary node first; then a real product h1; generic doc.title last
    // (never unscoped related `.product-name`).
    const title =
      titleFromPrimary(primary) ||
      h1Only(doc) ||
      doc.title?.split('|')[0]?.trim() ||
      undefined;
    const priceScope = primary ? spacedText(primary) : '';
    const price = CSI.parsePrice(priceScope) || CSI.parsePrice(doc.body?.innerText || '');
    const provenance = CSI.scrapeProvenanceFromHtml(html);

    const result = {
      cannabinoids,
      terpenes: terpeneResult || terpenes,
      url,
      name: title || undefined,
      price: price || undefined,
      status: 'ok'
    };
    if (provenance) result.provenance = provenance;
    return result;
  }

  const sunnysideAdapter = {
    id: 'sunnyside',
    displayName: 'Sunnyside',
    matchHosts: HOSTS.slice(),
    matchPatterns: [
      'https://www.sunnyside.shop/*',
      'https://sunnyside.shop/*'
    ],
    categoryUrlPatterns: [/^\/products\/[^/]+/i],
    matchesUrl,
    routeMode,
    listingSelectors: {
      card: '[data-cy="ProductListItem"]',
      link: 'a[href*="/product/"]'
    },
    pdpSelectors: {
      root: '[data-cy="ProductSingle"], [data-cy="PotencyDetailsCard"]',
      title: 'h1, h2.product-name'
    },
    buildProductUrl,
    parseProductHtml,
    findProductCards,
    isLikelyProductCard,
    cardHost,
    resolveProductUrlFromDom,
    parseListingHints,
    shouldSuppressListingCannabinoidBadges,
    isAllowedFetchUrl,
    // Adapter-local helpers (tests / debugging).
    parseListedCannabinoid,
    finalizeSunnysideCannabinoids,
    listingPrimaryNode,
    pdpPrimaryNode,
    spacedText,
    bridgeStrategy: 'sunnyside',
    pdpChemSurface: 'floating-panel',
    notes: 'Primary built-in adapter. Potency from primary DOM node only (#115).'
  };

  CSI.adapters = CSI.adapters || {};
  CSI.adapters.sunnyside = sunnysideAdapter;
})(typeof globalThis !== 'undefined' ? globalThis : window);
