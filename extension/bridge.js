/**
 * MAIN-world bridge: store-specific product extraction + SPA route notify.
 * Strategies: sunnyside (React fiber), zenleaf (Sweed React fiber + DOM lab hints;
 * also used by Curaleaf on curaleaf.com), dutchie (live DOM potency chips + named
 * terpene rows; Cloudflare often blocks HTML fetch), shopd (Trulieve shopd cards/PDP:
 * `XX% THC | X.XX Terps.` + Top Terpenes named %), none (HTML-parse adapters such as
 * iHeartJane / RISE — bridge returns null).
 */
(function () {
  'use strict';

  const SOURCE = 'cannabis-sage-bridge';

  function readReactProduct(el) {
    if (!el) return null;
    try {
      const reactKey = Object.keys(el).find(
        (key) => key.startsWith('__reactFiber') || key.startsWith('__reactInternalInstance')
      );
      if (!reactKey) return null;
      let fiber = el[reactKey];
      for (let i = 0; i < 20 && fiber; i++) {
        const props = fiber.memoizedProps || fiber.pendingProps;
        if (props) {
          if (props.product && typeof props.product === 'object') return props.product;
          if (props.inventoryItem && typeof props.inventoryItem === 'object') {
            const inv = props.inventoryItem;
            if (inv.raw && typeof inv.raw === 'object') return inv.raw;
            if (inv.product) return inv.product;
            if (inv.id || inv.sku) return inv;
          }
          // Location-menu card props (Sweed-style)
          if (props.labTests || (props.name && props.price != null && (props.sku || props.id))) {
            return props;
          }
        }
        fiber = fiber.return || fiber._owner;
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  function parsePrice(text) {
    if (text == null || text === '') return null;
    if (typeof text === 'number' && !Number.isNaN(text) && text > 0) return text;
    const raw = String(text).replace(/,/g, '').trim();
    const withDollar = raw.match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
    if (withDollar) return parseFloat(withDollar[1]);
    // Fiber often stores bare numerics (25 / 16.1) without a $ prefix.
    if (/^[0-9]+(?:\.[0-9]+)?$/.test(raw)) {
      const n = parseFloat(raw);
      return Number.isNaN(n) || !(n > 0) ? null : n;
    }
    return null;
  }

  function midRange(a, b) {
    if (a == null && b == null) return null;
    if (b == null) return a;
    if (a == null) return b;
    return (Number(a) + Number(b)) / 2;
  }

  function labValue(node) {
    if (!node) return null;
    const unitAbbr = String(node.unitAbbr || node.unit || '').trim();
    const isMg = /^mg$/i.test(unitAbbr);
    const v = node.value;
    let num = null;
    if (Array.isArray(v) && v.length) {
      const nums = v.map(Number).filter((n) => !Number.isNaN(n));
      if (!nums.length) return null;
      num = midRange(Math.min(...nums), Math.max(...nums));
    } else if (typeof v === 'number') {
      num = Number.isNaN(v) ? null : v;
    } else if (v != null) {
      const m = String(v).trim().match(/([0-9]+(?:\.[0-9]+)?)/);
      num = m ? parseFloat(m[1]) : null;
      if (num != null && Number.isNaN(num)) num = null;
    }
    if (num == null) return null;
    if (isMg) return `${num}mg`;
    return num;
  }

  function provenanceRaw(product) {
    if (!product || typeof product !== 'object') return undefined;
    const raw = {};
    const copy = (from, key) => {
      if (!from || from[key] == null || from[key] === '') return;
      const value = from[key];
      if (typeof value === 'string' || typeof value === 'number') raw[key] = value;
    };
    [
      'source_sku',
      'sourceSku',
      'menuSource',
      'mfg_date',
      'mfgDate',
      'packagedAt',
      'packaged_at',
      'packageDate',
      'package_date',
      'testedAt',
      'tested_at',
      'testDate',
      'test_date',
      'labTestedAt',
      'lab_tested_at',
      'labName',
      'lab_name',
      'laboratory',
      'laboratoryName'
    ].forEach((key) => copy(product, key));

    const lab =
      product.labTests && typeof product.labTests === 'object'
        ? product.labTests
        : product.lab_tests && typeof product.lab_tests === 'object'
          ? product.lab_tests
          : null;
    if (lab) {
      const nested = {};
      [
        'testedAt',
        'tested_at',
        'testDate',
        'test_date',
        'labName',
        'lab_name',
        'laboratory',
        'laboratoryName',
        'mfg_date',
        'mfgDate',
        'packagedAt',
        'packaged_at',
        'packageDate'
      ].forEach((key) => {
        const value = lab[key];
        if (typeof value === 'string' || typeof value === 'number') nested[key] = value;
      });
      if (lab.lab && typeof lab.lab === 'object' && typeof lab.lab.name === 'string') {
        nested.lab = { name: lab.lab.name };
      }
      if (Object.keys(nested).length) raw.labTests = nested;
    }
    return Object.keys(raw).length ? raw : undefined;
  }

  /**
   * Host-visible potency for a label: % (range mid / single) or total-mg.
   * Never converts mg↔%. MAIN-world copy of CSI.parseListedCannabinoid.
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
    // Document order wins among range %, single %, and package mg — an earlier
    // "THC: 100mg" must not lose to a later "THC: 20-30%" midpoint.
    const range = src.match(
      new RegExp(`${esc}\\s*:?\\s*${num}\\s*(?:-|–|to)\\s*${num}\\s*%`, 'i')
    );
    const single = src.match(new RegExp(`${esc}\\s*:?\\s*${num}\\s*%`, 'i'));
    // Package total only — reject per-piece/serving/dose ("5mg each", "5mg per dose").
    // Keep "100mg per package" / bare "100mg".
    const mg = src.match(
      new RegExp(
        `${esc}\\s*:?\\s*${num}\\s*mg\\b(?!\\s*(?:each|per\\s+(?:piece|serving|unit|dose|gummy|troche|softgel|capsule|pill|tablet))\\b)`,
        'i'
      )
    );
    const candidates = [];
    if (range) {
      const a = toNum(range[1]);
      const b = toNum(range[2]);
      if (a != null && b != null) candidates.push({ index: range.index, value: `${(a + b) / 2}%` });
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

  /** Keep totals/terps; drop bare keys that would overwrite host-listed cannabinoids. */
  function sunnysidePotencyForExtract(potency, cannabinoids) {
    if (!potency || typeof potency !== 'object' || Array.isArray(potency)) return undefined;
    const out = { ...potency };
    const isMg = (v) => typeof v === 'string' && /\d(?:[.,]\d+)?\s*mg\b/i.test(v);
    [
      ['thc', 'THC'],
      ['thca', 'THCA'],
      ['cbd', 'CBD'],
      ['cbda', 'CBDA'],
      ['cbn', 'CBN'],
      ['cbg', 'CBG'],
      ['cbc', 'CBC']
    ].forEach(([low, up]) => {
      // Host already listed this cannabinoid (mg or %) — do not forward a competing bare value.
      if (cannabinoids[up] != null) delete out[low];
    });
    if (isMg(cannabinoids.THC) || isMg(cannabinoids.THCA)) {
      delete out.totalTHC;
      delete out.total_thc;
      // Sibling bare % must not re-enter extract when only the other family key is mg-listed.
      delete out.thc;
      delete out.thca;
    }
    if (isMg(cannabinoids.CBD) || isMg(cannabinoids.CBDA) || isMg(cannabinoids.CBDa)) {
      delete out.totalCBD;
      delete out.total_cbd;
      delete out.cbd;
      delete out.cbda;
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** Normalize a display/usable string like "100mg" → "100mg"; else null. */
  function sunnysideMgString(raw) {
    if (raw == null || raw === '') return null;
    if (typeof raw === 'number' && !Number.isNaN(raw) && raw > 0) return null;
    const m = String(raw)
      .trim()
      .match(/(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*mg\b/i);
    if (!m) return null;
    const n = parseFloat(m[1].replace(/,/g, ''));
    return Number.isNaN(n) ? null : `${n}mg`;
  }

  /**
   * Live Sunnyside edibles store package totals as usable_thc / displayTHC (mg) while
   * potency.thc is a sub-1 weight-% (e.g. 0.17). Prefer the mg total; never invent %.
   */
  function sunnysidePackageMgTotal(product, usableKey, displayKeys, potencyFrac) {
    // Prefer the first alias that parses as mg (skip e.g. displayTHC:"0.17%").
    let display = null;
    for (const k of displayKeys) {
      display = sunnysideMgString(product[k]);
      if (display) break;
    }
    if (display) return display;
    const usable = product[usableKey];
    if (usable == null || usable === '' || Number.isNaN(Number(usable))) return null;
    const n = Number(usable);
    if (!(n > 0)) return null;
    const wu = String(product.weightUnit || product.weight_unit || '').trim();
    const weightIsMg =
      /^mg$/i.test(wu) || /\d(?:[.,]\d+)?\s*mg\b/i.test(String(product.weight || ''));
    const nameHasMg = /\d(?:[.,]\d+)?\s*mg\b/i.test(String(product.name || product.ecomm_display_name || ''));
    const pot = potencyFrac != null ? Number(potencyFrac) : NaN;
    // Listing cards often omit weightUnit; fiber still pairs usable_thc=100 with potency.thc=0.17.
    const fracLooksLikeWeightPct = !Number.isNaN(pot) && pot > 0 && pot < 1 && n >= 1;
    if (weightIsMg || nameHasMg || fracLooksLikeWeightPct) return `${n}mg`;
    return null;
  }

  function summarizeSunnyside(product, hostEl) {
    if (!product || typeof product !== 'object') return null;
    const id = product.id || product.productId || product.sku?.product?.id || product.sku?.id;
    const slug = product.slug || product.productSlug || product.handle;
    const name =
      product.ecomm_display_name ||
      product.bt_product_name ||
      product.name ||
      product.productName ||
      product.displayName ||
      product.sku?.product?.name;
    const potency = product.potency || product.sku?.product?.potency || {};
    const host = hostEl || null;
    // Listing cards must stay card-scoped (page-wide main would steal another card's %).
    // PDP callers pass main/body when the fiber node omits the potency heading.
    const hostText = host ? host.textContent || '' : '';
    const cannabinoids = {};
    // Bare React weight-% / usable totals — only used when no mg label exists.
    const fields = {
      THC: product.thc ?? potency.thc ?? product.potency_thc ?? product.potencyTHC,
      THCA: product.thca ?? potency.thca ?? product.potency_thca,
      CBD: product.cbd ?? potency.cbd ?? product.potency_cbd,
      CBDA: product.cbda ?? potency.cbda,
      CBN: product.cbn ?? potency.cbn ?? product.usable_cbn,
      CBG: product.cbg ?? potency.cbg ?? product.usable_cbg
    };
    // Pass 1: host-visible labels (mg or %). On page-wide PDP hosts, prefer labels
    // that follow the product name so related-product chem above the fold is ignored.
    const hostTag = String(host?.tagName || '').toLowerCase();
    const hostLooksPageWide =
      hostTag === 'main' ||
      hostTag === 'body' ||
      ((hostText.match(/\bTHC\s*:?\s*\d/gi) || []).length > 1);
    const productName = String(name || '').trim();
    const nameNeedle = productName.length >= 4 ? productName.slice(0, 32).toLowerCase() : '';
    const nameIdx = nameNeedle ? hostText.toLowerCase().indexOf(nameNeedle) : -1;
    const primaryHostText =
      hostLooksPageWide && nameIdx >= 0 ? hostText.slice(nameIdx) : hostText;
    Object.entries(fields).forEach(([k]) => {
      const listed = parseListedCannabinoid(primaryHostText, k);
      if (listed != null) cannabinoids[k] = listed;
    });
    // Pass 1b: fiber display/usable mg totals (live edibles: displayTHC + usable_thc).
    // Fill when empty or bare sub-1 fiber %. Keep a primary-product labeled %;
    // overwrite only leftover related-product % that slipped through.
    // labeledPctLooksPrimary: match THC or CBD (caller passes label); parse host
    // single-% numbers with digit boundaries; compare numerically (25.50 === 25.5).
    // Ranges are never primary here — they must not block package-mg overwrite.
    const labeledPctLooksPrimary = (existingPct, label) => {
      const pct = String(existingPct || '').trim();
      if (!/%\s*$/.test(pct)) return false;
      if (nameIdx < 0) return !hostLooksPageWide; // card-scoped keep; unknown PDP drop
      const target = parseFloat(pct.replace(/%$/, '').replace(/,/g, ''));
      if (!Number.isFinite(target)) return false;
      const labelEsc = String(label || 'THC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Single % only — ranges are never primary. Full token so "2" ≠ "22".
      const labelRe = new RegExp(`${labelEsc}\\s*:?\\s*(\\d+(?:\\.\\d+)?)\\s*%`, 'ig');
      let m;
      const src = String(hostText);
      while ((m = labelRe.exec(src))) {
        // Skip the right-hand number of a range like "20-30%".
        const before = src.slice(Math.max(0, m.index - 16), m.index);
        if (/\d(?:\.\d+)?\s*(?:-|–|to)\s*$/.test(before)) continue;
        // Primary when product name precedes this label within 160 chars.
        if (!(nameIdx < m.index && m.index - nameIdx <= 160)) continue;
        const a = parseFloat(m[1]);
        if (Number.isFinite(a) && Math.abs(target - a) < 1e-6) return true;
      }
      return false;
    };
    const canTakePackageMg = (existing, label) => {
      if (existing == null) return true;
      if (typeof existing === 'number' && existing > 0 && existing < 1) return true;
      if (typeof existing === 'string' && /%\s*$/.test(existing)) {
        // Card-scoped: never overwrite host %. Page-wide: only overwrite non-primary %.
        if (!hostLooksPageWide) return false;
        return !labeledPctLooksPrimary(existing, label);
      }
      return false;
    };
    const thcMg = sunnysidePackageMgTotal(
      product,
      'usable_thc',
      ['displayTHC', 'display_thc', 'usableTHCString', 'usable_thc_string'],
      potency.thc ?? product.potencyTHC ?? product.potency_thc
    );
    if (thcMg && canTakePackageMg(cannabinoids.THC, 'THC')) cannabinoids.THC = thcMg;
    const cbdMg = sunnysidePackageMgTotal(
      product,
      'usable_cbd',
      ['displayCBD', 'display_cbd', 'usableCBDString', 'usable_cbd_string'],
      potency.cbd ?? product.potencyCBD ?? product.potency_cbd
    );
    if (cbdMg && canTakePackageMg(cannabinoids.CBD, 'CBD')) cannabinoids.CBD = cbdMg;
    const isMg = (v) => typeof v === 'string' && /\d(?:[.,]\d+)?\s*mg\b/i.test(v);
    const thcFamilyMg = isMg(cannabinoids.THC) || isMg(cannabinoids.THCA);
    const cbdFamilyMg = isMg(cannabinoids.CBD) || isMg(cannabinoids.CBDA);
    // Pass 2: bare React numbers only when that key/family is not already mg-labeled.
    Object.entries(fields).forEach(([k, v]) => {
      if (cannabinoids[k] != null) return;
      if (thcFamilyMg && (k === 'THC' || k === 'THCA')) return;
      if (cbdFamilyMg && (k === 'CBD' || k === 'CBDA')) return;
      if (v !== undefined && v !== null && v !== '' && !Number.isNaN(v) && Number(v) !== 0) {
        cannabinoids[k] = v;
      }
    });

    // Prefer the product's own price fields; host text is a fallback (and can
    // pick up another product's $ on a wide PDP main). Listing cards still have
    // price on the fiber product or on the card-scoped host text.
    const price =
      parsePrice(product.price) ||
      parsePrice(product.display_price) ||
      parsePrice(product.sku?.price) ||
      parsePrice(hostText);

    const weightText =
      product.weight ||
      product.displaySize ||
      (hostText.match(/(\d+(?:\.\d+)?\s*(?:g|oz)\b)/i) || [])[1] ||
      // Only use a host mg figure as package size when it is not a cannabinoid total-mg label.
      (() => {
        const m = hostText.match(/(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*mg\b/i);
        if (!m) return null;
        if (parseListedCannabinoid(hostText, 'THC') != null) return null;
        if (parseListedCannabinoid(hostText, 'CBD') != null) return null;
        return m[0];
      })() ||
      null;

    const onSale =
      !!(host && /sale|special|%\s*off/i.test(hostText)) ||
      !!(host && host.querySelector && host.querySelector('s, del, [class*="special" i]')) ||
      !!(product.special || product.on_sale || product.is_special);

    const summary = {
      id: id != null ? String(id) : undefined,
      slug: slug != null ? String(slug) : undefined,
      name: name != null ? String(name) : undefined,
      cannabinoids: Object.keys(cannabinoids).length ? cannabinoids : undefined,
      potency: sunnysidePotencyForExtract(potency, cannabinoids),
      terpenes: product.terpenes,
      // Forward mg-package fields so extractProductData can recover if host text was missed.
      usable_thc: product.usable_thc,
      usable_cbd: product.usable_cbd,
      displayTHC: product.displayTHC || product.display_thc || product.usableTHCString,
      displayCBD: product.displayCBD || product.display_cbd || product.usableCBDString,
      weight: product.weight,
      weightUnit: product.weightUnit || product.weight_unit,
      price: price || undefined,
      weightText: weightText ? String(weightText) : undefined,
      onSale: !!onSale,
      strategy: 'sunnyside'
    };
    const raw = provenanceRaw(product);
    if (raw) summary.provenanceRaw = raw;
    return summary;
  }

  function summarizeZenleaf(product, hostEl) {
    if (!product || typeof product !== 'object') return null;
    const id = product.id || product.productId;
    const name = product.name || product.displayName || product.title;
    const cannabinoids = {};
    const lab = product.labTests || product.lab_tests || {};
    const thc = labValue(lab.displayThc) ?? labValue(lab.thc);
    const cbd = labValue(lab.displayCbd) ?? labValue(lab.cbd);
    const cbn = labValue(lab.cbn);
    const cbg = labValue(lab.cbg);
    if (thc != null) cannabinoids.THC = thc;
    if (cbd != null) cannabinoids.CBD = cbd;
    if (cbn != null) cannabinoids.CBN = cbn;
    if (cbg != null) cannabinoids.CBG = cbg;

    let terpenes;
    const totalTerps = labValue(lab.terpenes);
    if (Array.isArray(product.terpenes) && product.terpenes.length) {
      terpenes = product.terpenes
        .map((t) => {
          if (!t || typeof t !== 'object') return null;
          const n = t.name || t.canonicalName;
          const pct = t.percentage ?? t.value ?? t.percent;
          if (!n || pct == null) return null;
          return { name: String(n), percentage: Number(pct) };
        })
        .filter(Boolean);
    }
    if ((!terpenes || !terpenes.length) && totalTerps != null) {
      terpenes = { 'Total Terpenes': totalTerps };
    }

    const host = hostEl || null;
    const hostText = host ? host.textContent || '' : '';
    const price =
      (product.promoPrice != null ? Number(product.promoPrice) : null) ||
      (product.price != null ? Number(product.price) : null) ||
      parsePrice(hostText);

    const unit = product.unitSize;
    const weightText = unit
      ? `${unit.value}${unit.unitAbbr || ''}`
      : (hostText.match(/(\d+(?:\.\d+)?\s*(?:g|mg|oz)\b)/i) || [])[1] || null;

    const onSale =
      (product.promoPrice != null &&
        product.price != null &&
        Number(product.promoPrice) < Number(product.price)) ||
      !!(host && /\bSale\b|\d+\s*%\s*Off|Currently\s*\$/i.test(hostText));

    // Prefer product page path from nearby link
    let slug;
    const link =
      host?.querySelector?.('a[data-testid="product-card-title-link"]') ||
      host?.querySelector?.('a[href*="/menu/"]');
    if (link) {
      const href = link.getAttribute('href') || link.href;
      if (href) slug = href.startsWith('http') ? new URL(href).pathname : href.split(/[?#]/)[0];
    }

    const summary = {
      id: id != null ? String(id) : undefined,
      slug: slug || undefined,
      name: name != null ? String(name) : undefined,
      cannabinoids: Object.keys(cannabinoids).length ? cannabinoids : undefined,
      terpenes,
      price: price || undefined,
      weightText: weightText ? String(weightText) : undefined,
      onSale: !!onSale,
      strategy: 'zenleaf'
    };
    const raw = provenanceRaw(product);
    if (raw) summary.provenanceRaw = raw;
    return summary;
  }

  function parseDutchiePotencyLabel(text, label) {
    const re = new RegExp(`\\b${label}\\s*:\\s*(\\d+(?:\\.\\d+)?)\\s*%`, 'i');
    const m = String(text || '').match(re);
    return m ? parseFloat(m[1]) : null;
  }

  function dutchieNamedTerpenes(text) {
    const canon = [
      ['Beta-Caryophyllene', /beta[\s-]?caryophyllene|caryophyllene/i],
      ['Limonene', /limonene/i],
      ['Humulene', /humulene/i],
      ['Linalool', /linalool/i],
      ['Beta-Myrcene', /beta[\s-]?myrcene|myrcene/i],
      ['Beta-Pinene', /beta[\s-]?pinene/i],
      // Bare "pinene" must not match Beta-Pinene / "Beta Pinene" (beta prefix or hyphen/letter).
      // Do not ban whitespace before pinene — that would reject legit "Pinene 1%" / "Terpenes: Pinene 0.5%".
      ['Alpha-Pinene', /alpha[\s-]?pinene|(?<!beta[\s-]?)(?<![a-z-])pinene/i],
      ['Ocimene', /ocimene/i],
      ['Terpinolene', /terpinolene/i],
      ['Bisabolol', /bisabolol/i],
      ['Guaiol', /guaiol/i]
    ];
    const out = [];
    const src = String(text || '');
    canon.forEach(([name, nameRe]) => {
      // Name → optional :/- → % only; no other letters between (blocks "High Limonene" + nearby THC/TERPS %).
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

  function summarizeDutchieFromDom(hostEl) {
    const host = hostEl || document.body;
    if (!host) return null;
    const text = host.textContent || '';
    const cannabinoids = {};
    const thc = parseDutchiePotencyLabel(text, 'THC');
    const cbd = parseDutchiePotencyLabel(text, 'CBD');
    if (thc != null) cannabinoids.THC = thc;
    if (cbd != null) cannabinoids.CBD = cbd;
    ['THCA', 'CBGA', 'CBG', 'CBN', 'CBC', 'CBDV'].forEach((key) => {
      const v = parseDutchiePotencyLabel(text, key);
      if (v != null) cannabinoids[key] = v;
    });

    const named = dutchieNamedTerpenes(text);
    const totalTerps =
      parseDutchiePotencyLabel(text, 'TERPS?') ?? parseDutchiePotencyLabel(text, 'TERPENES?');
    let terpenes = named.length ? named : undefined;
    if (!named.length && totalTerps != null) terpenes = { 'Total Terpenes': totalTerps };
    else if (named.length && totalTerps != null) {
      terpenes = [...named, { name: 'Total Terpenes', percentage: totalTerps }];
    }

    const prices = [...String(text).matchAll(/\$\s*([0-9]+(?:\.[0-9]+)?)/g)].map((m) =>
      parseFloat(m[1])
    );
    const price = prices.length ? Math.min(...prices) : parsePrice(text);
    const weightText = (text.match(/(\d+(?:\.\d+)?\s*(?:g|mg|oz)\b)/i) || [])[1] || null;
    const name =
      host.querySelector?.('h1')?.textContent?.trim() ||
      host.querySelector?.('[data-testid="card-strain"]')?.textContent?.trim() ||
      host.querySelector?.('[class*="card-name"]')?.textContent?.trim() ||
      undefined;

    let slug;
    const link =
      host.querySelector?.('a[href*="/embedded-menu/"][href*="/product/"]') ||
      (location.pathname.includes('/product/') ? location.pathname : null);
    if (typeof link === 'string') slug = link;
    else if (link) {
      const href = link.getAttribute('href') || link.href;
      if (href) slug = href.startsWith('http') ? new URL(href).pathname : href.split(/[?#]/)[0];
    } else if (/\/product\//i.test(location.pathname)) {
      slug = location.pathname;
    }

    if (!Object.keys(cannabinoids).length && !terpenes) return null;

    return {
      id: slug || undefined,
      slug: slug || undefined,
      name,
      cannabinoids: Object.keys(cannabinoids).length ? cannabinoids : undefined,
      terpenes,
      price: price || undefined,
      weightText: weightText ? String(weightText) : undefined,
      onSale: /\d+\s*%\s*off/i.test(text),
      strategy: 'dutchie'
    };
  }

  /** Trulieve shopd: listing line `28.9% THC | 2.81 Terps.`; PDP adds Top Terpenes named %. */
  function parseShopdPotencyLine(text) {
    const src = String(text || '');
    const cannabinoids = {};
    const thcPct = src.match(/(\d+(?:\.\d+)?)\s*%\s*THC\b/i);
    const thcMg = src.match(/(\d+(?:\.\d+)?)\s*mg\s*THC\b/i);
    if (thcPct) cannabinoids.THC = parseFloat(thcPct[1]);
    else if (thcMg) cannabinoids.THC = parseFloat(thcMg[1]);
    const cbdPct = src.match(/(\d+(?:\.\d+)?)\s*%\s*CBD\b/i);
    if (cbdPct) {
      const v = parseFloat(cbdPct[1]);
      if (v > 0) cannabinoids.CBD = v;
    }
    let totalTerpenes = null;
    // Word boundary after Terps? so "2.81 Terpsichore" / "5 TerpeneX" do not match.
    const terps = src.match(/(\d+(?:\.\d+)?)\s*%?\s*Terps?\b\.?/i);
    if (terps) totalTerpenes = parseFloat(terps[1]);
    return { cannabinoids, totalTerpenes };
  }

  function shopdPathFromHref(href) {
    if (!href) return '';
    try {
      const path = (String(href).startsWith('http') ? new URL(href).pathname : String(href))
        .split(/[?#]/)[0]
        .replace(/\/$/, '');
      return path;
    } catch {
      return String(href).split(/[?#]/)[0].replace(/\/$/, '');
    }
  }

  /**
   * On PDP, strip related-product cards (other /shopd/product/ links) so potency/price
   * are not taken from carousels inside main. Listing cards pass through unchanged.
   */
  function shopdSummaryScope(hostEl) {
    const host = hostEl || document.body;
    if (!host) return null;
    const isPdp =
      typeof location !== 'undefined' && /\/shopd\/product\//i.test(location.pathname || '');
    if (!isPdp || typeof host.cloneNode !== 'function') return host;

    const clone = host.cloneNode(true);
    const currentPath = shopdPathFromHref(location.pathname);
    clone.querySelectorAll?.('a[href*="/shopd/product/"]').forEach((a) => {
      const href = a.getAttribute?.('href') || a.href || '';
      const path = shopdPathFromHref(href);
      if (!path || path === currentPath) return;
      const card =
        a.closest?.('article') ||
        a.closest?.('li') ||
        a.closest?.('[class*="product"]') ||
        a.closest?.('[class*="card"]') ||
        a;
      card.remove?.();
    });
    clone
      .querySelectorAll?.(
        '[class*="related"], [class*="Related"], [class*="recommend"], [class*="Recommend"]'
      )
      .forEach?.((el) => el.remove?.());
    return clone;
  }

  function summarizeShopdFromDom(hostEl) {
    const host = hostEl || document.body;
    if (!host) return null;
    const scope = shopdSummaryScope(host) || host;
    const text = scope.textContent || '';
    const { cannabinoids, totalTerpenes } = parseShopdPotencyLine(text);
    const named = dutchieNamedTerpenes(text);
    let terpenes = named.length ? named : undefined;
    if (!named.length && totalTerpenes != null) terpenes = { 'Total Terpenes': totalTerpenes };
    else if (named.length && totalTerpenes != null) {
      terpenes = [...named, { name: 'Total Terpenes', percentage: totalTerpenes }];
    }

    const prices = [...String(text).matchAll(/\$\s*([0-9]+(?:\.[0-9]+)?)/g)].map((m) =>
      parseFloat(m[1])
    );
    const price = prices.length ? Math.min(...prices) : parsePrice(text);
    const weightText = (text.match(/(\d+(?:\.\d+)?\s*(?:g|mg|oz)\b)/i) || [])[1] || null;
    const name =
      host.querySelector?.('h1')?.textContent?.trim() ||
      scope.querySelector?.('h1')?.textContent?.trim() ||
      undefined;

    let slug;
    // PDP: always prefer the address bar — first product link in main may be related.
    if (typeof location !== 'undefined' && /\/shopd\/product\//i.test(location.pathname || '')) {
      slug = location.pathname.split(/[?#]/)[0];
    } else {
      const link =
        host.querySelector?.('a[href*="/shopd/product/"]') ||
        (host.matches?.('a[href*="/shopd/product/"]') ? host : null);
      if (link) {
        const href = link.getAttribute('href') || link.href;
        if (href) slug = href.startsWith('http') ? new URL(href).pathname : href.split(/[?#]/)[0];
      }
    }

    if (!Object.keys(cannabinoids).length && !terpenes) return null;

    return {
      id: slug || undefined,
      slug: slug || undefined,
      name,
      cannabinoids: Object.keys(cannabinoids).length ? cannabinoids : undefined,
      terpenes,
      price: price || undefined,
      weightText: weightText ? String(weightText) : undefined,
      onSale: /\d+\s*%\s*off/i.test(text) || /(?:was|was:)\s*\$/i.test(text),
      strategy: 'shopd'
    };
  }

  function detectStrategy() {
    const host = location.hostname.replace(/^www\./, '');
    if (host === 'sunnyside.shop') return 'sunnyside';
    if (host === 'zenleafdispensaries.com') return 'zenleaf';
    if (host === 'curaleaf.com') return 'zenleaf'; // Sweed — same labTests fiber strategy
    if (host === 'risecannabis.com') return 'none';
    if (host === 'beyond-hello.com') return 'none';
    if (host === 'dutchie.com') return 'dutchie';
    if (host === 'trulieve.com') return 'shopd';
    return 'sunnyside';
  }

  function summarize(product, hostEl, strategy) {
    if (strategy === 'none') return null;
    if (strategy === 'dutchie') return summarizeDutchieFromDom(hostEl) || summarizeZenleaf(product, hostEl);
    if (strategy === 'shopd') return summarizeShopdFromDom(hostEl);
    if (strategy === 'zenleaf') return summarizeZenleaf(product, hostEl);
    return summarizeSunnyside(product, hostEl);
  }

  function extractListing(marker, strategy) {
    if (strategy === 'none') return null;
    const safeMarker = marker
      ? typeof CSS !== 'undefined' && CSS.escape
        ? CSS.escape(marker)
        : String(marker).replace(/["\\]/g, '')
      : '';
    const el = safeMarker ? document.querySelector(`[data-csi-bridge-id="${safeMarker}"]`) : null;
    let host = el;
    if (strategy === 'dutchie') {
      host = el?.closest('[data-testid="product-list-item"]') || el;
      return summarizeDutchieFromDom(host);
    }
    if (strategy === 'shopd') {
      host =
        el?.closest('a[href*="/shopd/product/"]')?.parentElement ||
        el?.closest('article') ||
        el?.closest('li') ||
        el;
      return summarizeShopdFromDom(host);
    }
    if (strategy === 'zenleaf') {
      host =
        el?.closest('[data-testid="product-card"]') ||
        el?.closest('[data-landmark="product-card"]') ||
        el?.closest('[role="listitem"]') ||
        el;
    } else {
      // Prefer the card node that contains potency labels (h6 "THC: 100mg"), not a
      // narrow fiber child that only holds the React product props.
      host =
        el?.closest('[data-cy="ProductListItem"]') ||
        el?.closest('[data-cy="ProductListItem"]')?.parentElement ||
        el?.closest('li') ||
        el?.parentElement ||
        el;
    }
    return summarize(readReactProduct(el || host), host, strategy);
  }

  function extractPdp(strategy) {
    if (strategy === 'none') return null;
    if (strategy === 'dutchie') {
      const roots = [
        document.querySelector('[data-testid="product-details"]'),
        document.querySelector('main'),
        document.body
      ].filter(Boolean);
      for (const root of roots) {
        const summary = summarizeDutchieFromDom(root);
        if (summary && (summary.cannabinoids || summary.terpenes)) return summary;
      }
      return null;
    }
    if (strategy === 'shopd') {
      const roots = [document.querySelector('main'), document.body].filter(Boolean);
      for (const root of roots) {
        const summary = summarizeShopdFromDom(root);
        if (summary && (summary.cannabinoids || summary.terpenes)) return summary;
      }
      return null;
    }

    const roots =
      strategy === 'zenleaf'
        ? [
            document.querySelector('[data-testid="product-details"]'),
            document.querySelector('[data-landmark="product-details"]'),
            document.querySelector('main'),
            document.body
          ].filter(Boolean)
        : [
            document.querySelector('[data-cy*="Product"]'),
            document.querySelector('main'),
            document.body
          ].filter(Boolean);

    // Text host stays wide (main/body) so "THC 100mg (5mg each)" is visible even when
    // the fiber product lives on a small inventoryItem child without that heading.
    const textHost =
      strategy === 'sunnyside'
        ? document.querySelector('main') || document.body
        : null;
    for (const root of roots) {
      const product = readReactProduct(root);
      if (product && (product.id || product.name || product.labTests)) {
        return summarize(product, textHost || root, strategy);
      }
      const kids = root.querySelectorAll('div, section, article');
      for (let i = 0; i < Math.min(kids.length, 100); i++) {
        const p = readReactProduct(kids[i]);
        if (p && (p.id || p.sku || p.labTests || p.usable_thc != null || p.displayTHC)) {
          // Sunnyside: keep wide textHost. Zen Leaf: fall back to the fiber child
          // (not main/root) so slug/price stay scoped to this product.
          return summarize(p, textHost || kids[i], strategy);
        }
      }
    }
    return null;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE || data.direction !== 'request') return;

    const { requestId, action, marker, strategy: requested } = data;
    const strategy = requested || detectStrategy();
    let result = null;
    try {
      if (action === 'extractProduct') {
        result = extractListing(marker, strategy);
      } else if (action === 'extractPdp') {
        result = extractPdp(strategy);
      }
    } catch (err) {
      result = { error: String(err && err.message ? err.message : err) };
    }

    window.postMessage(
      {
        source: SOURCE,
        direction: 'result',
        requestId,
        result
      },
      '*'
    );
  });

  (function patchHistory() {
    let lastHref = location.href;
    const notify = () => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      window.postMessage(
        {
          source: SOURCE,
          direction: 'route',
          href: location.href,
          path: location.pathname
        },
        '*'
      );
    };
    const wrap = (methodName) => {
      const original = history[methodName];
      history[methodName] = function (...args) {
        const result = original.apply(this, args);
        notify();
        return result;
      };
    };
    wrap('pushState');
    wrap('replaceState');
    window.addEventListener('popstate', notify);
    setInterval(notify, 800);
  })();
})();
