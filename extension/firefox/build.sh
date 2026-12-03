#!/bin/bash
# BFL-T-0055 spike: build the Firefox variant into extension/dist/firefox.
# Same bundles as build.sh; only the manifest differs. RZN_PAGE_TEST_BRIDGE_ENABLED=1 for the spike test.
set -euo pipefail
EXT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$EXT_DIR"
export RZN_BUILD_SIGNATURE="${RZN_BUILD_SIGNATURE:-$(date -u +"%Y%m%dT%H%M%SZ")}"
export RZN_EXTENSION_TARGET=firefox
export RZN_EXTENSION_OUT_DIR="$EXT_DIR/.build/firefox"
OUT="$EXT_DIR/dist/firefox"
rm -rf "$RZN_EXTENSION_OUT_DIR" "$OUT"
mkdir -p "$RZN_EXTENSION_OUT_DIR"
for cfg in background content shadow-dom pagebridge popup dashboard; do
  bun x vite build --config "vite.config.${cfg}.ts" --logLevel warn
done
cd "$RZN_EXTENSION_OUT_DIR"
for f in background contentScript shadow-dom-instrumentation pageBridge; do
  [ -f "$f.iife.js" ] && mv "$f.iife.js" "$f.js"
done
mkdir -p runner && cp "$EXT_DIR/src/runner/pkg/rzn_runner_bg.wasm" runner/
mkdir -p "$OUT" && cp -R "$RZN_EXTENSION_OUT_DIR/." "$OUT/"
bun "$EXT_DIR/firefox/build-manifest.ts" "$EXT_DIR" "$OUT" "$RZN_BUILD_SIGNATURE"
echo "Firefox build: $OUT"
