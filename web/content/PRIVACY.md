# Privacy Policy — CannabisSage

**Last updated:** December 30, 2026  
**Extension version covered:** 1.3.x

CannabisSage is a Chrome extension that helps shoppers view cannabinoid and terpene information on supported retailer product listing and detail pages, compare a small number of products, filter/sort visible cards, and score products against a local taste preference map. Optional **Pro** is coming soon and is not available for purchase yet. Cards are never collected inside the extension. When purchase is offered, Pro will unlock after a subscription on the CannabisSage website, handled by a third-party payment provider (never inside the extension). We will update this policy to name that provider before purchase opens. If you already have a license key, you can activate it in the popup.

## Summary

CannabisSage does **not** sell personal data. The free extension does not require an account. **Pro** is coming soon and is not available for purchase yet. If you already have a license, after you activate it the extension stores the license key, your entitlement status, and the purchaser email returned by the license API on your device, and the popup shows that email next to your Pro status.

## Data the extension accesses

When you use CannabisSage on a supported store page:

1. **Page content (local):** Product card and detail-page information already present in the page. On one supported menu platform the extension also reads the page’s own `store_id` / `storeId` value from the page’s localStorage to confirm which verified store is open; that value stays on your device, is not sent to CannabisSage, and may appear as a `store_id` query parameter in the same-site product-page request to that store.
2. **Product detail pages (network):** Same-site HTTPS fetches to retailer hosts when chemistry details are missing.
3. **Local extension storage (`chrome.storage.local`):** Compare selections, products you choose to save, a local restock/deal digest for those saved products (listed price, sale, stock phrasing, and below-median state seen while you browse - not a background refresh), taste-map preferences, an optional **taste profile** (only after you turn it on: formats, package sizes, shopping goals and time-of-use prefs, cannabinoid ratio / THC preference, liked/avoid terpenes, minor cannabinoids, bought-before flags, optional trip budget range, watched stores, brand/strain/family keep/skip lists, deal-listing preference, local JSON export/import), filters, TTL product cache, remote denylist cache, remote partner-registry cache, and (if you activate Pro) your license key, entitlement status and expiry, and the purchaser email returned by the license API (`csi_entitlement`). Other keys include `csi_category_medians:<host>` (per-menu price medians computed from listing prices you browse), `csi_soft_unlock_dismissed` (a flag that you dismissed an on-page upgrade prompt), and `csi_api_base` (a developer override of the API base URL, present only if you or a developer set it). Saved products, the digest, and the taste profile stay in your browser unless you turn on optional sync. They are not included in entitlement or denylist/partners requests. If you turn on sync, the extension encrypts them on your device before sending them, as described under "Optional sync" below. CannabisSage does not poll menus in the background for alerts.
4. **Bundled JSON:** Default taste-map seeds, terpene glossary, and API base URL config.
5. **CannabisSage site (network):** Entitlement APIs, a small HTTPS **denylist JSON** (`/denylist.json`), and a public **partners JSON** (`/partners.json`) — configuration only, never executable code. See [`docs/DENYLIST.md`](https://github.com/shaiss/CannabisSage/blob/main/docs/DENYLIST.md) and [`docs/PARTNERS.md`](https://github.com/shaiss/CannabisSage/blob/main/docs/PARTNERS.md).

## Optional sync

Sync is off unless you turn it on. If you turn on optional sync, CannabisSage creates an encryption key on your device. Your taste profile (including bought-before flags), taste-map preferences, listing filters, compare selections, and saved products and digest are encrypted on your device before they are sent to the CannabisSage server. One sync runs when you enable sync or sign in; later changes upload when you choose Sync now. Sync is not continuous automatic backup. Those encrypted payloads can include product names and product page URLs from compare selections, saved products, and bought-before flags, plus observation times for saved products you browse. The server stores the encrypted data and encrypted copies of the keys. It does not receive your sync passphrase, your recovery key, or the unencrypted data, and CannabisSage cannot decrypt it.

The server does store limited information needed to run sync: a random account identifier that is not your email and is not linked to a license or checkout email; a sign-in identifier and a salted verifier derived from your recovery key; the account creation time (not rounded to the minute); sign-in session records (with creation times rounded to the minute); for encrypted key wraps, the wrap kind, KDF parameters, and key versions; and for each encrypted item an item identifier derived from the account identifier and item kind, a type slot that distinguishes item kinds (for example taste profile or compare), its encrypted size (padded to one of several fixed sizes), a version number, and the time it was stored, rounded to the minute. This information can show which kinds of items are stored and when they change, but not what they contain.

To use sync on another device, you sign in with your recovery key. Then you unlock the synced data on that device with your sync passphrase or your recovery key. Without your recovery key you cannot sign in to sync again, even if you still have your sync passphrase. If you lose every unlocked device, your passphrase, and your recovery key, the synced data cannot be recovered by anyone, including CannabisSage.

Sync sign-in is separate from Pro. Turning on sync does not link synced data to your license or the email used to buy Pro.

## Payments & Pro entitlement

- **Cards are never collected in the extension UI.** Upgrade does not open the website. Surfaces show **Pro is coming soon** inside the extension. There is no live checkout yet. When purchase is offered, it will be on the CannabisSage website through a hosted payment provider.
- If you already have a subscription or license key, Stripe may process your **email** and payment details under Stripe’s privacy policy. CannabisSage’s server may store license key, Stripe customer/subscription ids, subscription status, period end, and checkout email to fulfill entitlement.
- The extension calls the CannabisSage HTTPS API (`/api/license/activate`, `/api/license/validate`) to activate or refresh Pro status. The request body is the license key only, sent over HTTPS to `cannabissage.app`: once when you activate a license, and again each time you open the toolbar popup while a license key is stored (that is when Pro status is refreshed). Taste data, saved products and page content are not included. The server’s reply includes the purchaser email, which the extension stores locally (see above). **Manage** opens the CannabisSage account page; if a license key is stored, it is included in the URL fragment (`#key=…`), which browsers do not send to the server. No remote extension code is downloaded.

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
| `https://cannabissage.app/*` | Primary production origin: entitlement activate/validate against the CannabisSage API; Manage opens the account page (a stored license key is included in the URL fragment); remote denylist JSON; public partners JSON. If you turn on optional sync, encrypted sync API requests also go here. |
| `https://cannabissage.vercel.app/*` | Declared as an alternate address for the same entitlement APIs, denylist JSON, and partners JSON. The extension does not use it by default: its API base is `https://cannabissage.app`, and requests go to another base only if `csi_api_base` is set to it. |
| Optional `https://*.vercel.app/*` | Declared as an optional host permission for CannabisSage preview deployments. The extension never requests it at runtime (no code calls the permissions API), so it is not granted during normal use. |
| `storage` | Persist compare, saved products and the on-device restock/deal digest, prefs, optional local taste profile, filters, cache, denylist cache, partners cache, and license entitlement on device. If you turn on optional sync, the extension also stores sync status metadata on your device, such as a random sync account identifier, and encrypted key wraps. While sync is set up, the extension keeps a local copy of the last synced data to merge changes. That copy is encrypted with the unlocked sync key before it is written to extension storage. Sync versions, nonces, deletion markers, and sync status metadata stay unencrypted on the device. Delete synced data clears all of it; Delete profile clears only the taste profile part; other parts are replaced on the next successful sync. Unencrypted encryption keys are not stored in permanent extension storage. |

The Chrome Web Store package does not include localhost host permissions. Unpacked local development can add `http://localhost:3000/*` and `https://localhost:3000/*` via `scripts/prepare-unpacked-dev.sh` (dev overlay); that path is never used by the store pack step.

**Not declared:** `terravidahc.com` (not an ecommerce catalog).

## Third parties and service providers

- Retailer hosts you already browse (`sunnyside.shop`, `zenleafdispensaries.com`, `curaleaf.com` Sweed menus, `risecannabis.com`, `beyond-hello.com` Jane Boost menus, `dutchie.com` embedded menus, `libertycannabis.com`, `trulieve.com` shopd)
- **Stripe** (Checkout, Billing, Customer Portal) if you already have a Pro subscription or license key — see [Stripe Privacy Policy](https://stripe.com/privacy)
- **Vercel** hosts the CannabisSage website and API (`cannabissage.app`), so it handles those requests, including license activate/validate and the denylist and partners JSON. If you turn on optional sync, it also handles encrypted sync API requests.
- **Neon** (Postgres) hosts the license database that holds license records (license key, status, Stripe customer and subscription ids, period end, and checkout email). If you turn on optional sync, Neon also stores the encrypted sync ciphertext and wrapped keys described under Optional sync.

## Retention and deletion

- **On your device:** cached product data (`csi_pdp:`) expires after 6 hours. The extension deletes expired entries when it is installed or started, when a listing page loads, and when it looks up a specific cached product. Listing cached products skips expired entries but does not delete them; those entries stay on the device until one of those cleanup events, until that product is fetched again, or until you clear the extension's data. Price-median snapshots (`csi_category_medians:<host>`) are valid for 2 hours, and an expired per-host snapshot is removed the next time that host is looked up. Older snapshots stored under the shared `csi_category_medians` key are ignored once expired but are not removed; they stay on the device until you clear the extension's data. Everything else (preferences, your compare list, saved products and the digest, the taste profile, and license information) stays in `chrome.storage.local` until you remove it: uninstalling the extension or clearing its storage removes it, removing a saved product deletes that item from your active saved list, and the popup's **Delete profile** button wipes the taste profile. While sync is set up, the extension keeps a local copy of the last synced data to merge changes. Removed items stay in that copy and on the server until the next successful sync or until you delete synced data.
- **On our server:** CannabisSage keeps the license record (license key, status, Stripe customer and subscription ids, period end, and checkout email) for as long as the license exists. The website code does not delete it automatically. You can ask for your license record to be deleted by emailing [support@cannabissage.app](mailto:support@cannabissage.app). We do not state a deletion timeline here.
- **Synced data:** If you use "Delete synced data", CannabisSage deletes your sync account and its encrypted items and encrypted keys from the live database, and, once the server confirms, clears the whole local sync copy on your device. This asks for your recovery key as confirmation. After a successful delete, CannabisSage keeps a short confirmation marker in the live database: the random account identifier, the recovery-derived sign-in identifier, the salted verifier, and the deletion time (rounded to the minute). That marker is not encrypted ciphertext and cannot decrypt past sync data. It is used only so a lost delete response can be confirmed later. It is kept for delete confirmation for up to 90 days. Markers older than 90 days are ignored and removed when a delete is confirmed or retried, and you can ask for earlier removal by emailing [support@cannabissage.app](mailto:support@cannabissage.app). Data on your device is otherwise separate and stays until you remove it with the extension's own delete controls, or by uninstalling the extension or clearing its storage. Per-item controls on your device (for example removing a saved product) update your local data right away, but while sync is set up those items stay in the last synced copy and on the server until the next successful sync or until you delete synced data. Delete profile wipes the taste profile and clears only the taste profile part of the local sync copy.
- **Backups:** Deleting synced data removes the encrypted sync account contents from the live database. Copies can remain in the database provider's point-in-time recovery history for up to 6 hours after deletion, and are then removed automatically. Those copies of the synced contents stay encrypted and cannot be read without your sync passphrase or recovery key. The limited sync metadata listed under Optional sync is not encrypted. The delete-confirmation marker described under Synced data is separate from those backups and is kept in the live database under the retention described there.
- **Server logs:** Server request logs are kept for up to 30 days and never contain your synced data or request bodies. Request logs record routes, status, timing, and standard request metadata such as IP address and user agent; they do not record contents.
- **Stripe** keeps its own payment records under its privacy policy.

## Children

CannabisSage is not directed at children. Cannabis product browsing is subject to applicable age and jurisdiction restrictions on the retailer site.

## Changes

If this privacy policy changes in a material way, the “Last updated” date above will be revised and the store listing / repository copy will be updated.

## Contact

For privacy questions, email [support@cannabissage.app](mailto:support@cannabissage.app).
