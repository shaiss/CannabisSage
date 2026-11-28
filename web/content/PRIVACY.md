# Privacy Policy — CannabisSage

**Last updated:** November 28, 2026  
**Extension version covered:** 1.3.x

CannabisSage is a Chrome extension that helps shoppers view cannabinoid and terpene information on supported retailer product listing and detail pages, compare a small number of products, filter/sort visible cards, and score products against a local taste preference map. Optional **Pro** features unlock after a subscription purchased on the CannabisSage website via **Stripe Checkout** (not inside the extension).

## Summary

CannabisSage does **not** sell personal data. The free extension does not require an account. Paid Pro uses Stripe-hosted Checkout on the CannabisSage website; the extension only stores a license key and entitlement status you activate locally.

## Data the extension accesses

When you use CannabisSage on a supported store page:

1. **Page content (local):** Product card and detail-page information already present in the page.
2. **Product detail pages (network):** Same-site HTTPS fetches to retailer hosts when chemistry details are missing.
3. **Local extension storage (`chrome.storage.local`):** Compare selections, products you choose to save, a local restock/deal digest for those saved products (listed price, sale, stock phrasing, and below-median state seen while you browse — not a background refresh), taste-map preferences, an optional **taste profile** (only after you turn it on: formats, package sizes, shopping goals and time-of-use prefs, cannabinoid ratio / THC preference, liked/avoid terpenes, minor cannabinoids, bought-before flags, optional trip budget range, watched stores, brand/strain/family keep/skip lists, deal-listing preference, local JSON export/import), filters, TTL product cache, remote denylist cache, remote partner-registry cache, and (if you activate Pro) license key + entitlement expiry. Saved products, the digest, and the taste profile never leave the browser: they are not synced, not sent to CannabisSage servers, and not included in entitlement or denylist/partners requests. CannabisSage does not poll menus in the background for alerts.
4. **Bundled JSON:** Default taste-map seeds, terpene glossary, and API base URL config.
5. **CannabisSage site (network):** Entitlement APIs, a small HTTPS **denylist JSON** (`/denylist.json`), and a public **partners JSON** (`/partners.json`) — configuration only, never executable code. See [`docs/DENYLIST.md`](https://github.com/shaiss/CannabisSage/blob/main/docs/DENYLIST.md) and [`docs/PARTNERS.md`](https://github.com/shaiss/CannabisSage/blob/main/docs/PARTNERS.md).

## Payments & Pro entitlement

- **Cards are never collected in the extension UI.** Upgrade opens the CannabisSage website, which redirects to **Stripe Checkout** (hosted by Stripe).
- After payment, Stripe may process your **email** and payment details under Stripe’s privacy policy. CannabisSage’s server may store license key, Stripe customer/subscription ids, subscription status, period end, and checkout email to fulfill entitlement.
- The extension calls the CannabisSage HTTPS API (`/api/license/activate`, `/api/license/validate`) to activate or refresh Pro status. No remote extension code is downloaded.

## Data we do not collect

CannabisSage does **not**:

- Create retailer login credentials or scrape account passwords
- Embed analytics SDKs or advertising trackers in the extension
- Execute remote code or load store adapters from the network
- Collect payment card numbers inside the extension

## Permissions explained

| Permission / host | Why it is needed |
| --- | --- |
| `https://www.sunnyside.shop/*`, `https://sunnyside.shop/*` | Supported retailer listings/PDPs and same-site product HTML on this host. |
| `https://zenleafdispensaries.com/*`, `https://www.zenleafdispensaries.com/*` | Supported retailer menus/PDPs and same-site product HTML on this host (including location path aliases). |
| `https://curaleaf.com/*`, `https://www.curaleaf.com/*` | Supported Curaleaf Sweed menus/PDPs and same-site product HTML (Wave 1: King of Prussia `/shop/pennsylvania/curaleaf-pa-king-of-prussia/…` only; content scripts path-scoped). |
| `https://risecannabis.com/*`, `https://www.risecannabis.com/*` | Supported retailer menus/PDPs and same-site product HTML on this host (iHeartJane-powered RISE medical menus). |
| `https://beyond-hello.com/*`, `https://www.beyond-hello.com/*` | Supported Beyond Hello Jane Boost menus/PDPs and same-site product HTML (Wave 1: West Chester medical-menu only; content scripts path-scoped). |
| `https://dutchie.com/*`, `https://www.dutchie.com/*` | Dutchie embedded-menu iframe documents for verified tenants (content scripts path-scoped to `/embedded-menu/*`; PDP HTML fetch allowlisted per verified slug). |
| `https://libertycannabis.com/*`, `https://www.libertycannabis.com/*` | Liberty Cannabis shop entry pages that host the Dutchie embed for Norristown (thin parent shell). |
| `https://trulieve.com/*`, `https://www.trulieve.com/*` | Trulieve shopd menus/PDPs under `/shopd/*` (Wave 1: Limerick PA) and the Limerick dispensary locator landing; same-site product HTML fetch allowlisted for `/shopd/product/…`. |
| `https://cannabissage.app/*` | Primary production origin: entitlement activate/validate against the CannabisSage API; Upgrade/Manage deep links; remote denylist JSON; public partners JSON. |
| `https://cannabissage.vercel.app/*` | Vercel deployment fallback for the same APIs, deep links, denylist, and partners JSON. |
| Optional `https://*.vercel.app/*` | Optional preview deployments when you grant them. |
| `storage` | Persist compare, saved products and the on-device restock/deal digest, prefs, optional local taste profile, filters, cache, denylist cache, partners cache, and license entitlement on device. |

The Chrome Web Store package does not include localhost host permissions. Unpacked local development can add `http://localhost:3000/*` and `https://localhost:3000/*` via `scripts/prepare-unpacked-dev.sh` (dev overlay); that path is never used by the store pack step.

**Not declared:** `terravidahc.com` (not an ecommerce catalog).

## Third parties

- Retailer hosts you already browse (`sunnyside.shop`, `zenleafdispensaries.com`, `curaleaf.com` Sweed menus, `risecannabis.com`, `beyond-hello.com` Jane Boost menus, `dutchie.com` embedded menus, `libertycannabis.com`, `trulieve.com` shopd)
- **Stripe** (Checkout, Billing, Customer Portal) when you purchase or manage Pro — see [Stripe Privacy Policy](https://stripe.com/privacy)

## Children

CannabisSage is not directed at children. Cannabis product browsing is subject to applicable age and jurisdiction restrictions on the retailer site.

## Changes

If this privacy policy changes in a material way, the “Last updated” date above will be revised and the store listing / repository copy will be updated.

## Contact

For privacy questions, open an issue on the public repository: [https://github.com/shaiss/CannabisSage](https://github.com/shaiss/CannabisSage).
