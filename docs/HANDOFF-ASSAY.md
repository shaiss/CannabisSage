# Assay handoff — CannabisSage → CWS 2026-09-20

**Eng delivery (Portfolio SA):** Assay  
**Product:** Sage (PM)  
**Security before merge / first public ship:** Cipher CLEAR required — do not merge without it  
**PR:** https://github.com/shaiss/CannabisSage/pull/1 · branch `cursor/chrome-extension-mv3-4eb2`  
**Target:** Chrome Web Store readiness **2026-09-20**

**Admiral upload checklist:** [`CWS-UPLOAD-CHECKLIST.md`](CWS-UPLOAD-CHECKLIST.md)

## Status (shipped on PR #1)

| Phase | Status | Where |
| --- | --- | --- |
| P0 | Done | Persist compare, PDP, badges, 6h TTL cache, `/products/*`, empty/error UX, `TESTING.md` |
| P1 | Done | Taste-map + popup, filters/sort, glossary, CSV/JSON export, deal/$/mg |
| P2 | Done | `extension/adapters/*`, Sunnyside / Zen Leaf / TerraVida(Malvern), `docs/ADAPTERS.md` |
| P3 | Done (code + stubs) | `web/` Next.js landing (no live checkout; Pro coming soon) + license APIs, extension entitlement, `docs/MONETIZATION.md` |

Version: **extension 1.3.3** · Pack: `./scripts/pack-extension.sh` → `dist/cannabis-sage-1.3.3.zip`

## Feature gates (Pro)

Free: hover, basic badges, compare, PDP on every supported partner menu (same store access as Pro).  
Pro: taste-map on listings, filters/sort, export, deal badges, cached cross-store soft match + store switcher.  
Tweak: `extension/lib/csi-features.js` (+ landing copy in `web/lib/pricing-public.ts`).

## Assay take-over checklist (human / SA)

1. **Cipher CLEAR** — security review before merge or first public deploy (test-mode Stripe only until CLEAR).
2. **Stack flip-in (Neon + Checkout)** — durable licenses on Neon via `DATABASE_URL`; promo **$9/yr or $4/mo** via `STRIPE_PRICE_ID_PROMO` + `STRIPE_PRICE_ID_PROMO_MONTHLY` + `LAUNCH_DATE`; regular **$59/yr or $9/mo** via `STRIPE_PRICE_ID_REGULAR_ANNUAL` + `STRIPE_PRICE_ID_REGULAR_MONTHLY`. Schema: `web/db/migrations/001_licenses.sql`. CRUD stays in `web/lib/licenses.ts`.
3. **Stripe (test → live after Cipher)** — Product “CannabisSage Pro”, four Prices (promo + regular, annual + monthly) → env vars in `docs/MONETIZATION.md`; webhook → `/api/webhook`; Customer Portal on.
4. **Deploy `web/`** to Vercel project `cannabissage` (`https://cannabissage.app`, alias `https://cannabissage.vercel.app`); set env from `web/.env.example` (never commit secrets; no `ALLOW_DEV_MOCK` in prod).
5. **Set `LAUNCH_DATE`** to real public/CWS day (promo = +30 days). Regular tier **$59/yr or $9/mo** (`STRIPE_PRICE_ID_REGULAR_ANNUAL`, `STRIPE_PRICE_ID_REGULAR_MONTHLY`).
6. **Point extension at prod API** — ✅ **1.3.3**: `extension/data/config.json` → `https://cannabissage.app`; published manifest includes `cannabissage.app` + `cannabissage.vercel.app` and no localhost hosts. CWS **1.3.2** pending with vercel-only hosts. For local `web/`, run `scripts/prepare-unpacked-dev.sh` and set `csi_api_base` (or temporarily edit that unpacked copy's `data/config.json`).
7. **CWS upload** — zip from pack script; copy from `STORE_LISTING.md`; host `PRIVACY.md` on HTTPS; screenshots; age-restricted vertical; no medical claims.
8. **Sage product sign-off** — Free/Pro split, promo copy, store listing tone.

### SA-CLEAR path (this flip-in)

1. `cd web && npm ci && npm run smoke && npm run typecheck && npm run build`
2. Confirm Vercel env has Neon `DATABASE_URL` + Stripe **test** keys + `STRIPE_PRICE_ID_PROMO`, `STRIPE_PRICE_ID_PROMO_MONTHLY`, `STRIPE_PRICE_ID_REGULAR_ANNUAL`, `STRIPE_PRICE_ID_REGULAR_MONTHLY` (no live keys until Cipher).
3. Optional: `SMOKE_LIVE=1` only with `sk_test_` + `DATABASE_URL`.
4. Cipher reviews webhook signature verify, no secrets in repo, fail-closed without DB, no extension card collection.

## Verify quickly

```bash
node scripts/smoke-adapters.mjs
node web/scripts/smoke-monetization.mjs
cd web && npm ci && npm run build
./scripts/pack-extension.sh
```

Manual matrix: `TESTING.md` (P3 checkout steps are not applicable while Pro is coming soon).

## Constraints (do not regress)

- No medical / effects claims in UI or store copy  
- No remote code loaders / eval of network JS  
- No card collection inside the extension. There is no live checkout; Pro is coming soon.  
- Host permissions only for verified ecommerce + entitlement API origins  

## Out of scope for this PR

Live Stripe keys, production Vercel project ownership, CWS developer account payment, Cipher merge approval.
