# CannabisSage — Manual Test Matrix (v1.3)

Load unpacked from `extension/` after each change. Debug logs stay off unless `localStorage.cannabisSageDebug='1'`.

Automated checks:

```bash
node scripts/smoke-adapters.mjs
node scripts/smoke-profile.mjs
node scripts/smoke-picks.mjs
node scripts/smoke-digest.mjs
node web/scripts/smoke-monetization.mjs
```

## Setup

> After reloading the unpacked extension, hard-refresh (Ctrl+Shift+R) or open a new tab. Otherwise Chrome shows “Extension context invalidated” and UI may collapse.

1. `chrome://extensions` → Developer mode → **Load unpacked** → `extension/`
2. Open popup via toolbar icon; confirm taste-map editor loads with seeded defaults
3. Confirm service worker link has no errors
4. Filter bar title should show the active store (e.g. `CannabisSage · Sunnyside`)

## Sunnyside — category listings

For each URL, confirm badges, Compare Select, filter bar, and hover tooltip:

| Category | URL | Pass? | Notes |
| --- | --- | --- | --- |
| Flower | https://www.sunnyside.shop/products/flower | | |
| Vapes | https://www.sunnyside.shop/products/vapes | | |
| Concentrates | https://www.sunnyside.shop/products/concentrates | | |
| Edibles / caps | https://www.sunnyside.shop/products/edibles (or capsules / troches as redirected by state) | | |

Checks per listing:

- [ ] Filter bar visible; title includes **Sunnyside**
- [ ] **What CannabisSage adds** chip is present **once** in the filter bar (not repeated on each card). One line: chem badges, cannabinoids, primary terps, and compare. Expand is optional, does not name the retailer, and says retailer titles stay on the menu
- [ ] Free plan still shows the chip; chem badges and compare are not hidden behind Pro. No extra purchase control inside the chip (the filter bar shows in-extension **Pro is coming soon** copy and does not open the website)
- [ ] Cards show **top-terp badge** when we have terp data (Sunnyside already shows THC/CBD on-card — no duplicate cann badges)
- [ ] Hover shows loading → listed chemistry or clear empty/error message (never silent)
- [ ] “Map match” appears when score ≥ threshold
- [ ] Sale / `$/mg` badges only when DOM provides sale cues and weight+price+THC

## Sunnyside — product detail (PDP)

| Step | Pass? |
| --- | --- |
| Open any `/product/<id>` from a listing | |
| **No** CannabisSage chem block in the size/quantity / buy column — chem only in the **floating** right-side panel | |
| Floating panel **header** shows the same **what CannabisSage adds** chip (loading and loaded). Expand stays calm; no retailer name; no new Pro button | |
| PDP panel appears with chem readout or empty/error state | |
| Preference match, when taste-map is on and chem overlaps saved prefs (see v1.3.11). Otherwise the panel stays quiet | |
| Nearby chem on this menu: up to 3 same-host neighbors from cached listed chem, or a calm “not enough” note (see v1.3.15) | |
| At other stores: cached soft matches with price/$/mg and a short reason (Pro / v1.3.17+), Open-on links + compact store switcher when ≥2 stores have cache (v1.3.18), a quiet empty note if nothing is cached, or the soft Pro note on Free | |
| Tap a terpene → glossary note + disclaimer | |
| **Add to compare** updates persistent tray | |

## Dutchie / Liberty Norristown — smoke

| Step | URL / action | Pass? |
| --- | --- | --- |
| Liberty parent shop (thin WP shell; top-frame only) | https://libertycannabis.com/shop/norristown/ | |
| Flower listing inside embed (`all_frames` only on dutchie.com/embedded-menu) | https://dutchie.com/embedded-menu/liberty-norristown/products/flower | |
| Filter bar shows **Liberty Norristown** | | |
| Cards show on-card THC + TERPS (listing bar-ready); named terps optional | | |
| Open a PDP; panel shows named cannabinoids + named terpene % | e.g. `/product/swampwater-fumez-3-5g` | |
| Unverified Dutchie slug does not activate | | |
| `node scripts/smoke-adapters.mjs` covers dutchie parse + slug allowlist | | |

## Trulieve shopd / Limerick — smoke (v1.3.24+)

| Step | URL / action | Pass? |
| --- | --- | --- |
| Limerick dispensary landing (thin locator; top-frame) | https://www.trulieve.com/dispensaries/pennsylvania/limerick | |
| Flower listing on shopd (select Limerick / store_id 109) | https://www.trulieve.com/shopd/category/flower | |
| Filter bar shows **Trulieve Limerick** | | |
| Cards show on-card `XX% THC \| X.XX Terps.` (listing bar: totals only) | | |
| Open a PDP; panel shows named terpene % (Top Terpenes) | e.g. `/shopd/product/avenue-gsh-mnts-whole-flower-132538` | |
| Non-Limerick shopd store_id does not activate adapter | | |
| `all_frames` still Dutchie embedded-menu only (Trulieve top-frame) | | |
| **v1.3.29+:** No `web_accessible_resources`; listing/PDP load taste-map / glossary / config / listing CSS via service worker `CSI_FETCH_PACKAGED` (shared allowlist in `lib/csi-packaged-paths.js`; sender must be this extension) | | |
| `node scripts/smoke-adapters.mjs` covers shopd parse + store allowlist | | |

## Zen Leaf — smoke

| Step | URL / action | Pass? |
| --- | --- | --- |
| Malvern medical menu listing | https://zenleafdispensaries.com/locations/malvern/medical-menu/menu | |
| Filter bar shows **TerraVida (Zen Leaf Malvern)** (Malvern uses TerraVida alias) | | |
| Cards enhance with THC badge from on-card ranges | | |
| Compare Select + hover tooltip | | |
| **v1.3.28+ / #89:** badge row + Compare/Save stay compact, fully visible, and **inside** the card border box (mount in grow content column + `height:auto` on the `h-full` chain so the grid cell grows; 0px overlap with the next row; Compare/Save inline in the badge row — hosts use `h-full` + `overflow-hidden`, not fixed px height) | | |
| Open a product PDP from a card (`.../menu/<category>/<slug>`) | | |
| PDP panel loads chem / empty / error (never silent) | | |
| Non-Malvern Zen Leaf (e.g. Abington) shows **Zen Leaf** in filter title | https://zenleafdispensaries.com/locations/abington/medical-menu/menu | |

## TerraVida — findings check

| Step | Pass? |
| --- | --- |
| Extension does **not** inject on `terravidahc.com` (no host permission; not a catalog) | |
| Shopping Malvern on Zen Leaf host activates TerraVida alias adapter | |

## Curaleaf / Sweed — smoke (v1.3.26+)

| Step | URL / action | Pass? |
| --- | --- | --- |
| Curaleaf King of Prussia menu listing | https://curaleaf.com/shop/pennsylvania/curaleaf-pa-king-of-prussia/menu | |
| Filter bar shows **Curaleaf King of Prussia** | | |
| Cards enhance; on-card `THC: XX%` present (duplicate THC badge suppressed) | | |
| Open a product PDP (`.../menu/<category>/<slug>`) | | |
| PDP panel shows THC + total terpenes + named terp percents when listed | | |
| Unverified Curaleaf location fails closed | e.g. `/shop/pennsylvania/curaleaf-pa-philadelphia-city-ave/menu` | |
| `node scripts/smoke-adapters.mjs` includes Curaleaf host match + parse fixture | | |

## iHeartJane / RISE — smoke (v1.3.21+)

| Step | URL / action | Pass? |
| --- | --- | --- |
| RISE King of Prussia medical menu listing | https://risecannabis.com/dispensaries/pennsylvania/king-of-prussia/1552/medical-menu/ | |
| Filter bar shows **RISE** | | |
| Cards enhance; on-card `Total THC` present (duplicate THC badge suppressed) | | |
| Compare Select + hover tooltip | | |
| Open a product PDP (`.../medical-menu/product/<id>/<slug>/`) | | |
| PDP panel shows THC + named terp percents when `productDescription` lists them | | |
| Sibling PA RISE medical-menu path still activates iHeartJane adapter | e.g. `.../philadelphia/5383/medical-menu/` | |
| `node scripts/smoke-adapters.mjs` includes iHeartJane parse fixture | | |

## iHeartJane / Beyond Hello — smoke (v1.3.25+)

| Step | URL / action | Pass? |
| --- | --- | --- |
| Beyond Hello West Chester medical menu listing | https://beyond-hello.com/pennsylvania-dispensaries/west-chester/medical-menu/ | |
| Filter bar shows **Beyond Hello West Chester** | | |
| Cards enhance; on-card `THC XX%` present (duplicate THC badge suppressed) | | |
| **v1.3.28+:** listing cards inside open `#shadow-host` still get `.csi-badge-row` + Compare Select (styles injected into the shadow root) | | |
| Open a product PDP (`.../medical-menu/menu/products/<id>/<slug>`) | | |
| PDP panel shows named terp percents from description / og:description | | |
| Unverified BH location fails closed (no injection / unsupported) | e.g. `.../pennsylvania-dispensaries/pittsburgh/medical-menu/` | |
| `node scripts/smoke-adapters.mjs` includes Beyond Hello parse + fail-closed + shadow-card fixtures | | |

## Compare tray persistence

| Step | Pass? |
| --- | --- |
| Select 2 products → tray shows Compare (2) | |
| Hard refresh listing → selection still present; buttons show Selected | |
| SPA navigate within store → selection survives | |
| **Clear** empties tray and resets buttons | |
| Sidebar **JSON** / **CSV** copies to clipboard | |
| Sidebar shows **Terpene overlap** above the chem table (free; no Upgrade control) | |

## Terpene overlap (v1.3.8+)

Compare stays free. Overlap copy must not name a retailer or make medical/effects claims. Missing chemistry stays quiet — no red error banner, no page URLs.

| Step | Pass? |
| --- | --- |
| Two picks that share a named terpene list it under **Shared**; a terpene on only one pick is **Only on one** | |
| Three picks: a terpene on two of them shows under **On some** (not Shared) | |
| No named terpenes (or total-only) → calm note, no chip list | |
| One pick, or a failed load that leaves fewer than two → calm note, not an error banner | |
| A failed pick is left out of Shared; note says overlap uses the picks that loaded | |
| Terpene names in the overlap block still open the glossary note | |
| Free plan shows overlap. Export stays the existing Pro control; overlap adds none | |

## Filters & sort

| Step | Pass? |
| --- | --- |
| Min THC filters out lower cards | |
| Must-include terpene keeps only matching cards | |
| Exclude terpene hides matching cards | |
| Max $/mg filters when $/mg is known | |
| Sort by THCA / total terps / match score reorders visible cards | |
| Reset restores default order/visibility | |

## Taste map (popup)

| Step | Pass? |
| --- | --- |
| Defaults favor limonene / terpinolene / myrcene / linalool (shopping prefs seed) | |
| Change preferred weights → Save | |
| Reload listing → match badges update | |
| Reset defaults restores seeded JSON prefs | |

## Deals

| Step | Pass? |
| --- | --- |
| Product with strikethrough/sale UI shows **Sale** badge when detectable | |
| Zen Leaf “% Off” / Currently $ shows Sale | |
| `$/mg` appears only with scrapeable price + weight + THC | |
| **Below median** only when this card’s price and a category median from at least 3 listed prices are both real (see v1.3.9) | |

## Deal vs category median (v1.3.9+)

Deal flags stay Pro (`dealBadges`), same as Sale and `$/mg` on listings. Chemistry badges, hover, compare, and the PDP panel stay on Free — this does not add an upgrade wall when the median is missing.

The flag is **Below median**. It uses the listed price on the card and the median of listed prices in that category on this menu. A category page (for example `/products/flower`) is one category. A mixed menu only groups cards whose product URL names a category. Fewer than 3 scraped prices, a missing price, or a price that is not under the median: show nothing. No guessed price, no percent-off, no error banner.

The product page reuses a median saved from a listing on the same host within 2 hours, and only when this product’s category is known (from its URL, or because the listing saved that URL). Otherwise the PDP stays quiet.

Copy must not name a retailer or make medical or effects claims.

| Step | Pass? |
| --- | --- |
| Pro, category listing with 3+ scraped prices: a card under the median shows **Below median** | |
| Card with no price, or a category with fewer than 3 prices: no median badge and no error | |
| Price equal to or above the median: no median badge | |
| Free plan: no **Below median** badge. THC/terp badges and compare still show. No new Upgrade control for the missing flag | |
| Pro, open that product after the listing: deals row shows the same badge plus “Below the median listed price in this category.” | |
| PDP opened with no saved median for that category: no badge and no strip | |
| Badge and strip do not name a retailer or make medical/effects claims | |

## Provenance strip (v1.3.10+)

The floating product panel shows source, lab, and date only when the menu payload has them. A missing part is left out. If none of the three is present, the strip is not rendered — no placeholder, no guessed lab, no guessed date.

What the adapters actually expose:

- Sunnyside inventory can include a menu-source id (`source_sku`) and a packaged date (`mfg_date`). It does not include a lab name. Relative “ago” text and an expiration date are not shown.
- Zen Leaf `labTests` on the menu is potency only. A THC/THCA label is not a lab. An image URL is not a menu source. A promo start date is not a timestamp. A lab name or tested date appears only when that field is on the payload.

Listing cards add a quiet line under the chem badges only when a lab label or a date is present. A menu-source id by itself stays on the product panel so the grid does not grow a line on every card. This is free, same as the chem panel. Copy says “Menu source”, “Lab”, “Tested”, or “Packaged” — it does not name a retailer or make a medical or effects claim.

| Step | Pass? |
| --- | --- |
| PDP with a menu-source id: floating panel shows **Menu source** plus that id. No retailer name in the line | |
| PDP with a lab name on the payload: line includes **Lab** and that name | |
| PDP with a test date: line says **Tested** and the date. A packaged/mfg date says **Packaged**, not Tested | |
| PDP whose payload has none of those fields: no provenance strip and no empty “unknown lab” text | |
| THC/THCA potency label, image URL, promo dates, and “2 days ago” do not become provenance | |
| Listing with a lab or a date: one quiet line under the badges, not a new colored badge | |
| Listing with only a menu-source id: no extra line on the card. The id still shows on the product panel | |
| Strip and listing line do not name a retailer or make medical/effects claims | |

## Preference match on the product page (v1.3.11+)

The floating product panel shows a preference match when taste-map is already allowed for this plan and the saved prefs share a named terpene with the product. Prefs are the popup taste map. If nothing has been saved, the panel uses `extension/data/default-taste-map.json`. Clearing every preferred row and saving counts as no prefs.

Nothing is rendered when there are no preferred terpenes, when none of those names are listed on the product, or when the score is under the saved minimum. A total-terpene number by itself is not overlap. There is no “no match” line and no Upgrade button for the missing panel. Chemistry, compare, and the rest of the product panel stay as they are.

The gate is the existing `tasteMap` feature, the same one as “Map match” on listing cards. It is Pro today. This does not add a second lock. If taste-map is enabled for the plan, the match shows; if it is not, the panel is omitted.

Copy says “Preference match” and lists the preferred terpenes in this listed chem. It does not name a retailer or make a medical or effects claim. An avoid name appears only when that terpene is listed on the product.

| Step | Pass? |
| --- | --- |
| Taste-map allowed, product lists a preferred terpene at or above the saved minimum: chip plus those terpene names inside the floating panel | |
| Nothing saved yet: seeded default prefs are used (same names as the popup before the first Save) | |
| Preferred list saved empty, or no preferred name on the product: no chip, no empty note | |
| Score under the saved minimum: no chip | |
| Total terpenes only, no named overlap: no chip | |
| Taste-map not enabled (Free, while taste-map stays Pro): no chip and no new Upgrade control. Chem and compare still show | |
| Chip and terpene names do not name a retailer or make medical/effects claims | |
| Chem stays in the floating panel, not the buy column | |

## Soft Pro unlock mid-browse (v1.3.12+)

Free listings that already show chemistry can offer one quiet note. It is not a wall. Badges, hover, Compare Select, and the product panel stay usable while it is on screen. It does not appear on the product page.

The note waits until you have scrolled the menu (or hovered a card) and at least three cards have finished chemistry badges — not a lone “Loading…” chip. Fewer than three ready cards stays quiet. Pro never sees it.

The note and the filter bar show in-extension **Pro is coming soon** copy; they do not open the website or a pricing page. The extension does not collect a card. **Not now** removes the note and stores `csi_soft_unlock_dismissed` in extension storage so it stays hidden after reload. Clear that key to see the note again.

Copy says taste-map match and $/mg stay optional, and that chemistry and compare stay on the page. It does not name a retailer or make a medical or effects claim.

| Step | Pass? |
| --- | --- |
| Free listing, no scroll or hover yet: no note, chem badges and Compare Select still appear | |
| After scroll or hover, once three cards have chemistry (not only Loading): one note, bottom-left, not covering the compare tray | |
| Note visible: hover still opens the chem tooltip; Compare Select still works; product page chem panel still opens | |
| Coming-soon copy stays in the extension and does not open the website; not a card form in the extension | |
| Not now hides the note; reload the listing and it stays hidden | |
| Pro: no note | |
| Menu with fewer than three chem-ready cards: no note | |
| Partner store (non-Sunnyside) Free listing: badges/compare work; soft unlock may appear; no “Multi-store coverage requires Pro” banner | |
| Note copy does not name a retailer or make medical/effects claims | |

## SPA / scroll

| Step | Pass? |
| --- | --- |
| Infinite scroll / “load more” / pagination enhances new cards | |
| Client-side category change re-enhances without clearing compare | |

## Permissions / hygiene

| Step | Pass? |
| --- | --- |
| No console spam without debug flag | |
| `./scripts/pack-extension.sh` builds `dist/cannabis-sage-1.3.34.zip` | |
| Zip contains `adapters/*`, `lib/csi-entitlement.js`, manifest, popup/*, data/*, icons | |
| No secrets in package | |
| `node scripts/smoke-adapters.mjs` exits 0 | |
| `node scripts/smoke-profile.mjs` exits 0 | |
| `node scripts/smoke-partners.mjs` exits 0 | |
| `node web/scripts/smoke-monetization.mjs` exits 0 | |

## Similar-by-chem (v1.3.15+)

Same-menu neighbors on the **floating PDP** only. Ranked from retailer-published cannabinoids and terpenes already in the 6-hour product cache (typically after browsing a listing). No extra catalog scrape, no invented lab numbers, no strain-name medical framing. Chem labels are primary; product name is secondary.

Free, like compare overlap. Missing cache or too few neighbors: one calm note — not an error banner and not an Upgrade wall. Core PDP chem stays visible.

| Step | Pass? |
| --- | --- |
| Browse a category listing until several cards have chem, then open a PDP | |
| Panel shows **Nearby chem on this menu** with at most 3 rows | |
| Each row leads with listed terp/THC, not the strain name; name if shown is quieter | |
| Shared named terpenes are listed when they overlap | |
| Neighbor links stay on this store host | |
| Open a PDP with no prior listing cache: calm “not enough listed chemistry” note, no red error | |
| Product with no published chem: existing empty state only — no neighbor list | |
| Free plan shows neighbors. No new Upgrade control on the similar block | |
| Copy does not name a retailer or make medical/effects claims | |
| `node scripts/smoke-adapters.mjs` exits 0 | |

## Chem-over-strain (v1.3.16+)

Sage-added copy and labels lead with listed chemistry (cannabinoids, primary terps, chem similarity). Retailer product titles stay on the store page; when Sage repeats a name (compare columns, similar-by-chem rows) it is quieter than the chem lead. No invented lab numbers. No medical / effects claims. Free chem view is unchanged.

| Step | Pass? |
| --- | --- |
| Listing chip summary names cannabinoids / primary terps / compare, not “strain” | |
| Hover loading says **Loading listed chemistry…** (not “profile”) | |
| Listing badges still lead with THC / top terp; retailer card title is untouched | |
| PDP loading / empty / error use listed-chemistry wording; panel body is chem readout | |
| Similar-by-chem rows still lead with terp/THC; name stays secondary | |
| Compare sidebar title is **Chem comparison**; column headers lead with chem, name quieter | |
| Compare overlap “only on one” labels use chem lead, not the strain name | |
| Copy does not name a retailer or make medical/effects claims | |
| `node scripts/smoke-adapters.mjs` exits 0 | |

## Cross-store soft match (v1.3.17+)

On the **floating PDP** only. Closest listed items at **other** built-in stores (Sunnyside, Zen Leaf, TerraVida Malvern) from the existing 6-hour product cache. Score combines normalized product name, category/form, package size, brand when both rows have one, and listed-chem cosine (same vector as similar-by-chem). Each row has a short reason. **Same listed item** only when name, size, and chemistry actually line up — never as a default.

No new host permissions and no extra catalog fetch. Empty other-store cache: one calm note. Chem labels stay primary (v1.3.16); THCA stays labeled THCA.

The gate is existing `multiStore` (Pro). Free sees in-extension **Pro is coming soon** copy (same as the listing soft unlock; it does not open the website). Chemistry, same-menu neighbors, and compare stay visible.

### Store switcher (v1.3.18+)

Pro only, same `multiStore` gate. From the cross-store section: each allowlisted match gets an **Open on {store}** link (new tab) to that store’s own product URL from cache. When **two or more** other stores have allowlisted cached destinations, a compact **Cached stores for this item** chip strip appears so the shopper can jump between them. One other-store destination → Open link on the row only (no chip strip). Free keeps the in-extension coming-soon copy — no switcher, no new paywall. Links are http(s) only and must resolve to a built-in adapter host; anything else is dropped (chem stays visible, not a link).

| Step | Pass? |
| --- | --- |
| Pro, browse a listing on store A until chem is cached, then open a PDP on store B | |
| Panel shows **At other stores you shop** with at most 3 rows | |
| Each row leads with listed terp/THC (or THCA when that is what was published); name and store are quieter | |
| Pro, each allowlisted row shows **Open on {store}** (new tab); chem lead is not the only jump affordance | |
| Pro, ≥2 other stores with allowlisted cache: compact **Cached stores for this item** chip strip | |
| Pro, only one other store with cache: Open link on the row, no chip strip | |
| Price and $/mg show when those numbers were already cached; omit them when missing | |
| Reason is plain (close listed chem, similar name, same category) — not “identical” unless it truly is | |
| Links stay on already-supported adapter hosts (http/https only) | |
| Pro, PDP with no other-store cache: calm “No cached matches…” note, no red error, no extra fetch | |
| Free: in-extension **Pro is coming soon** copy (does not open the website); no store switcher / Open chips; chem panel and same-menu neighbors still show; no card form | |
| Copy does not make medical/effects claims | |
| `node scripts/smoke-adapters.mjs` exits 0 | |

## Local taste profile (v1.3.19+)

Opt-in, Free, `chrome.storage.local` only (`csi_taste_profile`). Nothing is written until **Save a local taste profile** is on and the shopper saves. Structured chem fields only (enums, known terpene ids, adapter store ids, brands from listed products). No notes field. Turning the opt-in off and saving keeps the key with `enabled: false` (all fields including bought-before retained); the popup reloads those fields so re-enable is not a blank rewrite. **Delete** removes the whole key. Export stays available while data exists. Deal-listing preference and per-trip budget are stored only — they do not influence Free similar-by-chem or ranking. Bought-before flags (re-buy / fine / never again) sit on listing cards and the product panel when the profile is on. Pro taste-map match stays Pro; an enabled profile can add liked/avoid terpenes into that map for scoring without unlocking Map match on Free.

**v1.3.23:** Dutchie taste-profile product keys accept only `dutchie.com` / `www.dutchie.com` (apex after one `www.` strip). `evil.dutchie.com`, `shop.dutchie.com`, and `www.www.dutchie.com` must not yield a product key (`smoke-profile.mjs`).

**v1.3.26:** Curaleaf King of Prussia on dedicated Sweed-backed adapter (shared `_sweedShared` parsers with Zen Leaf). Verified slug `curaleaf-pa-king-of-prussia` only; other Curaleaf locations fail closed. Content scripts path-scoped; SW fetch allowlists KOP PDPs.

**v1.3.25:** Beyond Hello West Chester on multi-tenant iHeartJane adapter (partner-hosted Jane Boost). Verified slug `west-chester` only; other BH locations fail closed. Content scripts path-scoped; SW fetch allowlists West Chester PDPs.

**v1.3.24:** Trulieve shopd adapter (Limerick PA, store_id 109). Taste-profile `HOST_OK` accepts `trulieve.com` / `www.trulieve.com` apex only; `/shopd/product/…` PDP paths only. Listing chem = THC + total terps; named terps on PDP.

| Step | Pass? |
| --- | --- |
| Fresh install: popup profile is off; `chrome.storage.local` has no `csi_taste_profile` | |
| Turn on, pick forms / terpenes / THC band / budget, Save: key appears locally | |
| Reload popup: fields round-trip; Export JSON shows the same structured object | |
| Uncheck opt-in + Save: key remains with `enabled: false`; fields (incl. bought-before) retained; Export still works | |
| Reload popup while off: fields still populated; re-enable + Save restores use without blank rewrite | |
| Delete profile: key gone; listing/PDP bought-before controls disappear | |
| With profile on, listing + PDP show Re-buy / Fine / Never again; tap sets, tap again clears | |
| Free: Map match still hidden; chem, compare, similar-by-chem unchanged (deal-tier / trip budget inert) | |
| Pro: Map match still uses taste-map weights; liked/avoid from the profile also apply | |
| Copy has no medical / effects / dosing language | |
| `node scripts/smoke-profile.mjs` exits 0 | |
| `./scripts/pack-extension.sh` builds `dist/cannabis-sage-1.3.34.zip` | |


## Picks for you (v1.3.20+)

Pro-gated popup view. Reads the local taste profile (`csi_taste_profile`) and already-cached listing/PDP rows for the profile’s home and secondary stores. Filter by form, size, ratio, THC band, skip brands, and never-again; then rank by listed chem match and net listed price (deal preference + trip budget). Cached data only — no new fetches, no `chrome.storage.sync`, no profile data on the host page. Free sees in-extension **Pro is coming soon** copy, not the list. The copy does not open the website. Alerts and account sync stay deferred.

| Step | Pass? |
| --- | --- |
| Free: picks section shows in-extension **Pro is coming soon** copy and does not open the website; no ranked list | |
| Pro, profile off / missing: calm empty state (turn on profile), not an error | |
| Pro, profile on, no home/secondary stores: empty state asks to set stores | |
| Pro, stores set, no cache for those stores: empty state asks to visit a supported menu | |
| Pro with cache: picks filtered then ranked; skip brands and never-again excluded; budget + deal preference applied | |
| Each pick shows store label, cache age, chem/price reasons, and “Listed, not guaranteed.” | |
| Links only open adapter-supported hosts | |
| Host-page product data attributes never include the taste profile | |
| `node scripts/smoke-picks.mjs` exits 0 | |
| `./scripts/pack-extension.sh` builds `dist/cannabis-sage-1.3.34.zip` | |

## Restock and deal digest (v1.3.31+)

Pro, popup only. Save is on every supported listing and product page (same control, no per-store gate). The digest lists saved products that came back in stock, dropped in listed price, or picked up a sale or a below-median deal since the last digest. At most one new digest every 24 hours. Built from pages you open — no background refresh. Free sees in-extension **Pro is coming soon** copy (it does not open the website). No card form. Copy does not name a retailer or make medical or effects claims.

| Step | Pass? |
| --- | --- |
| Listing and product page show **Save** on Free and Pro, on more than one supported store | |
| Save, reload: button reads **Saved**. Popup lists the product with **Open product** | |
| Remove in the popup clears it on the menu after reload | |
| Free: digest section shows in-extension **Pro is coming soon** copy and does not open the website; no restock, price, or deal lines | |
| Pro, save a product, no later change: quiet note, no invented price | |
| Pro, see the product out of stock, then listed again: digest includes **Back in stock** and **Open product** | |
| Pro, listed price lower than the last digest: **Listed price dropped** with the two listed prices | |
| Pro, sale or below-median appears after the last digest: one deal line, no guessed percent | |
| Open the popup again the same day after another change: the same digest, not a second one | |
| The next day (24 hours): a new digest can include changes since the previous one | |
| Toolbar badge is a count, not a notification. No new permission prompt | |
| `node scripts/smoke-digest.mjs` exits 0 | |
| `./scripts/pack-extension.sh` builds `dist/cannabis-sage-1.3.34.zip` | |

## What CannabisSage adds (v1.3.7+)

One calm chip, free and Pro. Copy must not name a retailer or make medical/effects claims.

| Step | Pass? |
| --- | --- |
| Listing: chip once in the filter bar, next to the title — not on every badge row | |
| PDP: chip inside the floating panel header (not the buy column) | |
| Expand mentions listed cannabinoids, primary terps, compare, and optional Pro tools; chemistry still visible on Free | |
| Chip has no purchase control (soft Pro line only). The Free filter bar shows in-extension **Pro is coming soon** copy and does not open the website | |

## Remote denylist (v1.3.6+)

| Step | Pass? |
| --- | --- |
| `https://cannabissage.app/denylist.json` (or local `web/public/denylist.json`) is `{ version, hosts: [] }` by default | |
| Adding a host → calm notice “Support for this store is paused.”; no badges/compare inject | |
| Manifest `host_permissions` for retailer hosts unchanged | |
| Ops notes in `docs/DENYLIST.md` | |

## Partner registry / Supported landing (v1.3.13+)

Public list of supported hosts. Not adapter display names. Denylist wins.

| Step | Pass? |
| --- | --- |
| `https://cannabissage.app/partners.json` (or local `web/public/partners.json`) is `{ version, partners: [...] }` | |
| Seeds are `community` (Sunnyside + Zen Leaf hosts); no verified badge on landing | |
| Host on `denylist.json` does not appear under Supported even if registry says community/verified | |
| Registry `denied` rows omitted | |
| TerraVida/Malvern is not a separate invented hostname | |
| Ops notes in `docs/PARTNERS.md` | |
| `node scripts/smoke-partners.mjs` exits 0 | |

## In-page partner chrome (v1.3.14)

Extension fetches `/partners.json` (same origin/TTL as denylist). Calm chip on listing + PDP only.

| Step | Pass? |
| --- | --- |
| Seed hosts show **Community adapter** + registry `displayName` (Sunnyside / Zen Leaf), not Verified | |
| Chip sits in the listing filter bar and PDP header — not on every product card | |
| Chip uses registry `displayName`, not adapter `displayName` (Malvern still labeled Zen Leaf) | |
| Host on denylist: pause notice only; no partner/Supported/verified/community chip | |
| Missing or invalid `partners.json`: no chip; listing/PDP otherwise continue | |
| No DNS TXT or `/.well-known` fetch | |
| `node scripts/smoke-partners.mjs` exits 0 | |

## P3 — Monetization

Pro is coming soon. The public landing has no checkout button and no price. Checkout steps below are not applicable while Pro is coming soon.

Prereq for existing-license and local entitlement checks: `cd web && npm i && npm run dev` with `.env.local` test keys; `stripe listen --forward-to localhost:3000/api/webhook`. For entitlement against that local server, run `scripts/prepare-unpacked-dev.sh` and load unpacked from `dist/unpacked-dev` (the published `extension/` manifest has no localhost hosts), then set `chrome.storage.local.csi_api_base` to `http://localhost:3000`.

| Step | Pass? |
| --- | --- |
| Landing `/` has no checkout button and no price (coming-soon section) | |
| Public checkout is not applicable while Pro is coming soon | |
| Issuing a license from a public checkout success page is not applicable while Pro is coming soon | |
| Popup → Activate license → status Pro, using a local test license from the local/test Checkout steps in `docs/MONETIZATION.md` (with `ALLOW_TEST_MODE_FULFILLMENT=1` set only outside production). Live licenses activate only against production, so check an existing live key there, not against the local server | |
| Sunnyside: filters unlock with an active license; Free shows in-extension **Pro is coming soon** copy on the filter bar and does not open the website | |
| Zen Leaf (and other partners) without Pro: listing badges + PDP panel same as Sunnyside; no multi-store coverage gate banner | |
| Zen Leaf with Pro: taste-map / filters / cross-store soft match unlock | |
| Manage → account page (existing license) | |
| Cancel sub → webhook → validate inactive → Pro features lock | |

## Explicitly out of scope (do not fail v1.3)

- Wishlist / tried tags beyond bought-before flags
- Strain lineage deep features
- Remote / sideloaded community adapters (in-repo PRs only)
- Live-mode Stripe until human goes live
- $/mg multi-store compare (later product-pages polish)
