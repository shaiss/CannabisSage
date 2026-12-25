# Sunnyside HTML fixtures

Trimmed **real** markup captured from live Sunnyside (https://www.sunnyside.shop) pages with headless
Chrome (the site is a React SPA; `curl` only returns an empty shell). Capture date: **2026-12-05**
(ISO timestamps are in each `*.meta.json`). Store context shown by the site: **Gettysburg, PA (Medical)** —
the default; the age gate (checkbox + "Enter Site") was passed, no store/location picker appeared.

Sanitization: `script`, `style`, `noscript`, `link`, `iframe` removed; inline `on*` handlers, `style`,
`srcset` attributes removed; SVG contents emptied; nav/header/footer/cookie banner/age gate dropped; no
cookies, account info, emails, phone numbers or analytics. `data-cy` attributes and class names are kept.
Lazy-loaded listing images were not yet loaded at capture time, so listing cards have no `<img>`.

Each fixture has a sidecar `<name>.meta.json`: `{ url, expectedThc, category, capturedAt }`.
`expectedThc` is the value+unit exactly as the store labeled it (without the `THC:` / `Total THC:` prefix).

| File | Live URL captured | Host label for primary product | expectedThc | Category |
|---|---|---|---|---|
| `listing-troche.html` | https://www.sunnyside.shop/products/troches | `THC: 100mg` (Bits Acai Embrace Soft Troches, first card; also Good News Peach 1:1 `THC: 100mg` + `CBD: 100mg`, Extra Strength Orange `THC: 1000mg`) | `100mg` | troche |
| `listing-flower.html` | https://www.sunnyside.shop/products/flower | `Total THC: 30.03%` (Cresco 8” Bagel Premium Small Flower, 7g; also `29.35%`, `30.83%`) | `30.03%` | flower |
| `listing-vape.html` | https://www.sunnyside.shop/products/vapes | `Total THC: 74.64%` (Cresco Billy Ocean Liquid Live Resin Cartridge, 1g; also `78.96%` w/ CBD, `73.68%`) | `74.64%` | vape |
| `listing-edible.html` | https://www.sunnyside.shop/products/capsules (`/products/edibles` redirects to troches) | `THC: 100mg` (Remedi Relax Capsules 100mg (10ct); also 1:1 Capsules `THC: 100mg`+`CBD: 100mg`, Renew `THC: 50mg`) | `100mg` | edible |
| `listing-total-vs-thc.html` | synthetic (meta `provenance: synthetic`; not a live capture) | `Total THC: 30.03%` plus `THC: 0.58%` / `THCA: 29.45%` on the same card | `30.03%` | flower-total-vs-thc |
| `pdp-troche.html` | https://www.sunnyside.shop/product/7785851 | Label `THC` / value `100mg (5mg each)` (Bits Acai Embrace Soft Troches, $25.00, 20ct). Related Products section removed. | `100mg` | troche |
| `pdp-flower.html` | https://www.sunnyside.shop/product/7864477 | Label `Total THC` / value `30.03%` (Cresco 8” Bagel Premium Small Flower, 7g); chips `THC: 0.58%`, `THCA: 29.45%`. Related Products section removed. | `30.03%` | flower |
| `pdp-vape.html` | structure from live PotencyDetailsCard + listing-vape first card | Label `Total THC` / value `74.64%` (Billy Ocean LLR Cartridge, 1g) | `74.64%` | vape |
| `pdp-edible.html` | structure from live PotencyDetailsCard + listing-edible first card | Label `THC` / value `100mg` (Remedi Relax Capsules) | `100mg` | edible |
| `pdp-related.html` | https://www.sunnyside.shop/product/7785851 | Primary `THC` / `100mg (5mg each)`; **Related Products** cards carry different potency: `THC: 1000mg`/`CBD: 1000mg`, `THC: 1000mg`/`CBN: 500mg`, `THC: 500mg`/`CBN: 250mg`, `THC: 500mg`/`CBD: 500mg`, `THC: 1000mg` | `100mg` | related |
| `pdp-empty-h1.html` | https://www.sunnyside.shop/product/7785851 (same real PDP markup as `pdp-troche`) | `THC` / `100mg (5mg each)`; empty `<h1></h1>`; HTML comment documents it | `100mg` | empty-h1 |

## Notes / deviations from the brief

- **Product 7744403 is no longer listed**: `/product/7744403` renders "Looks like we're fresh out" with only related products.
  The same product (Bits Acai Embrace Soft Troches, 100mg, 20ct) is currently **7785851**, which is what the troche PDP fixtures use.
- **Live Sunnyside PDPs have no `<h1>`.** The product name is `h2.product-name` inside `[data-cy="ProductSingle"]`,
  and `document.title` is the generic `Sunnyside | Medical & Recreational Cannabis Dispensaries` (no product name).
  `pdp-troche`/`pdp-flower`/`pdp-related` keep this real structure (no h1). `pdp-empty-h1.html` adds an empty
  `<h1></h1>` before the real markup (see the HTML comment inside) — this is the only invented element.
- **Host labels:** troche/capsule cards use `THC: <n>mg`; flower and vape cards use **`Total THC: <n>%`** (not `THC:`).
  Flower/vape PDPs show label `Total THC` + value `<n>%` in `[data-cy="PotencyDetailsCard"]`, plus chips like `THC: 0.58%` / `THCA: 29.45%`
  (note the chip `THC: 0.58%` differs from the Total THC `30.03%`).
- **Host unit wins:** a host-printed `THC: <n>%` is kept even when the package size is mg (e.g. `100mg (10ct)`). The gram/oz guard only drops package-mg totals on gram/ounce products — it does not strip host-labeled percents from mg-sized packs.
- **PDP potency layout** (`[data-cy="PotencyDetailsCard"]`): `<h6 class="text-info-label">THC</h6><h3>100mg (5mg each)</h3>` — label and value are separate elements, not `THC: 100mg`.
- Listing cards are `<button data-cy="ProductListItem">` with no `href`; navigation is via click, so product ids are not in listing HTML.
- Phoenixville store was not selected (not needed; default Gettysburg, PA inventory was used).
- Live inventory/prices change; fixtures are frozen snapshots.
