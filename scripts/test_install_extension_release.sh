#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/src"
for f in manifest.json background.js dashboard.html; do echo "v1" > "$tmp/src/$f"; done
(cd "$tmp/src" && zip -qr "$tmp/rzn-extension.zip" .)

export RZN_EXTENSION_RELEASE_URL="file://$tmp/rzn-extension.zip"
export RZN_EXTENSION_DIR="$tmp/Downloads/rzn-extension"

bash "$ROOT/scripts/install_extension_release.sh" >/dev/null
[[ -f "$RZN_EXTENSION_DIR/manifest.json" && -f "$RZN_EXTENSION_DIR/dashboard.html" ]] \
  || { echo "FAIL: first install did not land" >&2; exit 1; }

echo "self-updated" > "$RZN_EXTENSION_DIR/manifest.json"
bash "$ROOT/scripts/install_extension_release.sh" >/dev/null
[[ "$(cat "$RZN_EXTENSION_DIR/manifest.json")" == "self-updated" ]] \
  || { echo "FAIL: existing folder was overwritten" >&2; exit 1; }

# An incomplete zip must not create the folder.
rm -rf "$RZN_EXTENSION_DIR" "$tmp/bad.zip"
(cd "$tmp/src" && zip -qr "$tmp/bad.zip" manifest.json)
if RZN_EXTENSION_RELEASE_URL="file://$tmp/bad.zip" bash "$ROOT/scripts/install_extension_release.sh" >/dev/null 2>&1; then
  echo "FAIL: incomplete zip accepted" >&2; exit 1
fi
[[ ! -e "$RZN_EXTENSION_DIR" ]] || { echo "FAIL: incomplete install left a folder" >&2; exit 1; }
echo "OK: install_extension_release"
