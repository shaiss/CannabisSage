#!/usr/bin/env bash
# Build a gitignored unpacked-load directory with localhost host permissions
# for local web/ entitlement testing.
# The Chrome Web Store pack path (scripts/pack-extension.sh, used by
# .github/workflows/cws-publish.yml) never reads this overlay or this output.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${ROOT}/extension"
OVERLAY="${ROOT}/dev/manifest-localhost-overlay.json"
OUT="${ROOT}/dist/unpacked-dev"

if [[ ! -f "${SRC}/manifest.json" ]]; then
  echo "error: missing ${SRC}/manifest.json" >&2
  exit 1
fi
if [[ ! -f "${OVERLAY}" ]]; then
  echo "error: missing ${OVERLAY}" >&2
  exit 1
fi

mkdir -p "${ROOT}/dist"
rm -rf "${OUT}"
mkdir -p "${OUT}"
cp -a "${SRC}/." "${OUT}/"

python3 - "${SRC}/manifest.json" "${OVERLAY}" "${OUT}/manifest.json" <<'PY'
import json
import sys

src_path, overlay_path, dest_path = sys.argv[1:4]
manifest = json.loads(open(src_path).read())
overlay = json.loads(open(overlay_path).read())
extra = overlay.get("host_permissions") or []
if not extra:
    raise SystemExit("error: overlay host_permissions is empty")

src_hosts = list(manifest.get("host_permissions") or [])
for host in extra:
    if host in src_hosts:
        raise SystemExit(
            f"error: published manifest already includes {host}; "
            "the dev overlay must be the only source of localhost hosts"
        )

manifest["host_permissions"] = src_hosts + extra
with open(dest_path, "w") as fh:
    json.dump(manifest, fh, indent=2)
    fh.write("\n")

dest = json.loads(open(dest_path).read())
for host in extra:
    if host not in dest["host_permissions"]:
        raise SystemExit(f"error: dev manifest missing {host}")

print("Published manifest has no localhost overlay hosts")
print("Dev unpacked manifest adds: " + ", ".join(extra))
PY

echo "Load unpacked from ${OUT}"
