/**
 * Entitlement — license activate/validate against CannabisSage web API.
 * No card collection in the extension. Pro purchase is paused; openUpgrade is a no-op.
 */
(/**
 * License storage and Pro checks shared by the popup and the service worker.
 * @param {typeof globalThis} global Realm that holds `CSI`.
 */
function (global) {
  'use strict';
  const CSI = global.CSI;
  if (!CSI) throw new Error('CSI core missing');

  const STORAGE_KEY = 'csi_entitlement';
  const CONFIG_URL = 'data/config.json';

  let cachedConfig = null;
  let cachedEntitlement = null;

  async function loadConfig() {
    if (cachedConfig) return cachedConfig;
    try {
      cachedConfig = await CSI.fetchPackagedJson(CONFIG_URL);
    } catch {
      cachedConfig = {};
    }
    // Local/dev override: chrome.storage.local.csi_api_base = 'http://localhost:3000'
    // (or edit data/config.json when loading unpacked). The published manifest has no
    // localhost hosts; use scripts/prepare-unpacked-dev.sh and load dist/unpacked-dev.
    // Production default is cannabissage.app (Vercel alias fallback in manifest).
    try {
      const local = await chrome.storage.local.get(['csi_api_base']);
      if (local.csi_api_base) cachedConfig.apiBaseUrl = local.csi_api_base;
    } catch {
      /* ignore */
    }
    cachedConfig.apiBaseUrl = (
      cachedConfig.apiBaseUrl || 'https://cannabissage.app'
    ).replace(/\/$/, '');
    cachedConfig.upgradeUrl = cachedConfig.upgradeUrl || `${cachedConfig.apiBaseUrl}/#pricing`;
    cachedConfig.accountUrl = cachedConfig.accountUrl || `${cachedConfig.apiBaseUrl}/account`;
    return cachedConfig;
  }

  /**
   * Return the cached entitlement, loading chrome.storage when the cache is empty.
   * @returns {Promise<object|null>}
   */
  async function readStored() {
    if (cachedEntitlement) return cachedEntitlement;
    return reloadStored();
  }

  /**
   * Always re-read chrome.storage. The in-memory cache is per JS context.
   * @returns {Promise<object|null>}
   */
  async function reloadStored() {
    try {
      const data = await chrome.storage.local.get([STORAGE_KEY]);
      cachedEntitlement = data[STORAGE_KEY] || null;
    } catch {
      cachedEntitlement = null;
    }
    return cachedEntitlement;
  }

  async function writeStored(entitlement) {
    cachedEntitlement = entitlement;
    await chrome.storage.local.set({ [STORAGE_KEY]: entitlement });
  }

  async function clearStored() {
    cachedEntitlement = null;
    await chrome.storage.local.remove([STORAGE_KEY]);
  }

  /**
   * Pro when active and not expired. Missing/empty expiresAt is lifetime (kept).
   * Fail closed: a present but non-string or unparseable expiresAt is expired.
   * @param {object|null|undefined} rec
   * @param {number} [now]
   * @returns {boolean}
   */
  function isProFromRecord(rec, now = Date.now()) {
    if (!rec || !rec.active) return false;
    const exp = rec.expiresAt;
    if (exp == null || exp === '') return true;
    if (typeof exp !== 'string') return false;
    const t = Date.parse(exp);
    if (Number.isNaN(t) || t < now) return false;
    return true;
  }

  function isPro() {
    return isProFromRecord(cachedEntitlement);
  }

  /**
   * Reload the stored license and report whether it is Pro.
   * Saved-digest commit uses this so a license written in another context is visible.
   * @returns {Promise<boolean>}
   */
  async function refreshIsPro() {
    await reloadStored();
    return isPro();
  }

  async function activate(licenseKey) {
    const config = await loadConfig();
    const key = String(licenseKey || '')
      .trim()
      .toUpperCase();
    const res = await fetch(`${config.apiBaseUrl}/api/license/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ licenseKey: key })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.active) {
      throw new Error(data.error || 'Activation failed');
    }
    const entitlement = {
      active: true,
      licenseKey: data.licenseKey || key,
      email: data.email || null,
      expiresAt: data.expiresAt || null,
      status: data.status || 'active',
      plan: data.plan || 'pro',
      activatedAt: new Date().toISOString()
    };
    await writeStored(entitlement);
    return entitlement;
  }

  async function validateRemote() {
    const rec = await readStored();
    if (!rec?.licenseKey) return null;
    const config = await loadConfig();
    try {
      const res = await fetch(`${config.apiBaseUrl}/api/license/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ licenseKey: rec.licenseKey })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.active) {
        await writeStored({
          ...rec,
          active: false,
          status: data.status || 'inactive',
          expiresAt: data.expiresAt || rec.expiresAt
        });
        return cachedEntitlement;
      }
      await writeStored({
        ...rec,
        active: true,
        status: data.status || 'active',
        expiresAt: data.expiresAt || rec.expiresAt,
        email: data.email || rec.email
      });
      return cachedEntitlement;
    } catch (e) {
      CSI.warn?.('entitlement validate failed; using cache', e);
      return rec;
    }
  }

  /**
   * Pro checkout is paused. Surfaces say "Pro is coming soon" instead of opening pricing.
   * Kept as a no-op so residual callers do not navigate to checkout.
   */
  async function openUpgrade() {
    return;
  }

  async function openManage() {
    const config = await loadConfig();
    const rec = await readStored();
    // Hand the key in the URL fragment so it never hits server/CDN/Referer/logs.
    // The account page reads location.hash client-side, then clears it.
    const url = rec?.licenseKey
      ? `${config.accountUrl}#key=${encodeURIComponent(rec.licenseKey)}`
      : config.accountUrl;
    chrome.tabs?.create?.({ url }) || window.open(url, '_blank');
  }

  // Warm cache
  readStored().catch(() => {});

  CSI.entitlement = {
    STORAGE_KEY,
    loadConfig,
    readStored,
    writeStored,
    clearStored,
    isPro,
    isProFromRecord,
    refreshIsPro,
    activate,
    validateRemote,
    openUpgrade,
    openManage
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
