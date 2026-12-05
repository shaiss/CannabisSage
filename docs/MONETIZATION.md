# CannabisSage monetization (P3)

Stripe Checkout (hosted) + license keys + extension entitlement. **No card collection inside the Chrome extension** (CWS policy).

**Status:** Pro is coming soon. The public site has no live checkout, and shoppers cannot purchase Pro yet. In the extension, coming-soon copy stays on those surfaces and does not open the website. The offer table and Checkout setup below are for local and test use, and for when purchase is offered.

## Offer (Shai pricing lock)

| Window | Annual | Monthly | Stripe env |
| --- | --- | --- | --- |
| **Launch promo** (first **30 days** after `LAUNCH_DATE`) | **$9 / year** | **$4 / month** | `STRIPE_PRICE_ID_PROMO`, `STRIPE_PRICE_ID_PROMO_MONTHLY` |
| **Regular** (after promo) | **$59 / year** | **$9 / month** | `STRIPE_PRICE_ID_REGULAR_ANNUAL` (alias: `STRIPE_PRICE_ID_AFTER_PROMO`), `STRIPE_PRICE_ID_REGULAR_MONTHLY` |

Display amounts live in `web/lib/pricing.ts` (`PRICE_*_CENTS`). Checkout always charges the configured Stripe Price IDs — not the cent constants alone.

Defaults:

- `LAUNCH_DATE=2026-09-20` (set to real CWS/public launch day)
- `PROMO_DAYS=30` → promo ends **2026-10-20** with the default launch date

### Marketplace sandbox (partial — Assay / Shai)

Test-mode Price IDs (Assay sets/updates on Vercel — **do not invent Price IDs in this repo**):

| Price | Amount | Price ID (test) |
| --- | --- | --- |
| Promo monthly | $4/mo | `price_1UHikzATpHsAXg8mLqGkTbdi` |
| Regular annual | **$59/yr** | Assay creates/updates `STRIPE_PRICE_ID_REGULAR_ANNUAL` on Vercel (was $99 sandbox id; replace when $59 Price is live) |

Set on Vercel when approved:

```bash
STRIPE_PRICE_ID_PROMO_MONTHLY=price_1UHikzATpHsAXg8mLqGkTbdi
# STRIPE_PRICE_ID_REGULAR_ANNUAL=price_...   # $59/yr — Assay sets on Vercel
# Pending Shai approval:
# STRIPE_PRICE_ID_PROMO=price_...
# STRIPE_PRICE_ID_REGULAR_MONTHLY=price_...
```

The public landing page has no purchase controls. Local or test Checkout is started with `POST /api/checkout` and JSON `{ "interval": "year" | "month" }` to pick the Price ID for the active window (see the testing checklist). That request is not used for a public purchase while Pro is coming soon.

## Feature gates

Defined in `extension/lib/csi-features.js` and mirrored for the landing page in `web/lib/feature-gates.ts` / `pricing-public.ts`.

| Free | Pro |
| --- | --- |
| Hover tooltips | Taste-map match on listings and the product page |
| Basic THC / terpene badges | $/mg and deal badges |
| Compare tray (≤3) | Filters & sort |
| PDP panel on every supported partner store | CSV / JSON export |
| Same-menu similar-by-chem (cached listed chem) | Cross-store soft match + store switcher (cached other-store chem) |
| All supported partner menus (same access as Pro) | Picks for you across nearby supported menus (cached) |
| Optional local taste profile (opt-in, device-only) | Restock and deal digest for saved items (one a day) |

Taste prefs can still be edited in the popup on Free; they apply on listings and the product page only when `tasteMap` is enabled for the current plan (Pro today). The product page does not add a separate upgrade control for a missing match. The Free **taste profile** (`tasteProfile`) is a separate opt-in local record; it does not unlock Map match.

**Picks for you** (`picksForYou`) is a separate Pro gate. It runs only in the extension popup: reads the local taste profile and already-cached listing/PDP rows for the profile's home and secondary stores, filters by form / size / ratio / THC band / skip brands / never-again, then ranks by listed chem match and net listed price (deal preference + trip budget). No new network calls. Free sees in-extension **Pro is coming soon** copy, not the ranked list.

**Restock and deal digest** (`savedItemDigest`) is a separate Pro gate, the same on every supported store. Saving a product is local and available on Free and Pro. The digest itself is Pro: at most one popup digest per 24 hours listing saved items that came back in stock, dropped in listed price, or picked up a sale or below-median deal since the last digest. It uses observations from menus the shopper already opened — no background refresh, no new host permission, no notification permission. Free sees in-extension **Pro is coming soon** copy, not the change list.

Same-menu similar-by-chem is Free. Neighbors use already-cached listed cannabinoids and terpenes on this host. Missing chem or too few neighbors is a quiet note — not an upgrade wall and not a guessed lab number.

Cross-store soft match sits on the existing `multiStore` Pro gate (cached other-store matches — not a per-store access wall). Free and Pro get the same listing badges, hover, compare, and PDP panel on every supported partner store. `multiStore` ranks already-cached products from other adapters — Sunnyside, Zen Leaf, TerraVida Malvern, and other partners — using name, category/form, size, brand when present, and listed-chem closeness. It does not fetch a new host. Missing other-store cache is a quiet note. Free sees in-extension **Pro is coming soon** copy, not a card form. v1.3.18 adds a Pro-only store switcher on that same panel: allowlisted **Open on {store}** links (and a compact chip strip when ≥2 other stores have cache) that open the store’s own product URL from cache — no new hosts, no cart/order actions.

On a Free listing, one dismissible note can appear after the shopper scrolls or hovers and at least three cards have chemistry. It shows in-extension **Pro is coming soon** copy and does not open the website. **Not now** stores `csi_soft_unlock_dismissed` locally. The note is omitted for Pro and before that browse signal. It does not hide hover, badges, compare, or the product panel.

## Architecture

```
Extension popup ── shows "Pro is coming soon" (does not open the website)
       │
       │ Activate CSG-… key
       │ Manage ──► account page (license key in the URL fragment when stored)
       ▼
  chrome.storage entitlement
       │
       ▼
  csi-features.can(...) gates listing UI
```

Local and test Checkout still run through hosted Checkout, then `webhook → license` metadata + Neon `licenses` (see Local development and the testing checklist). The public site does not offer purchase.

- **Source of truth:** Stripe Subscription status + `metadata.license_key`
- **Durable store:** Neon Postgres via `DATABASE_URL` (or `POSTGRES_URL`) — schema `web/db/migrations/001_licenses.sql`; CRUD only in `web/lib/licenses.ts`
- **Dev fallback:** `web/.data/licenses.json` only when `ALLOW_DEV_MOCK=1` **and** no `DATABASE_URL` (prod fails closed without DB)
- **Prod API:** `https://cannabissage.app` (Vercel fallback: `https://cannabissage.vercel.app`)
- **APIs:** `/api/checkout`, `/api/webhook`, `/api/license/activate`, `/api/license/validate`, `/api/portal`, `/api/checkout/session`

## Stripe Dashboard setup

1. Create Product **CannabisSage Pro** with four recurring Prices ($9/yr promo, $4/mo promo, $59/yr regular, $9/mo regular) → map to env vars above. Assay owns Stripe Price IDs on Vercel.
2. Add webhook endpoint `https://<your-domain>/api/webhook` for:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
3. Enable **Customer Portal** (cancel / update payment method).
4. Copy secrets into `web/.env.local` from `web/.env.example` (never commit secrets).

**Tax:** If you charge US/EU customers, review [Stripe Tax for subscriptions](https://docs.stripe.com/billing/taxes/collect-taxes) and register before enabling `automatic_tax` (not enabled by default here).

## Local development

```bash
cd web
cp .env.example .env.local   # fill Stripe test keys + price ids; set ALLOW_TEST_MODE_FULFILLMENT=1 (local/test only, never in production)
npm install
npm run dev                  # http://localhost:3000

# separate terminal — forward webhooks
stripe listen --forward-to localhost:3000/api/webhook
```

Extension `data/config.json` defaults `apiBaseUrl` / `upgradeUrl` / `accountUrl` to **`https://cannabissage.app`** (CWS production). The published manifest `host_permissions` includes that origin and **`https://cannabissage.vercel.app/*`** (fallback). It does not include localhost. For unpacked local/dev, run `scripts/prepare-unpacked-dev.sh` and load `dist/unpacked-dev`.

**Local/dev override (pick one):**

1. Run `scripts/prepare-unpacked-dev.sh`, load unpacked from `dist/unpacked-dev`, and set `chrome.storage.local.csi_api_base` to `http://localhost:3000` (popup/devtools), or temporarily edit that copy's `data/config.json` to localhost before load.
2. Keep `npm run dev` on port 3000; activate/validate then hit your local API.

Optional mock license without a billing provider (local/test only; never in production). Leave the database URL unset so this uses the file-store workflow:

```bash
# .env.local
ALLOW_DEV_MOCK=1
ALLOW_TEST_MODE_FULFILLMENT=1
curl -X POST http://localhost:3000/api/license/activate \
  -H 'content-type: application/json' \
  -d '{"mock":true}'
```

## Production / Vercel

1. Deploy `web/` to Vercel project **cannabissage** (custom domain `https://cannabissage.app`, alias `https://cannabissage.vercel.app`); Marketplace already attaches Neon (`cannabissage-db`) and a billing-provider integration (`cannabissage-stripe`).
2. Confirm env: `DATABASE_URL` / `POSTGRES_URL`, `STRIPE_SECRET_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID_PROMO`, `STRIPE_PRICE_ID_PROMO_MONTHLY`, `STRIPE_PRICE_ID_REGULAR_ANNUAL`, `STRIPE_PRICE_ID_REGULAR_MONTHLY`, `NEXT_PUBLIC_SITE_URL=https://cannabissage.app`, `LAUNCH_DATE`. Do **not** set `ALLOW_DEV_MOCK` in prod.
3. Production billing accepts live-mode credentials and live-mode webhook events only. Test-mode credentials are refused in production (the webhook answers 503 so the provider retries once configuration is corrected), and test-mode objects work only outside production with `ALLOW_TEST_MODE_FULFILLMENT=1`. Point the webhook to `https://cannabissage.app/api/webhook` (Vercel alias URL also works) only after the live-mode setup is signed off.
4. Extension defaults to `cannabissage.app` in `data/config.json` (v1.3.3+); the published manifest keeps the Vercel fallback in `host_permissions`. Localhost hosts live only in the dev overlay (`scripts/prepare-unpacked-dev.sh`).
5. Rebuild extension zip (`./scripts/pack-extension.sh`) → `dist/cannabis-sage-1.3.3.zip`.

License rows live in Neon (`licenses`); Stripe subscription metadata remains the entitlement source of truth (`web/lib/licenses.ts`, `web/lib/fulfillment.ts`).

## CWS payment policy notes

- Do **not** embed Stripe Elements or collect PANs in the extension.
- Do **not** deep-link **Upgrade** or coming-soon copy to the website. Manage may open the account page when a license key is stored.
- Entitlement HTTPS calls to your API are allowed; **no remote code** loading.
- Disclose Stripe + email (Checkout customer email / license association) in `PRIVACY.md` and `STORE_LISTING.md`.

## Testing checklist

- [ ] `npm run smoke` in `web/` (pricing window + license key format)
- [ ] The public landing page has no purchase controls. For local/test Checkout (annual **and** monthly), with `ALLOW_TEST_MODE_FULFILLMENT=1` set only outside production: `POST /api/checkout` with JSON `{ "interval": "year" }` and again with `"month"`, open each returned `url`, complete test Checkout, and confirm the success page shows a `CSG-…` key
- [ ] Webhook writes license; `/api/license/validate` returns `active: true`
- [ ] Extension popup Activate → status Pro; filters unlock on Sunnyside
- [ ] Free plan on Zen Leaf / other partners: listing badges + PDP panel (same as Sunnyside); no “Multi-store coverage requires Pro” banner
- [ ] Free listing: soft unlock note only after scroll or hover and three chem-ready cards; the note shows in-extension **Pro is coming soon** copy and does not open the website; Not now hides it; badges and compare stay
- [ ] Customer Portal opens from site `/account` or extension Manage
- [ ] Cancel subscription → validate becomes inactive after webhook
