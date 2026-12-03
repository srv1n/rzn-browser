#!/bin/bash
# Rebuilds the shared workflow runner (crates/rzn_runner) as WebAssembly and regenerates the
# committed glue in src/runner/pkg. Needs the wasm32-unknown-unknown target and
# wasm-bindgen-cli at the version crates/rzn_runner pins (cargo install wasm-bindgen-cli --version 0.2.100).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${HERE}/../../.." && pwd)"
cd "$ROOT"
# One Cargo stream per host.
lockf -k /tmp/rzn-cargo.lock cargo build -p rzn_runner --target wasm32-unknown-unknown --release
wasm-bindgen --target web --omit-default-module-path \
  --out-dir "${HERE}/pkg" target/wasm32-unknown-unknown/release/rzn_runner.wasm
ls -l "${HERE}/pkg"
