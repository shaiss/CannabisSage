/**
 * Product detail page (PDP) panel.
 */
(function () {
  'use strict';
  const CSI = globalThis.CSI;
  if (!CSI) return;

  const BRIDGE_SOURCE = 'cannabis-sage-bridge';
  let active = false;
  let pdpTasteProfile = { enabled: false };
  /** In-memory expand preference; default collapsed until storage says otherwise. */
  let panelExpanded = false;
  /** Last product (or loading stub) painted into the panel / tab. */
  let panelProduct = null;
  /** True after the user hits ✕ this visit — pending load must not remount. */
  let panelDismissed = false;
  let tabPlaceTimer = null;
  let tabResizeHandler = null;
  let tabScrollHandler = null;
  let tabMutationObserver = null;
  /** Open shadow roots already watched for late Jane Boost / chat chrome. */
  let tabObservedRoots = null;
  /** Polls for attachShadow on pre-existing hosts (no childList event). */
  let tabShadowScanTimer = null;

  function requestPdpBridge(timeoutMs = 1000) {
    return new Promise((resolve) => {
      const requestId = `csi-pdp-${Date.now()}`;
      const strategy = CSI.registry?.getActiveAdapter?.()?.bridgeStrategy || 'sunnyside';
      if (strategy === 'none') {
        resolve(null);
        return;
      }
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.source !== BRIDGE_SOURCE || data.direction !== 'result') return;
        if (data.requestId !== requestId) return;
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(data.result || null);
      };
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMessage);
        resolve(null);
      }, timeoutMs);
      window.addEventListener('message', onMessage);
      window.postMessage(
        { source: BRIDGE_SOURCE, direction: 'request', requestId, action: 'extractPdp', strategy },
        '*'
      );
    });
  }

  async function loadProfile() {
    const url = location.href.split(/[?#]/)[0];
    let product = {};

    let bridge = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      bridge = await requestPdpBridge();
      if (bridge && !bridge.error && (bridge.id || bridge.cannabinoids || bridge.name)) break;
      await new Promise((r) => setTimeout(r, 350));
    }
    if (bridge && !bridge.error) {
      const extracted = CSI.extractProductData(
        {
          id: bridge.id,
          slug: bridge.slug,
          name: bridge.name,
          cannabinoids: bridge.cannabinoids,
          potency: bridge.potency,
          terpenes: bridge.terpenes
        },
        url
      );
      product = { ...(extracted || {}), price: bridge.price, onSale: bridge.onSale, weightText: bridge.weightText };
      const fromBridge = CSI.readProvenance?.(bridge.provenanceRaw);
      if (fromBridge) product.provenance = fromBridge;
    }

    const needsFetch =
      !CSI.hasCannabinoidInfo(product.cannabinoids) || !CSI.hasDetailedTerpeneBreakdown(product.terpenes);

    if (needsFetch) {
      const data = await CSI.fetchProductDetails(url);
      const adapter = CSI.registry?.getActiveAdapter?.() || CSI.registry?.resolveAdapter?.(url);
      let parsed = data && !data.error ? data : null;
      // SPA embeds (e.g. Dutchie) often block background HTML fetch — scrape live DOM.
      const stillNeedsChem =
        !parsed ||
        !CSI.hasCannabinoidInfo(parsed.cannabinoids) ||
        !CSI.hasDetailedTerpeneBreakdown(parsed.terpenes);
      if (stillNeedsChem && adapter?.parseProductHtml && document.documentElement) {
        try {
          const live = adapter.parseProductHtml(document.documentElement.outerHTML, url);
          if (live && (CSI.hasCannabinoidInfo(live.cannabinoids) || CSI.hasTerpeneInfo(live.terpenes))) {
            parsed = {
              ...(parsed || {}),
              ...live,
              cannabinoids: { ...(parsed?.cannabinoids || {}), ...(live.cannabinoids || {}) },
              terpenes: CSI.hasDetailedTerpeneBreakdown(live.terpenes)
                ? live.terpenes
                : live.terpenes || parsed?.terpenes,
              url: live.url || parsed?.url || url,
              status: 'ok'
            };
          }
        } catch {
          /* ignore live scrape errors */
        }
      }
      if (!parsed) {
        const hasChem =
          CSI.hasCannabinoidInfo(product.cannabinoids) || CSI.hasTerpeneInfo(product.terpenes);
        if (!hasChem) {
          const failed = {
            ...product,
            url,
            status: 'error',
            error: (data && data.error) || 'Failed to load chem'
          };
          failed.price = failed.price ?? CSI.parsePrice(document.body?.innerText || '');
          await attachDealVsMedian(failed);
          await attachPreferenceMatch(failed);
          await attachSimilarByChem(failed);
          await attachCrossStoreSoftMatch(failed);
          return failed;
        }
        // Keep bridge / listing chem when PDP HTML fetch fails (Cloudflare on Dutchie).
        product = { ...product, url, status: 'ok' };
      } else {
        const parsedTerpenes = CSI.hasTerpeneInfo(parsed.terpenes) ? parsed.terpenes : null;
        product = {
          ...product,
          url: parsed.url || url,
          name: parsed.name || product.name || document.querySelector('h1')?.textContent?.trim(),
          weightText: parsed.weightText || product.weightText,
          brand: parsed.brand || product.brand,
          adapterId: parsed.adapterId || product.adapterId || adapter?.id,
          cannabinoids: { ...(product.cannabinoids || {}), ...(parsed.cannabinoids || {}) },
          terpenes: CSI.hasDetailedTerpeneBreakdown(parsedTerpenes)
            ? parsedTerpenes
            : parsedTerpenes || product.terpenes,
          price: parsed.price ?? product.price ?? CSI.parsePrice(document.body.innerText),
          status:
            parsed.status === 'empty' &&
            (CSI.hasCannabinoidInfo(product.cannabinoids) || CSI.hasTerpeneInfo(product.terpenes))
              ? 'ok'
              : parsed.status || 'ok'
        };
        const mergedProvenance = CSI.mergeProvenance?.(product.provenance, parsed.provenance);
        if (mergedProvenance) product.provenance = mergedProvenance;
      }
    }

    const empty =
      !CSI.hasCannabinoidInfo(product.cannabinoids) && !CSI.hasTerpeneInfo(product.terpenes);
    product.status = empty ? 'empty' : product.status || 'ok';
    product.url = product.url || url;
    product.name = product.name || document.querySelector('h1')?.textContent?.trim() || 'Product';
    product.onSale = product.onSale || CSI.detectSale(document.body);
    product.price = product.price ?? CSI.parsePrice(document.body.innerText);
    const weightGrams = CSI.parseWeightGrams(product.weightText || document.body.innerText);
    product.dollarsPerMg = weightGrams
      ? CSI.dollarsPerMgThc(product.price, product.cannabinoids, weightGrams)
      : null;

    await attachDealVsMedian(product);
    await attachPreferenceMatch(product);
    await attachSimilarByChem(product);
    await attachCrossStoreSoftMatch(product);
    return product;
  }

  /**
   * Preference match uses the saved taste map (or the bundled seed).
   * Same tasteMap gate as listing badges — no separate upgrade wall.
   * When the gate is off, the score stays unset so compare does not
   * show a match the plan does not include.
   */
  async function attachPreferenceMatch(product) {
    product.matchScore = null;
    product.tasteMap = null;
    const profile = (await CSI.storage.loadTasteProfile?.()) || { enabled: false };
    pdpTasteProfile = profile.enabled ? profile : { enabled: false };
    if (!CSI.features?.can?.('tasteMap')) return;
    const taste = await CSI.storage.loadTasteMap();
    product.tasteMap = CSI.profile?.applyToTasteMap?.(taste, pdpTasteProfile) || taste || null;
    product.matchScore = product.tasteMap ? CSI.scoreTasteMatch(product, product.tasteMap) : null;
  }

  /**
   * PDP flag uses a median saved from a listing on this host.
   * Category comes from the product URL or from the listing snapshot for this URL.
   * No snapshot, no price, or not below median → leave the field null (no placeholder).
   */
  async function attachDealVsMedian(product) {
    product.belowCategoryMedian = null;
    product.listedBelowMedian = null;
    if (!CSI.storage?.loadCategoryMedians) return;
    const snap = await CSI.storage.loadCategoryMedians(location.hostname);
    if (!snap || !snap.categories) return;
    let categoryKey = CSI.categoryKeyFromPath(location.pathname);
    const norm = CSI.normalizeMenuUrl(product.url || location.href, location.origin);
    if (!categoryKey && norm && Array.isArray(snap.products)) {
      const hit = snap.products.find((row) => row && row.url === norm);
      if (hit && hit.categoryKey) categoryKey = hit.categoryKey;
    }
    const stats = categoryKey ? snap.categories[categoryKey] : null;
    product.categoryKey = categoryKey || null;
    product.listedBelowMedian = CSI.digest?.belowMedianState
      ? CSI.digest.belowMedianState(product.price, stats && stats.median, stats && stats.sampleCount)
      : null;
    if (!CSI.features?.can?.('dealBadges') || !CSI.dealVsCategoryMedian) return;
    product.belowCategoryMedian = CSI.dealVsCategoryMedian(
      product.price,
      stats && stats.median,
      stats && stats.sampleCount
    );
  }

  function pdpStockText() {
    const bits = [];
    const heading = document.querySelector('h1');
    if (heading) bits.push((heading.innerText || heading.textContent || '').trim());
    const root = document.querySelector('main') || document.body;
    if (!root?.querySelectorAll) return bits.filter(Boolean).join('\n');
    root.querySelectorAll('button, [role="button"]').forEach((el) => {
      if (
        el.closest(
          '#csi-pdp-panel, [data-csi-pdp], .cannabis-sage-save-btn, article, [data-testid*="product-card"], [data-landmark="product-card"], [class*="related" i], [class*="recommend" i], [class*="carousel" i]'
        )
      ) {
        return;
      }
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      // Whole label only, so a different size or a related control does not mark this product.
      if (/^(sold[\s-]*out|out\s+of\s+stock)[.!]?$/i.test(text)) bits.push(text);
    });
    return bits.filter(Boolean).join('\n');
  }

  async function notePdpSavedObservation(product) {
    if (!CSI.storage?.recordSavedObservation || !CSI.digest || !product) return;
    const url = CSI.digest.allowlistedUrl(product.url || location.href);
    if (!url) return;
    const saved = await CSI.storage.loadSavedItems();
    if (!saved.some((item) => item.url === url)) return;
    await CSI.storage.recordSavedObservation(url, {
      price: product.price,
      onSale: !!product.onSale,
      belowMedian: product.listedBelowMedian != null ? product.listedBelowMedian : null,
      inStock: CSI.digest.inStockFromListed({ text: pdpStockText(), price: product.price }),
      name: product.name,
      seenAt: Date.now()
    });
    if (!CSI.features?.can?.(CSI.digest.FEATURE_ID)) {
      CSI.digest.syncBadge(0);
      return;
    }
    const view = await CSI.storage.previewSavedDigest(Date.now());
    CSI.digest.syncBadge(CSI.digest.badgeCount(view));
  }

  /**
   * Same-menu neighbors from already-cached listing/PDP chem on this host.
   * No extra product fetches and no new catalog. Too few neighbors → calm note.
   * Free: the list is chem, not a Pro wall. Gate off (if ever) omits the block.
   */
  async function attachSimilarByChem(product) {
    product.similarByChem = null;
    if (!CSI.features?.can?.('similarByChem')) return;
    if (!product || product.status === 'error' || product.status === 'empty') return;
    if (!CSI.hasCannabinoidInfo(product.cannabinoids) && !CSI.hasTerpeneInfo(product.terpenes)) {
      return;
    }
    const host = typeof location !== 'undefined' ? location.hostname : '';
    const origin = typeof location !== 'undefined' ? location.origin : '';
    const entries = (await CSI.storage?.listPdpCache?.({ host })) || [];
    const snap = await CSI.storage?.loadCategoryMedians?.(host);
    const byUrl = new Map();
    (snap && Array.isArray(snap.products) ? snap.products : []).forEach((row) => {
      if (!row || !row.url) return;
      byUrl.set(CSI.normalizeMenuUrl(row.url, origin), row.categoryKey || null);
    });
    let categoryKey = CSI.categoryKeyFromPath(
      typeof location !== 'undefined' ? location.pathname : ''
    );
    const selfUrl = CSI.normalizeMenuUrl(product.url || (typeof location !== 'undefined' ? location.href : ''), origin);
    if (!categoryKey && selfUrl) categoryKey = byUrl.get(selfUrl) || null;
    if (categoryKey) product.categoryKey = product.categoryKey || categoryKey;

    const candidates = entries.map((row) => {
      const url = CSI.normalizeMenuUrl(row.url, origin);
      const data = row.data && typeof row.data === 'object' ? row.data : {};
      return {
        ...data,
        url,
        categoryKey: data.categoryKey || byUrl.get(url) || null
      };
    });

    const ranked = CSI.rankSimilarByChem(product, candidates, {
      host,
      origin,
      categoryKey: product.categoryKey || categoryKey || null,
      max: CSI.SIMILAR_CHEM_MAX_NEIGHBORS,
      minScore: CSI.SIMILAR_CHEM_MIN_SCORE
    });
    if (!ranked.neighbors.length) {
      ranked.note = CSI.ui?.SIMILAR_CHEM_COPY?.tooFew || '';
    }
    product.similarByChem = ranked;
  }

  /**
   * Other-store soft matches from the same 6-hour TTL cache.
   * Pro (multiStore): list cached rows from other adapters.
   * Free: quiet note that Pro is coming soon (no checkout).
   * No other-store rows in cache → calm note. Never fetches a new host.
   */
  async function attachCrossStoreSoftMatch(product) {
    product.crossStoreMatch = null;
    if (!product || product.status === 'error' || product.status === 'empty') return;
    if (!CSI.features?.can?.('multiStore')) {
      product.crossStoreMatch = { locked: true };
      return;
    }
    const url = product.url || (typeof location !== 'undefined' ? location.href : '');
    const adapterId =
      CSI.registry?.getActiveAdapter?.()?.id || CSI.adapterIdFromUrl?.(url) || null;
    if (adapterId) product.adapterId = product.adapterId || adapterId;
    if (!product.categoryKey && typeof location !== 'undefined') {
      product.categoryKey = CSI.categoryKeyFromPath(location.pathname) || product.categoryKey;
    }
    if (url && CSI.storage?.setPdpCache && CSI.buildPdpCacheRecord) {
      const record = CSI.buildPdpCacheRecord(product, { url, adapterId });
      if (record && (CSI.hasCannabinoidInfo(product.cannabinoids) || CSI.hasTerpeneInfo(product.terpenes))) {
        await CSI.storage.setPdpCache(url, record, { merge: true });
      }
    }
    const entries = (await CSI.storage?.listPdpCache?.({ excludeAdapterId: adapterId })) || [];
    const ranked = CSI.rankCrossStoreSoftMatch(product, entries, {
      excludeAdapterId: adapterId,
      origin: typeof location !== 'undefined' ? location.origin : '',
      max: CSI.CROSS_STORE_MAX_MATCHES,
      minScore: CSI.CROSS_STORE_MIN_SCORE
    });
    if (!ranked.matches.length) {
      ranked.note = CSI.ui?.CROSS_STORE_COPY?.tooFew || '';
    }
    product.crossStoreMatch = ranked;
  }

  function clearPdpBuyboxChemInject() {
    document
      .querySelectorAll('#csi-pdp-inline, [data-csi-pdp-inline], .csi-pdp-buybox-chem')
      .forEach((n) => n.remove());
  }

  function disconnectCollapsedTabPlacement() {
    if (tabPlaceTimer) {
      clearTimeout(tabPlaceTimer);
      tabPlaceTimer = null;
    }
    if (tabShadowScanTimer) {
      clearInterval(tabShadowScanTimer);
      tabShadowScanTimer = null;
    }
    if (tabResizeHandler) {
      window.removeEventListener('resize', tabResizeHandler);
      tabResizeHandler = null;
    }
    if (tabScrollHandler) {
      window.removeEventListener('scroll', tabScrollHandler, true);
      tabScrollHandler = null;
    }
    if (tabMutationObserver) {
      tabMutationObserver.disconnect();
      tabMutationObserver = null;
    }
    tabObservedRoots = null;
  }

  /** Light + open shadow roots (Beyond Hello Jane Boost keeps ATC in #shadow-host). */
  function queryHostAll(selector) {
    if (CSI.querySelectorAllDeep) return CSI.querySelectorAllDeep(selector);
    try {
      return Array.from(document.querySelectorAll(selector));
    } catch {
      return [];
    }
  }

  function elementIsFixedOrSticky(el) {
    let n = el;
    while (n && n.nodeType === 1) {
      try {
        const pos = getComputedStyle(n).position;
        if (pos === 'fixed' || pos === 'sticky') return true;
      } catch {
        /* ignore */
      }
      n = n.parentElement || n.getRootNode?.()?.host || null;
    }
    return false;
  }

  /**
   * Generic host obstacles for collapsed-tab placement: product titles (h1),
   * add-to-cart/bag controls, size pickers, compact price-like leaves, and
   * fixed chat launchers. Not retailer-specific. Scans open shadow roots.
   */
  function collectHostObstacleRects() {
    const out = [];
    const seen = new Set();
    const pushEl = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      // closest() stays inside the current root; fine for light-DOM CSI chrome.
      if (el.closest?.('#csi-pdp-panel, [data-csi-pdp]')) return false;
      if (seen.has(el)) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 1) || !(r.height > 1)) return false;
      if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) {
        return false;
      }
      seen.add(el);
      out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      return true;
    };

    /** True when el sits under an already-collected purchase CTA or price leaf. */
    const insideSeenAncestor = (el) => {
      let node = el?.parentElement || el?.parentNode || null;
      while (node) {
        if (seen.has(node)) return true;
        node = node.parentElement || node.parentNode || null;
      }
      return false;
    };

    queryHostAll('h1').forEach(pushEl);

    // Purchase CTAs: buttons/links/role=button/submit — nested spans OK; match
    // boundary-spaced text / aria-label / value / title (covers Add to Bag).
    const matchPurchase = CSI.ui?.isPurchaseControlText
      ? (raw) => CSI.ui.isPurchaseControlText(raw)
      : (raw) => /\badd\s+to\s+(cart|bag)\b/i.test(String(raw || ''));
    const controlText = (el) =>
      CSI.ui?.hostControlMatchText?.(el) || el.textContent || '';
    queryHostAll('button, a, [role="button"], input[type="submit"], input[type="button"]').forEach(
      (el) => {
        const bits = [
          controlText(el),
          el.getAttribute?.('aria-label') || '',
          el.getAttribute?.('title') || '',
          el.value || ''
        ];
        if (bits.some((bit) => matchPurchase(bit))) pushEl(el);
      }
    );

    // Compact price leaves ($12 / $12.00). Cap accepted visible rects only.
    let priceHits = 0;
    queryHostAll('span, p, strong, b, [class*="price" i], [data-testid*="price" i]').forEach(
      (el) => {
        if (priceHits >= 24) return;
        if (el.children && el.children.length > 2) return;
        if (el.querySelector?.('button, a, [role="button"]')) return;
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.length > 48) return;
        if (!/^\$\s?\d+(?:\.\d{1,2})?\b/.test(text)) return;
        if (pushEl(el)) priceHits += 1;
      }
    );

    // Size pickers: visible native <select> and listbox/combobox roles.
    // Skip when already nested under a collected purchase control or price leaf.
    queryHostAll('select, [role="listbox"], [role="combobox"]').forEach((el) => {
      if (insideSeenAncestor(el)) return;
      pushEl(el);
    });

    // Fixed/sticky corner chat launchers only (Zendesk #launcher, Intercom-style).
    // Require fixed/sticky + bottom-corner so in-page "help"/"chat" copy is ignored.
    const pushCornerChat = (el, maxSide = 160) => {
      if (!el || seen.has(el)) return;
      if (!elementIsFixedOrSticky(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width > maxSide || r.height > maxSide) return;
      const nearBottom = r.bottom > window.innerHeight - 140;
      const nearSide = r.left < 140 || r.right > window.innerWidth - 140;
      if (nearBottom && nearSide) pushEl(el);
    };
    queryHostAll(
      [
        'iframe#launcher',
        '#launcher',
        'iframe[title*="chat" i]',
        'iframe[title*="help" i]',
        'iframe[title*="messaging" i]',
        'button[aria-label*="chat" i]',
        'button[aria-label*="help" i]',
        '[role="button"][aria-label*="chat" i]',
        '[role="button"][aria-label*="help" i]'
      ].join(', ')
    ).forEach((el) => pushCornerChat(el, 160));
    queryHostAll('iframe').forEach((el) => pushCornerChat(el, 120));

    return out;
  }

  function placeCollapsedTab(panel) {
    if (!panel || !panel.isConnected || !CSI.ui?.pickCollapsedTabSlot) return;
    // No full shadow discovery here — scroll/resize/mutation already throttle that.
    // Full scans stay on watcher startup + the bounded late-attachShadow poll.
    const applyOnce = () => {
      if (!panel.isConnected) return;
      const box = panel.getBoundingClientRect();
      const tabW = Math.max(Math.ceil(box.width) || 0, 200);
      const tabH = Math.max(Math.ceil(box.height) || 0, 40);
      const slot = CSI.ui.pickCollapsedTabSlot({
        tabW,
        tabH,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        obstacles: collectHostObstacleRects(),
        margin: 12,
        bottomInset: 16,
        headerClear: 72,
        clearance: 8
      });
      if (slot && slot.name) panel.setAttribute('data-csi-tab-slot', slot.name);
    };
    applyOnce();
    // Recompute after layout so the measured tab size matches the painted slot.
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => applyOnce());
    }
  }

  function scheduleCollapsedTabPlacement(panel, delayMs = 120) {
    if (!panel) return;
    if (tabPlaceTimer) clearTimeout(tabPlaceTimer);
    tabPlaceTimer = setTimeout(() => {
      tabPlaceTimer = null;
      placeCollapsedTab(panel);
    }, delayMs);
  }

  // Keep in sync with collectHostObstacleRects (CTA / title / size / price / launcher).
  const PLACEMENT_CHROME_SEL =
    'button, a, [role="button"], h1, iframe, input[type="submit"], input[type="button"], select, [role="listbox"], [role="combobox"], [class*="price" i], [data-testid*="price" i]';

  function nodeLooksLikePriceLeaf(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (!el.matches?.('span, p, strong, b, [class*="price" i], [data-testid*="price" i]')) {
        return false;
      }
    } catch {
      return false;
    }
    if (el.children && el.children.length > 2) return false;
    if (el.querySelector?.('button, a, [role="button"]')) return false;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length > 48) return false;
    return /^\$\s?\d+(?:\.\d{1,2})?\b/.test(text);
  }

  function rootLooksLikePlacementChrome(root, depth = 0) {
    if (!root?.querySelector || depth > 6) return false;
    try {
      if (root.querySelector(PLACEMENT_CHROME_SEL)) return true;
      const leaves = root.querySelectorAll(
        'span, p, strong, b, [class*="price" i], [data-testid*="price" i]'
      );
      for (let i = 0; i < leaves.length && i < 24; i += 1) {
        if (nodeLooksLikePriceLeaf(leaves[i])) return true;
      }
      // Recurse into nested open shadows (querySelector cannot cross boundaries).
      const hosts = root.querySelectorAll('*');
      for (let i = 0; i < hosts.length; i += 1) {
        if (hosts[i].shadowRoot && rootLooksLikePlacementChrome(hosts[i].shadowRoot, depth + 1)) {
          return true;
        }
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  function nodeLooksLikePlacementChrome(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (el.matches?.(PLACEMENT_CHROME_SEL)) return true;
      if (el.querySelector?.(PLACEMENT_CHROME_SEL)) return true;
    } catch {
      /* invalid matches in this root */
    }
    if (nodeLooksLikePriceLeaf(el)) return true;
    try {
      const leaves = el.querySelectorAll?.('span, p, strong, b, [class*="price" i], [data-testid*="price" i]');
      if (leaves) {
        for (let i = 0; i < leaves.length && i < 24; i += 1) {
          if (nodeLooksLikePriceLeaf(leaves[i])) return true;
        }
      }
    } catch {
      /* ignore */
    }
    // querySelector cannot see into open shadow — recurse nested carts (reinsert path).
    if (el.shadowRoot && rootLooksLikePlacementChrome(el.shadowRoot)) return true;
    try {
      const hosts = el.querySelectorAll?.('*');
      if (hosts) {
        for (let i = 0; i < hosts.length; i += 1) {
          if (hosts[i].shadowRoot && rootLooksLikePlacementChrome(hosts[i].shadowRoot)) {
            return true;
          }
        }
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  function mutationTouchesHostChrome(records) {
    for (const rec of records || []) {
      const isShadowTarget = rec.target && (rec.target.nodeType === 11 || rec.target.host);
      if (isShadowTarget) {
        // Ignore toast/spinner churn inside Jane Boost; only CTA / title / launcher structure.
        for (const node of rec.addedNodes || []) {
          if (nodeLooksLikePlacementChrome(node)) return true;
        }
        for (const node of rec.removedNodes || []) {
          if (nodeLooksLikePlacementChrome(node)) return true;
        }
        continue;
      }
      const nodes = [];
      if (rec.target) nodes.push(rec.target);
      if (rec.addedNodes && rec.addedNodes.length) nodes.push(...rec.addedNodes);
      if (rec.removedNodes && rec.removedNodes.length) nodes.push(...rec.removedNodes);
      for (const node of nodes) {
        const el = node.nodeType === 1 ? node : node.parentElement;
        if (!el || !el.closest) continue;
        if (el.closest('#csi-pdp-panel, [data-csi-pdp]')) continue;
        return true;
      }
    }
    return false;
  }

  /**
   * Walk light children and nested open shadow roots under a newly added host
   * (no full-document scan). Nested roots with pre-hydrated ATC must be observed.
   * Depth cap matches rootLooksLikePlacementChrome (6).
   */
  function collectOpenShadowRootsFrom(node, out, depth = 0) {
    if (!node || node.nodeType !== 1 || depth > 6) return;
    if (node.shadowRoot) {
      out.push(node.shadowRoot);
      let shadowKids;
      try {
        shadowKids = node.shadowRoot.querySelectorAll('*');
      } catch {
        shadowKids = null;
      }
      if (shadowKids) {
        for (let i = 0; i < shadowKids.length; i += 1) {
          const nested = shadowKids[i];
          if (nested.shadowRoot) collectOpenShadowRootsFrom(nested, out, depth + 1);
        }
      }
    }
    const kids = node.children;
    if (!kids || !kids.length) return;
    for (let i = 0; i < kids.length; i += 1) collectOpenShadowRootsFrom(kids[i], out, depth);
  }

  /**
   * Observe document.body plus open shadow roots so late ATC chrome triggers re-place.
   * Prefer `{ fromNodes }` on mutations; use `{ full: true }` only for initial / late attachShadow polls.
   * @returns {number} count of newly observed roots.
   */
  function observePlacementRoots({ full = false, fromNodes = null } = {}) {
    if (!tabMutationObserver || !document.body) return 0;
    if (!tabObservedRoots) tabObservedRoots = new WeakSet();
    let added = 0;
    const tryObserve = (root) => {
      if (!root || tabObservedRoots.has(root)) return;
      try {
        tabMutationObserver.observe(root, { childList: true, subtree: true });
        tabObservedRoots.add(root);
        added += 1;
      } catch {
        /* closed shadow / detached */
      }
    };
    tryObserve(document.body);
    if (full) {
      queryHostAll('*').forEach((el) => {
        if (el.shadowRoot) tryObserve(el.shadowRoot);
      });
    } else if (fromNodes && fromNodes.length) {
      const roots = [];
      for (const node of fromNodes) collectOpenShadowRootsFrom(node, roots);
      roots.forEach(tryObserve);
    }
    return added;
  }

  /**
   * Pre-existing hosts may call attachShadow after watch starts — that is silent to
   * childList observers. Poll while the tab is watched (throttled; not on every place)
   * so a late root is observed before CTA hydrate and can trigger re-placement.
   */
  function startLateShadowRootScan(panel) {
    if (tabShadowScanTimer) {
      clearInterval(tabShadowScanTimer);
      tabShadowScanTimer = null;
    }
    if (typeof setInterval !== 'function') return;
    let ticks = 0;
    tabShadowScanTimer = setInterval(() => {
      ticks += 1;
      if (!panel?.isConnected) {
        clearInterval(tabShadowScanTimer);
        tabShadowScanTimer = null;
        return;
      }
      // Fast for ~10s (Jane Boost hydrate), then every 2s for the rest of the visit.
      if (ticks > 20 && ticks % 4 !== 0) return;
      if (observePlacementRoots({ full: true }) > 0) scheduleCollapsedTabPlacement(panel, 50);
    }, 500);
  }

  function watchCollapsedTabPlacement(panel) {
    disconnectCollapsedTabPlacement();
    tabResizeHandler = () => scheduleCollapsedTabPlacement(panel, 80);
    tabScrollHandler = () => scheduleCollapsedTabPlacement(panel, 80);
    window.addEventListener('resize', tabResizeHandler, { passive: true });
    // Capture phase so nested scroll containers also re-place the fixed tab.
    window.addEventListener('scroll', tabScrollHandler, { passive: true, capture: true });
    if (typeof MutationObserver !== 'undefined' && document.body) {
      // childList only — ignore characterData churn from live menus.
      tabMutationObserver = new MutationObserver((records) => {
        const addedEls = [];
        for (const rec of records || []) {
          for (const n of rec.addedNodes || []) {
            if (n.nodeType === 1) addedEls.push(n);
          }
        }
        // Only walk newly added hosts — not a full deep '*' scan per mutation.
        // If we just observed a nested root that already holds ATC, re-place even when
        // light-DOM querySelector cannot see into that shadow (count would otherwise be lost).
        const newlyObserved = addedEls.length
          ? observePlacementRoots({ fromNodes: addedEls })
          : 0;
        if (newlyObserved > 0 || mutationTouchesHostChrome(records)) {
          scheduleCollapsedTabPlacement(panel, 200);
        }
      });
      // Observe body + current open shadows before the first place pass.
      observePlacementRoots({ full: true });
      startLateShadowRootScan(panel);
    }
    placeCollapsedTab(panel);
  }

  function applyPdpPanelBox(el, { collapsed = false } = {}) {
    if (!el) return;
    if (collapsed) {
      el.style.cssText = [
        'position:fixed',
        'top:auto',
        'bottom:16px',
        'right:12px',
        'left:auto',
        'width:auto',
        'max-width:min(360px, calc(100vw - 24px))',
        'max-height:none',
        'overflow:visible',
        'z-index:2147483646',
        'background:#fff',
        'border:2px solid #ff6b35',
        'border-radius:999px',
        'padding:8px 12px',
        'box-shadow:0 8px 20px rgba(0,0,0,.22)',
        'font:12px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
        'color:#2c3e50',
        'display:inline-flex',
        'align-items:center',
        'gap:8px',
        'visibility:visible',
        'opacity:1',
        'pointer-events:auto',
        'transform:none',
        'box-sizing:border-box',
        'cursor:pointer',
        'text-align:left'
      ].join(';');
      return;
    }
    el.style.cssText = [
      'position:fixed',
      'top:72px',
      'right:12px',
      'left:auto',
      'bottom:auto',
      'width:min(340px, calc(100vw - 24px))',
      'max-height:calc(100vh - 96px)',
      'overflow-y:auto',
      'z-index:2147483646',
      'background:#fff',
      'border:3px solid #ff6b35',
      'border-radius:10px',
      'padding:12px 14px',
      'box-shadow:0 12px 32px rgba(0,0,0,.28)',
      'font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
      'color:#2c3e50',
      'display:block',
      'visibility:visible',
      'opacity:1',
      'pointer-events:auto',
      'transform:none',
      'box-sizing:border-box',
      'cursor:auto',
      'text-align:left'
    ].join(';');
  }

  async function setPanelExpanded(expanded) {
    panelExpanded = !!expanded;
    await CSI.storage?.savePdpPanelExpanded?.(panelExpanded);
  }

  function removePdpPanelNodes() {
    disconnectCollapsedTabPlacement();
    document.querySelectorAll('#csi-pdp-panel,[data-csi-pdp]').forEach((n) => n.remove());
  }

  function activeElementIsBodyOrGone() {
    const ae = document.activeElement;
    return !ae || ae === document.body || ae === document.documentElement;
  }

  /**
   * After Show/Hide remount, keep keyboard focus on the replacement toggle.
   * Call only when the initiating control had focus and the user did not move
   * elsewhere during the storage wait; remount typically drops focus to body.
   */
  function focusReplacementToggle(shouldFocus) {
    if (!shouldFocus) return;
    const root = document.getElementById('csi-pdp-panel');
    if (!root) return;
    const ae = document.activeElement;
    // Don't steal focus if the user already moved to another control.
    if (ae && !activeElementIsBodyOrGone() && !root.contains(ae)) return;
    if (root.matches('[data-csi-pdp-tab]')) {
      root.focus();
      return;
    }
    root.querySelector('.csi-pdp-collapse')?.focus();
  }

  /** True when focus is still on the initiating toggle, or already on body/html. */
  function shouldTransferToggleFocus(toggle, hadFocus) {
    if (!hadFocus || !toggle) return false;
    const ae = document.activeElement;
    return ae === toggle || activeElementIsBodyOrGone();
  }

  function wirePanelChrome(panel) {
    panel.querySelector('.csi-pdp-close')?.addEventListener('click', () => {
      panelDismissed = true;
      panel.remove();
    });
    panel.querySelector('.csi-pdp-collapse')?.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const toggle = event.currentTarget;
      const hadFocus = document.activeElement === toggle;
      await setPanelExpanded(false);
      if (!active || panelDismissed || !panelProduct) return;
      // Re-check after storage wait — do not steal if the user moved elsewhere.
      const transfer = shouldTransferToggleFocus(toggle, hadFocus);
      // Use latest panelProduct — the click may have started on a loading stub.
      renderPanel(panelProduct);
      // Remount removes the toggle; focus usually falls to body — restore then.
      focusReplacementToggle(transfer);
    });
  }

  function renderCollapsedTab(product) {
    clearPdpBuyboxChemInject();
    removePdpPanelNodes();
    const panel = document.createElement('button');
    panel.type = 'button';
    panel.id = 'csi-pdp-panel';
    panel.setAttribute('data-csi-pdp', '1');
    panel.setAttribute('data-csi-pdp-tab', '1');
    panel.className = 'csi-pdp-tab';
    panel.setAttribute('aria-expanded', 'false');
    const peek = CSI.ui.buildPdpPanelPeek(product);
    panel.setAttribute('aria-label', `CannabisSage, ${peek}. Show panel`);
    applyPdpPanelBox(panel, { collapsed: true });
    panel.setAttribute('data-csi-tab-slot', 'bottom-right');
    panel.innerHTML = CSI.ui.buildPdpCollapsedTab(product);
    (document.documentElement || document.body).appendChild(panel);
    watchCollapsedTabPlacement(panel);
    panel.addEventListener('click', async (event) => {
      const toggle = event.currentTarget;
      const hadFocus = document.activeElement === toggle;
      await setPanelExpanded(true);
      if (!active || panelDismissed || !panelProduct) return;
      const transfer = shouldTransferToggleFocus(toggle, hadFocus);
      // Prefer the latest product; expand must not repaint a stale loading stub.
      renderPanel(panelProduct);
      focusReplacementToggle(transfer);
    });
  }

  function renderExpandedPanel(product) {
    clearPdpBuyboxChemInject();
    removePdpPanelNodes();
    const panel = document.createElement('div');
    panel.id = 'csi-pdp-panel';
    panel.setAttribute('data-csi-pdp', '1');
    panel.setAttribute('aria-expanded', 'true');
    applyPdpPanelBox(panel, { collapsed: false });

    const isLoading = product.status === 'loading';
    if (isLoading) {
      panel.innerHTML = `${CSI.ui.buildPdpHeader({
        showClose: true,
        showCollapse: true
      })}<div class="csi-status csi-status-loading">${CSI.escapeHtml(CSI.ui.STATUS_COPY.loading)}</div>`;
      (document.documentElement || document.body).appendChild(panel);
      CSI.partners?.mountChip?.(panel);
      wirePanelChrome(panel);
      return;
    }

    let body = '';
    if (product.status === 'error') {
      body = `<div class="csi-status csi-status-error">${CSI.escapeHtml(CSI.ui.formatStatusError(product.error))}</div>`;
    } else if (product.status === 'empty') {
      body = `<div class="csi-status csi-status-empty">${CSI.escapeHtml(CSI.ui.STATUS_COPY.empty)}</div>`;
    } else {
      body = CSI.ui.buildTooltipContent(product);
    }

    const dealBits = [];
    if (product.onSale) dealBits.push('<span class="csi-badge csi-badge-deal">Sale</span>');
    if (product.dollarsPerMg != null) {
      dealBits.push(`<span class="csi-badge csi-badge-deal">≈ $${product.dollarsPerMg.toFixed(3)}/mg THC*</span>`);
    }
    const prefMatch = CSI.ui.buildPreferenceMatchPanel(product, product.tasteMap) || '';
    const boughtPanel = CSI.ui.buildBoughtBeforePanel(product, pdpTasteProfile) || '';
    let medianStrip = '';
    if (CSI.features?.can?.('dealBadges')) {
      const medianBadge = CSI.ui.buildDealVsMedianBadge(product.belowCategoryMedian);
      if (medianBadge) dealBits.push(medianBadge);
      medianStrip = CSI.ui.buildDealVsMedianStrip(product.belowCategoryMedian);
    }

    panel.innerHTML = `
      ${CSI.ui.buildPdpHeader({ showClose: true, showCollapse: true })}
      ${CSI.ui.buildProvenanceStrip(product.provenance)}
      ${prefMatch}
      ${boughtPanel}
      ${CSI.ui.buildSimilarByChemPanel(product)}
      ${CSI.ui.buildCrossStoreMatchPanel(product)}
      <div class="csi-pdp-deals">${dealBits.join(' ')}</div>
      ${medianStrip}
      <div class="csi-pdp-body">${body}</div>
      <div class="csi-pdp-actions">
        <button type="button" class="csi-pdp-compare">Add to compare</button>
        <button type="button" class="csi-pdp-save">${CSI.escapeHtml(CSI.digest?.COPY?.save || 'Save')}</button>
      </div>
      <p class="csi-pdp-footnote">* $/mg uses listed price and estimated THC% × package weight when available. Not medical advice.</p>
    `;
    document.documentElement.appendChild(panel);
    CSI.glossary?.wireTerpeneClicks(panel);
    CSI.partners?.mountChip?.(panel);

    wirePanelChrome(panel);
    panel.querySelector('[data-csi-bought]')?.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-csi-flag]');
      if (!btn) return;
      event.preventDefault();
      const url = panel.querySelector('[data-csi-bought]')?.getAttribute('data-csi-product-url') || product.url;
      const saved = await CSI.storage.setBoughtBeforeFlag(url, btn.getAttribute('data-csi-flag'));
      if (!saved?.ok) return;
      pdpTasteProfile = saved.value;
      renderPanel(product);
    });
    panel.querySelector('.csi-pdp-compare').addEventListener('click', async () => {
      const compareBtn = panel.querySelector('.csi-pdp-compare');
      if (compareBtn.disabled) return;
      compareBtn.disabled = true;
      try {
        const list = CSI.storage.loadCompareStrict
          ? await CSI.storage.loadCompareStrict()
          : await CSI.storage.loadCompare();
        const compareUrl =
          CSI.normalizeMenuUrl?.(product.url || location.href, location.origin) ||
          String(product.url || '')
            .split(/[?#]/)[0]
            .replace(/\/$/, '');
        const storedCompareUrl = (raw) =>
          CSI.normalizeMenuUrl?.(raw, location.origin) ||
          String(raw || '')
            .split(/[?#]/)[0]
            .replace(/\/$/, '');
        if (list.some((p) => storedCompareUrl(p.url) === compareUrl)) {
          compareBtn.textContent = 'Already selected';
          compareBtn.disabled = false;
          return;
        }
        if (list.length >= CSI.MAX_COMPARE) {
          alert(`Maximum ${CSI.MAX_COMPARE} products in compare tray`);
          compareBtn.disabled = false;
          return;
        }
        list.push({
          url: compareUrl,
          name: product.name,
          cannabinoids: product.cannabinoids,
          terpenes: product.terpenes,
          price: product.price,
          onSale: product.onSale,
          matchScore: product.matchScore
        });
        try {
          await CSI.storage.saveCompare(list);
        } catch (e) {
          CSI.warn?.('saveCompare failed', e);
          compareBtn.textContent = 'Could not add';
          compareBtn.disabled = false;
          return;
        }
        compareBtn.textContent = 'Added ✓';
        compareBtn.disabled = false;
      } catch (e) {
        CSI.warn?.('loadCompare failed', e);
        compareBtn.textContent = 'Could not add';
        compareBtn.disabled = false;
      }
    });
    const saveBtn = panel.querySelector('.csi-pdp-save');
    if (saveBtn && CSI.digest && CSI.storage?.toggleSavedItem) {
      const savedUrl = CSI.digest.allowlistedUrl(product.url || location.href);
      const paint = (saved) => {
        saveBtn.textContent = saved ? CSI.digest.COPY.saved : CSI.digest.COPY.save;
        saveBtn.title = CSI.digest.COPY.saveTitle;
      };
      CSI.storage.loadSavedItems().then((items) => {
        paint(!!savedUrl && items.some((item) => item.url === savedUrl));
      });
      saveBtn.addEventListener('click', async () => {
        if (!savedUrl) return;
        saveBtn.disabled = true;
        const result = await CSI.storage.toggleSavedItem({
          url: savedUrl,
          name: product.name,
          adapterId: product.adapterId || CSI.registry?.getActiveAdapter?.()?.id || '',
          observation: {
            price: product.price,
            onSale: !!product.onSale,
            belowMedian: product.listedBelowMedian != null ? product.listedBelowMedian : null,
            inStock: CSI.digest.inStockFromListed({ text: pdpStockText(), price: product.price }),
            name: product.name,
            seenAt: Date.now()
          }
        });
        saveBtn.disabled = false;
        if (!result?.ok && result?.error === 'list full') {
          saveBtn.textContent = CSI.digest.COPY.listFull;
          setTimeout(() => {
            CSI.storage.loadSavedItems().then((items) => {
              paint(!!savedUrl && items.some((item) => item.url === savedUrl));
            });
          }, 1800);
          return;
        }
        paint(!!result?.saved);
        if (!CSI.features?.can?.(CSI.digest.FEATURE_ID)) {
          CSI.digest.syncBadge(0);
          return;
        }
        const view = await CSI.storage.previewSavedDigest(Date.now());
        CSI.digest.syncBadge(CSI.digest.badgeCount(view));
      });
    }
  }

  /** True when keyboard focus is on the Show/Hide toggle about to be remounted. */
  function panelToggleHeldFocus(root) {
    if (!root) return false;
    const ae = document.activeElement;
    if (!ae) return false;
    if (root.matches?.('[data-csi-pdp-tab]') && ae === root) return true;
    if (ae.matches?.('.csi-pdp-collapse') && root.contains?.(ae)) return true;
    return false;
  }

  /**
   * Paint the PDP chrome for the current expand preference.
   * Loading → loaded must reuse panelExpanded (never auto-expand).
   * ✕ dismissal keeps pending loads from remounting until the next startPdp.
   * When the remount replaces a focused Show/Hide toggle, restore focus on the
   * replacement only — never steal focus from host page controls.
   */
  function renderPanel(product) {
    if (panelDismissed) return;
    const existing = document.getElementById('csi-pdp-panel');
    const restoreToggleFocus = panelToggleHeldFocus(existing);
    panelProduct = product;
    if (panelExpanded) renderExpandedPanel(product);
    else renderCollapsedTab(product);
    focusReplacementToggle(restoreToggleFocus);
  }

  function teardownPdp() {
    active = false;
    panelProduct = null;
    panelDismissed = false;
    disconnectCollapsedTabPlacement();
    clearPdpBuyboxChemInject();
    removePdpPanelNodes();
  }

  async function startPdp() {
    if (active) {
      // Re-entered same PDP mode (e.g. product→product SPA): refresh panel
      removePdpPanelNodes();
    }
    active = true;
    panelDismissed = false;
    CSI.log(`pdp start v${CSI.VERSION}`, location.href);
    await CSI.entitlement?.refreshIsPro?.();
    await CSI.glossary.ensureGlossary();
    // Default collapsed; only expand when the user previously chose expanded.
    panelExpanded = !!(await CSI.storage?.loadPdpPanelExpanded?.());

    const mount = () => {
      if (!document.body) {
        setTimeout(mount, 50);
        return;
      }
      if (!active) return;
      const adapter = CSI.registry?.refreshActiveAdapter?.() || CSI.registry?.getActiveAdapter?.();
      if (!adapter || adapter.routeMode(location.pathname) !== 'pdp') return;
      // Do not force-expand on load; paint loading with the remembered preference.
      renderPanel({ status: 'loading' });
      loadProfile()
        .then((product) => {
          if (!active) return;
          renderPanel(product);
          notePdpSavedObservation(product);
        })
        .catch((e) => {
          CSI.error(e);
          if (active) renderPanel({ status: 'error', error: e.message || 'Unexpected error' });
        });
    };
    mount();
  }

  CSI.routes = CSI.routes || {};
  CSI.routes.startPdp = startPdp;
  CSI.routes.teardownPdp = teardownPdp;
})();
