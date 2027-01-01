# Chrome sync e2e

`scripts/e2e-sync-chrome.mjs` loads an unpacked MV3 extension against a local
Next.js sync API and disposable Postgres. It covers:

- opt-in register / sync / worker restart
- delete-confirm marker recovery after an injected storage failure
- delete then recreate of the taste profile via `restore_deleted`
- stale matching local state must not resurrect a remote deletion
- peer `restore_deleted` while another device holds a local tombstone is adopted
- two-account isolation

Source builds keep `SYNC_VAULT_ENABLED = false`. The harness opts in through
`_testOnly.setEnabled(true)` only for the test profile.

## Dependencies

- Node 22
- `web/` dependencies (`npm ci` in `web/`), including `puppeteer`
- Loopback Postgres with sync migrations applied
  (`node web/scripts/apply-sync-schema-ci.mjs`)
- A display for Chromium extension loading (Xvfb in CI)

## Run locally

```bash
cd web && npm ci
export SYNC_CI_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
export SYNC_DATABASE_URL=postgres://sync_app:sync_app_ci@127.0.0.1:5432/cannabissage_sync_ci
node ../web/scripts/apply-sync-schema-ci.mjs
node ../scripts/e2e-sync-chrome.mjs
```

## CI

The `Chrome sync e2e` job in `.github/workflows/smoke.yml` is a required check
for sync client changes. It installs Chromium via Puppeteer and runs under
Xvfb. If that job cannot run in an environment (no Chrome/Chromium download),
treat this document and the script as the required manual gate before merge.
