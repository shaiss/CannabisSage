# Dev-only localhost host permissions

The published `extension/manifest.json` (and the zip from `scripts/pack-extension.sh`, which `.github/workflows/cws-publish.yml` uses) must not include `localhost` host permissions.

For unpacked local entitlement against `web/` on port 3000:

```bash
./scripts/prepare-unpacked-dev.sh
```

Then load `dist/unpacked-dev` in `chrome://extensions` (Developer mode → Load unpacked) and set `chrome.storage.local.csi_api_base` to `http://localhost:3000`.

`dist/unpacked-dev` is gitignored. The pack script never reads this overlay or that output directory.
