# Chrome Web Store Privacy Practices (prepared draft)

Prepared text for the Chrome Web Store Developer Dashboard Privacy Practices
fields. This file is documentation only. It is **not** entered in the dashboard.
Sync-related dashboard edits are a separate enablement step after sync is approved
for users. Confirm the existing license-key (Authentication information) answer
independently of sync.

Privacy policy URL: `https://cannabissage.app/privacy`

## Rules for answering

Disclose conservatively. Do **not** answer No because the data is end-to-end
encrypted. Encryption means CannabisSage cannot read contents; it does not change
whether the category of data leaves the device when a user turns sync on.

Sync is opt-in, off by default, and currently compiled/locked off
(`SYNC_VAULT_ENABLED = false`). Until a shipped build lets any user enable sync,
treat sync as unavailable for checkbox answers that depend on it.

## Single purpose

CannabisSage helps shoppers view cannabinoid and terpene information on supported
retailer product pages, compare a few products, filter and sort visible cards, and
score products against a local taste preference map. Optional Pro is license
entitlement only.

## Certifications (keep all three)

Keep all three certifications:

1. Not sold to third parties
2. Single purpose only
3. Not used for determining creditworthiness

Add this statement wherever the dashboard allows clarifying text: sync data is
opt-in, end-to-end encrypted on the device before upload, and unreadable by
CannabisSage. Synced payload contents are stored only as ciphertext and wrapped
keys; the server also stores limited sync metadata (account identifier; sign-in
identifier and salted recovery-key verifier; account creation time, which is not
rounded; session records with creation times rounded to the minute; wrap kind,
KDF parameters, and key versions on key wraps; and for each item an item
identifier derived from the account identifier and item kind, item type slot,
padded size, version, and store time rounded to the minute). The sync account is
separate from license or checkout email.

## Data usage checkboxes (sync-aware)

### Health

- Builds with sync locked off: not set here; keep the currently published
  dashboard answer until the sync-enabling release.
- **Yes** from the release that lets any user enable sync. Synced taste-profile
  and related preference data can include cannabinoid, terpene, format, goal, and
  bought-before preferences. Do not answer No for that release on the theory that
  ciphertext is unreadable to us.

### Website content

- **Yes** only if a synced record contains product or page text taken from
  dispensary/retailer sites. Ids alone do not count.
- From code: **Yes** once sync can be enabled. `compare` and `saved_watch` store
  product **names** (and compare also stores cannabinoid/terpene chemistry) taken
  from retailer listing/PDP pages. See appendix.

### Web history

- **Yes** only if a synced record contains URLs or page-visit timestamps.
- From code: **Yes** once sync can be enabled. Product URLs appear in `compare`,
  `taste_profile.boughtBefore` keys, and `saved_watch`. Page-observation
  timestamps appear as `seenAt` on saved-watch observations. See appendix.

### Authentication information

- **Yes** regardless of sync state. Existing Pro users enter a license key that
  the extension stores and sends to the activate and validate APIs; the same key
  authorizes portal access (`extension/lib/csi-entitlement.js`). From the release
  that lets any user enable sync, sync sign-in also sends a derived auth proof
  from the recovery key and uses a bearer session token. Confirm the dashboard
  category wording against the live privacy page before flipping any checkbox.

### User activity

- Builds with sync locked off: not set here; keep the currently published
  dashboard answer until the sync-enabling release.
- **Yes** (conservative) from the release that lets any user enable sync. Sync
  creates sign-in sessions and updates per-item store times and versions when
  synced data changes. Confirm the dashboard category wording against the live
  privacy page before flipping the checkbox at enablement.

## Permission justifications (sync additions)

### `storage` (addition when sync ships)

If you turn on optional sync, the extension also stores sync status information on
your device, such as a random sync account identifier, and encrypted key wraps.
While sync is set up, the extension keeps a local copy of the last synced data to
merge changes (`csi_sync_client_bases`). That copy is stored unencrypted in
extension storage. Delete synced data clears all of it; Delete profile clears
only the taste profile part; other parts are replaced on the next successful
sync. Unencrypted encryption keys are not stored in permanent extension storage.

### Host: `https://cannabissage.app/*` (addition when sync ships)

If you turn on optional sync, the extension sends encrypted copies of your saved
data and encrypted keys to the CannabisSage API, and can delete them when you ask.
The data is encrypted on your device before it is sent.

## Notes for the person entering the dashboard

1. Confirm the live privacy page matches this repository before pasting dashboard
   text.
2. Do not enable sync for users until disclosures and remaining enablement items
   are complete.
3. Re-check the appendix against `extension/lib/csi-sync-client.js` `SYNC_STORES`
   and the storage/profile/digest writers before flipping any checkbox to Yes.

---

## Appendix: synced record payload fields

Source of truth for what sync uploads: `extension/lib/csi-sync-client.js`
`SYNC_STORES` reads these `chrome.storage.local` keys and encrypts the stored
value as the record payload. Fields below are what those stored values contain
when written by the extension. Encrypted record envelopes also carry
`record_type` and `schema_version` (`extension/lib/csi-sync-crypto.js`) inside
the ciphertext with the payload.

Legend for CWS-relevant flags:

- **Retailer text:** product or page text taken from dispensary/retailer sites
  (counts toward Website content). Ids alone do not.
- **URL:** product or page URL (counts toward Web history).
- **Visit ts:** page-visit / browse-observation timestamp (counts toward Web
  history).

### 1. `taste_profile` (`csi_taste_profile`)

Object. Schema v2 via `CSI.profile.normalize` (`extension/lib/csi-profile.js`).

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `schemaVersion` | number (`2`) | schema constant | No | No | No |
| `enabled` | boolean | user opt-in | No | No | No |
| `updatedAt` | number (ms) | profile save time | No | No | No |
| `rev` | number | monotonic commit counter | No | No | No |
| `goals` | string[] enum | user prefs | No | No | No |
| `timeOfUse` | string[] enum | user prefs | No | No | No |
| `formats` | `{id: string, slot: string\|null}[]` | user prefs | No | No | No |
| `sizes` | string[] enum | user prefs | No | No | No |
| `cannabinoidRatio` | string\|null enum | user prefs | No | No | No |
| `potencyBandThc` | string\|null enum | user prefs | No | No | No |
| `thcPref` | string\|null enum | user prefs | No | No | No |
| `likedTerpenes` | string[] | user prefs (canonical terpene ids) | No | No | No |
| `avoidTerpenes` | string[] | user prefs | No | No | No |
| `minors` | string[] enum | user prefs | No | No | No |
| `budget` | `{min, max, currency: "USD"}\|null` | user prefs | No | No | No |
| `avoidEffects` | string[] enum | user prefs (display-only) | No | No | No |
| `dayRatio` | string\|null enum | user prefs | No | No | No |
| `flowerMethod` | string\|null enum | user prefs | No | No | No |
| `vapeHardware` | string\|null enum | user prefs | No | No | No |
| `strainLoves` | string[] | import or schema migration (not popup entry) | No | No | No |
| `strainAvoids` | string[] | import or schema migration (not popup entry) | No | No | No |
| `brandLoves` | string[] | user picks; UI may seed from cached retailer brand labels | Possibly (cached retailer brand labels) | No | No |
| `brandAvoids` | string[] | user picks; UI may seed from cached retailer brand labels | Possibly (cached retailer brand labels) | No | No |
| `familyLoves` | string[] | import or schema migration (not popup entry) | No | No | No |
| `familyAvoids` | string[] | import or schema migration (not popup entry) | No | No | No |
| `watchedStores` | string[] store ids | user prefs | No | No | No |
| `dealTier` | string enum | user prefs | No | No | No |
| `dealsOnly` | boolean | user prefs | No | No | No |
| `boughtBefore` | object | user bought-before flags | No | n/a | No |
| `boughtBefore[<productUrl>]` | `"rebuy"\|"fine"\|"never"` | user flag; **key is allowlisted product URL** | No | Yes | No |

### 2. `taste_map` (`csi_taste_map`)

Object. Written from the popup taste-map form (`extension/lib/csi-storage.js`).

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `preferredTerpenes` | object map `terpeneName -> number (0-1)` | user weights (seed defaults bundled) | No | No | No |
| `avoidTerpenes` | string[] | user-entered names | No | No | No |
| `minMatchScore` | number | user threshold | No | No | No |
| `preferHighTotalTerps` | boolean | user checkbox | No | No | No |

### 3. `listing_filters` (`csi_listing_filters`)

Object. Written from the listing filter bar.

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `minThc` | number\|null\|string | user filter input | No | No | No |
| `mustIncludeTerpene` | string | user filter input | No | No | No |
| `excludeTerpene` | string | user filter input | No | No | No |
| `maxDollarsPerMg` | number\|null\|string | user filter input | No | No | No |
| `sortBy` | string enum (`default`\|`thca`\|`totalTerps`\|`matchScore`) | user sort choice | No | No | No |

### 4. `compare` (`csi_compare`)

Array of up to 3 product objects. Built when the user adds a product to compare.

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `[i].url` | string | normalized product URL | No | Yes | No |
| `[i].name` | string | product title / card text from retailer page | Yes | No | No |
| `[i].cannabinoids` | object (e.g. THC/THCA/CBD -> number\|string) | parsed from retailer listing/PDP | Yes | No | No |
| `[i].terpenes` | array `{name, percentage}` or object or string | parsed from retailer page | Yes | No | No |
| `[i].price` | number\|null | scraped listed price | No | No | No |
| `[i].onSale` | boolean | scraped sale state | No | No | No |
| `[i].matchScore` | number\|null | extension-computed vs taste map | No | No | No |

### 5. `saved_watch` (`csi_saved_watch`)

Object. Normalized by `CSI.digest.normalizeWatch` (`extension/lib/csi-digest.js`).

#### Top level

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `items` | object[] (max 40) | user-saved products | n/a | n/a | n/a |
| `byUrl` | object keyed by product URL | commercial observations while browsing | n/a | Yes (keys) | n/a |
| `lastIssuedAt` | number\|null (ms) | digest issuance clock | No | No | No |
| `issued` | object\|null | last issued digest snapshot | n/a | n/a | n/a |

#### `items[i]`

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `url` | string | allowlisted product URL | No | Yes | No |
| `name` | string (max 80) | listed/PDP product name | Yes | No | No |
| `adapterId` | string (max 32) | adapter id / inferred from URL | No | No | No |
| `savedAt` | number\|null (ms) | when user clicked Save | No | No | No |

#### `byUrl[<url>]`

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `priceAtDigest` | number\|null | listed price at last digest | No | No | No |
| `onSaleAtDigest` | boolean | sale flag at digest | No | No | No |
| `belowMedianAtDigest` | boolean\|null | below-median at digest | No | No | No |
| `outSinceDigest` | boolean | derived stock tracking | No | No | No |
| `offSaleSinceDigest` | boolean | derived sale tracking | No | No | No |
| `aboveMedianSinceDigest` | boolean | derived median tracking | No | No | No |
| `latest.price` | number\|null | scraped listed price | No | No | No |
| `latest.onSale` | boolean | scraped sale flag | No | No | No |
| `latest.belowMedian` | boolean\|null | computed vs local medians | No | No | No |
| `latest.inStock` | boolean\|null | derived from stock phrasing; raw text not stored | No | No | No |
| `latest.name` | string | product name from page | Yes | No | No |
| `latest.seenAt` | number\|null (ms) | `Date.now()` when observation recorded on menu/PDP | No | No | Yes |

#### `issued` (when present)

| Field | Type | Source | Retailer text | URL | Visit ts |
| --- | --- | --- | --- | --- | --- |
| `issuedAt` | number | digest issue time | No | No | No |
| `items[i].url` | string | product URL | No | Yes | No |
| `items[i].name` | string | product name | Yes | No | No |
| `items[i].kinds` | string[] (`restock`\|`priceDrop`\|`deal`) | computed | No | No | No |
| `items[i].priceFrom` | number\|null | listed price | No | No | No |
| `items[i].priceTo` | number\|null | listed price | No | No | No |
| `items[i].saleListed` | boolean | computed | No | No | No |
| `items[i].belowMedian` | boolean | computed | No | No | No |
| `items[i].seenAt` | number\|null | copied from observation | No | No | Yes |

### Summary for security review

| Record | Retailer product/page text | URLs | Page-visit timestamps |
| --- | --- | --- | --- |
| `taste_profile` | Possibly (`brandLoves` / `brandAvoids` when seeded from cached retailer brands) | Yes (`boughtBefore` keys) | No |
| `taste_map` | No | No | No |
| `listing_filters` | No | No | No |
| `compare` | Yes (`name`, chem) | Yes | No |
| `saved_watch` | Yes (`name`) | Yes | Yes (`seenAt`) |

Authentication information is **Yes** regardless of sync state because of the
existing license-key flow. Once any user can enable sync in a shipped build:
Health **Yes**, Website content **Yes**, Web history **Yes**, and (conservative)
User activity **Yes**. This file does not set answers for builds where sync is
locked off; those dashboard answers stay as currently published until the
sync-enabling release. Confirm User activity against the live privacy page before
enablement.
