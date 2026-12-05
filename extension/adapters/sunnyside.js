/**
 * Sunnyside store adapter (primary).
 *
 * Potency rules (#115 part 1):
 * 1. Host labels win over inferred mg.
 * 2. No mg total for gram-labeled products.
 * 3. Read only the selected / primary product — never related cards.
 * 4. Never treat mg as %.
 * 5. When unsure, show nothing (blank beats a wrong number).
 * Potency strings stay as labeled; no mg/% conversion.
 */
(function (global) {
  'use strict';
  const CSI = global.CSI;
  if (!CSI) throw new Error('CSI core missing');

  const HOSTS = ['www.sunnyside.shop', 'sunnyside.shop'];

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

  function cardHost(cardEl) {
    return (
      cardEl.closest('[data-cy="ProductListItem"]')?.parentElement ||
      cardEl.closest('li') ||
      cardEl.parentElement ||
      cardEl
    );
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
   * Host-visible potency for a label: % (range mid / single) or package total-mg.
   * Document order wins. Never converts mg↔%. Adapter-local (not shared CSI).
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
    // Prefer "Total THC" / "Total CBD" when present (flower / vape host labels).
    const totalEsc = `(?:Total\\s+)?${esc}`;
    const range = src.match(
      new RegExp(`${totalEsc}\\s*:?\\s*${num}\\s*(?:-|–|to)\\s*${num}\\s*%`, 'i')
    );
    const single = src.match(new RegExp(`${totalEsc}\\s*:?\\s*${num}\\s*%`, 'i'));
    // Package total only — reject per-piece/serving/dose ("5mg each", "5mg per dose").
    const mg = src.match(
      new RegExp(
        `${totalEsc}\\s*:?\\s*${num}\\s*mg\\b(?!\\s*(?:each|per\\s+(?:piece|serving|unit|dose|gummy|troche|softgel|capsule|pill|tablet))\\b)`,
        'i'
      )
    );
    const candidates = [];
    if (range) {
      const a = toNum(range[1]);
      const b = toNum(range[2]);
      if (a != null && b != null) {
        candidates.push({ index: range.index, value: `${(a + b) / 2}%` });
      }
    }
    if (single && (!range || single.index !== range.index)) {
      const n = toNum(single[1]);
      if (n != null) candidates.push({ index: single.index, value: `${n}%` });
    }
    if (mg) {
      const n = toNum(mg[1]);
      if (n != null) candidates.push({ index: mg.index, value: `${n}mg` });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.index - b.index);
    return candidates[0].value;
  }

  /**
   * Scope body text to the primary product. Prefer ProductSingle / PotencyDetailsCard,
   * then a non-empty title (h1, else h2.product-name). Empty h1 falls through.
   * Cut before related-products sections. No clear primary → empty chem text.
   */
  function primaryProductChemText(doc) {
    const productRoot =
      doc.querySelector?.('[data-cy="ProductSingle"]') ||
      doc.querySelector?.('[data-cy="PotencyDetailsCard"]') ||
      null;

    let titleEl =
      doc.querySelector?.('h1') ||
      doc.querySelector?.(
        'h2.product-name, .product-name, [data-cy*="ProductName"], [data-cy*="product-title"], [data-testid*="product-name"], [data-testid*="product-title"]'
      ) ||
      null;
    const titleFromEl = String(titleEl?.textContent || '').trim();
    // Empty first h1: same path as when there is no title element — try product-name next.
    if (titleEl && !titleFromEl) {
      titleEl =
        doc.querySelector?.(
          'h2.product-name, .product-name, [data-cy*="ProductName"], [data-cy*="product-title"]'
        ) || null;
    }
    const titleResolved = String(titleEl?.textContent || '').trim();
    const rawDocTitle = doc.title?.split('|')[0]?.trim() || '';
    // Generic store titles are not a product name — do not use them as an anchor.
    const genericTitle =
      !rawDocTitle ||
      /^sunnyside\b/i.test(rawDocTitle) ||
      /dispensar/i.test(rawDocTitle) ||
      /medical\s*&\s*recreational/i.test(rawDocTitle);
    const title = titleResolved || (genericTitle ? '' : rawDocTitle);
    const full = String(doc.body?.textContent || '');
    let scoped = '';

    if (productRoot && typeof productRoot.textContent === 'string') {
      scoped = String(productRoot.textContent || '');
    } else if (titleEl && typeof titleEl._chemScopeText === 'string') {
      scoped = titleEl._chemScopeText;
    } else if (titleEl && titleResolved && doc.body && typeof doc.createTreeWalker === 'function') {
      const chunks = [];
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let started = false;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!started) {
          if (titleEl.contains(node)) {
            started = true;
            chunks.push(node.textContent || '');
          }
          continue;
        }
        chunks.push(node.textContent || '');
      }
      scoped = chunks.join('');
    } else if (title.length >= 4) {
      const escaped = CSI.escapeRegExp(title).replace(/\s+/g, '\\s+');
      const re = new RegExp(`(?:^|[^A-Za-z0-9])(${escaped})(?=$|[^A-Za-z0-9])`, 'i');
      const m = re.exec(full);
      if (m) {
        const start = m.index + m[0].lastIndexOf(m[1]);
        scoped = full.slice(start);
      }
    }

    const relatedCut = scoped.search(
      /\b(?:Related\s+Products?|You\s+May\s+Also|Similar\s+Products?|Customers?\s+Also|More\s+Like\s+This)\b/i
    );
    if (relatedCut > 0) scoped = scoped.slice(0, relatedCut);
    return { title: titleResolved || title || undefined, chemText: scoped };
  }

  /** Gram / ounce package size — never invent an mg total for these. */
  function looksGramLabeled(text) {
    return /\b\d+(?:\.\d+)?\s*(?:g|oz)\b/i.test(String(text || ''));
  }

  function parseListingHints(cardEl) {
    const host = cardHost(cardEl);
    const text = host?.textContent || '';
    const cannabinoids = {};
    const thc = parseListedCannabinoid(text, 'THC');
    if (thc != null) {
      // Rule 2: no mg total for gram-labeled products (keep host % only).
      if (!(looksGramLabeled(text) && /mg$/i.test(thc))) cannabinoids.THC = thc;
    }
    const cbd = parseListedCannabinoid(text, 'CBD');
    if (cbd != null) {
      if (!(looksGramLabeled(text) && /mg$/i.test(cbd))) cannabinoids.CBD = cbd;
    }
    return {
      price: CSI.parsePrice(text),
      onSale: CSI.detectSale(host),
      weightText: (text.match(/(\d+(?:\.\d+)?\s*(?:g|mg|oz)\b)/i) || [])[1] || null,
      cannabinoids: Object.keys(cannabinoids).length ? cannabinoids : undefined
    };
  }

  /** Sunnyside cards already show THC/CBD potency in retail UI — avoid duplicate badges. */
  function shouldSuppressListingCannabinoidBadges(cardEl) {
    const host = cardHost(cardEl);
    const root =
      host?.querySelector?.('[data-cy="ProductListItem"]') ||
      cardEl?.closest?.('[data-cy="ProductListItem"]') ||
      host ||
      cardEl;
    if (!root) return false;
    if (
      root.querySelector?.(
        '[data-cy="ProductCardPotency"], [data-cy="product-potency"], [data-testid="product-potency"], .product-potency'
      )
    ) {
      return true;
    }
    const text = String(root.textContent || '').replace(/\s+/g, ' ');
    // `%` is not a word char — do not require `\b` after it. `mg` does use `\b`.
    if (/\b(?:Total\s+)?THC\b[^0-9%]{0,24}\d+(?:\.\d+)?\s*(?:%|mg\b)/i.test(text)) return true;
    if (/\b(?:Total\s+)?CBD\b[^0-9%]{0,24}\d+(?:\.\d+)?\s*(?:%|mg\b)/i.test(text)) return true;
    return false;
  }

  /** Generic HTML chem scrape used when React bridge lacks detail. */
  function parseProductHtml(html, url) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const cannabinoids = {};
    const { title, chemText: cannabinoidText } = primaryProductChemText(doc);

    // Prefer host-labeled % or total-mg (never invent % from mg). No chem when unsure.
    if (cannabinoidText) {
      const thc = parseListedCannabinoid(cannabinoidText, 'THC');
      if (thc != null) {
        if (!(looksGramLabeled(cannabinoidText) && /mg$/i.test(thc))) cannabinoids.THC = thc;
      }
      const thca = parseListedCannabinoid(cannabinoidText, 'THCA');
      if (thca != null) cannabinoids.THCA = thca;
      const cbd = parseListedCannabinoid(cannabinoidText, 'CBD');
      if (cbd != null) {
        if (!(looksGramLabeled(cannabinoidText) && /mg$/i.test(cbd))) cannabinoids.CBD = cbd;
      }
      const cbda = parseListedCannabinoid(cannabinoidText, 'CBDa');
      if (cbda != null) cannabinoids.CBDa = cbda;
    }

    const terpenes = [];
    const terpeneHeading = Array.from(doc.querySelectorAll('h6, h5, h4, h3')).find(
      (h) => h.textContent.trim().toLowerCase() === 'terpenes'
    );
    const terpeneSection = terpeneHeading ? terpeneHeading.closest('section, div, article') : null;
    const sectionText = (terpeneSection ? terpeneSection.innerText : doc.body?.innerText || '').trim();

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
      const totalTerpsMatch = (sectionText || cannabinoidText).match(
        /Total\s*Terpenes\s*:?[\s]*([0-9]+(?:\.[0-9]+)?)%/i
      );
      if (totalTerpsMatch) {
        const totalVal = parseFloat(totalTerpsMatch[1]);
        if (!Number.isNaN(totalVal)) terpeneResult = { 'Total Terpenes': totalVal };
      }
    }

    const price = CSI.parsePrice(doc.body?.innerText || '');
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
      root: '[data-cy*="Product"], main',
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
    // Test / bridge helpers (adapter-local; not shared CSI).
    parseListedCannabinoid,
    primaryProductChemText,
    bridgeStrategy: 'sunnyside',
    pdpChemSurface: 'floating-panel',
    notes: 'Primary built-in adapter. React fiber bridge supplies listing/PDP props.'
  };

  CSI.adapters = CSI.adapters || {};
  CSI.adapters.sunnyside = sunnysideAdapter;
})(typeof globalThis !== 'undefined' ? globalThis : window);
