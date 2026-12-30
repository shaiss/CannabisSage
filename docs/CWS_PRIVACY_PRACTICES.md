# Chrome Web Store Privacy Practices (prepared draft)

Prepared text for the Chrome Web Store Developer Dashboard Privacy Practices fields.
This file is documentation only. It is **not** entered in the dashboard. Dashboard edits
are a separate enablement step after sync is approved for users.

Privacy policy URL: `https://cannabissage.app/privacy`

## Single purpose

CannabisSage helps shoppers view cannabinoid and terpene information on supported
retailer product pages, compare a few products, filter and sort visible cards, and
score products against a local taste preference map. Optional Pro is license
entitlement only.

## Permission justifications (sync additions)

### `storage` (addition when sync ships)

If you turn on optional sync, the extension also stores sync status information on
your device, such as a random sync account identifier. Encryption keys are not
stored in permanent extension storage.

### Host: `https://cannabissage.app/*` (addition when sync ships)

If you turn on optional sync, the extension sends encrypted copies of your saved
data and encrypted keys to the CannabisSage API, and can delete them when you ask.
The data is encrypted on your device before it is sent.

## Data collection / data usage

Keep the current recorded answers except where sync changes them.

- Optional sync is opt-in and off by default. It is not available to users yet.
- If you turn on optional sync, the extension uploads end-to-end encrypted copies of:
  taste profile (including bought-before flags), taste-map preferences, listing
  filters, compare selections, and saved products and digest.
- The server stores only ciphertext and wrapped keys. CannabisSage cannot read the
  contents. The sync account is separate from license or checkout email.
- Remote code is not used. Cards are never collected in the extension.

### Open checkbox items (tracked separately)

Whether encrypted sync changes the Chrome Web Store answers for **Health
information**, **Website content**, or **Web history** is tracked separately and
is not decided in this draft. Do not tick or untick those boxes from this file
alone.

## Certifications

No change proposed. Limited Use still applies.

## Notes for the person entering the dashboard

1. Confirm the live privacy page matches this repository before pasting dashboard text.
2. Do not enable sync for users until disclosures and remaining enablement items are
   complete.
3. Do not state whether HIPAA, state consumer-health laws, or the FTC Health Breach
   Notification Rule apply.
