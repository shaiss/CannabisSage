#!/usr/bin/env bash
# Pack the CannabisSage MV3 extension for Chrome Web Store upload.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_DIR="${ROOT}/extension"
DIST_DIR="${ROOT}/dist"
MANIFEST="${EXT_DIR}/manifest.json"

if [[ ! -f "${MANIFEST}" ]]; then
  echo "error: missing ${MANIFEST}" >&2
  exit 1
fi

VERSION="$(python3 -c "import json; print(json.load(open('${MANIFEST}'))['version'])")"
NAME="cannabis-sage-${VERSION}"
OUT_ZIP="${DIST_DIR}/${NAME}.zip"

mkdir -p "${DIST_DIR}"
rm -f "${OUT_ZIP}"

required=(
  "${EXT_DIR}/manifest.json"
  "${EXT_DIR}/background.js"
  "${EXT_DIR}/bridge.js"
  "${EXT_DIR}/content-listing.js"
  "${EXT_DIR}/content-pdp.js"
  "${EXT_DIR}/content-router.js"
  "${EXT_DIR}/content.css"
  "${EXT_DIR}/lib/csi-packaged-paths.js"
  "${EXT_DIR}/lib/csi-core.js"
  "${EXT_DIR}/lib/csi-storage.js"
  "${EXT_DIR}/lib/csi-profile.js"
  "${EXT_DIR}/lib/csi-picks.js"
  "${EXT_DIR}/lib/csi-digest.js"
  "${EXT_DIR}/lib/csi-fetch.js"
  "${EXT_DIR}/lib/csi-glossary.js"
  "${EXT_DIR}/lib/csi-ui.js"
  "${EXT_DIR}/adapters/interface.js"
  "${EXT_DIR}/adapters/sunnyside.js"
  "${EXT_DIR}/adapters/zenleaf.js"
  "${EXT_DIR}/adapters/terravida.js"
  "${EXT_DIR}/adapters/curaleaf.js"
  "${EXT_DIR}/adapters/iheartjane.js"
  "${EXT_DIR}/adapters/registry.js"
  "${EXT_DIR}/lib/csi-entitlement.js"
  "${EXT_DIR}/lib/csi-features.js"
  "${EXT_DIR}/lib/csi-denylist.js"
  "${EXT_DIR}/lib/csi-partners.js"
  "${EXT_DIR}/popup/popup.html"
  "${EXT_DIR}/popup/popup.js"
  "${EXT_DIR}/popup/popup.css"
  "${EXT_DIR}/data/default-taste-map.json"
  "${EXT_DIR}/data/terpene-glossary.json"
  "${EXT_DIR}/data/config.json"
  "${EXT_DIR}/icons/icon16.png"
  "${EXT_DIR}/icons/icon48.png"
  "${EXT_DIR}/icons/icon128.png"
)
for f in "${required[@]}"; do
  if [[ ! -f "${f}" ]]; then
    echo "error: required file missing: ${f}" >&2
    exit 1
  fi
done

(
  cd "${EXT_DIR}"
  zip -r "${OUT_ZIP}" . \
    -x '.*' \
    -x '**/__MACOSX/**' \
    -x '**/.DS_Store'
)

echo "Packed ${OUT_ZIP}"
unzip -l "${OUT_ZIP}"

# Fail closed: the published zip must never ship localhost / loopback hosts.
# The CWS publish workflow packs with this script and never uses the dev overlay.
python3 - "${OUT_ZIP}" <<'PY'
import json
import sys
import zipfile

zip_path = sys.argv[1]
with zipfile.ZipFile(zip_path) as zf:
    try:
        raw = zf.read("manifest.json")
    except KeyError:
        print("error: packed zip is missing manifest.json", file=sys.stderr)
        sys.exit(1)
    manifest = json.loads(raw)

def is_loopback(value: str) -> bool:
    lower = value.lower()
    return "localhost" in lower or "127.0.0.1" in lower

errors = []
for field in ("host_permissions", "optional_host_permissions"):
    for entry in manifest.get(field) or []:
        if is_loopback(entry):
            errors.append(f"{field}: {entry}")

for i, script in enumerate(manifest.get("content_scripts") or []):
    for entry in script.get("matches") or []:
        if is_loopback(entry):
            errors.append(f"content_scripts[{i}].matches: {entry}")

connectable = manifest.get("externally_connectable") or {}
if isinstance(connectable, dict):
    for entry in connectable.get("matches") or []:
        if is_loopback(entry):
            errors.append(f"externally_connectable.matches: {entry}")

if errors:
    print("error: packed manifest.json contains localhost / loopback entries:", file=sys.stderr)
    for err in errors:
        print(f"  {err}", file=sys.stderr)
    sys.exit(1)

print("Packed manifest.json has no localhost / loopback host entries")
PY
