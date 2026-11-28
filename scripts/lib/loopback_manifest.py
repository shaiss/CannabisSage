#!/usr/bin/env python3
"""Reject localhost / loopback hosts in a Chrome extension manifest.

Used by scripts/pack-extension.sh (the cws-publish pack step) and
scripts/smoke-adapters.mjs. Checks host_permissions,
optional_host_permissions, content_scripts.matches, and
externally_connectable.matches only. web_accessible_resources and CSP
are intentionally out of scope.
"""
from __future__ import annotations

import argparse
import ipaddress
import json
import sys
import zipfile


def extract_host(pattern: str) -> str | None:
    """Return the host from a Chrome match pattern, or None if it cannot be parsed."""
    if not isinstance(pattern, str):
        return None
    raw = pattern.strip()
    if not raw:
        return None
    if "://" in raw:
        _scheme, rest = raw.split("://", 1)
    else:
        rest = raw
    if not rest:
        return None
    if rest.startswith("["):
        end = rest.find("]")
        if end == -1:
            return None
        return rest[1:end]
    hostport = rest.split("/", 1)[0]
    if not hostport:
        return None
    # Bare IPv6 (optional :port) is ambiguous with host:port; try the whole
    # token as IPv6 first, then strip a numeric port.
    if hostport.startswith("::") or hostport.count(":") > 1:
        try:
            ipaddress.IPv6Address(hostport)
            return hostport
        except ValueError:
            pass
        maybe_host, maybe_port = hostport.rsplit(":", 1)
        if maybe_port.isdigit():
            return maybe_host
        return hostport
    if ":" in hostport:
        return hostport.rsplit(":", 1)[0]
    return hostport


def is_loopback_pattern(pattern: str) -> bool:
    """True if the pattern's host is localhost, *.localhost, 127.0.0.0/8, 0.0.0.0, or ::1."""
    host = extract_host(pattern)
    if not host:
        return False
    name = host.strip().lower().rstrip(".")
    if name.startswith("*."):
        name = name[2:]
    if name == "localhost" or name.endswith(".localhost"):
        return True
    try:
        addr = ipaddress.ip_address(host.strip())
    except ValueError:
        try:
            addr = ipaddress.ip_address(name)
        except ValueError:
            return False
    if addr.is_loopback:
        return True
    unspecified_ipv4 = ipaddress.ip_address("0.0.0.0")
    if addr == unspecified_ipv4:
        return True
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        if addr.ipv4_mapped.is_loopback or addr.ipv4_mapped == unspecified_ipv4:
            return True
    return False


def iter_manifest_patterns(manifest: dict):
    for field in ("host_permissions", "optional_host_permissions"):
        for entry in manifest.get(field) or []:
            yield field, entry
    for i, script in enumerate(manifest.get("content_scripts") or []):
        for entry in script.get("matches") or []:
            yield f"content_scripts[{i}].matches", entry
    connectable = manifest.get("externally_connectable") or {}
    if isinstance(connectable, dict):
        for entry in connectable.get("matches") or []:
            yield "externally_connectable.matches", entry


def find_loopback_entries(manifest: dict) -> list[str]:
    errors = []
    for loc, entry in iter_manifest_patterns(manifest):
        if isinstance(entry, str) and is_loopback_pattern(entry):
            errors.append(f"{loc}: {entry}")
    return errors


def load_manifest(args: argparse.Namespace) -> dict:
    if args.zip:
        with zipfile.ZipFile(args.zip) as zf:
            try:
                raw = zf.read("manifest.json")
            except KeyError:
                print("error: packed zip is missing manifest.json", file=sys.stderr)
                sys.exit(1)
            return json.loads(raw)
    if args.manifest == "-":
        return json.load(sys.stdin)
    with open(args.manifest, encoding="utf-8") as fh:
        return json.load(fh)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--zip", help="packed extension zip (reads manifest.json)")
    src.add_argument("--manifest", help="manifest.json path, or - for stdin")
    parser.add_argument(
        "--json",
        action="store_true",
        help="print {ok, errors} on stdout (for smoke tests)",
    )
    args = parser.parse_args(argv)

    manifest = load_manifest(args)
    errors = find_loopback_entries(manifest)
    if args.json:
        json.dump({"ok": not errors, "errors": errors}, sys.stdout)
        sys.stdout.write("\n")
    elif errors:
        print(
            "error: packed manifest.json contains localhost / loopback entries:",
            file=sys.stderr,
        )
        for err in errors:
            print(f"  {err}", file=sys.stderr)
    else:
        print("Packed manifest.json has no localhost / loopback host entries")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
