/**
 * Shared UI: tooltips, compare tray/sidebar, export, formatters.
 */
(function (global) {
  'use strict';
  const CSI = global.CSI;
  if (!CSI) throw new Error('CSI core missing');

  function formatPotencyAmount(pot) {
    if (!pot) return '';
    if (pot.rangeText) return String(pot.rangeText);
    if (!(pot.value > 0)) return '';
    if (pot.unit === 'mg') return `${pot.value.toFixed(2)}mg`;
    return `${pot.value.toFixed(2)}%`;
  }

  function formatCannabinoids(data) {
    if (!data || Object.keys(data).length === 0) {
      return '<strong>Cannabinoids:</strong><br><span class="csi-muted">Not listed on this page</span>';
    }
    let html = `<strong style="color:${CSI.ACCENT_ORANGE};">Cannabinoids:</strong><br>`;
    const entries = [];
    const add = (label, value) => {
      if (value == null) return;
      const pot = CSI.parsePotency ? CSI.parsePotency(value) : null;
      if (pot) {
        if (pot.rangeText) {
          entries.push(`${CSI.escapeHtml(label)}: ${CSI.escapeHtml(pot.rangeText)}`);
          return;
        }
        if (!(pot.value > 0)) return;
        entries.push(`${CSI.escapeHtml(label)}: ${formatPotencyAmount(pot)}`);
        return;
      }
      const str = String(value).trim();
      if (str) entries.push(`${CSI.escapeHtml(label)}: ${CSI.escapeHtml(str)}`);
    };
    add('THC', data.THC ?? data.thc ?? data.totalTHC);
    add('THCA', data.THCA ?? data.thca);
    add('CBD', data.CBD ?? data.cbd ?? data.totalCBD);
    add('CBDA', data.CBDa ?? data.CBDA ?? data.cbda);
    add('CBN', data.CBN ?? data.cbn);
    add('CBG', data.CBG ?? data.cbg);
    add('CBC', data.CBC ?? data.cbc);
    if (!entries.length) {
      return '<strong>Cannabinoids:</strong><br><span class="csi-muted">Not listed on this page</span>';
    }
    html += entries.join('<br>');
    return html;
  }

  function formatTerpenes(terpenes) {
    if (!terpenes || (Array.isArray(terpenes) && !terpenes.length)) {
      return '<strong>Terpenes:</strong><br><span class="csi-muted">Not listed on this page</span>';
    }
    const map = CSI.normalizeTerpeneMap(terpenes);
    const parts = Object.entries(map)
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .map(
        ([k, v]) =>
          `<span class="csi-terp-chip" data-csi-terp="${CSI.escapeHtml(k)}">${CSI.escapeHtml(k)}: ${v}%</span>`
      );
    if (!parts.length) {
      if (typeof terpenes === 'object' && terpenes['Total Terpenes'] != null) {
        return `<strong style="color:${CSI.ACCENT_ORANGE};">Terpenes:</strong><br>Total: ${CSI.parsePercent(terpenes['Total Terpenes'])}%`;
      }
      return '<strong>Terpenes:</strong><br><span class="csi-muted">Not listed on this page</span>';
    }
    return `<strong style="color:${CSI.ACCENT_ORANGE};">Terpenes:</strong><br>${parts.join(', ')}`;
  }

  function shouldSuppressListingCannabinoidBadges(adapter, cardEl) {
    if (!adapter || !cardEl) return false;
    if (typeof adapter.shouldSuppressListingCannabinoidBadges === 'function') {
      return adapter.shouldSuppressListingCannabinoidBadges(cardEl);
    }
    return false;
  }

  /**
   * Calm "what CannabisSage adds" chip.
   * One line + optional expand. No retailer brand names, no medical/effects claims,
   * no Upgrade button (soft Pro mention only — chemistry is not gated).
   * Same copy on listing and PDP so the chip never names the store.
   */
  const WHAT_SAGE_ADDS = {
    summary: 'Adds chem badges — cannabinoids, primary terps, and compare — beside the store page',
    detail:
      'Listed cannabinoids, primary terps, hover chem, and compare sit beside this menu — they do not replace the store page. Retailer titles stay on the menu. Filters, taste-map, and more supported stores are optional Pro tools. Published chemistry stays available without Pro.'
  };

  const STATUS_COPY = {
    loading: 'Loading listed chemistry…',
    loadError: 'Could not load listed chemistry.',
    empty: 'No cannabinoid or terpene details were published for this product.'
  };

  const COMPARE_COPY = {
    title: 'Chem comparison',
    loading: 'Loading listed chemistry…'
  };

  function formatListedPercent(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '';
    return num.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  }

  /**
   * Lead label Sage adds: primary listed terp + listed THC-family potency.
   * Labels the cannabinoid the menu published (THC / Total THC / THCA).
   * Keeps mg as mg — never invents a percent. Omits missing numbers.
   * Product/strain names are not part of the lead.
   */
  function formatListedThcLead(cannabinoids) {
    const listed = CSI.readListedThcDisplay
      ? CSI.readListedThcDisplay(cannabinoids)
      : null;
    if (!listed) return '';
    if (listed.rangeText) return `${listed.label} ${listed.rangeText}`;
    if (listed.unit === 'mg' && listed.mg != null && listed.mg > 0) {
      return `${listed.label} ${listed.mg.toFixed(1)}mg`;
    }
    if (listed.percent == null || !(listed.percent > 0)) return '';
    return `${listed.label} ${listed.percent.toFixed(1)}%`;
  }

  function readDelta9ThcDisplay(cannabinoids) {
    if (!cannabinoids) return null;
    for (const raw of [cannabinoids.THC, cannabinoids.thc]) {
      const pot = CSI.parsePotency ? CSI.parsePotency(raw) : null;
      // Ranges keep rangeText with value:null — still displayable in compare/CSV.
      if (pot && pot.rangeText) return pot;
      if (pot && pot.value > 0) return pot;
      const n = CSI.parsePercent(raw);
      if (n != null && n > 0) return { value: n, unit: 'percent' };
    }
    return null;
  }

  function readDelta9ThcPercent(cannabinoids) {
    const pot = readDelta9ThcDisplay(cannabinoids);
    return pot && pot.unit === 'percent' ? pot.value : null;
  }

  function formatChemLead(row) {
    const bits = [];
    const top = CSI.topTerpene(row && row.terpenes);
    if (top && top.name) {
      const shown = formatListedPercent(top.percentage);
      bits.push(shown ? `${top.name} ${shown}%` : top.name);
    }
    const thcLead = formatListedThcLead(row && row.cannabinoids);
    if (thcLead) bits.push(thcLead);
    return bits.join(' · ');
  }

  function formatStatusError(detail) {
    const status = STATUS_COPY.loadError;
    const extra = String(detail || '').trim();
    if (!extra || extra === status) return status;
    return `${status} ${extra}`;
  }

  function buildChemOverStrainHeaderHtml(product) {
    const chem = formatChemLead(product);
    const name = String(product && product.name ? product.name : '').trim();
    const parts = [];
    if (chem) parts.push(`<span class="csi-chem-lead">${CSI.escapeHtml(chem)}</span>`);
    if (name) parts.push(`<span class="csi-chem-secondary">${CSI.escapeHtml(name)}</span>`);
    return parts.join('');
  }

  function fillChemOverStrainHeader(th, product) {
    if (!th) return;
    th.innerHTML = buildChemOverStrainHeaderHtml(product);
    if (!th.innerHTML) th.textContent = 'Pick';
  }

  function buildWhatSageAddsChip() {
    return `<details class="csi-adds-chip" data-csi-adds="1"><summary>${CSI.escapeHtml(
      WHAT_SAGE_ADDS.summary
    )}</summary><p class="csi-adds-detail">${CSI.escapeHtml(WHAT_SAGE_ADDS.detail)}</p></details>`;
  }

  /**
   * Calm partner chrome (listing filter bar + PDP header only).
   * Uses ops registry displayName — never adapter displayName.
   * Verified only when registry status is verified; community otherwise.
   */
  const PARTNER_CHROME_COPY = {
    verified: 'Verified',
    community: 'Community adapter'
  };

  function buildPartnerChip(info) {
    if (!info || typeof info !== 'object') return '';
    if (info.status !== 'verified' && info.status !== 'community') return '';
    const displayName = typeof info.displayName === 'string' ? info.displayName.trim() : '';
    if (!displayName) return '';
    const statusLabel =
      info.status === 'verified' ? PARTNER_CHROME_COPY.verified : PARTNER_CHROME_COPY.community;
    return `<span class="csi-partner-chip" data-csi-partner="1" data-csi-partner-status="${CSI.escapeHtml(
      info.status
    )}"><span class="csi-partner-name">${CSI.escapeHtml(
      displayName
    )}</span><span class="csi-partner-status">${CSI.escapeHtml(statusLabel)}</span></span>`;
  }

  /**
   * Collapsed PDP tab peek parts.
   * Ready: cannabinoid lead FIRST (unit-aware % or mg — never invent %), then top terpene.
   * Loading / empty / error: STATUS_COPY only (no retailer names).
   */
  function buildPdpPanelPeekParts(product) {
    const status = product && product.status;
    if (!product || status === 'loading') return { kind: 'status', text: STATUS_COPY.loading };
    if (status === 'error') return { kind: 'status', text: STATUS_COPY.loadError };
    if (status === 'empty') return { kind: 'status', text: STATUS_COPY.empty };
    const lead = formatListedThcLead(product.cannabinoids) || '';
    const top = CSI.topTerpene(product.terpenes);
    let terp = '';
    if (top && top.name) {
      const shown = formatListedPercent(top.percentage);
      terp = shown ? `${top.name} ${shown}%` : top.name;
    }
    if (!lead && !terp) return { kind: 'status', text: STATUS_COPY.empty };
    return { kind: 'chem', lead, terp };
  }

  /** Flat peek string (cannabinoid lead first when present). */
  function buildPdpPanelPeek(product) {
    const parts = buildPdpPanelPeekParts(product);
    if (parts.kind === 'status') return parts.text;
    return [parts.lead, parts.terp].filter(Boolean).join(' · ');
  }

  /** Intersection area of two axis-aligned rects (0 when none). */
  function rectIntersectionArea(a, b) {
    if (!a || !b) return 0;
    const left = Math.max(a.left, b.left);
    const top = Math.max(a.top, b.top);
    const right = Math.min(a.right, b.right);
    const bottom = Math.min(a.bottom, b.bottom);
    const w = right - left;
    const h = bottom - top;
    if (!(w > 0) || !(h > 0)) return 0;
    return w * h;
  }

  /** Normalize host control labels (nbsp / thin spaces → space). */
  function normalizeHostControlText(raw) {
    return String(raw || '')
      .replace(/[\u00a0\u202f\u2007\u2009\u200a\u200b]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Build match text for a host control so element boundaries count as word
   * separators (e.g. <span>Add to</span><span>Bag</span> → "Add to Bag").
   * Falls back to textContent when there are no child nodes.
   */
  function hostControlMatchText(el) {
    if (!el) return '';
    const nodes = el.childNodes;
    if (!nodes || !nodes.length) return String(el.textContent || '');
    const bits = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (!n) continue;
      if (n.nodeType === 3) bits.push(String(n.nodeValue || ''));
      else if (n.nodeType === 1) bits.push(String(n.textContent || ''));
    }
    return bits.length ? bits.join(' ') : String(el.textContent || '');
  }

  /**
   * Purchase CTA text match for placement obstacles.
   * Accepts Add to Cart / Add to Bag (any casing) after whitespace normalization.
   */
  function isPurchaseControlText(raw) {
    const text = normalizeHostControlText(raw);
    if (!text || text.length > 160) return false;
    return /\badd\s+to\s+(cart|bag)\b/i.test(text);
  }

  function inflateRect(rect, pad) {
    const p = Math.max(0, Number(pad) || 0);
    if (!rect || !p) return rect;
    return {
      left: rect.left - p,
      top: rect.top - p,
      right: rect.right + p,
      bottom: rect.bottom + p
    };
  }

  /**
   * Pick a collapsed-tab corner that clears host title / ATC / price rects.
   * Tries bottom-right, bottom-left, top-right, then top-left (below headerClear).
   * Prefers zero overlap; otherwise the slot with the smallest overlap area.
   * bottomInset must match rendered CSS bottom (16px); margin is the side inset (12px).
   * clearance pads obstacles so a near-miss sliver still forces a move.
   */
  function pickCollapsedTabSlot({
    tabW,
    tabH,
    viewport,
    obstacles = [],
    margin = 12,
    bottomInset = 16,
    headerClear = 72,
    clearance = 8
  } = {}) {
    const vw = Math.max(0, Number(viewport && viewport.width) || 0);
    const vh = Math.max(0, Number(viewport && viewport.height) || 0);
    const w = Math.max(1, Number(tabW) || 1);
    const h = Math.max(1, Number(tabH) || 1);
    const m = Math.max(0, Number(margin) || 0);
    const b = Math.max(0, Number(bottomInset) || 0);
    const pad = Math.max(0, Number(clearance) || 0);
    const topClear = Math.max(0, Number(headerClear) || 0);
    const padded = (obstacles || []).map((o) => inflateRect(o, pad)).filter(Boolean);
    const slots = [
      { name: 'bottom-right', left: vw - m - w, top: vh - b - h },
      { name: 'bottom-left', left: m, top: vh - b - h },
      { name: 'top-right', left: vw - m - w, top: topClear },
      { name: 'top-left', left: m, top: topClear }
    ];
    let best = null;
    for (const slot of slots) {
      // Skip candidates whose vertical extent falls outside the viewport.
      if (slot.top < 0 || slot.top + h > vh) continue;
      const cand = {
        left: slot.left,
        top: slot.top,
        right: slot.left + w,
        bottom: slot.top + h
      };
      const overlap = padded.reduce((sum, o) => sum + rectIntersectionArea(cand, o), 0);
      if (overlap === 0) return { name: slot.name, left: slot.left, top: slot.top, overlap: 0 };
      if (!best || overlap < best.overlap) {
        best = { name: slot.name, left: slot.left, top: slot.top, overlap };
      }
    }
    return best || { name: 'bottom-left', left: m, top: Math.max(0, vh - b - h), overlap: 0 };
  }

  /**
   * Floating PDP header. Chem stays in this panel (never the buy column).
   * Chip lives in the header so it is visible while loading and after render.
   * Collapse control is available in every expanded state (including loading).
   */
  function buildPdpHeader({ showClose = false, showCollapse = false } = {}) {
    const collapse = showCollapse
      ? '<button type="button" class="csi-pdp-collapse" aria-label="Collapse panel" aria-expanded="true">Hide</button>'
      : '';
    const close = showClose
      ? '<button type="button" class="csi-pdp-close" aria-label="Close">✕</button>'
      : '';
    const actions =
      collapse || close ? `<span class="csi-pdp-header-actions">${collapse}${close}</span>` : '';
    return `<div class="csi-pdp-header"><div class="csi-pdp-header-row"><strong>CannabisSage</strong>${actions}</div>${buildWhatSageAddsChip()}</div>`;
  }

  /**
   * Compact tab markup when the PDP panel is collapsed.
   * Cannabinoid lead (with unit) is a non-truncating span; terpene may ellipsis.
   * Caller wraps this in a button with aria-expanded="false".
   */
  function buildPdpCollapsedTab(product) {
    const parts = buildPdpPanelPeekParts(product);
    let peekHtml = '';
    if (parts.kind === 'status') {
      // Status copy may ellipsis; chem lead below must not.
      peekHtml = `<span class="csi-pdp-tab-status">${CSI.escapeHtml(parts.text)}</span>`;
    } else {
      if (parts.lead) {
        peekHtml += `<span class="csi-pdp-tab-lead">${CSI.escapeHtml(parts.lead)}</span>`;
      }
      if (parts.terp) {
        const sep = parts.lead ? ' · ' : '';
        peekHtml += `<span class="csi-pdp-tab-terp">${CSI.escapeHtml(sep + parts.terp)}</span>`;
      }
    }
    return `<span class="csi-pdp-tab-brand">CannabisSage</span><span class="csi-pdp-tab-peek">${peekHtml}</span><span class="csi-pdp-tab-show" aria-hidden="true">Show ▾</span>`;
  }

  /**
   * Listing card chips (terp-only when retail already shows THC/CBD on-card).
   * Explainer chip is NOT repeated here — once per listing, in the filter bar.
   */
  function buildListingBadgeChips({ product, status, cardEl, adapter, tasteMap, minMatch = 0.35, tasteProfile } = {}) {
    const chips = [];
    const thcLead = formatListedThcLead(product?.cannabinoids);
    const cbdPot = CSI.parsePotency
      ? CSI.parsePotency(product?.cannabinoids?.CBD ?? product?.cannabinoids?.cbd)
      : null;
    const cbd =
      cbdPot && cbdPot.rangeText
        ? cbdPot
        : cbdPot && cbdPot.value > 0
          ? cbdPot
          : (() => {
              const n = CSI.parsePercent(product?.cannabinoids?.CBD ?? product?.cannabinoids?.cbd);
              return n != null && n > 0 ? { value: n, unit: 'percent' } : null;
            })();
    const top = CSI.topTerpene(product?.terpenes);
    const suppressCann = shouldSuppressListingCannabinoidBadges(adapter, cardEl);
    const match = product?.matchScore;

    if (status === 'loading') {
      chips.push(`<span class="csi-badge csi-badge-loading">Loading…</span>`);
    } else if (status === 'error') {
      chips.push(
        `<span class="csi-badge csi-badge-error" title="${CSI.escapeHtml(product?.error || 'Fetch failed')}">Chem unavailable</span>`
      );
    } else {
      // When retail already shows potency, suppress duplicate THC/CBD chips — do not
      // treat that as "No chem data" (the host label is the chem).
      const hasVisibleChem = !!top || (!suppressCann && (thcLead || cbd));
      if (status === 'empty' || (!hasVisibleChem && !suppressCann)) {
        chips.push(`<span class="csi-badge csi-badge-empty">No chem data</span>`);
      } else {
        if (!suppressCann) {
          if (thcLead) {
            chips.push(`<span class="csi-badge csi-badge-thc">${CSI.escapeHtml(thcLead)}</span>`);
          }
          if (cbd) {
            const cbdLabel = cbd.rangeText
              ? `CBD ${cbd.rangeText}`
              : cbd.unit === 'mg'
                ? `CBD ${cbd.value.toFixed(1)}mg`
                : `CBD ${cbd.value.toFixed(1)}%`;
            chips.push(`<span class="csi-badge csi-badge-thc">${cbdLabel}</span>`);
          }
        }
        if (top) {
          chips.push(
            `<span class="csi-badge csi-badge-terp" data-csi-terp="${CSI.escapeHtml(top.name)}">${CSI.escapeHtml(top.name)}</span>`
          );
        }
      }
    }

    if (CSI.features?.can?.('tasteMap') && match != null && match >= minMatch) {
      chips.push(
        `<span class="csi-badge csi-badge-match" title="Taste-map match ${Math.round(match * 100)}%">Map match</span>`
      );
    }
    if (CSI.features?.can?.('dealBadges') && product?.onSale) {
      chips.push(`<span class="csi-badge csi-badge-deal">Sale</span>`);
    }
    if (CSI.features?.can?.('dealBadges') && product?.dollarsPerMg != null) {
      chips.push(`<span class="csi-badge csi-badge-deal">$${product.dollarsPerMg.toFixed(2)}/mg</span>`);
    }
    if (CSI.features?.can?.('dealBadges')) {
      const medianBadge = buildDealVsMedianBadge(product?.belowCategoryMedian);
      if (medianBadge) chips.push(medianBadge);
    }
    const bought = buildBoughtBeforeControl(product, tasteProfile);
    if (bought) chips.push(bought);
    return chips;
  }

  const BOUGHT_FLAG_LABELS = {
    rebuy: 'Re-buy',
    fine: 'Fine',
    never: 'Never again'
  };

  function buildBoughtBeforeControl(product, profile) {
    const p = profile;
    if (!p || p.enabled !== true) return '';
    const url = product && product.url;
    const key = CSI.profile?.productKeyFromUrl?.(url);
    if (!key) return '';
    const current = CSI.profile.flagForProduct(p, url);
    const buttons = CSI.profile.FLAGS.map((flag) => {
      const on = current === flag ? ' is-on' : '';
      return `<button type="button" class="csi-bought-btn${on}" data-csi-flag="${flag}">${CSI.escapeHtml(
        BOUGHT_FLAG_LABELS[flag]
      )}</button>`;
    }).join('');
    return `<span class="csi-bought" data-csi-bought="1" data-csi-product-url="${CSI.escapeHtml(
      key
    )}" title="${CSI.escapeHtml(CSI.profile.COPY.boughtTitle)}">${buttons}</span>`;
  }

  function buildBoughtBeforePanel(product, profile) {
    const html = buildBoughtBeforeControl(product, profile);
    if (!html) return '';
    return `<div class="csi-bought-panel"><div class="csi-pref-kicker">${CSI.escapeHtml(
      CSI.profile.COPY.boughtTitle
    )}</div>${html}</div>`;
  }

  function buildTooltipContent(insights, extra = {}) {
    if (!insights) {
      return `<div class="csi-status csi-status-error">No product data available.</div>`;
    }
    if (insights.status === 'loading') {
      return `<div class="csi-status csi-status-loading">${CSI.escapeHtml(STATUS_COPY.loading)}</div>`;
    }
    if (insights.status === 'error' || insights.error) {
      return `<div class="csi-status csi-status-error">${CSI.escapeHtml(formatStatusError(insights.error))}</div>`;
    }
    if (insights.status === 'empty') {
      return `<div class="csi-status csi-status-empty">${CSI.escapeHtml(STATUS_COPY.empty)}</div>`;
    }
    let html = `${formatCannabinoids(insights.cannabinoids)}<br><br>${formatTerpenes(insights.terpenes)}`;
    if (extra.matchScore != null) {
      html += `<br><br><strong>Taste-map match:</strong> ${Math.round(extra.matchScore * 100)}%`;
    }
    if (insights.onSale) html += `<br><span class="csi-deal">On sale</span>`;
    if (insights.dollarsPerMg != null) {
      html += `<br><span class="csi-deal">≈ $${insights.dollarsPerMg.toFixed(3)}/mg THC*</span>`;
    }
    return html;
  }

  /**
   * Deal vs category median. Words only in the badge; hover title repeats the
   * scraped price and computed median when both were passed in. No percent-off,
   * no retailer name, no effects language. Empty string when the flag is absent.
   */
  const DEAL_VS_MEDIAN_COPY = {
    badge: 'Below median',
    titleLead: 'Listed price is below the median listed price in this category on this menu.',
    strip: 'Below the median listed price in this category.'
  };

  function formatListedPrice(value) {
    const n = CSI.positivePrice ? CSI.positivePrice(value) : null;
    if (n == null) return '';
    return n.toFixed(2);
  }

  function buildDealVsMedianBadge(flag) {
    if (!flag || !CSI.dealVsCategoryMedian) return '';
    const checked = CSI.dealVsCategoryMedian(flag.price, flag.categoryMedian, flag.sampleCount);
    if (!checked) return '';
    const priceText = formatListedPrice(checked.price);
    const medianText = formatListedPrice(checked.categoryMedian);
    if (!priceText || !medianText) return '';
    const title = `${DEAL_VS_MEDIAN_COPY.titleLead} Listed $${priceText}; median $${medianText} from ${checked.sampleCount} listed prices.`;
    return `<span class="csi-badge csi-badge-deal" data-csi-deal-median="1" title="${CSI.escapeHtml(title)}">${CSI.escapeHtml(DEAL_VS_MEDIAN_COPY.badge)}</span>`;
  }

  function buildDealVsMedianStrip(flag) {
    if (!buildDealVsMedianBadge(flag)) return '';
    return `<p class="csi-deal-median" data-csi-deal-median="1">${CSI.escapeHtml(DEAL_VS_MEDIAN_COPY.strip)}</p>`;
  }

  /**
   * Provenance strip. Labels are generic. Each part is omitted when the
   * adapter did not supply it. "Tested" is only used for a real test date;
   * a packaged/mfg date is labeled Packaged. No retailer names.
   */
  const PROVENANCE_COPY = {
    source: 'Menu source',
    lab: 'Lab',
    tested: 'Tested',
    packaged: 'Packaged'
  };

  function provenanceParts(input) {
    const provenance = CSI.readProvenance ? CSI.readProvenance(input) : null;
    if (!provenance) return [];
    const parts = [];
    if (provenance.source) parts.push(`${PROVENANCE_COPY.source} ${provenance.source}`);
    if (provenance.lab) parts.push(`${PROVENANCE_COPY.lab} ${provenance.lab}`);
    if (provenance.timestamp) {
      if (provenance.timestampKind === 'tested') {
        parts.push(`${PROVENANCE_COPY.tested} ${provenance.timestamp}`);
      } else if (provenance.timestampKind === 'packaged') {
        parts.push(`${PROVENANCE_COPY.packaged} ${provenance.timestamp}`);
      } else {
        parts.push(provenance.timestamp);
      }
    }
    return parts;
  }

  function buildProvenanceStrip(input) {
    const parts = provenanceParts(input);
    if (!parts.length) return '';
    return `<p class="csi-provenance" data-csi-provenance="1">${parts
      .map((part) => `<span>${CSI.escapeHtml(part)}</span>`)
      .join('')}</p>`;
  }

  /**
   * Listing note only when a lab label or a real date is present.
   * A menu-source id alone stays on the PDP strip so cards stay quiet.
   */
  function buildProvenanceListingNote(input) {
    const provenance = CSI.readProvenance ? CSI.readProvenance(input) : null;
    if (!provenance || (!provenance.lab && !provenance.timestamp)) return '';
    return buildProvenanceStrip(provenance).replace(
      'class="csi-provenance"',
      'class="csi-provenance csi-provenance-listing"'
    );
  }

  let tooltipEl = null;
  function ensureTooltip() {
    if (tooltipEl) return tooltipEl;
    if (!document.body) return null;
    tooltipEl = document.createElement('div');
    tooltipEl.id = 'cannabis-sage-tooltip';
    document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function showTooltip(x, y, content) {
    const tip = ensureTooltip();
    if (!tip) return;
    tip.innerHTML = content;
    tip.style.left = `${x + 15}px`;
    tip.style.top = `${y + 15}px`;
    tip.style.display = 'block';
    CSI.glossary?.wireTerpeneClicks(tip);
  }

  function hideTooltip() {
    if (tooltipEl) {
      tooltipEl.style.display = 'none';
      tooltipEl.innerHTML = '';
    }
  }

  /**
   * Preference match on the floating product panel.
   * Uses the same taste-map object as the popup (saved prefs, or the
   * bundled seed when nothing is saved). No retailer names, no effects claims.
   * Quiet when there are no preferred terpenes or none of them are listed
   * on this product. The existing tasteMap entitlement decides visibility;
   * this copy does not add an upgrade control.
   */
  const PREFERENCE_MATCH_COPY = {
    chip: 'Preference match',
    lead: 'Preferred terpenes in this listed chem',
    avoid: 'Also on your avoid list'
  };

  function preferredTerpeneEntries(tasteMap) {
    const preferred = tasteMap && tasteMap.preferredTerpenes;
    if (!preferred || typeof preferred !== 'object' || Array.isArray(preferred)) return [];
    return Object.entries(preferred).filter(([, weight]) => Number(weight) > 0);
  }

  /**
   * Null when prefs are missing or no preferred terpene is actually listed.
   * A total-terpene figure alone is not overlap. Score under the saved
   * minimum is not a match.
   */
  function summarizePreferenceMatch(product, tasteMap) {
    if (!product || !tasteMap) return null;
    const prefs = preferredTerpeneEntries(tasteMap);
    if (!prefs.length) return null;
    const terpMap = CSI.normalizeTerpeneMap(product.terpenes);
    const overlaps = [];
    prefs.forEach(([rawName, weight]) => {
      const name = CSI.canonicalizeTerpeneName(rawName) || String(rawName).trim();
      if (!name || /total\s*terpenes?/i.test(name)) return;
      const pct = terpMap[name];
      if (!(pct > 0)) return;
      overlaps.push({ name, percentage: pct, weight: Number(weight) });
    });
    if (!overlaps.length) return null;
    const score = CSI.scoreTasteMatch(product, tasteMap);
    if (score == null || !(score > 0)) return null;
    const rawMin = Number(tasteMap.minMatchScore);
    const minMatch = Number.isFinite(rawMin) ? rawMin : 0.35;
    if (score < minMatch) return null;
    const avoid = [];
    const seenAvoid = new Set();
    (Array.isArray(tasteMap.avoidTerpenes) ? tasteMap.avoidTerpenes : []).forEach((raw) => {
      const name = CSI.canonicalizeTerpeneName(raw) || String(raw || '').trim();
      if (!name || seenAvoid.has(name)) return;
      const pct = terpMap[name];
      if (!(pct > 0)) return;
      seenAvoid.add(name);
      avoid.push({ name, percentage: pct });
    });
    overlaps.sort((a, b) => b.percentage - a.percentage || a.name.localeCompare(b.name));
    return { score, minMatch, overlaps, avoid };
  }

  /**
   * Same-menu neighbors on the floating product panel.
   * Chem labels first; product name is secondary. No medical/effects copy.
   * Quiet note when the cache does not have enough listed chemistry.
   */
  const SIMILAR_CHEM_COPY = {
    title: 'Nearby chem on this menu',
    lead: 'Ranked from listed cannabinoids and terpenes.',
    tooFew: 'Not enough listed chemistry on this menu to rank neighbors yet.',
    shared: 'Shared'
  };

  function similarChemHref(url) {
    if (!url) return '';
    try {
      const u = new URL(url, typeof location !== 'undefined' ? location.href : undefined);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      if (typeof location !== 'undefined' && location.hostname) {
        const a = u.hostname.replace(/^www\./i, '').toLowerCase();
        const b = location.hostname.replace(/^www\./i, '').toLowerCase();
        if (a !== b) return '';
      }
      return u.href;
    } catch {
      return '';
    }
  }

  function similarChemLine(row) {
    return formatChemLead(row);
  }

  function buildSimilarByChemPanel(product) {
    if (!CSI.features?.can?.('similarByChem')) return '';
    const block = product && product.similarByChem;
    if (!block) return '';
    const COPY = SIMILAR_CHEM_COPY;
    const neighbors = Array.isArray(block.neighbors) ? block.neighbors : [];
    if (!neighbors.length) {
      if (!block.note) return '';
      return `<section class="csi-similar-chem" data-csi-similar-chem="1"><p class="csi-similar-chem-title">${CSI.escapeHtml(
        COPY.title
      )}</p><p class="csi-similar-chem-note">${CSI.escapeHtml(block.note)}</p></section>`;
    }
    const items = neighbors
      .map((row) => {
        const chem = similarChemLine(row) || COPY.lead;
        const href = similarChemHref(row.url);
        const label = href
          ? `<a class="csi-similar-chem-line" href="${CSI.escapeHtml(href)}">${CSI.escapeHtml(chem)}</a>`
          : `<span class="csi-similar-chem-line">${CSI.escapeHtml(chem)}</span>`;
        const name = String(row.name || '').trim();
        const nameHtml = name
          ? `<span class="csi-similar-chem-name csi-chem-secondary">${CSI.escapeHtml(name)}</span>`
          : '';
        const shared = Array.isArray(row.sharedTerpenes) ? row.sharedTerpenes.slice(0, 4) : [];
        const sharedHtml = shared.length
          ? `<p class="csi-similar-chem-shared">${CSI.escapeHtml(COPY.shared)}: ${shared
              .map((t) => `<span data-csi-terp="${CSI.escapeHtml(t)}">${CSI.escapeHtml(t)}</span>`)
              .join(', ')}</p>`
          : '';
        return `<li class="csi-similar-chem-item">${label}${nameHtml}${sharedHtml}</li>`;
      })
      .join('');
    return `<section class="csi-similar-chem" data-csi-similar-chem="1"><p class="csi-similar-chem-title">${CSI.escapeHtml(
      COPY.title
    )}</p><p class="csi-similar-chem-lead">${CSI.escapeHtml(
      COPY.lead
    )}</p><ul class="csi-similar-chem-list">${items}</ul></section>`;
  }

  /**
   * Closest listed items at other supported stores, from the TTL cache only.
   * Chem labels first. Store name is the adapter display name for that URL.
   * Pro (multiStore): optional store switcher when ≥2 allowlisted destinations.
   * Free plan sees a quiet Pro note, not a wall and not a card form.
   */
  const CROSS_STORE_COPY = {
    title: 'At other stores you shop',
    lead: 'Closest listed chem from menus you already opened. Open a match to jump stores.',
    tooFew: 'No cached matches at other stores yet.',
    locked:
      'Pro matches listed chem at other stores you already shop. Chemistry on this page stays visible.',
    upgrade: 'Pro is coming soon',
    sameItem: 'Same listed item',
    nearMatch: 'Near match',
    openOn: 'Open on',
    switcherLead: 'Cached stores for this item'
  };

  /** http(s) only, and only hosts a built-in adapter already supports. */
  function crossStoreHref(url) {
    if (!url) return '';
    try {
      const u = new URL(url, typeof location !== 'undefined' ? location.href : undefined);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      if (!CSI.registry?.resolveAdapter?.(u.href)) return '';
      return u.href;
    } catch {
      return '';
    }
  }

  /**
   * One destination per store (best ranked match with an allowlisted URL).
   * Drop rows without a safe href. Order follows match rank.
   */
  function listCrossStoreDestinations(matches) {
    const list = Array.isArray(matches) ? matches : [];
    const seen = new Set();
    const out = [];
    list.forEach((row) => {
      if (!row || typeof row !== 'object') return;
      const href = crossStoreHref(row.url);
      if (!href) return;
      const adapterId = String(row.adapterId || CSI.adapterIdFromUrl?.(href) || '').trim();
      const key = adapterId || href;
      if (!key || seen.has(key)) return;
      seen.add(key);
      const storeLabel =
        String(row.storeLabel || '').trim() ||
        (adapterId ? CSI.adapterDisplayName?.(adapterId) : '') ||
        'Store';
      out.push({ adapterId, storeLabel, url: href });
    });
    return out;
  }

  /**
   * Compact switcher: which other supported stores have a cached match URL.
   * Hidden when fewer than two destinations (nothing to switch between).
   * Links open the store's own product page in a new tab.
   */
  function buildCrossStoreSwitcher(destinations) {
    const list = Array.isArray(destinations) ? destinations : [];
    if (list.length < 2) return '';
    const COPY = CROSS_STORE_COPY;
    const chips = list
      .map((dest) => {
        const label = String(dest.storeLabel || '').trim() || 'Store';
        const href = crossStoreHref(dest.url);
        if (!href) return '';
        return `<a class="csi-store-switcher-chip" data-csi-store-switcher-chip="${CSI.escapeHtml(
          String(dest.adapterId || '')
        )}" href="${CSI.escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${CSI.escapeHtml(
          label
        )}</a>`;
      })
      .filter(Boolean)
      .join('');
    if (!chips) return '';
    return `<div class="csi-store-switcher" data-csi-store-switcher="1"><p class="csi-store-switcher-lead">${CSI.escapeHtml(
      COPY.switcherLead
    )}</p><div class="csi-store-switcher-chips">${chips}</div></div>`;
  }

  function formatListedPerMg(dollarsPerMg) {
    const n = Number(dollarsPerMg);
    if (!Number.isFinite(n) || n <= 0) return '';
    return `≈ $${n.toFixed(3)}/mg`;
  }

  function buildCrossStoreMatchPanel(product) {
    const block = product && product.crossStoreMatch;
    if (!block) return '';
    const COPY = CROSS_STORE_COPY;
    const gatedOff = !!(CSI.features?.can && !CSI.features.can('multiStore'));
    if (block.locked || gatedOff) {
      return `<section class="csi-cross-store" data-csi-cross-store="1" data-csi-cross-store-locked="1"><p class="csi-cross-store-title">${CSI.escapeHtml(
        COPY.title
      )}</p><p class="csi-cross-store-note">${CSI.escapeHtml(
        COPY.locked
      )}</p><p class="csi-cross-store-upgrade" data-csi-cross-store-upgrade="1" data-csi-pro-coming-soon="1">${CSI.escapeHtml(
        COPY.upgrade
      )}</p></section>`;
    }
    const matches = Array.isArray(block.matches) ? block.matches : [];
    if (!matches.length) {
      if (!block.note) return '';
      return `<section class="csi-cross-store" data-csi-cross-store="1"><p class="csi-cross-store-title">${CSI.escapeHtml(
        COPY.title
      )}</p><p class="csi-cross-store-note">${CSI.escapeHtml(block.note)}</p></section>`;
    }
    const destinations = listCrossStoreDestinations(matches);
    const switcherHtml = buildCrossStoreSwitcher(destinations);
    const items = matches
      .map((row) => {
        const chem = formatChemLead(row) || COPY.lead;
        const href = crossStoreHref(row.url);
        const label = `<span class="csi-cross-store-line csi-chem-lead">${CSI.escapeHtml(chem)}</span>`;
        const store = String(row.storeLabel || '').trim();
        const name = String(row.name || '').trim();
        const secondary = [store, name].filter(Boolean).join(' · ');
        const nameHtml = secondary
          ? `<span class="csi-cross-store-name csi-chem-secondary">${CSI.escapeHtml(secondary)}</span>`
          : '';
        const openHtml =
          href && store
            ? `<a class="csi-cross-store-open" data-csi-cross-store-open="1" href="${CSI.escapeHtml(
                href
              )}" target="_blank" rel="noopener noreferrer">${CSI.escapeHtml(COPY.openOn)} ${CSI.escapeHtml(
                store
              )}</a>`
            : href
              ? `<a class="csi-cross-store-open" data-csi-cross-store-open="1" href="${CSI.escapeHtml(
                  href
                )}" target="_blank" rel="noopener noreferrer">${CSI.escapeHtml(COPY.openOn)}</a>`
              : '';
        const priceNum = formatListedPrice(row.price);
        const price = priceNum ? `$${priceNum}` : '';
        const perMg = formatListedPerMg(row.dollarsPerMg);
        const valueBits = [price, perMg].filter(Boolean);
        const valueHtml = valueBits.length
          ? `<span class="csi-cross-store-value">${CSI.escapeHtml(valueBits.join(' · '))}</span>`
          : '';
        const flag = row.identical ? COPY.sameItem : COPY.nearMatch;
        const reason = String(row.reason || '').trim();
        const reasonHtml = `<p class="csi-cross-store-reason">${CSI.escapeHtml(flag)}: ${CSI.escapeHtml(
          reason
        )}</p>`;
        return `<li class="csi-cross-store-item">${label}${nameHtml}${openHtml}${valueHtml}${reasonHtml}</li>`;
      })
      .join('');
    return `<section class="csi-cross-store" data-csi-cross-store="1"><p class="csi-cross-store-title">${CSI.escapeHtml(
      COPY.title
    )}</p><p class="csi-cross-store-lead">${CSI.escapeHtml(
      COPY.lead
    )}</p>${switcherHtml}<ul class="csi-cross-store-list">${items}</ul></section>`;
  }

  function buildPreferenceMatchPanel(product, tasteMap) {
    if (!CSI.features?.can?.('tasteMap')) return '';
    const summary = summarizePreferenceMatch(product, tasteMap);
    if (!summary) return '';
    const COPY = PREFERENCE_MATCH_COPY;
    const pct = Math.round(summary.score * 100);
    const chips = summary.overlaps
      .map((row) => {
        const shown = formatListedPercent(row.percentage);
        const label = shown ? `${row.name} ${shown}%` : row.name;
        return `<span class="csi-pref-match-chip" data-csi-terp="${CSI.escapeHtml(row.name)}">${CSI.escapeHtml(label)}</span>`;
      })
      .join('');
    const avoid = summary.avoid.length
      ? `<p class="csi-pref-match-avoid">${CSI.escapeHtml(COPY.avoid)}: ${summary.avoid
          .map((row) => CSI.escapeHtml(row.name))
          .join(', ')}</p>`
      : '';
    return `<section class="csi-pref-match" data-csi-pref-match="1"><span class="csi-badge csi-badge-match">${CSI.escapeHtml(
      COPY.chip
    )} ${pct}%</span><p class="csi-pref-match-lead">${CSI.escapeHtml(
      COPY.lead
    )}</p><div class="csi-pref-match-chips">${chips}</div>${avoid}</section>`;
  }

  function exportCompareJson(products) {
    return JSON.stringify(products, null, 2);
  }

  function formatExportPotency(pot) {
    if (!pot) return '';
    if (pot.rangeText) return String(pot.rangeText);
    if (!(pot.value > 0)) return '';
    return pot.unit === 'mg' ? `${pot.value}mg` : String(pot.value);
  }

  function exportCannabinoidCell(raw) {
    if (raw == null || raw === '') return '';
    const pot = CSI.parsePotency ? CSI.parsePotency(raw) : null;
    if (pot) return formatExportPotency(pot);
    const n = CSI.parsePercent(raw);
    return n != null && n > 0 ? String(n) : '';
  }

  function exportCompareCsv(products) {
    const rows = [['name', 'url', 'THC', 'THCA', 'CBD', 'top_terpene', 'total_terpenes', 'match_score', 'price', 'on_sale']];
    products.forEach((p) => {
      const top = CSI.topTerpene(p.terpenes);
      const thcPot = readDelta9ThcDisplay(p.cannabinoids);
      const thcaRaw = p.cannabinoids?.THCA ?? p.cannabinoids?.thca ?? p.cannabinoids?.totalTHCA;
      const cbdRaw = p.cannabinoids?.CBD ?? p.cannabinoids?.cbd;
      rows.push([
        p.name || '',
        p.url || '',
        thcPot ? formatExportPotency(thcPot) : '',
        exportCannabinoidCell(thcaRaw),
        exportCannabinoidCell(cbdRaw),
        top ? top.name : '',
        CSI.totalTerpenes(p.terpenes) ?? '',
        p.matchScore != null ? p.matchScore : '',
        p.price ?? '',
        p.onSale ? 'yes' : ''
      ]);
    });
    return rows
      .map((r) =>
        r
          .map((cell) => {
            const s = String(cell ?? '');
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
          })
          .join(',')
      )
      .join('\n');
  }

  /**
   * Static compare-overlap copy. No retailer names, no medical or effects claims.
   * Overlap ships with free compare — do not add an upgrade gate.
   */
  const TERP_OVERLAP_COPY = {
    title: 'Terpene overlap',
    shared: 'Shared',
    unique: 'Only on one',
    partial: 'On some',
    noneShared: 'No terpenes in common.',
    needAnother: 'Select another pick to see shared and unique terpenes.',
    noneNamed: 'No named terpenes listed for these picks.',
    noneNamedLoaded: 'No named terpenes listed on the picks that loaded.',
    allFailed: 'Could not load chemistry for these picks.',
    notEnoughLoaded: 'Not enough loaded picks to compare terpenes.',
    oneFailed: 'One pick could not be loaded. Overlap uses the picks that did.',
    someFailed: 'Some picks could not be loaded. Overlap uses the picks that did.'
  };

  function namedTerpeneMap(terpenes) {
    const map = CSI.normalizeTerpeneMap(terpenes);
    const named = {};
    Object.entries(map).forEach(([name, pct]) => {
      if (/total\s*terpenes?/i.test(name)) return;
      if (!(pct > 0)) return;
      named[name] = pct;
    });
    return named;
  }

  function overlapPickLabel(product, index) {
    const lead = formatChemLead(product);
    const name = String(product && product.name ? product.name : '').trim();
    const pick = `Pick ${index + 1}`;
    if (lead && name) return `${lead} · ${name}`;
    if (lead) return `${lead} · ${pick}`;
    if (name) return `${name} · ${pick}`;
    return pick;
  }

  function disambiguateOverlapLabels(entries) {
    const counts = {};
    entries.forEach((e) => {
      counts[e.label] = (counts[e.label] || 0) + 1;
    });
    entries.forEach((e, i) => {
      if (counts[e.label] < 2) return;
      const pick = `Pick ${i + 1}`;
      if (!e.label.includes(pick)) e.label = `${e.label} · ${pick}`;
    });
  }

  /**
   * Shared = named terpene listed on every loaded pick.
   * Unique = listed on exactly one loaded pick.
   * On some = listed on more than one, but not all (three-pick tray).
   * Failed fetches are left out of the sets. Total-only rows are not names.
   */
  function summarizeTerpeneOverlap(products) {
    const COPY = TERP_OVERLAP_COPY;
    const list = Array.isArray(products) ? products : [];
    const loaded = list.filter((p) => p && p.status !== 'error');
    const failedCount = list.length - loaded.length;
    const summary = {
      shared: [],
      unique: [],
      partial: [],
      failedCount,
      comparedCount: loaded.length,
      note: ''
    };

    if (list.length < 2) {
      summary.note = COPY.needAnother;
      return summary;
    }
    if (loaded.length < 2) {
      summary.note = loaded.length === 0 ? COPY.allFailed : COPY.notEnoughLoaded;
      return summary;
    }

    const namedMaps = loaded.map((p, i) => ({
      label: overlapPickLabel(p, i),
      map: namedTerpeneMap(p.terpenes)
    }));
    disambiguateOverlapLabels(namedMaps);

    if (!namedMaps.some((m) => Object.keys(m.map).length)) {
      summary.note = failedCount ? COPY.noneNamedLoaded : COPY.noneNamed;
      return summary;
    }

    const names = new Set();
    namedMaps.forEach((m) => Object.keys(m.map).forEach((n) => names.add(n)));
    const total = namedMaps.length;
    Array.from(names)
      .sort((a, b) => a.localeCompare(b))
      .forEach((name) => {
        const holders = namedMaps.filter((m) => m.map[name] > 0);
        if (holders.length === total) summary.shared.push(name);
        else if (holders.length === 1) summary.unique.push({ name, label: holders[0].label });
        else summary.partial.push({ name, count: holders.length, total });
      });

    const notes = [];
    if (failedCount === 1) notes.push(COPY.oneFailed);
    else if (failedCount > 1) notes.push(COPY.someFailed);
    if (!summary.shared.length) notes.push(COPY.noneShared);
    summary.note = notes.join(' ');
    return summary;
  }

  function appendOverlapGroup(block, label, chips) {
    if (!chips.length) return;
    const heading = document.createElement('p');
    heading.className = 'csi-terp-overlap-label';
    heading.textContent = label;
    const row = document.createElement('div');
    row.className = 'csi-terp-overlap-chips';
    chips.forEach((chip) => row.appendChild(chip));
    block.appendChild(heading);
    block.appendChild(row);
  }

  function overlapChip(name, where) {
    const chip = document.createElement('span');
    chip.className = 'csi-terp-overlap-chip';
    const nameEl = document.createElement('span');
    nameEl.className = 'csi-terp-overlap-name';
    nameEl.setAttribute('data-csi-terp', name);
    nameEl.textContent = name;
    chip.appendChild(nameEl);
    if (where) {
      const whereEl = document.createElement('span');
      whereEl.className = 'csi-terp-overlap-where';
      whereEl.textContent = ` · ${where}`;
      chip.appendChild(whereEl);
    }
    return chip;
  }

  function renderTerpeneOverlap(container, productData) {
    const COPY = TERP_OVERLAP_COPY;
    const summary = summarizeTerpeneOverlap(productData);
    const block = document.createElement('section');
    block.className = 'csi-terp-overlap';
    block.setAttribute('data-csi-terp-overlap', '1');
    const title = document.createElement('h3');
    title.className = 'csi-terp-overlap-title';
    title.textContent = COPY.title;
    block.appendChild(title);
    if (summary.note) {
      const note = document.createElement('p');
      note.className = 'csi-terp-overlap-note';
      note.textContent = summary.note;
      block.appendChild(note);
    }
    appendOverlapGroup(
      block,
      COPY.shared,
      summary.shared.map((name) => overlapChip(name))
    );
    appendOverlapGroup(
      block,
      COPY.unique,
      summary.unique.map((item) => overlapChip(item.name, item.label))
    );
    appendOverlapGroup(
      block,
      COPY.partial,
      summary.partial.map((item) => overlapChip(item.name, `${item.count} of ${item.total}`))
    );
    container.appendChild(block);
    return summary;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        return true;
      } catch {
        return false;
      } finally {
        ta.remove();
      }
    }
  }

  function createCompareTrayController(state) {
    // state: { getSelection, setSelection, persist, tasteMap }
    let trayBtn = null;
    let sidebar = null;

    function updateTrayButton() {
      if (!document.body) return;
      if (!trayBtn) {
        trayBtn = document.createElement('div');
        trayBtn.id = 'csi-compare-tray';
        trayBtn.innerHTML = `
          <button type="button" class="csi-tray-compare">Compare (0)</button>
          <button type="button" class="csi-tray-clear" title="Clear all selections">Clear</button>
        `;
        document.body.appendChild(trayBtn);
        trayBtn.querySelector('.csi-tray-compare').addEventListener('click', () => showSidebar());
        trayBtn.querySelector('.csi-tray-clear').addEventListener('click', async () => {
          const saved = state.clearSelection
            ? await state.clearSelection()
            : await (async () => {
                state.setSelection([]);
                return state.persist();
              })();
          if (saved === false) {
            updateTrayButton();
            alert('Could not clear compare selection');
            return;
          }
          updateTrayButton();
          const selected = new Set(
            (state.getSelection() || []).map((item) => item && item.url).filter(Boolean)
          );
          document.querySelectorAll('.cannabis-sage-select-btn.is-selected').forEach((btn) => {
            const card = btn.closest('[data-csi-url]');
            const url = card && card.dataset ? card.dataset.csiUrl : '';
            if (url && selected.has(url)) return;
            btn.classList.remove('is-selected');
            btn.textContent = 'Compare Select';
          });
          if (sidebar) {
            sidebar.remove();
            sidebar = null;
          }
        });
      }
      const count = state.getSelection().length;
      trayBtn.querySelector('.csi-tray-compare').textContent = `Compare (${count})`;
      trayBtn.style.display = count > 0 ? 'flex' : 'none';
    }

    async function showSidebar() {
      const selected = state.getSelection();
      if (!selected.length) return;
      if (sidebar) sidebar.remove();

      sidebar = document.createElement('div');
      sidebar.id = 'cannabis-sage-comparison-sidebar';
      sidebar.innerHTML = `
        <div class="csi-sidebar-header">
          <h2>${CSI.escapeHtml(COMPARE_COPY.title)}</h2>
          <div class="csi-sidebar-actions">
            ${
              CSI.features?.can?.('exportCompare')
                ? `<button type="button" class="csi-export-json" title="Copy JSON">JSON</button>
            <button type="button" class="csi-export-csv" title="Copy CSV">CSV</button>`
                : `<button type="button" class="csi-export-locked" title="Pro is coming soon" disabled>Export — Pro is coming soon</button>`
            }
            <button type="button" class="csi-sidebar-close" aria-label="Close">✕</button>
          </div>
        </div>
        <div id="cannabis-sage-comparison-loading" class="csi-status csi-status-loading">${CSI.escapeHtml(
          COMPARE_COPY.loading
        )}</div>
      `;
      document.body.appendChild(sidebar);
      sidebar.querySelector('.csi-sidebar-close').addEventListener('click', () => {
        sidebar.remove();
        sidebar = null;
      });

      const productData = [];
      let loaded = 0;

      const finalize = () => {
        const loading = sidebar.querySelector('#cannabis-sage-comparison-loading');
        if (loading) loading.remove();
        renderTable(sidebar, productData, state.tasteMap);
        const exportJson = sidebar.querySelector('.csi-export-json');
        const exportCsv = sidebar.querySelector('.csi-export-csv');
        const exportLocked = sidebar.querySelector('.csi-export-locked');
        exportJson?.addEventListener('click', async () => {
          const ok = await copyText(exportCompareJson(productData));
          exportJson.textContent = ok ? 'Copied' : 'Failed';
          setTimeout(() => (exportJson.textContent = 'JSON'), 1200);
        });
        exportCsv?.addEventListener('click', async () => {
          const ok = await copyText(exportCompareCsv(productData));
          exportCsv.textContent = ok ? 'Copied' : 'Failed';
          setTimeout(() => (exportCsv.textContent = 'CSV'), 1200);
        });
      };

      selected.forEach(async (product, index) => {
        const data = await CSI.fetchProductDetails(product.url);
        loaded += 1;
        const merged = { ...product };
        if (data && !data.error) {
          Object.assign(merged, {
            url: data.url || merged.url,
            name: data.name || merged.name,
            cannabinoids: { ...(merged.cannabinoids || {}), ...(data.cannabinoids || {}) },
            terpenes: data.terpenes || merged.terpenes,
            price: data.price ?? merged.price,
            status: data.status || 'ok'
          });
        } else {
          merged.fetchError = data?.error || 'Fetch failed';
          merged.status = 'error';
        }
        if (state.tasteMap) {
          merged.matchScore = CSI.scoreTasteMatch(merged, state.tasteMap);
        }
        productData[index] = merged;
        if (loaded === selected.length) finalize();
      });
    }

    function renderTable(container, productData, tasteMap) {
      renderTerpeneOverlap(container, productData);
      const table = document.createElement('table');
      const header = document.createElement('tr');
      header.style.cssText = `background:${CSI.ACCENT_ORANGE};color:#fff;`;
      header.appendChild(document.createElement('th'));
      productData.forEach((p) => {
        const th = document.createElement('th');
        fillChemOverStrainHeader(th, p);
        header.appendChild(th);
      });
      table.appendChild(header);

      const addSection = (label) => {
        const tr = document.createElement('tr');
        tr.className = 'csi-subheader';
        const td = document.createElement('td');
        td.colSpan = 1 + productData.length;
        td.textContent = label;
        tr.appendChild(td);
        table.appendChild(tr);
      };

      const addRow = (label, values, opts = {}) => {
        const hasAny = values.some((v) => {
          if (v == null || v === '' || v === '—') return false;
          const n = CSI.parsePercent(v);
          return n === null ? true : n > 0;
        });
        if (!hasAny && !opts.always) return;
        const tr = document.createElement('tr');
        const nameCell = document.createElement('td');
        nameCell.textContent = label;
        nameCell.style.fontWeight = '600';
        if (opts.terpene) nameCell.setAttribute('data-csi-terp', label);
        tr.appendChild(nameCell);
        values.forEach((v) => {
          const td = document.createElement('td');
          td.textContent = v == null || v === '' ? '—' : String(v);
          tr.appendChild(td);
        });
        table.appendChild(tr);
      };

      addSection('Cannabinoids');
      ['THC', 'THCA', 'CBD', 'CBDA', 'CBN', 'CBG'].forEach((key) => {
        addRow(
          key,
          productData.map((p) => {
            let pot = null;
            if (key === 'THC') {
              pot = readDelta9ThcDisplay(p.cannabinoids);
            } else if (key === 'THCA') {
              const raw = p.cannabinoids?.THCA ?? p.cannabinoids?.thca ?? p.cannabinoids?.totalTHCA;
              pot = CSI.parsePotency ? CSI.parsePotency(raw) : null;
              if (!pot) {
                const n = CSI.readThcaPercent(p.cannabinoids);
                pot = n != null && n > 0 ? { value: n, unit: 'percent' } : null;
              }
            } else {
              const raw = p.cannabinoids?.[key] ?? p.cannabinoids?.[key.toLowerCase()];
              pot = CSI.parsePotency ? CSI.parsePotency(raw) : null;
              if (!pot) {
                const n = CSI.parsePercent(raw);
                pot = n != null && n > 0 ? { value: n, unit: 'percent' } : null;
              }
            }
            if (!pot) return '—';
            if (pot.rangeText) return pot.rangeText;
            if (!(pot.value > 0)) return '—';
            return pot.unit === 'mg' ? `${pot.value}mg` : `${pot.value}%`;
          })
        );
      });

      const terpMaps = productData.map((p) => CSI.normalizeTerpeneMap(p.terpenes));
      const names = new Set();
      terpMaps.forEach((m) => Object.keys(m).forEach((n) => names.add(n)));
      if (names.size) {
        addSection('Terpenes (tap name for aroma note)');
        Array.from(names)
          .sort()
          .forEach((name) => {
            addRow(
              name,
              productData.map((_, i) => {
                const v = terpMaps[i][name];
                return v != null && v > 0 ? `${v}%` : '—';
              }),
              { terpene: true }
            );
          });
      }

      addSection('Meta');
      addRow(
        'Taste-map match',
        productData.map((p) =>
          p.matchScore != null ? `${Math.round(p.matchScore * 100)}%` : '—'
        ),
        { always: true }
      );
      addRow(
        'Price',
        productData.map((p) => (p.price != null ? `$${p.price}` : '—')),
        { always: true }
      );
      addRow(
        'On sale',
        productData.map((p) => (p.onSale ? 'Yes' : '—')),
        { always: true }
      );
      addRow(
        'Status',
        productData.map((p) =>
          p.status === 'error' ? 'Could not load' : p.status === 'empty' ? 'No chem data' : 'OK'
        ),
        { always: true }
      );

      container.appendChild(table);
      CSI.glossary?.wireTerpeneClicks(container);
    }

    return { updateTrayButton, showSidebar };
  }

  CSI.ui = {
    WHAT_SAGE_ADDS,
    STATUS_COPY,
    COMPARE_COPY,
    PARTNER_CHROME_COPY,
    TERP_OVERLAP_COPY,
    DEAL_VS_MEDIAN_COPY,
    PROVENANCE_COPY,
    PREFERENCE_MATCH_COPY,
    SIMILAR_CHEM_COPY,
    CROSS_STORE_COPY,
    summarizePreferenceMatch,
    summarizeTerpeneOverlap,
    formatCannabinoids,
    formatTerpenes,
    buildWhatSageAddsChip,
    buildPartnerChip,
    buildPdpPanelPeek,
    buildPdpPanelPeekParts,
    buildPdpCollapsedTab,
    rectIntersectionArea,
    normalizeHostControlText,
    hostControlMatchText,
    isPurchaseControlText,
    inflateRect,
    pickCollapsedTabSlot,
    buildPdpHeader,
    buildDealVsMedianBadge,
    buildDealVsMedianStrip,
    buildProvenanceStrip,
    buildProvenanceListingNote,
    buildPreferenceMatchPanel,
    buildSimilarByChemPanel,
    buildCrossStoreMatchPanel,
    crossStoreHref,
    listCrossStoreDestinations,
    buildCrossStoreSwitcher,
    formatChemLead,
    formatStatusError,
    buildChemOverStrainHeaderHtml,
    fillChemOverStrainHeader,
    buildListingBadgeChips,
    buildBoughtBeforeControl,
    buildBoughtBeforePanel,
    buildTooltipContent,
    showTooltip,
    hideTooltip,
    exportCompareJson,
    exportCompareCsv,
    copyText,
    createCompareTrayController
  };

  /**
   * Mid-browse soft unlock (v1.3.12). Shown only after the shopper has started
   * browsing and chemistry is already on the cards. Not a gate: badges, hover,
   * and compare stay. Pro purchase is paused — the control says coming soon.
   * Copy names no retailer.
   */
  const SOFT_UNLOCK_MIN_CARDS = 3;
  const SOFT_UNLOCK_COPY = {
    line: 'Pro adds taste-map match and $/mg on the menu. Chemistry and compare stay on this page.',
    upgrade: 'Pro is coming soon',
    dismiss: 'Not now'
  };

  function shouldOfferSoftUnlock(opts) {
    const o = opts || {};
    if (o.hasPro) return false;
    if (o.storeAllowed === false) return false;
    if (o.dismissed) return false;
    if (!o.engaged) return false;
    const n = Number(o.enrichedCount);
    if (!Number.isFinite(n) || n < SOFT_UNLOCK_MIN_CARDS) return false;
    return true;
  }

  function buildSoftUnlockPrompt() {
    return `<aside id="csi-soft-unlock" class="csi-soft-unlock" data-csi-soft-unlock="1" role="note"><p class="csi-soft-unlock-line">${CSI.escapeHtml(
      SOFT_UNLOCK_COPY.line
    )}</p><div class="csi-soft-unlock-actions"><p class="csi-soft-unlock-upgrade" data-csi-soft-unlock-upgrade="1" data-csi-pro-coming-soon="1">${CSI.escapeHtml(
      SOFT_UNLOCK_COPY.upgrade
    )}</p><button type="button" class="csi-soft-unlock-dismiss" data-csi-soft-unlock-dismiss="1">${CSI.escapeHtml(
      SOFT_UNLOCK_COPY.dismiss
    )}</button></div></aside>`;
  }

  CSI.ui.SOFT_UNLOCK_COPY = SOFT_UNLOCK_COPY;
  CSI.ui.SOFT_UNLOCK_MIN_CARDS = SOFT_UNLOCK_MIN_CARDS;
  CSI.ui.shouldOfferSoftUnlock = shouldOfferSoftUnlock;
  CSI.ui.buildSoftUnlockPrompt = buildSoftUnlockPrompt;
})(typeof globalThis !== 'undefined' ? globalThis : window);
