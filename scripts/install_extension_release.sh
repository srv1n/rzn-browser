#!/usr/bin/env bash
# Install the published RZN extension into ~/Downloads/rzn-extension, the only folder
# Chrome lets the extension update itself in (extension/src/fleet/updater.ts).
set -euo pipefail

DEST="${RZN_EXTENSION_DIR:-$HOME/Downloads/rzn-extension}"
URL="${RZN_EXTENSION_RELEASE_URL:-https://files.rzn.ai/extension/rzn-extension.zip}"

if [[ -f "$DEST/manifest.json" ]]; then
  echo "[INFO] Extension already at $DEST; it updates itself every hour, leaving it untouched."
  exit 0
fi

mkdir -p "$(dirname "$DEST")"
tmp="$(mktemp -d)"
staged="$(mktemp -d "$(dirname "$DEST")/.rzn-extension.new.XXXXXX")"
trap 'rm -rf "$tmp" "$staged"' EXIT

echo "[INFO] Downloading $URL"
curl -fsSL "$URL" -o "$tmp/rzn-extension.zip"
unzip -q "$tmp/rzn-extension.zip" -d "$staged"
for required in manifest.json background.js dashboard.html; do
  if [[ ! -f "$staged/$required" ]]; then
    echo "[ERROR] Downloaded extension is incomplete; missing $required" >&2
    exit 1
  fi
done
rm -rf "$DEST"
mv "$staged" "$DEST"
echo "[OK] Extension installed: $DEST"
