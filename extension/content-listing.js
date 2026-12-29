/**
 * Listing page controller — badges, filters, sort, hover, compare tray.
 */
(function () {
  'use strict';
  const CSI = globalThis.CSI;
  if (!CSI) {
    console.error('CannabisSage: core not loaded');
    return;
  }

    const state = {
    selection: [],
    savedUrls: new Set(),
    tasteMap: null,
    profile: { enabled: false },
    filters: { ...CSI.storage.DEFAULT_FILTERS },
    cardMeta: new WeakMap()
  };

  let mutationObserver = null;
  let enhanceTimer = null;
  let isEnhancing = false;
  let lastPath = location.pathname;
  let tray = null;
  let filterBar = null;
  let storageListener = null;
  let active = false;
  let compareWrite = Promise.resolve();
  let compareStateKnown = false;
  let filtersStateKnown = false;

  function getSelection() {
    return state.selection;
  }
  function setSelection(list) {
    state.selection = list.slice(0, CSI.MAX_COMPARE);
  }
  function enqueueCompare(task) {
    const run = compareWrite.then(task, task);
    compareWrite = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
  function reloadCompareFromStorage() {
    return enqueueCompare(async () => {
      try {
        state.selection = await CSI.storage.loadCompareStrict();
        compareStateKnown = true;
        refreshCompareButtons();
      } catch (e) {
        CSI.warn?.('loadCompare failed', e);
        compareStateKnown = false;
      }
    });
  }
  async function confirmCompareState() {
    if (compareStateKnown) return 'ready';
    try {
      state.selection = await CSI.storage.loadCompareStrict();
      compareStateKnown = true;
      refreshCompareButtons();
      return 'refreshed';
    } catch (e) {
      CSI.warn?.('loadCompare failed', e);
      return 'failed';
    }
  }
  async function clearCompareSelection() {
    return enqueueCompare(async () => {
      const confirmed = await confirmCompareState();
      if (confirmed === 'failed') return false;
      const previous = state.selection.slice();
      state.selection = [];
      return persist(previous);
    });
  }
  function refreshCompareButtons() {
    findProductCards().forEach((card) => syncSelectButtonForCard(card));
    tray?.updateTrayButton();
  }
  async function persist(previous) {
    try {
      await CSI.storage.saveCompare(state.selection);
      compareStateKnown = true;
      return true;
    } catch (e) {
      CSI.warn?.('saveCompare failed', e);
      try {
        state.selection = await CSI.storage.loadCompareStrict();
        compareStateKnown = true;
      } catch (readErr) {
        CSI.warn?.('loadCompare failed', readErr);
        if (previous) state.selection = previous;
        compareStateKnown = false;
      }
      refreshCompareButtons();
      return false;
    }
  }

  function findProductCards() {
    const adapter = CSI.registry?.getActiveAdapter?.();
    if (adapter?.findProductCards) return adapter.findProductCards();
    return [];
  }

  function isLikelyProductCard(element) {
    const adapter = CSI.registry?.getActiveAdapter?.();
    if (adapter?.isLikelyProductCard) return adapter.isLikelyProductCard(element);
    return false;
  }

  function cardHost(cardEl) {
    const adapter = CSI.registry?.getActiveAdapter?.();
    if (adapter?.cardHost) return adapter.cardHost(cardEl);
    return cardEl;
  }

  /** Badge / select mount — adapters may redirect away from flex-row card roots. */
  function chromeMount(cardEl) {
    const adapter = CSI.registry?.getActiveAdapter?.();
    if (typeof adapter?.listingMount === 'function') {
      try {
        const mount = adapter.listingMount(cardEl);
        if (mount) return mount;
      } catch {
        /* fall through */
      }
    }
    return cardHost(cardEl);
  }

  const querySelectorAllDeep = (...args) => CSI.querySelectorAllDeep(...args);

  let listingCssText = null;
  let listingCssPromise = null;
  const FALLBACK_LISTING_CSS = `
.csi-badge-row{display:flex;flex-wrap:wrap;gap:4px;justify-content:center;align-items:center;margin:6px 4px 0;position:relative;z-index:15;flex:0 0 auto;align-self:stretch;height:auto;min-height:0;width:auto;max-width:100%;box-sizing:border-box}
.csi-badge{display:inline-block;font-size:10px;font-weight:700;padding:2px 6px;border-radius:3px;background:#fff;border:1px solid #ddd;color:#2c3e50;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;flex:0 0 auto;align-self:flex-start;height:auto;min-height:0;width:auto;box-sizing:border-box}
.csi-badge-thc{border-color:#ff6b35;color:#ff6b35}
.csi-badge-terp{border-color:#6e7781;cursor:pointer}
.csi-badge-match{background:#e8f5e9;border-color:#1f883d;color:#1f883d}
.csi-badge-deal{background:#fff3e0;border-color:#ef6c00;color:#ef6c00}
.csi-badge-loading{color:#666}
.csi-badge-empty,.csi-badge-error{color:#b45309;border-color:#f0c36d}
.cannabis-sage-select-btn{margin:0;padding:2px 8px;background:#ff6b35;color:#fff;border:2px solid #2c3e50;border-radius:4px;cursor:pointer;font-size:10px;font-weight:600;display:inline-block;width:auto;height:auto;min-height:0;flex:0 0 auto;align-self:center;position:relative;z-index:20;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;box-shadow:0 2px 6px rgba(0,0,0,.2);box-sizing:border-box;white-space:nowrap;line-height:1.2}
.cannabis-sage-select-btn:hover:not(:disabled){background:#e55a2b}
.cannabis-sage-select-btn.is-selected{background:#28a745;border-color:#1f883d}
.cannabis-sage-save-btn{margin:0;padding:2px 8px;background:#fff;color:#2c3e50;border:2px solid #2c3e50;border-radius:4px;cursor:pointer;font-size:10px;font-weight:600;display:inline-block;width:auto;height:auto;min-height:0;flex:0 0 auto;align-self:center;position:relative;z-index:20;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;box-sizing:border-box;white-space:nowrap;line-height:1.2}
.csi-listing-mount{flex:0 0 auto;width:100%;max-width:100%;box-sizing:border-box;display:block;align-self:stretch;height:auto;min-height:0}
`.trim();

  function loadListingCss() {
    if (listingCssText != null) return Promise.resolve(listingCssText);
    if (listingCssPromise) return listingCssPromise;
    listingCssPromise = CSI.fetchPackagedText('content.css')
      .then((t) => {
        listingCssText = t || FALLBACK_LISTING_CSS;
        return listingCssText;
      })
      .catch(() => {
        listingCssText = FALLBACK_LISTING_CSS;
        return listingCssText;
      });
    return listingCssPromise;
  }

  /** Chrome content_scripts CSS does not pierce open shadow roots — inject there. */
  function shadowRootOf(elOrRoot) {
    if (!elOrRoot) return null;
    if (typeof ShadowRoot !== 'undefined' && elOrRoot instanceof ShadowRoot) return elOrRoot;
    const root = elOrRoot.getRootNode?.();
    if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) return root;
    return null;
  }

  function ensureListingStylesFor(elOrRoot) {
    const root = shadowRootOf(elOrRoot);
    if (!root) return;
    if (root.querySelector?.('style[data-csi-listing-css]')) return;
    const style = document.createElement('style');
    style.setAttribute('data-csi-listing-css', '1');
    style.textContent = listingCssText || FALLBACK_LISTING_CSS;
    root.prepend(style);
    if (listingCssText == null) {
      loadListingCss().then((css) => {
        if (style.isConnected) style.textContent = css;
      });
    }
  }

  // Recreated with each MutationObserver lifetime — must not survive teardown,
  // or shadow roots still mounted across listing↔PDP are skipped on re-entry.
  let observedShadowRoots = new WeakSet();

  function observeOpenShadowRoots(root) {
    if (!mutationObserver) return;
    const start = root || document;
    if (!start?.querySelectorAll) return;
    let elements;
    try {
      elements = start.querySelectorAll('*');
    } catch {
      return;
    }
    for (const el of elements) {
      const sr = el.shadowRoot;
      if (!sr || observedShadowRoots.has(sr)) continue;
      observedShadowRoots.add(sr);
      mutationObserver.observe(sr, { childList: true, subtree: true });
      ensureListingStylesFor(sr);
      observeOpenShadowRoots(sr);
    }
  }

  /** Undo inline flex-wrap we set on Sweed flex-row card roots. */
  function revertFlexWrapPatches() {
    querySelectorAllDeep('[data-csi-flex-wrap]').forEach((el) => {
      if (el.style?.flexWrap === 'wrap') el.style.flexWrap = '';
      el.removeAttribute?.('data-csi-flex-wrap');
    });
  }

  /** Undo height:auto we set so in-card chrome can expand h-full cells. */
  function revertHeightAutoPatches() {
    querySelectorAllDeep('[data-csi-height-auto]').forEach((el) => {
      if (el.style?.height === 'auto') el.style.height = '';
      el.removeAttribute?.('data-csi-height-auto');
    });
  }

  function ensureBadgeRow(cardEl) {
    const host = chromeMount(cardEl);
    ensureListingStylesFor(host);
    let row = host.querySelector(':scope > .csi-badge-row');
    if (!row) {
      row = document.createElement('div');
      row.className = 'csi-badge-row';
      host.appendChild(row);
    }
    return row;
  }

  /** Keep Compare/Save across badge redraws; prefer one compact row (overflow-hidden hosts). */
  function detachListingActionButtons(cardEl) {
    const host = chromeMount(cardEl);
    const row = host?.querySelector?.(':scope > .csi-badge-row');
    const out = [];
    for (const sel of ['.cannabis-sage-select-btn', '.cannabis-sage-save-btn']) {
      const el =
        row?.querySelector?.(sel) ||
        host?.querySelector?.(`:scope > ${sel}`) ||
        host?.querySelector?.(sel);
      if (el) {
        el.remove();
        out.push(el);
      }
    }
    return out;
  }

  function restoreListingActionButtons(cardEl, buttons) {
    if (!buttons?.length) return;
    const row = ensureBadgeRow(cardEl);
    buttons.forEach((btn) => {
      if (!row.contains(btn)) row.appendChild(btn);
    });
  }

  async function refreshTasteMap() {
    if (!CSI.features?.can?.('tasteMap')) {
      state.tasteMap = null;
      return;
    }
    const taste = await CSI.storage.loadTasteMap();
    state.tasteMap = CSI.profile?.applyToTasteMap?.(taste, state.profile) || taste;
  }

  /** Deepest focused node — document.activeElement stops at open shadow hosts. */
  function deepestActiveElement() {
    let active = typeof document !== 'undefined' ? document.activeElement : null;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  function renderBadges(cardEl, product, status) {
    const active = deepestActiveElement();
    const restoreFocus =
      active &&
      (active.classList?.contains('cannabis-sage-select-btn') ||
        active.classList?.contains('cannabis-sage-save-btn'))
        ? active
        : null;
    const actions = detachListingActionButtons(cardEl);
    const row = ensureBadgeRow(cardEl);
    const adapter = CSI.registry?.getActiveAdapter?.();
    const minMatch = state.tasteMap?.minMatchScore ?? 0.35;
    const chips = CSI.ui.buildListingBadgeChips({
      product,
      status,
      cardEl,
      adapter,
      tasteMap: state.tasteMap,
      minMatch,
      tasteProfile: state.profile
    });
    row.innerHTML = chips.join('');
    const note = CSI.ui.buildProvenanceListingNote?.(product?.provenance);
    if (note) row.insertAdjacentHTML('beforeend', note);
    restoreListingActionButtons(cardEl, actions);
    if (restoreFocus && actions.includes(restoreFocus)) {
      try {
        restoreFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    CSI.glossary?.wireTerpeneClicks(row);
    wireBoughtBefore(row);
  }

  function wireBoughtBefore(row) {
    const wrap = row.querySelector('[data-csi-bought]');
    if (!wrap) return;
    wrap.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-csi-flag]');
      if (!btn) return;
      event.preventDefault();
      event.stopPropagation();
      const url = wrap.getAttribute('data-csi-product-url');
      const flag = btn.getAttribute('data-csi-flag');
      const saved = await CSI.storage.setBoughtBeforeFlag(url, flag);
      if (!saved?.ok) return;
      state.profile = saved.value;
      querySelectorAllDeep('[data-csi-enhanced="true"]').forEach((card) => {
        const p = CSI.getElementProduct(card);
        if (!p) return;
        renderBadges(card, p, p.status || 'ok');
      });
    });
  }

  async function enrichCard(cardEl, opts = {}) {
    cardEl.dataset.csiEnriching = '1';
    try {
      return await enrichCardBody(cardEl, opts);
    } finally {
      delete cardEl.dataset.csiEnriching;
      await refreshCategoryDealFlags();
    }
  }

  async function enrichCardBody(cardEl, opts = {}) {
    const { forceFetch = false } = opts;
    let product = CSI.getElementProduct(cardEl) || {};
    renderBadges(cardEl, product, 'loading');

    const url = await CSI.resolveProductUrl(cardEl);
    product = CSI.getElementProduct(cardEl) || product;

    // Listing price / sale / optional on-card chem from adapter
    const host = cardHost(cardEl);
    const hints = CSI.registry?.getActiveAdapter?.()?.parseListingHints?.(cardEl) || {};
    const price = product.price ?? hints.price ?? CSI.parsePrice(host.textContent || '');
    const onSale = product.onSale || hints.onSale || CSI.detectSale(host);
    const weightGrams = CSI.parseWeightGrams(
      product.weightText || hints.weightText || host.textContent || ''
    );
    if (price != null) product.price = price;
    product.onSale = onSale;
    if (hints.weightText && !product.weightText) product.weightText = hints.weightText;
    if (hints.cannabinoids) {
      product.cannabinoids = { ...(hints.cannabinoids || {}), ...(product.cannabinoids || {}) };
    }
    if (hints.terpenes && !CSI.hasTerpeneInfo(product.terpenes)) {
      product.terpenes = hints.terpenes;
    }

    const needsFetch =
      forceFetch ||
      !CSI.hasCannabinoidInfo(product.cannabinoids) ||
      !CSI.hasDetailedTerpeneBreakdown(product.terpenes);

    if (url && needsFetch) {
      const data = await CSI.fetchProductDetails(url);
      const hasListingChem =
        CSI.hasCannabinoidInfo(product.cannabinoids) || CSI.hasTerpeneInfo(product.terpenes);
      if (data.error) {
        // Cloudflare / empty PDP fetch must not wipe on-card listing chem (Dutchie THC/TERPS).
        if (hasListingChem) {
          product = { ...product, url, status: 'ok' };
        } else {
          product = { ...product, url, error: data.error, status: 'error' };
          CSI.storeElementProduct(cardEl, product);
          renderBadges(cardEl, product, 'error');
          return product;
        }
      } else {
        const fetchTerpenes = CSI.hasTerpeneInfo(data.terpenes) ? data.terpenes : null;
        const fetchHasDetailed = CSI.hasDetailedTerpeneBreakdown(fetchTerpenes);
        product = {
          ...product,
          url: data.url || url,
          name: data.name || product.name,
          cannabinoids: { ...(product.cannabinoids || {}), ...(data.cannabinoids || {}) },
          // Prefer detailed PDP terps; otherwise keep listing totals (do not replace with []).
          terpenes: fetchHasDetailed
            ? fetchTerpenes
            : fetchTerpenes || product.terpenes,
          price: data.price ?? product.price,
          status: data.status === 'empty' && hasListingChem ? 'ok' : data.status || 'ok'
        };
        const mergedProvenance = CSI.mergeProvenance?.(product.provenance, data.provenance);
        if (mergedProvenance) product.provenance = mergedProvenance;
      }
    } else if (!url) {
      const hasListingChem =
        CSI.hasCannabinoidInfo(product.cannabinoids) || CSI.hasTerpeneInfo(product.terpenes);
      if (hasListingChem) {
        product = { ...product, status: 'ok' };
      } else {
        product = { ...product, status: 'error', error: 'Unable to find product URL' };
        CSI.storeElementProduct(cardEl, product);
        renderBadges(cardEl, product, 'error');
        return product;
      }
    }

    if (CSI.features?.can?.('tasteMap') && state.tasteMap) {
      product.matchScore = CSI.scoreTasteMatch(product, state.tasteMap);
    }
    if (url) product.url = product.url || url;
    if (CSI.features?.can?.('dealBadges')) {
      product.dollarsPerMg = weightGrams
        ? CSI.dollarsPerMgThc(product.price, product.cannabinoids, weightGrams)
        : null;
    } else {
      product.dollarsPerMg = null;
    }
    const empty =
      !CSI.hasCannabinoidInfo(product.cannabinoids) && !CSI.hasTerpeneInfo(product.terpenes);
    product.status = empty ? 'empty' : product.status || 'ok';
    const categoryKey = cardCategoryKey(cardEl, product);
    if (categoryKey) product.categoryKey = categoryKey;
    CSI.storeElementProduct(cardEl, product);
    if (
      url &&
      product.status !== 'error' &&
      CSI.storage?.getPdpCache &&
      CSI.storage?.setPdpCache &&
      (CSI.hasCannabinoidInfo(product.cannabinoids) || CSI.hasTerpeneInfo(product.terpenes))
    ) {
      const record =
        CSI.buildPdpCacheRecord?.(product, {
          url,
          categoryKey: product.categoryKey,
          adapterId: CSI.registry?.getActiveAdapter?.()?.id
        }) || {
          url,
          name: product.name,
          cannabinoids: product.cannabinoids,
          terpenes: product.terpenes,
          status: product.status
        };
      await CSI.storage.setPdpCache(url, record, { merge: true });
    }
    renderBadges(cardEl, product, product.status);
    return product;
  }

  function cardCategoryKey(cardEl, product) {
    const pageKey = CSI.categoryKeyFromPath(location.pathname);
    if (pageKey) return pageKey;
    const raw = product?.url || cardEl?.dataset?.csiUrl || '';
    if (!raw) return null;
    try {
      return CSI.categoryKeyFromPath(new URL(raw, location.origin).pathname);
    } catch {
      return null;
    }
  }

  /**
   * Recompute below-median flags from prices on this menu.
   * Pro gate matches existing deal badges. Missing price or median clears the flag
   * and does not ask anyone to upgrade. Chem badges are left to renderBadges.
   */
  async function refreshCategoryDealFlags() {
    const pro = !!CSI.features?.can?.('dealBadges');
    const cards = findProductCards();
    const stillEnriching = cards.some((card) => card.dataset.csiEnriching === '1');
    const entries = [];
    const keyed = [];
    const seen = new Set();
    cards.forEach((card) => {
      if (card.dataset.csiEnriching === '1') return;
      const product = CSI.getElementProduct(card);
      if (!product) return;
      const categoryKey = cardCategoryKey(card, product);
      if (categoryKey) seen.add(categoryKey);
      const url = product.url ? CSI.normalizeMenuUrl(product.url, location.origin) : '';
      keyed.push({ card, product, categoryKey, url });
      if (categoryKey && product.price != null) {
        entries.push({ categoryKey, price: product.price, url: url || undefined });
      }
    });
    const medians = CSI.summarizeCategoryPriceMedians(entries);
    keyed.forEach(({ card, product, categoryKey }) => {
      const stats = categoryKey ? medians[categoryKey] : null;
      product.listedBelowMedian = CSI.digest?.belowMedianState
        ? CSI.digest.belowMedianState(product.price, stats && stats.median, stats && stats.sampleCount)
        : null;
      const next = pro
        ? CSI.dealVsCategoryMedian(product.price, stats && stats.median, stats && stats.sampleCount)
        : null;
      const prev = product.belowCategoryMedian || null;
      const prevKey = prev ? `${prev.price}|${prev.categoryMedian}|${prev.sampleCount}` : '';
      const nextKey = next ? `${next.price}|${next.categoryMedian}|${next.sampleCount}` : '';
      product.belowCategoryMedian = next;
      product.categoryKey = categoryKey || null;
      CSI.storeElementProduct(card, product);
      if (prevKey !== nextKey) renderBadges(card, product, product.status || 'ok');
    });
    // A partial card set changes the median. Record saved observations only once
    // every card on this pass has finished, so an early false cannot become a deal.
    if (!stillEnriching) await noteSavedObservations(keyed);
    if (stillEnriching || !seen.size || !CSI.storage?.saveCategoryMedians || !location.hostname) return;
    const adapter = CSI.registry?.getActiveAdapter?.();
    await CSI.storage.saveCategoryMedians({
      host: location.hostname,
      adapterId: adapter?.id || '',
      categories: medians,
      replaceKeys: Array.from(seen),
      products: keyed
        .filter((row) => row.categoryKey && row.url)
        .map((row) => ({ url: row.url, categoryKey: row.categoryKey }))
    });
  }

  function normalizeCompareUrl(raw) {
    if (!raw) return '';
    try {
      const u = new URL(raw, location.origin);
      return `${u.origin}${u.pathname.replace(/\/$/, '')}`;
    } catch {
      return String(raw).split(/[?#]/)[0].replace(/\/$/, '');
    }
  }

  function isUrlSelected(url) {
    const norm = normalizeCompareUrl(url);
    if (!norm) return false;
    return state.selection.some((p) => normalizeCompareUrl(p.url) === norm);
  }

  function syncSelectButtonForCard(cardEl) {
    const host = chromeMount(cardEl);
    const btn = host?.querySelector?.('.cannabis-sage-select-btn');
    if (!btn) return;
    const url = cardEl.dataset.csiUrl;
    if (url && isUrlSelected(url)) {
      btn.textContent = 'Selected ✓';
      btn.classList.add('is-selected');
    } else {
      btn.textContent = 'Compare Select';
      btn.classList.remove('is-selected');
    }
  }

  function addSelectionButton(cardEl) {
    const host = chromeMount(cardEl);
    const row = ensureBadgeRow(cardEl);
    if (host.querySelector('.cannabis-sage-select-btn')) {
      syncSelectButtonForCard(cardEl);
      return;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cannabis-sage-select-btn';
    btn.textContent = 'Compare Select';
    btn.title = 'CannabisSage: select for comparison';

    const syncLabel = () => syncSelectButtonForCard(cardEl);
    syncLabel();
    // Restore after URL is known (reload: dataset.csiUrl may be empty at mount)
    CSI.resolveProductUrl(cardEl)
      .then(() => syncLabel())
      .catch(() => {});

    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      btn.disabled = true;
      const url = await CSI.resolveProductUrl(cardEl);
      let product = CSI.getElementProduct(cardEl) || {};
      if (!CSI.hasCannabinoidInfo(product.cannabinoids)) {
        product = (await enrichCard(cardEl)) || product;
      }
      if (!url) {
        btn.disabled = false;
        btn.textContent = 'Unavailable';
        setTimeout(syncLabel, 1500);
        return;
      }

      await enqueueCompare(async () => {
        const confirmed = await confirmCompareState();
        if (confirmed !== 'ready') {
          alert(
            confirmed === 'refreshed'
              ? 'Compare selection changed. Try again.'
              : 'Could not update compare selection'
          );
          return;
        }
        const previous = state.selection.slice();
        const norm = normalizeCompareUrl(url);
        const index = state.selection.findIndex((p) => normalizeCompareUrl(p.url) === norm);
        if (index > -1) {
          state.selection.splice(index, 1);
        } else {
          if (state.selection.length >= CSI.MAX_COMPARE) {
            alert(`Maximum ${CSI.MAX_COMPARE} products can be selected for comparison`);
            syncLabel();
            return;
          }
          state.selection.push({
            url: normalizeCompareUrl(url) || url,
            name: product.name || (cardEl.textContent || '').trim().split('\n').filter(Boolean)[0] || 'Product',
            cannabinoids: product.cannabinoids,
            terpenes: product.terpenes,
            price: product.price,
            onSale: product.onSale,
            matchScore: product.matchScore
          });
        }
        if (!(await persist(previous))) {
          alert('Could not update compare selection');
        }
        syncLabel();
        tray?.updateTrayButton();
      });
      btn.disabled = false;
    });

    row.appendChild(btn);
  }

  function canonicalSavedUrl(raw) {
    return CSI.digest?.allowlistedUrl?.(raw) || '';
  }

  function listedMenuText(el) {
    if (!el) return '';
    try {
      const clone = el.cloneNode(true);
      clone
        .querySelectorAll?.(
          '.csi-badge-row, .cannabis-sage-select-btn, .cannabis-sage-save-btn, .csi-bought, script, style'
        )
        .forEach((node) => node.remove());
      return clone.innerText || clone.textContent || '';
    } catch {
      return el.innerText || el.textContent || '';
    }
  }

  function listedProductName(product, cardEl) {
    const direct = product && product.name ? String(product.name).trim() : '';
    if (direct) return direct.slice(0, 80);
    const line = String(cardEl?.innerText || '')
      .split('\n')
      .map((part) => part.trim())
      .find((part) => part.length > 2 && !/^(save|saved|compare select|selected ✓)$/i.test(part));
    return line ? line.slice(0, 80) : '';
  }

  function observationFromProduct(product, text) {
    const price = product && product.price;
    return {
      price,
      onSale: !!(product && product.onSale),
      belowMedian: product && product.listedBelowMedian != null ? product.listedBelowMedian : null,
      inStock: CSI.digest?.inStockFromListed
        ? CSI.digest.inStockFromListed({ text, price })
        : null,
      name: listedProductName(product, null),
      seenAt: Date.now()
    };
  }

  async function refreshSavedUrls() {
    const items = (await CSI.storage.loadSavedItems?.()) || [];
    state.savedUrls = new Set(items.map((item) => item.url));
    findProductCards().forEach((card) => syncSaveButtonForCard(card));
  }

  function syncSaveButtonForCard(cardEl) {
    const host = chromeMount(cardEl);
    const btn = host?.querySelector?.('.cannabis-sage-save-btn');
    if (!btn) return;
    const url = canonicalSavedUrl(cardEl.dataset.csiUrl || '');
    const saved = !!(url && state.savedUrls.has(url));
    btn.textContent = saved ? CSI.digest?.COPY?.saved || 'Saved' : CSI.digest?.COPY?.save || 'Save';
    btn.classList.toggle('is-saved', saved);
    btn.title = CSI.digest?.COPY?.saveTitle || 'Saved on this device. Restock and deal digest is a Pro tool.';
  }

  function addSaveButton(cardEl) {
    if (!CSI.storage?.toggleSavedItem || !CSI.digest) return;
    const host = chromeMount(cardEl);
    const row = ensureBadgeRow(cardEl);
    if (host.querySelector('.cannabis-sage-save-btn')) {
      syncSaveButtonForCard(cardEl);
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cannabis-sage-save-btn';
    btn.textContent = CSI.digest.COPY.save;
    btn.title = CSI.digest.COPY.saveTitle;
    syncSaveButtonForCard(cardEl);
    CSI.resolveProductUrl(cardEl)
      .then(() => syncSaveButtonForCard(cardEl))
      .catch(() => {});
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      btn.disabled = true;
      const url = canonicalSavedUrl(await CSI.resolveProductUrl(cardEl));
      btn.disabled = false;
      if (!url) {
        btn.textContent = 'Unavailable';
        setTimeout(() => syncSaveButtonForCard(cardEl), 1500);
        return;
      }
      const product = CSI.getElementProduct(cardEl) || {};
      const result = await CSI.storage.toggleSavedItem({
        url,
        name: listedProductName(product, cardEl),
        adapterId: CSI.registry?.getActiveAdapter?.()?.id || '',
        observation: observationFromProduct({ ...product, name: listedProductName(product, cardEl) }, listedMenuText(cardHost(cardEl)))
      });
      if (!result?.ok && result?.error === 'list full') {
        btn.textContent = CSI.digest.COPY.listFull;
        setTimeout(() => syncSaveButtonForCard(cardEl), 1800);
        return;
      }
      await refreshSavedUrls();
      await refreshDigestBadge();
    });
    row.appendChild(btn);
  }

  async function noteSavedObservations(keyed) {
    if (!CSI.storage?.recordSavedObservation || !state.savedUrls.size) return;
    let recorded = false;
    for (const row of keyed || []) {
      const url = canonicalSavedUrl(row.url || row.product?.url || '');
      if (!url || !state.savedUrls.has(url)) continue;
      const obs = observationFromProduct(
        { ...row.product, name: listedProductName(row.product, row.card) },
        listedMenuText(cardHost(row.card))
      );
      const result = await CSI.storage.recordSavedObservation(url, obs);
      if (result?.recorded) recorded = true;
    }
    if (recorded) await refreshDigestBadge();
  }

  async function refreshDigestBadge() {
    if (!CSI.digest?.syncBadge) return;
    if (!CSI.features?.can?.(CSI.digest.FEATURE_ID)) {
      CSI.digest.syncBadge(0);
      return;
    }
    const view = await CSI.storage.previewSavedDigest?.(Date.now());
    CSI.digest.syncBadge(CSI.digest.badgeCount(view));
  }

  async function handleHover(event, cardEl) {
    noteBrowseEngagement();
    let product = CSI.getElementProduct(cardEl);
    CSI.ui.showTooltip(event.pageX, event.pageY, CSI.ui.buildTooltipContent({ status: 'loading' }));

    if (!product || !CSI.hasCannabinoidInfo(product.cannabinoids)) {
      product = await enrichCard(cardEl);
    } else if (!product.matchScore && state.tasteMap) {
      product.matchScore = CSI.scoreTasteMatch(product, state.tasteMap);
    }

    CSI.ui.showTooltip(
      event.pageX,
      event.pageY,
      CSI.ui.buildTooltipContent(product, {
        matchScore: CSI.features?.can?.('tasteMap') ? product?.matchScore : null
      })
    );
  }

  function cardPassesFilters(cardEl) {
    const product = CSI.getElementProduct(cardEl);
    const f = state.filters;
    if (!product) return true; // keep visible until loaded; apply after enrich

    if (f.minThc != null && f.minThc !== '') {
      const thc = CSI.readThcPercent(product.cannabinoids);
      if (thc == null || thc < Number(f.minThc)) return false;
    }
    if (f.mustIncludeTerpene) {
      const name = CSI.canonicalizeTerpeneName(f.mustIncludeTerpene) || f.mustIncludeTerpene;
      const map = CSI.normalizeTerpeneMap(product.terpenes);
      if (!(map[name] > 0)) return false;
    }
    if (f.excludeTerpene) {
      const name = CSI.canonicalizeTerpeneName(f.excludeTerpene) || f.excludeTerpene;
      const map = CSI.normalizeTerpeneMap(product.terpenes);
      if (map[name] > 0) return false;
    }
    if (f.maxDollarsPerMg != null && f.maxDollarsPerMg !== '') {
      if (product.dollarsPerMg == null || product.dollarsPerMg > Number(f.maxDollarsPerMg)) return false;
    }
    return true;
  }

  function applyFiltersAndSort() {
    const cards = findProductCards();
    const hosts = cards.map((c) => ({ card: c, host: cardHost(c) }));

    const filtersOn = CSI.features?.can?.('filters');
    const sortOn = CSI.features?.can?.('sort');

    // Filter visibility
    hosts.forEach(({ card, host }) => {
      const pass = filtersOn ? cardPassesFilters(card) : true;
      host.classList.toggle('csi-filtered-out', !pass);
      host.style.display = pass ? '' : 'none';
    });

    const sortBy = sortOn ? state.filters.sortBy || 'default' : 'default';
    if (sortBy === 'default') return;

    // Sort visible hosts within shared parent
    const byParent = new Map();
    hosts.forEach((item) => {
      if (item.host.classList.contains('csi-filtered-out')) return;
      const parent = item.host.parentElement;
      if (!parent) return;
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(item);
    });

    byParent.forEach((items, parent) => {
      const scored = items.map((item) => {
        const p = CSI.getElementProduct(item.card) || {};
        let score = 0;
        if (sortBy === 'thca') score = CSI.readThcaPercent(p.cannabinoids) ?? CSI.readThcPercent(p.cannabinoids) ?? -1;
        else if (sortBy === 'totalTerps') score = CSI.totalTerpenes(p.terpenes) ?? -1;
        else if (sortBy === 'matchScore') score = p.matchScore ?? -1;
        return { ...item, score };
      });
      scored.sort((a, b) => b.score - a.score);
      scored.forEach(({ host }) => parent.appendChild(host));
    });
  }

  function ensureFilterBar() {
    if (filterBar || !document.body) return;
    const pro = CSI.features?.hasPro?.();
    const storeName = CSI.registry?.getActiveAdapter?.()?.displayName || '';
    filterBar = document.createElement('div');
    filterBar.id = 'csi-filter-bar';
    filterBar.innerHTML = `
      <div class="csi-filter-title">CannabisSage${
        storeName ? ` · ${CSI.escapeHtml(storeName)}` : ''
      }${pro ? ' · Pro' : ' · Free'}</div>
      ${CSI.ui.buildWhatSageAddsChip()}
      ${
        pro
          ? `
      <label>Min THC% <input type="number" step="0.1" min="0" id="csi-min-thc" placeholder="—"></label>
      <label>Must terpene <input type="text" id="csi-must-terp" placeholder="e.g. Limonene" list="csi-terp-list"></label>
      <label>Exclude <input type="text" id="csi-excl-terp" placeholder="terpene" list="csi-terp-list"></label>
      <label>Max $/mg <input type="number" step="0.01" min="0" id="csi-max-dpm" placeholder="—"></label>
      <label>Sort
        <select id="csi-sort">
          <option value="default">Default</option>
          <option value="thca">THCA / THC</option>
          <option value="totalTerps">Total terpenes</option>
          <option value="matchScore">Taste-map match</option>
        </select>
      </label>
      <button type="button" id="csi-apply-filters">Apply</button>
      <button type="button" id="csi-reset-filters">Reset</button>
      <span id="csi-filter-status" hidden></span>
      <datalist id="csi-terp-list">
        ${CSI.TERPENE_CANON.map((t) => `<option value="${t.name}"></option>`).join('')}
      </datalist>`
          : `<span class="csi-filter-locked">Filters, sort & taste-map are Pro. <span id="csi-upgrade-btn" class="csi-pro-coming-soon" data-csi-pro-coming-soon="1">Pro is coming soon</span></span>`
      }
    `;
    document.body.appendChild(filterBar);
    CSI.partners?.mountChip?.(filterBar);

    if (!pro) return;

    const syncInputs = () => {
      filterBar.querySelector('#csi-min-thc').value = state.filters.minThc ?? '';
      filterBar.querySelector('#csi-must-terp').value = state.filters.mustIncludeTerpene || '';
      filterBar.querySelector('#csi-excl-terp').value = state.filters.excludeTerpene || '';
      filterBar.querySelector('#csi-max-dpm').value = state.filters.maxDollarsPerMg ?? '';
      filterBar.querySelector('#csi-sort').value = state.filters.sortBy || 'default';
    };
    syncInputs();
    const readFilterInputs = () => ({
      minThc: filterBar.querySelector('#csi-min-thc').value,
      mustIncludeTerpene: filterBar.querySelector('#csi-must-terp').value.trim(),
      excludeTerpene: filterBar.querySelector('#csi-excl-terp').value.trim(),
      maxDollarsPerMg: filterBar.querySelector('#csi-max-dpm').value,
      sortBy: filterBar.querySelector('#csi-sort').value
    });
    let filterFallbackInputs = filtersStateKnown ? null : readFilterInputs();
    const savedFilterInputs = () => ({
      minThc: state.filters.minThc ?? '',
      mustIncludeTerpene: state.filters.mustIncludeTerpene || '',
      excludeTerpene: state.filters.excludeTerpene || '',
      maxDollarsPerMg: state.filters.maxDollarsPerMg ?? '',
      sortBy: state.filters.sortBy || 'default'
    });
    const writeFilterInputs = (values) => {
      filterBar.querySelector('#csi-min-thc').value = values.minThc;
      filterBar.querySelector('#csi-must-terp').value = values.mustIncludeTerpene;
      filterBar.querySelector('#csi-excl-terp').value = values.excludeTerpene;
      filterBar.querySelector('#csi-max-dpm').value = values.maxDollarsPerMg;
      filterBar.querySelector('#csi-sort').value = values.sortBy;
    };
    const writeSavedFiltersKeepingEdits = (before) => {
      const pending = readFilterInputs();
      const saved = savedFilterInputs();
      const merged = { ...saved };
      for (const key of Object.keys(saved)) {
        if (pending[key] !== before[key]) {
          merged[key] = pending[key];
        }
      }
      writeFilterInputs(merged);
    };

    const filterStatus = filterBar.querySelector('#csi-filter-status');
    const applyBtn = filterBar.querySelector('#csi-apply-filters');
    const resetBtn = filterBar.querySelector('#csi-reset-filters');
    let filterWrite = Promise.resolve();
    const showFilterStatus = (msg) => {
      if (!filterStatus) return;
      filterStatus.hidden = !msg;
      filterStatus.textContent = msg || '';
    };
    const enqueueFilterWrite = (task) => {
      const run = filterWrite.then(task, task);
      filterWrite = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    };
    const restoreSavedFilters = async () => {
      const before = readFilterInputs();
      try {
        state.filters = await CSI.storage.loadFiltersStrict();
        filtersStateKnown = true;
        filterFallbackInputs = null;
        writeSavedFiltersKeepingEdits(before);
        applyFiltersAndSort();
      } catch (e) {
        CSI.warn?.('loadFilters failed', e);
        filtersStateKnown = false;
      }
      showFilterStatus('Could not save filters');
    };
    const confirmFilterState = async () => {
      if (filtersStateKnown) return 'ready';
      try {
        state.filters = await CSI.storage.loadFiltersStrict();
        filtersStateKnown = true;
        const pending = readFilterInputs();
        const saved = savedFilterInputs();
        const merged = { ...saved };
        let keptEdit = false;
        if (filterFallbackInputs) {
          for (const key of Object.keys(saved)) {
            if (pending[key] !== filterFallbackInputs[key]) {
              merged[key] = pending[key];
              keptEdit = true;
            }
          }
        }
        filterFallbackInputs = null;
        writeFilterInputs(merged);
        applyFiltersAndSort();
        return keptEdit ? 'edited' : 'refreshed';
      } catch (e) {
        CSI.warn?.('loadFilters failed', e);
        return 'failed';
      }
    };
    applyBtn.addEventListener('click', async () => {
      const next = readFilterInputs();
      applyBtn.disabled = true;
      resetBtn.disabled = true;
      await enqueueFilterWrite(async () => {
        const confirmed = await confirmFilterState();
        if (confirmed !== 'ready') {
          showFilterStatus(
            confirmed === 'edited'
              ? 'Unchanged fields were reloaded. Apply again to save your edits.'
              : confirmed === 'refreshed'
                ? 'Saved filters reloaded. Apply again to save changes.'
                : 'Could not save filters'
          );
          return;
        }
        const before = readFilterInputs();
        try {
          await CSI.storage.saveFilters(next);
          state.filters = next;
          filtersStateKnown = true;
          filterFallbackInputs = null;
          showFilterStatus('');
          writeSavedFiltersKeepingEdits(before);
          applyFiltersAndSort();
        } catch (e) {
          CSI.warn?.('saveFilters failed', e);
          await restoreSavedFilters();
        }
      });
      applyBtn.disabled = false;
      resetBtn.disabled = false;
    });
    resetBtn.addEventListener('click', async () => {
      applyBtn.disabled = true;
      resetBtn.disabled = true;
      await enqueueFilterWrite(async () => {
        const confirmed = await confirmFilterState();
        if (confirmed !== 'ready') {
          showFilterStatus(
            confirmed === 'edited' || confirmed === 'refreshed'
              ? 'Saved filters reloaded. Reset again to clear them.'
              : 'Could not save filters'
          );
          return;
        }
        const next = { ...CSI.storage.DEFAULT_FILTERS };
        const before = readFilterInputs();
        try {
          await CSI.storage.saveFilters(next);
          state.filters = next;
          filtersStateKnown = true;
          filterFallbackInputs = null;
          showFilterStatus('');
          writeSavedFiltersKeepingEdits(before);
          applyFiltersAndSort();
        } catch (e) {
          CSI.warn?.('saveFilters failed', e);
          await restoreSavedFilters();
        }
      });
      applyBtn.disabled = false;
      resetBtn.disabled = false;
    });
  }

  async function enhanceProducts() {
    if (!document.body) return;
    ensureFilterBar();
    observeOpenShadowRoots(document);
    const cards = findProductCards();
    CSI.log(`listing cards: ${cards.length}`);
    let n = 0;
    for (const card of cards) {
      if (card.dataset.csiEnhanced === 'true') {
        // still refresh select label / filters
        continue;
      }
      if (!isLikelyProductCard(card)) continue;
      card.dataset.csiEnhanced = 'true';
      n += 1;

      card.addEventListener('mouseover', (e) => handleHover(e, card));
      card.addEventListener('mousemove', (e) => {
        const tip = document.getElementById('cannabis-sage-tooltip');
        if (tip && tip.style.display !== 'none') {
          tip.style.left = `${e.pageX + 15}px`;
          tip.style.top = `${e.pageY + 15}px`;
        }
      });
      card.addEventListener('mouseout', (e) => {
        if (e.relatedTarget && card.contains(e.relatedTarget)) return;
        CSI.ui.hideTooltip();
      });

      addSelectionButton(card);
      addSaveButton(card);
      // Fire-and-forget enrichment for badges; re-sync compare label once URL is known
      enrichCard(card).then(() => {
        syncSelectButtonForCard(card);
        applyFiltersAndSort();
        maybeOfferSoftUnlock();
      });
    }
    CSI.log(`newly enhanced: ${n}`);
    // Re-sync all buttons against persisted selection (covers cards skipped as already enhanced)
    findProductCards().forEach((card) => {
      syncSelectButtonForCard(card);
      syncSaveButtonForCard(card);
    });
    await refreshCategoryDealFlags();
    tray?.updateTrayButton();
    applyFiltersAndSort();
  }

  function scheduleEnhance() {
    if (isEnhancing) return;
    clearTimeout(enhanceTimer);
    enhanceTimer = setTimeout(async () => {
      isEnhancing = true;
      try {
        await enhanceProducts();
      } catch (e) {
        CSI.error('enhance failed', e);
      } finally {
        isEnhancing = false;
      }
    }, 150);
  }

  function setupObserver() {
    if (!document.body || mutationObserver) return;
    observedShadowRoots = new WeakSet();
    mutationObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          const id = node.id || '';
          if (id.startsWith('cannabis-sage') || id.startsWith('csi-') || node.classList?.contains('cannabis-sage-select-btn')) {
            continue;
          }
          if (node.shadowRoot) observeOpenShadowRoots(node.parentNode || document);
          scheduleEnhance();
          return;
        }
      }
    });
    mutationObserver.observe(document.body, { childList: true, subtree: true });
    observeOpenShadowRoots(document);
  }

  function onListingPathChange() {
    const adapter = CSI.registry?.refreshActiveAdapter?.() || CSI.registry?.getActiveAdapter?.();
    if (!adapter || adapter.routeMode(location.pathname) !== 'listing') return;
    if (location.pathname !== lastPath) {
      CSI.log('listing SPA path', lastPath, '->', location.pathname);
      lastPath = location.pathname;
      querySelectorAllDeep('[data-csi-enhanced="true"]').forEach((el) => {
        delete el.dataset.csiEnhanced;
      });
      querySelectorAllDeep('.csi-badge-row, .cannabis-sage-select-btn, .csi-listing-mount').forEach((n) =>
        n.remove()
      );
      revertFlexWrapPatches();
      revertHeightAutoPatches();
    }
    scheduleEnhance();
  }

  function teardownListing() {
    active = false;
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    // Allow the same still-mounted shadow roots to be observed again on re-entry.
    observedShadowRoots = new WeakSet();
    clearTimeout(enhanceTimer);
    document.getElementById('csi-filter-bar')?.remove();
    document.getElementById('csi-store-gate')?.remove();
    document.getElementById('csi-soft-unlock')?.remove();
    window.removeEventListener('scroll', onSoftUnlockScroll);
    browseEngaged = false;
    filterBar = null;
    querySelectorAllDeep('.csi-badge-row, .cannabis-sage-select-btn, .csi-listing-mount').forEach((n) =>
      n.remove()
    );
    revertFlexWrapPatches();
    revertHeightAutoPatches();
    querySelectorAllDeep('[data-csi-enhanced="true"]').forEach((el) => {
      delete el.dataset.csiEnhanced;
    });
    // Keep compare tray across PDP
  }

  /**
   * Soft unlock sits beside the menu after browse has started.
   * It never replaces badges, hover, or compare.
   */
  const SOFT_UNLOCK_SCROLL_PX = 64;
  let softUnlockDismissed = false;
  let browseEngaged = false;

  function countChemReadyCards() {
    let n = 0;
    for (const card of findProductCards()) {
      if (card.dataset?.csiEnhanced !== 'true') continue;
      const host = chromeMount(card);
      const row = host?.querySelector?.('.csi-badge-row');
      if (!row) continue;
      const badges = row.querySelectorAll('.csi-badge');
      if (!badges.length) continue;
      const onlyLoading = badges.length === 1 && badges[0].classList?.contains('csi-badge-loading');
      if (onlyLoading) continue;
      n += 1;
    }
    return n;
  }

  function mountSoftUnlock() {
    if (document.getElementById('csi-soft-unlock') || !document.body) return;
    if (!CSI.ui?.buildSoftUnlockPrompt) return;
    const holder = document.createElement('div');
    holder.innerHTML = CSI.ui.buildSoftUnlockPrompt();
    const el = holder.firstElementChild;
    if (!el) return;
    document.body.appendChild(el);
    el.querySelector('[data-csi-soft-unlock-dismiss]')?.addEventListener('click', () => {
      softUnlockDismissed = true;
      el.remove();
      CSI.storage?.saveSoftUnlockDismissed?.();
    });
  }

  function maybeOfferSoftUnlock() {
    if (!active || softUnlockDismissed) return;
    if (document.getElementById('csi-soft-unlock')) return;
    const offer = CSI.ui?.shouldOfferSoftUnlock?.({
      hasPro: !!CSI.features?.hasPro?.(),
      storeAllowed: true,
      enrichedCount: countChemReadyCards(),
      engaged: browseEngaged,
      dismissed: softUnlockDismissed
    });
    if (!offer) return;
    mountSoftUnlock();
  }

  function noteBrowseEngagement() {
    if (browseEngaged) return;
    browseEngaged = true;
    maybeOfferSoftUnlock();
  }

  function onSoftUnlockScroll() {
    if ((window.scrollY || 0) < SOFT_UNLOCK_SCROLL_PX) return;
    noteBrowseEngagement();
  }

  async function startListing() {
    if (active) {
      onListingPathChange();
      return;
    }
    active = true;
    await CSI.entitlement?.refreshIsPro?.();
    CSI.log(
      `listing start v${CSI.VERSION}`,
      CSI.registry?.getActiveAdapter?.()?.id || 'no-adapter',
      location.href
    );

    // Free and Pro get the same listing enhancement on every supported partner store.
    document.getElementById('csi-store-gate')?.remove();

    softUnlockDismissed = !!(await CSI.storage?.loadSoftUnlockDismissed?.());
    window.addEventListener('scroll', onSoftUnlockScroll, { passive: true });
    if ((window.scrollY || 0) >= SOFT_UNLOCK_SCROLL_PX) noteBrowseEngagement();

    await CSI.storage.pruneExpiredCache();
    try {
      state.selection = await CSI.storage.loadCompareStrict();
      compareStateKnown = true;
    } catch (e) {
      CSI.warn?.('loadCompare failed during listing init', e);
      state.selection = [];
      compareStateKnown = false;
    }
    await refreshSavedUrls();
    await refreshDigestBadge();
    try {
      state.profile = (await CSI.storage.loadTasteProfile?.()) || { enabled: false };
    } catch (e) {
      CSI.warn?.('loadTasteProfile failed during listing init', e);
      state.profile = { enabled: false };
    }
    await refreshTasteMap();
    try {
      state.filters = await CSI.storage.loadFiltersStrict();
      filtersStateKnown = true;
    } catch (e) {
      CSI.warn?.('loadFilters failed during listing init', e);
      state.filters = { ...CSI.storage.DEFAULT_FILTERS };
      filtersStateKnown = false;
    }
    await CSI.glossary.ensureGlossary();

    if (!tray) {
      tray = CSI.ui.createCompareTrayController({
        getSelection,
        setSelection,
        persist: () => enqueueCompare(() => persist()),
        clearSelection: clearCompareSelection,
        get tasteMap() {
          return state.tasteMap;
        }
      });
    }

    lastPath = location.pathname;
    const start = () => {
      if (!document.body) {
        setTimeout(start, 50);
        return;
      }
      scheduleEnhance();
      setupObserver();
      tray?.updateTrayButton();
    };
    start();

    if (!storageListener) {
      storageListener = (changes, area) => {
        if (area !== 'local' || !active) return;
        if (changes.csi_taste_map || changes.csi_taste_profile) {
          CSI.storage
            .loadTasteProfile()
            .then(
              (profile) => profile || { enabled: false },
              (e) => {
                CSI.warn?.('loadTasteProfile failed in storage listener', e);
                return { enabled: false };
              }
            )
            .then(async (profile) => {
              state.profile = profile;
              try {
                await refreshTasteMap();
                querySelectorAllDeep('[data-csi-enhanced="true"]').forEach((card) => {
                  const p = CSI.getElementProduct(card);
                  if (!p) return;
                  if (state.tasteMap) p.matchScore = CSI.scoreTasteMatch(p, state.tasteMap);
                  CSI.storeElementProduct(card, p);
                  renderBadges(card, p, p.status || 'ok');
                });
                applyFiltersAndSort();
              } catch (refreshErr) {
                CSI.warn?.('taste refresh failed after profile change', refreshErr);
              }
            });
        }
        if (changes.csi_saved_watch) {
          refreshSavedUrls();
        }
        if (changes.csi_compare) {
          reloadCompareFromStorage();
        }
      };
      chrome.storage.onChanged.addListener(storageListener);
    }
  }

  CSI.routes = CSI.routes || {};
  CSI.routes.startListing = startListing;
  CSI.routes.teardownListing = teardownListing;
  CSI.routes.onSameRoute = (mode) => {
    if (mode === 'listing') onListingPathChange();
  };
})();
