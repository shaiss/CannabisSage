# CannabisSage

Chrome extension (**Manifest V3**, v1.3) that enhances supported dispensary listing and product pages with retailer-published cannabinoid and terpene information, comparison, filters, sorting, and a local taste-map match score. Optional **Pro** is coming soon (no live checkout yet). Cards are never collected inside the extension.

**Stores:** Supported dispensary menus via in-repo adapters — see [`docs/ADAPTERS.md`](docs/ADAPTERS.md). The public **Supported** list is the partner registry — see [`docs/PARTNERS.md`](docs/PARTNERS.md). Ops can pause a host without a rebuild — see [`docs/DENYLIST.md`](docs/DENYLIST.md).

**Monetization:** [`docs/MONETIZATION.md`](docs/MONETIZATION.md) · landing + API in [`web/`](web/).

> Displays information published by the retailer. **Not medical advice.**

## Install (Chrome — primary)

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select the `extension/` folder
4. Open a supported dispensary listing or product page
5. Toolbar popup: local taste profile, taste map, in-extension **Pro is coming soon** copy, and **Activate license**. **Manage** opens the account page; if a license key is stored, it is included in the URL fragment.

### Pack for Chrome Web Store

```bash
./scripts/pack-extension.sh
```

Creates `dist/cannabis-sage-<version>.zip`.

## Features

**Free:** hover tooltips, basic badges, compare tray, PDP panel on supported dispensary menus, optional on-device taste profile.

**Pro (coming soon; not available for purchase yet):** taste-map match, filters/sort, export, deal badges, cross-store picks from cached menus (same store access as Free at every supported store), and one daily restock and deal digest for products saved on this device.

**P0–P2:** compare, PDP, badges, TTL cache, taste-map/filters/sort/glossary/export/deals, in-repo store adapters.

**P3:** website entitlement, license keys, extension entitlement gates. The public site has no live checkout yet (Pro coming soon).

## Architecture

| Piece | Role |
| --- | --- |
| `extension/adapters/*` | Store registry + site-specific parsing |
| `extension/lib/csi-entitlement.js` / `csi-features.js` | License + Free/Pro gates |
| `web/` | Next.js landing (Pro coming soon), webhooks, activate/validate/portal APIs |
| `bridge.js` | MAIN-world React/client props + SPA notify |

## Local web + test Checkout

The public site has no live checkout. For local or test Checkout only, see [`docs/MONETIZATION.md`](docs/MONETIZATION.md).

```bash
cd web && cp .env.example .env.local   # add Stripe test keys + price id
npm install && npm run dev
stripe listen --forward-to localhost:3000/api/webhook
```

Extension defaults to prod API `https://cannabissage.app` (Vercel alias `https://cannabissage.vercel.app` remains in `host_permissions` as fallback). The published manifest has no localhost hosts. For local entitlement against `npm run dev`, run `scripts/prepare-unpacked-dev.sh`, load unpacked from `dist/unpacked-dev`, and set `chrome.storage.local.csi_api_base` to `http://localhost:3000` (or temporarily edit that copy's `data/config.json`).

## Permissions

See [`PRIVACY.md`](PRIVACY.md) and [`STORE_LISTING.md`](STORE_LISTING.md).

## Debugging

```js
localStorage.setItem('cannabisSageDebug', '1');
location.reload();
```

```bash
node scripts/smoke-adapters.mjs
node scripts/smoke-partners.mjs
node scripts/smoke-profile.mjs
node scripts/smoke-picks.mjs
node scripts/smoke-digest.mjs
node web/scripts/smoke-monetization.mjs
```

## Manual testing

[`TESTING.md`](TESTING.md)

## License

Personal / educational project. Use at your own discretion and in line with retailer terms and local law.
