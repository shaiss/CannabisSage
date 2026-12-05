# Chrome Web Store Listing — CannabisSage

Use this copy when submitting **v1.3+** to the Chrome Web Store. Keep claims factual; do not imply medical advice or clinical outcomes.

## Store metadata

| Field | Value |
| --- | --- |
| **Name** | CannabisSage |
| **Version** | 1.3.34 |
| **Category** | Shopping (or Productivity) |
| **Language** | English |
| **Support email** | support@cannabissage.app |
| **Single purpose** | Surface cannabinoid/terpene details on supported dispensary listings and product pages; compare and optionally unlock Pro tools (filters, taste-map, multi-store) after website Stripe Checkout. |

## Release notes (v1.3.34)

The product-page panel now opens collapsed so it does not cover the store's purchase controls. The website shows Pro as coming soon. No new permissions and no network changes.

## Release notes (v1.3.33)

Listing cards no longer stretch or overlap the next row. Products labeled in milligrams, such as edibles and troches, now show THC and CBD in mg instead of as a percentage. No new permissions and no network changes.

## Release notes (v1.3.32)

Local taste profile schema v2 with a one-time on-device migration, watched stores, optional trip budget limit, and local JSON export/import with a confirm step. No new permissions and no network changes.

## Release notes (v1.3.31)

Pro restock and deal digest for products you save on a menu. One digest a day in the toolbar popup, from listed price and stock seen while you browse. No new permissions and no background refresh.

## Release notes (v1.3.30)

Packaged JSON/CSS are no longer web-accessible. The packaged fetch allowlist is hardened. Fixes a toolbar popup crash on open (shared allowlist script loads before core).

## Release notes (v1.3.29)

Chrome Web Store hardening: omit a host from web_accessible_resources. Content scripts load packaged taste-map, glossary, config, and listing CSS through the extension service worker instead of page-origin chrome-extension:// fetches (MV3 cannot path-scope WAR matches). Host permissions and content-script injection paths are unchanged.

## Release notes (v1.3.28)

Listing cards that render inside open shadow roots are found again, with badge and select chrome (and styles) injected into that root. On flex-row product cards, the badge row and Compare Select sit in the content column or a full-width mount so the card layout is not squeezed into narrow columns.

## Release notes (v1.3.27)

Free and Pro access is now the same at every supported store (no per-store Pro gate). Fixes a gated-listing TypeError when the compare tray was missing after the old store-gate early return. Pro still unlocks taste-map, filters/sort, export, deal badges, and cached cross-store soft match + store switcher.

## Release notes (v1.3.26)

Wave 1 PA adapter #5: **Curaleaf King of Prussia** on `curaleaf.com` (Sweed-backed menu). Verified Zen Leaf is the same Sweed platform; shared HTML chem parsers live on `_sweedShared` (from the Zen Leaf adapter) while Curaleaf keeps a dedicated adapter id with fail-closed slug `curaleaf-pa-king-of-prussia`. Content scripts stay top-frame and path-scoped; SW fetch allowlists KOP PDPs only. No new remote APIs.

## Release notes (v1.3.25)

Wave 1 PA adapter #4: extend the multi-tenant **iHeartJane** adapter to **Beyond Hello West Chester** on `beyond-hello.com` (partner-hosted Jane Boost, top-frame). Verified slug `west-chester` only — other Beyond Hello locations fail closed. Content scripts stay top-frame and path-scoped; SW fetch allowlists West Chester PDPs only. Reuses the existing Jane adapter (no fork).

## Release notes (v1.3.24)

Wave 1 PA adapter #3: dedicated **Trulieve shopd** adapter for the **Limerick, PA** menu on `trulieve.com/shopd/…`. Listing cards expose THC + total terpenes; named terpene percentages appear on the PDP panel. Taste-profile `HOST_OK` accepts `trulieve.com` / `www.trulieve.com` (apex after one `www.` strip). Content scripts stay top-frame only (Cipher: `all_frames` remains Dutchie embedded-menu only). Not a reuse of the Dutchie host adapter.

## Short description (≤ 132 characters)

```
Chem insights on supported dispensary menus. Free hover/compare; Pro via Stripe on our site. Not medical advice.
```

## Detailed description

```
CannabisSage is a Chrome extension for supported dispensary menus.

Free features:
• Hover tooltips and basic chem badges
• Compare tray (up to 3 products)
• Product detail panel on supported menus
• Optional on-device taste profile (opt-in; never leaves the browser)

Pro features (unlock after purchase on the CannabisSage website):
• Taste-map match, listing filters & sort
• CSV/JSON export and deal badges
• Chem insights across more stores you shop
• Picks for you across nearby supported menus (from your local profile + cached listings)
• One daily restock and deal digest for products you save on this device

Payments:
• Subscription checkout uses Stripe Checkout on our website — never inside the extension
• Launch promo: $9/year or $4/month for the first 30 days after launch — then $59/year or $9/month (see cannabissage.app for dates)
• Activate a license key in the extension popup; manage/cancel via Stripe Customer Portal

What it does not do
• Medical advice or claims about effects/dosing/treatment
• Card collection inside the extension
• Remote code / sideloaded plugins

Privacy
• See PRIVACY.md — retailer page reads, optional Stripe email for Pro, on-device storage

Packaging
• Upload the zip from ./scripts/pack-extension.sh
```

## Permission justifications

### Host permission: Sunnyside

Inject UI and fetch same-origin product HTML on Sunnyside listings and PDPs.

### Host permission: Zen Leaf

Inject UI and fetch same-origin product HTML on Zen Leaf location menus/PDPs (including Malvern / TerraVida alias).

### Host permission: Curaleaf (`curaleaf.com`)

Inject UI and fetch same-origin product HTML on verified Curaleaf Sweed menu paths (Wave 1: King of Prussia `/shop/pennsylvania/curaleaf-pa-king-of-prussia/…` only).

### Host permission: RISE (`risecannabis.com`)

Inject UI and fetch same-origin product HTML on RISE iHeartJane medical/recreational menu listings and PDPs under `/dispensaries/...`.

### Host permission: Beyond Hello (`beyond-hello.com`)

Inject UI and fetch same-origin product HTML on verified Beyond Hello Jane Boost medical-menu paths (Wave 1: West Chester `/pennsylvania-dispensaries/west-chester/…` only).

### Host permission: Dutchie embedded menu

Inject UI into verified Dutchie `/embedded-menu/*` iframe documents (first tenant: Liberty Norristown) and allowlisted same-origin PDP HTML fetches when Cloudflare permits.

### Host permission: Liberty Cannabis

Inject on Liberty shop entry URLs that host the Dutchie embed script (`/shop/norristown/`). The live product grid runs inside the Dutchie iframe.

### Host permission: Trulieve (`trulieve.com`)

Inject UI on Trulieve shopd listings/PDPs under `/shopd/*` (Wave 1: Limerick PA, store_id 109) and the Limerick dispensary locator landing; allowlisted same-origin PDP HTML fetches for `/shopd/product/…`.

### Host permission: CannabisSage site (`https://cannabissage.app/*`, `https://cannabissage.vercel.app/*`)

Call entitlement activate/validate APIs and open Upgrade / Manage links on the production landing origin (`cannabissage.app`; `cannabissage.vercel.app` kept as Vercel fallback). Cards are never entered in the extension.

### Permission: `storage`

Persist compare tray, saved products and the on-device restock/deal digest, taste-map prefs, filters, TTL cache, denylist/partners caches, and Pro license entitlement on device.

## Single purpose statement

```
Enhance supported cannabis retailer listing and detail pages by displaying retailer-published cannabinoid and terpene information, enabling comparison of up to three products, and optionally unlocking local Pro tools after a website Stripe subscription. Not medical advice. Payments are not collected inside the extension.
```

## Remote code attestation notes

- All extension logic ships inside the package.
- No eval of remote scripts; adapters are in-repo only.
- Network: retailer HTML fetches + CannabisSage entitlement HTTPS API + remote denylist JSON (config only) + partner registry JSON (`/partners.json`, config only) + user-initiated navigation to Stripe Checkout on the website. The same partners file feeds the landing Supported list. Not remote extension code.

## Human steps remaining

1. Chrome Web Store developer account.
2. Deploy `web/` (Vercel), configure Stripe test→live, webhooks, Customer Portal.
3. Confirm `extension/data/config.json` + published manifest hosts for `https://cannabissage.app` and `https://cannabissage.vercel.app`. The store package has no localhost hosts. For local `web/` entitlement, run `scripts/prepare-unpacked-dev.sh` and load `dist/unpacked-dev`, then set `chrome.storage.local.csi_api_base` to `http://localhost:3000`.
4. Upload `dist/cannabis-sage-1.3.34.zip` (includes Curaleaf KOP Sweed + iHeartJane RISE + Beyond Hello West Chester + Dutchie Liberty + Trulieve shopd Limerick).
5. Paste copy + permission justifications; host `PRIVACY.md` on HTTPS.
6. Screenshots; privacy questionnaire; submit (age-restricted vertical; no medical claims).

See `docs/MONETIZATION.md`, `docs/ADAPTERS.md`, and `docs/DENYLIST.md`.
