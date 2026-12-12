#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() {
  echo "[FAIL] $*" >&2
  exit 1
}

write_fixtures() {
  local fixture_root="$1"
  mkdir -p "$fixture_root/bin" "$fixture_root/home" "$fixture_root/tmp"
  python3 -I - "$fixture_root" <<'PYTHON'
import json
import sys
from pathlib import Path
from zipfile import ZipFile

root = Path(sys.argv[1])
version = "0.1.7"
prefix = f"v/{version}/"
worker = prefix + "release-worker.js"
wasm = prefix + "runner/rzn_runner_bg.wasm"
manifest = {
    "manifest_version": 3,
    "name": "RZN install fixture",
    "version": version,
    "background": {"service_worker": worker},
    "action": {"default_popup": prefix + "popup.html"},
    "icons": {"128": prefix + "icons/brain-128.png"},
    "content_scripts": [{"matches": ["https://example.invalid/*"],
                         "js": [prefix + "contentScript.js"]}],
    "web_accessible_resources": [{"matches": ["https://example.invalid/*"],
                                  "resources": [prefix + "assets/*"]}],
}
files = {prefix + name: b"fixture\n" for name in (
    "release-worker.js", "dashboard.html", "popup.html", "contentScript.js", "pageBridge.js",
    "shadow-dom-instrumentation.js", "icons/brain-128.png", "assets/style.css",
)}
files[wasm] = b"\x00asm\x01\x00\x00\x00"


def write(name, changed_manifest=manifest, omit=None, extra=None):
    with ZipFile(root / name, "w") as archive:
        # The publisher's recursive zip includes directory entries.
        for directory in ("v/", prefix, prefix + "runner/", prefix + "assets/", prefix + "icons/"):
            archive.writestr(directory, b"")
        archive.writestr("manifest.json", json.dumps(changed_manifest))
        for path, content in files.items():
            if path != omit:
                archive.writestr(path, content)
        if extra is not None:
            archive.writestr(extra, "fixture\n")


write("rzn-extension.zip")
write("missing-bridge.zip", omit=prefix + "pageBridge.js")
write("missing-worker.zip", omit=worker)
write("missing-wasm.zip", omit=wasm)
write("wrong-version-target.zip", {
    **manifest,
    "action": {"default_popup": "v/0.1.6/popup.html"},
})
write("missing-icon.zip", omit=prefix + "icons/brain-128.png")
write("unexpected-root-asset.zip", extra="background.js")
PYTHON

  # Stub curl for both the extension and runtime bootstrap. No real network
  # client runs, even if a regression changes a fixture URL to the public one.
  cat > "$fixture_root/bin/curl" <<'CURL'
#!/bin/sh
set -eu
source_path=
output_path=
write_out=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -q|-fsSL) ;;
    -o) shift; output_path=$1 ;;
    -w) shift; write_out=$1 ;;
    file://*) source_path=${1#file://} ;;
    *) echo "unexpected curl argument: $1" >&2; exit 1 ;;
  esac
  shift
done
case "$source_path" in
  "${RZN_TEST_FIXTURE_ROOT:?}"/*) ;;
  *) echo "curl source is not in the test workdir" >&2; exit 1 ;;
esac
case "$output_path" in
  "$RZN_TEST_FIXTURE_ROOT"/tmp/*) ;;
  *) echo "curl output is not in the test workdir" >&2; exit 1 ;;
esac
case "$source_path:$output_path" in
  *"/../"*|*"/..:"*|*"/..") exit 1 ;;
esac
cp "$source_path" "$output_path"
if [ "$write_out" = "%{url_effective}" ]; then
  printf 'file://%s' "$source_path"
fi
CURL
  chmod +x "$fixture_root/bin/curl"
}

if [[ "${1:-}" == "--write-fixtures" ]]; then
  write_fixtures "${2:?fixture directory required}"
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
write_fixtures "$tmp"

export RZN_TEST_FIXTURE_ROOT="$tmp"
export PATH="$tmp/bin:$PATH"
export HOME="$tmp/home"
export TMPDIR="$tmp/tmp"
export RZN_EXTENSION_RELEASE_URL="file://$tmp/rzn-extension.zip"
export RZN_EXTENSION_DIR="$tmp/Downloads/rzn-extension"
installer="$ROOT/scripts/install_extension_release.sh"
version_dir="v/0.1.7"

bash "$installer" >/dev/null
for required in manifest.json "$version_dir/release-worker.js" "$version_dir/dashboard.html" "$version_dir/runner/rzn_runner_bg.wasm"; do
  [[ -s "$RZN_EXTENSION_DIR/$required" ]] || fail "versioned_release_installs: missing $required"
done
[[ ! -e "$RZN_EXTENSION_DIR/background.js" ]] || fail "unexpected root-level background.js"

# Existing versions belong to the in-browser updater; do not fetch or overwrite.
printf 'self-updated\n' > "$RZN_EXTENSION_DIR/$version_dir/dashboard.html"
RZN_EXTENSION_RELEASE_URL="file://$tmp/missing-worker.zip" bash "$installer" >/dev/null
[[ "$(cat "$RZN_EXTENSION_DIR/$version_dir/dashboard.html")" == "self-updated" ]] \
  || fail "existing extension was overwritten"

# A rejected release cannot promote files into a fresh install or overwrite a
# directory left before a manifest was installed.
RZN_EXTENSION_DIR="$tmp/previous-extension"
mkdir -p "$RZN_EXTENSION_DIR/$version_dir"
printf 'previous\n' > "$RZN_EXTENSION_DIR/$version_dir/release-worker.js"
for scenario in \
  "missing-bridge|missing or empty release asset: $version_dir/pageBridge.js" \
  "missing-worker|missing or empty release asset: $version_dir/release-worker.js" \
  "missing-wasm|missing or empty release asset: $version_dir/runner/rzn_runner_bg.wasm" \
  "wrong-version-target|manifest target is outside $version_dir/" \
  "missing-icon|missing or empty release asset: $version_dir/icons/brain-128.png" \
  "unexpected-root-asset|archive entry outside the versioned layout: background.js"
do
  name="${scenario%%|*}"
  message="${scenario#*|}"
  if RZN_EXTENSION_RELEASE_URL="file://$tmp/$name.zip" bash "$installer" >/dev/null 2>"$tmp/error"; then
    fail "$name was accepted"
  fi
  grep -Fq "$message" "$tmp/error" || fail "$name did not fail validation"
  [[ "$(cat "$RZN_EXTENSION_DIR/$version_dir/release-worker.js")" == "previous" ]] \
    || fail "missing_worker_keeps_previous: previous worker changed"
  [[ ! -e "$RZN_EXTENSION_DIR/manifest.json" ]] || fail "$name promoted a manifest"
done

if RZN_EXTENSION_DIR="$tmp/fresh-extension" RZN_EXTENSION_RELEASE_URL="file://$tmp/missing-worker.zip" \
  bash "$installer" >/dev/null 2>&1; then
  fail "incomplete fresh install was accepted"
fi
[[ ! -e "$tmp/fresh-extension" ]] || fail "incomplete install left a folder"
bash "$installer" >/dev/null
[[ -s "$RZN_EXTENSION_DIR/manifest.json" ]] || fail "could not recover with a complete release"
echo "[OK] install_extension_release: versioned_release_installs, missing_worker_keeps_previous"
