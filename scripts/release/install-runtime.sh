#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

HOST_NAME=${RZN_NATIVE_HOST_NAME:-com.rzn.browser.broker}
EXTENSION_ID=${RZN_CHROME_EXTENSION_ID:-bogjdnehdficgkhklinmnbgiiofbamji}
STORE_EXTENSION_ID=bifolknhnioahnjonpoceneflpmkakip

path_contains_dir() {
  case ":$PATH:" in
    *":$1:"*) return 0 ;;
    *) return 1 ;;
  esac
}

default_global_bin_dir() {
  if [ -n "${RZN_SETUP_GLOBAL_BIN_DIR:-}" ]; then
    printf '%s\n' "$RZN_SETUP_GLOBAL_BIN_DIR"
  elif path_contains_dir "$HOME/.local/bin"; then
    printf '%s\n' "$HOME/.local/bin"
  elif path_contains_dir "$HOME/bin"; then
    printf '%s\n' "$HOME/bin"
  else
    printf '%s\n' "$HOME/.local/bin"
  fi
}

guarded_rm_rf() {
  guard_target=${1:-}
  guard_root=${2:-}
  guard_label=${3:-path}

  if [ -z "$guard_target" ] || [ -z "$guard_root" ]; then
    echo "[ERROR] Refusing to remove empty ${guard_label}." >&2
    return 1
  fi
  case "$guard_target" in
    /*) ;;
    *)
      echo "[ERROR] Refusing to remove non-absolute ${guard_label}: $guard_target" >&2
      return 1
      ;;
  esac
  case "$guard_root" in
    /*) ;;
    *)
      echo "[ERROR] Refusing to remove ${guard_label}; expected root is not absolute: $guard_root" >&2
      return 1
      ;;
  esac
  guard_target=${guard_target%/}
  guard_root=${guard_root%/}
  if [ -z "$guard_root" ] || [ "$guard_root" = "/" ]; then
    echo "[ERROR] Refusing to remove ${guard_label}; expected root is unsafe: $guard_root" >&2
    return 1
  fi
  case "$guard_target" in
    *"/../"*|*"/..")
      echo "[ERROR] Refusing to remove ${guard_label} containing '..': $guard_target" >&2
      return 1
      ;;
  esac
  case "$guard_target" in
    "$guard_root"/*) rm -rf "$guard_target" ;;
    *)
      echo "[ERROR] Refusing to remove ${guard_label} outside expected root: $guard_target" >&2
      return 1
      ;;
  esac
}

strip_launch_xattrs() {
  strip_path=$1
  if [ "${RZN_INSTALL_ARTIFACT_SHA256_VERIFIED:-0}" != "1" ]; then
    return 0
  fi
  if command -v xattr >/dev/null 2>&1; then
    xattr -d com.apple.provenance "$strip_path" 2>/dev/null || true
    xattr -d com.apple.quarantine "$strip_path" 2>/dev/null || true
  fi
}

repair_macos_signature() {
  repair_path=$1
  if [ "${RZN_INSTALL_ARTIFACT_SHA256_VERIFIED:-0}" != "1" ]; then
    return 0
  fi
  if [ "$(uname -s)" = "Darwin" ] && command -v codesign >/dev/null 2>&1; then
    if ! codesign --verify "$repair_path" >/dev/null 2>&1 || codesign -dvv "$repair_path" 2>&1 | grep -q "Signature=adhoc"; then
      codesign --force --sign - "$repair_path" >/dev/null
    fi
  fi
}

install_bin_entry() {
  src=$1
  dest=$2
  if ln -sfn "$src" "$dest" 2>/dev/null; then
    return 0
  fi
  install_file_atomic "$src" "$dest"
}

install_file_atomic() {
  src=$1
  dest=$2
  dest_dir=$(dirname "$dest")
  mkdir -p "$dest_dir"
  tmp=$(mktemp "$dest_dir/.tmp.$(basename "$dest").XXXXXX")
  cp -f "$src" "$tmp"
  chmod +x "$tmp" 2>/dev/null || true
  strip_launch_xattrs "$tmp"
  repair_macos_signature "$tmp"
  mv -f "$tmp" "$dest"
}

SUPERVISOR_WAS_RUNNING=0
PREVIOUS_SUPERVISOR_CLI=""
cleanup_previous_supervisor_cli() {
  [ -z "$PREVIOUS_SUPERVISOR_CLI" ] || rm -f "$PREVIOUS_SUPERVISOR_CLI"
}
trap cleanup_previous_supervisor_cli EXIT HUP INT TERM

prepare_supervisor_upgrade() {
  old_cli="$BIN_DIR/rzn-browser"
  [ -x "$old_cli" ] || return 0

  if "$old_cli" supervisor status --json >/dev/null 2>&1; then
    if [ "$(uname -s)" = "Darwin" ]; then
      service_status=$("$old_cli" supervisor service status --app-base "$INSTALL_ROOT" --json 2>/dev/null || true)
      if printf '%s\n' "$service_status" | grep -Eq '"supported"[[:space:]]*:[[:space:]]*true' \
        && printf '%s\n' "$service_status" | grep -Eq '"installed"[[:space:]]*:[[:space:]]*true'; then
        return 0
      fi
      echo "[ERROR] A legacy supervisor is running without the managed launchd owner; no runtime files were replaced." >&2
      echo "        Let active workflows finish, run: \"$old_cli\" supervisor shutdown, then rerun the installer." >&2
      exit 1
    fi
    PREVIOUS_SUPERVISOR_CLI=$(mktemp "$BIN_DIR/.rzn-browser.previous.XXXXXX")
    cp -p "$old_cli" "$PREVIOUS_SUPERVISOR_CLI"
    SUPERVISOR_WAS_RUNNING=1
    return 0
  fi

  lock_path="$INSTALL_ROOT/run/rzn-supervisor.lock"
  [ -f "$lock_path" ] || return 0
  lock_pid=$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$lock_path")
  if [ -n "$lock_pid" ] && kill -0 "$lock_pid" 2>/dev/null; then
    echo "[ERROR] A running supervisor could not authenticate with the installed CLI (pid $lock_pid)." >&2
    echo "        Stop that process before retrying the upgrade; no binaries were replaced." >&2
    exit 1
  fi
}

stop_previous_supervisor() {
  [ "$SUPERVISOR_WAS_RUNNING" = "1" ] || return 0
  echo "[INFO] Stopping the previous supervisor after replacing its binary"
  if ! "$PREVIOUS_SUPERVISOR_CLI" supervisor shutdown >/dev/null; then
    echo "[ERROR] The previous supervisor could not be stopped after installing the new runtime." >&2
    exit 1
  fi
  cleanup_previous_supervisor_cli
  PREVIOUS_SUPERVISOR_CLI=""
}

install_extension_release() (
  ext_dir=${RZN_EXTENSION_DIR:-"$HOME/Downloads/rzn-extension"}
  ext_url=${RZN_EXTENSION_RELEASE_URL:-"https://files.rzn.ai/extension/rzn-extension.zip"}
  if [ -f "$ext_dir/manifest.json" ]; then
    echo "[INFO] Extension already at $ext_dir; it updates itself every hour, leaving it untouched."
    exit 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "[ERROR] Python 3 is required to validate and install the extension release." >&2
    exit 1
  fi

  ext_tmp=$(mktemp -d "${TMPDIR:-/tmp}/rzn-extension.XXXXXX")
  trap 'rm -rf "$ext_tmp"' EXIT
  trap 'exit 1' HUP INT TERM
  echo "[INFO] Downloading $ext_url"
  if ! curl -q -fsSL "$ext_url" -o "$ext_tmp/rzn-extension.zip"; then
    echo "[ERROR] Could not download the RZN extension from $ext_url" >&2
    exit 1
  fi

  # The runtime bundle ships this script as its install.sh. Keep the archive
  # checks here so both entry points run the same validation.
  python3 -I - "$ext_tmp/rzn-extension.zip" "$ext_dir" <<'PYTHON'
import json
import os
import re
import shutil
import stat
import sys
import tempfile
from pathlib import Path
from zipfile import BadZipFile, ZipFile


def path_parts(name):
    if not isinstance(name, str) or any(c in name for c in "\\:%?#"):
        raise ValueError(f"invalid extension path: {name!r}")
    parts = name.split("/")
    if any(p in ("", ".", "..") for p in parts) or any(ord(c) < 32 for c in name):
        raise ValueError(f"invalid extension path: {name!r}")
    return parts


def validate_release(archive):
    manifest = json.loads(archive.read("manifest.json"))
    if not isinstance(manifest, dict) or manifest.get("manifest_version") != 3:
        raise ValueError("manifest.json must describe a Manifest V3 extension")
    version = manifest.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,3}", version):
        raise ValueError(f"invalid extension version: {version!r}")
    root = f"v/{version}"
    prefix = root + "/"
    files, names = {}, set()
    for entry in archive.infolist():
        name = entry.orig_filename
        directory = entry.is_dir()
        name = name[:-1] if directory else name
        path_parts(name)
        mode = stat.S_IFMT(entry.external_attr >> 16)
        if mode not in (0, stat.S_IFDIR if directory else stat.S_IFREG):
            raise ValueError(f"unsupported archive entry: {name}")
        if not (name.startswith(prefix) or (directory and name in ("v", root))
                or (not directory and name == "manifest.json")):
            raise ValueError(f"archive entry outside the versioned layout: {name}")
        if name in names:
            raise ValueError(f"duplicate archive entry: {name}")
        names.add(name)
        if not directory:
            files[name] = entry

    def target(name, pattern=False):
        parts = path_parts(name)
        if not name.startswith(prefix) or len(parts) < 3:
            raise ValueError(f"manifest target is outside {prefix}: {name}")
        if pattern and "*" in name:
            expression = re.escape(name).replace(r"\*", ".*")
            if any(re.fullmatch(expression, file) and files[file].file_size for file in files):
                return
        elif name in files and files[name].file_size:
            return
        raise ValueError(f"missing or empty release asset: {name}")

    worker = manifest["background"]["service_worker"]
    target(worker)
    if worker.rsplit("/", 1)[0] != root or not worker.endswith((".js", ".mjs")):
        raise ValueError(f"background.service_worker must be a script directly inside {prefix}")

    popup = manifest["action"]["default_popup"]
    target(popup)
    for asset in ("dashboard.html", "runner/rzn_runner_bg.wasm"):
        target(prefix + asset)
    # Only the isolated offline package has no content-script runtime at all.
    # All other layouts still require every page asset, including dynamically
    # registered scripts absent from the manifest's content_scripts array.
    page_assets = ("contentScript.js", "pageBridge.js", "shadow-dom-instrumentation.js")
    offline = (
        manifest.get("permissions") == ["storage", "alarms"]
        and not any(key in manifest for key in (
            "content_scripts", "host_permissions", "optional_permissions",
            "optional_host_permissions", "externally_connectable", "web_accessible_resources"
        ))
        and manifest.get("content_security_policy") == {
            "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; connect-src 'self'"
        }
        and not any(prefix + name in files for name in page_assets)
    )
    if not offline:
        for asset in page_assets:
            target(prefix + asset)
    with archive.open(files[prefix + "runner/rzn_runner_bg.wasm"]) as wasm:
        if wasm.read(8) != b"\x00asm\x01\x00\x00\x00":
            raise ValueError("invalid WebAssembly module header")

    # Check the same path-bearing fields that the publisher rewrites.
    def targets(value, array=False, pattern=False):
        if array and not isinstance(value, list):
            raise ValueError(f"expected a list of manifest targets: {value!r}")
        for name in value if array else value.values() if isinstance(value, dict) else [value]:
            target(name, pattern)

    for script in manifest.get("content_scripts", []):
        for key in ("js", "css"):
            if key in script:
                targets(script[key], array=True)
    for key in ("icons", "chrome_url_overrides"):
        if key in manifest:
            targets(manifest[key])
    for key in ("action", "browser_action"):
        action = manifest.get(key, {})
        if "default_icon" in action:
            targets(action["default_icon"])
        if "default_popup" in action:
            target(action["default_popup"])
    for key in ("options_page", "devtools_page"):
        if key in manifest:
            target(manifest[key])
    for key, path_key in (("options_ui", "page"), ("side_panel", "default_path")):
        if key in manifest:
            target(manifest[key][path_key])
    if "sandbox" in manifest:
        targets(manifest["sandbox"]["pages"], array=True)
    for resource in manifest.get("web_accessible_resources", []):
        targets(resource["resources"], array=True, pattern=True)
    for rule in manifest.get("declarative_net_request", {}).get("rule_resources", []):
        target(rule["path"])
    return files


def install(archive_path, destination):
    with ZipFile(archive_path) as archive:
        files = validate_release(archive)
        if not destination.name or destination.is_symlink():
            raise ValueError(f"unsafe extension destination: {destination}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        scratch = Path(tempfile.mkdtemp(prefix=".rzn-extension.new.", dir=destination.parent))
        staged, backup = scratch / "staged", scratch / "previous"
        keep_backup = False
        try:
            for name, entry in files.items():
                path = staged / name
                path.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(entry) as src, path.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
            if (destination / "manifest.json").is_file():
                print(f"[INFO] Extension already at {destination}; leaving it untouched.")
                return
            if destination.is_symlink() or (destination.exists() and not destination.is_dir()):
                raise ValueError(f"unsafe extension destination: {destination}")
            if destination.exists():
                if any(child.name != "v" for child in destination.iterdir()) or (destination / "v").is_symlink():
                    raise ValueError(f"refusing to replace nonempty directory without a manifest: {destination}")
                destination.rename(backup)
            try:
                staged.rename(destination)
            except OSError:
                if backup.exists():
                    try:
                        backup.rename(destination)
                    except OSError:
                        keep_backup = True
                        print(f"[ERROR] Previous extension preserved at {backup}", file=sys.stderr)
                raise
            if backup.exists() and any(backup.iterdir()):
                keep_backup = True
                print(f"[INFO] Previous incomplete extension preserved at {backup}")
        finally:
            if not keep_backup:
                shutil.rmtree(scratch)
    print(f"[OK] Extension installed: {destination}")


try:
    install(sys.argv[1], Path(os.path.abspath(sys.argv[2])))
except (BadZipFile, IndexError, KeyError, OSError, RuntimeError, TypeError, ValueError) as error:
    sys.exit(f"[ERROR] Could not install the versioned extension release: {error}")
PYTHON
)

if [ "${1:-}" = "--extension-only" ]; then
  install_extension_release
  exit
fi

case "$(uname -s)" in
  Darwin)
    INSTALL_ROOT=${RZN_RUNTIME_DIR:-"$HOME/Library/Application Support/RZN"}
    CHROME_HOST_DIR=${RZN_BUNDLE_CHROME_HOST_DIR:-"$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"}
    ;;
  Linux)
    INSTALL_ROOT=${RZN_RUNTIME_DIR:-"$HOME/.local/share/RZN"}
    CHROME_HOST_DIR=${RZN_BUNDLE_CHROME_HOST_DIR:-"$HOME/.config/google-chrome/NativeMessagingHosts"}
    ;;
  *)
    echo "[ERROR] Unsupported OS: $(uname -s)" >&2
    exit 1
    ;;
esac

BIN_DIR="$INSTALL_ROOT/bin"
EXT_DIR=${RZN_EXTENSION_DIR:-"$HOME/Downloads/rzn-extension"}
MANIFEST_PATH="$CHROME_HOST_DIR/$HOST_NAME.json"
GLOBAL_BIN_DIR=$(default_global_bin_dir)

for required in \
  "$SCRIPT_DIR/bin/rzn-browser" \
  "$SCRIPT_DIR/bin/rzn-native-host"
do
  if [ ! -e "$required" ]; then
    echo "[ERROR] Missing packaged file: $required" >&2
    exit 1
  fi
done

prepare_supervisor_upgrade
install_extension_release

mkdir -p "$BIN_DIR" "$CHROME_HOST_DIR" "$GLOBAL_BIN_DIR"
echo "[INFO] Installing binaries into: $BIN_DIR"
install_file_atomic "$SCRIPT_DIR/bin/rzn-browser" "$BIN_DIR/rzn-browser"
install_file_atomic "$SCRIPT_DIR/bin/rzn-native-host" "$BIN_DIR/rzn-native-host"
stop_previous_supervisor

if [ -d "$SCRIPT_DIR/skills" ]; then
  echo "[INFO] Installing bundled skills into: $INSTALL_ROOT/skills/builtin"
  guarded_rm_rf "$INSTALL_ROOT/skills/builtin" "$INSTALL_ROOT" "builtin skills"
  mkdir -p "$INSTALL_ROOT/skills/builtin"
  cp -R "$SCRIPT_DIR/skills/." "$INSTALL_ROOT/skills/builtin/"
fi

echo "[INFO] Refreshing bundled workflows/examples into: $INSTALL_ROOT/workflows/builtin"
RZN_RUNTIME_DIR="$INSTALL_ROOT" "$BIN_DIR/rzn-browser" workflow pull --repo-root "$SCRIPT_DIR"

install_bin_entry "$BIN_DIR/rzn-browser" "$GLOBAL_BIN_DIR/rzn-browser"
install_bin_entry "$BIN_DIR/rzn-native-host" "$GLOBAL_BIN_DIR/rzn-native-host"

echo "[INFO] Writing native messaging manifest: $MANIFEST_PATH"
cat > "$MANIFEST_PATH" <<EOF
{
  "name": "$HOST_NAME",
  "description": "RZN Browser Host",
  "path": "$BIN_DIR/rzn-native-host",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$STORE_EXTENSION_ID/",
    "chrome-extension://$EXTENSION_ID/"
  ]
}
EOF

if [ "$(uname -s)" = "Darwin" ]; then
  echo "[INFO] Installing the per-user launchd runtime owner"
  "$BIN_DIR/rzn-browser" supervisor service install --app-base "$INSTALL_ROOT" --restart --json
elif [ "$SUPERVISOR_WAS_RUNNING" = "1" ]; then
  echo "[INFO] Restarting the supervisor with the installed binary"
  if ! "$BIN_DIR/rzn-browser" supervisor ensure-ready >/dev/null 2>&1; then
    echo "[WARN] Supervisor restarted, but the browser bridge is not ready yet." >&2
  fi
fi

echo ""
echo "[OK] Installed RZN Browser"
echo "  - runtime: $INSTALL_ROOT"
echo "  - cli: $GLOBAL_BIN_DIR/rzn-browser"
echo "  - native host: $GLOBAL_BIN_DIR/rzn-native-host"
echo "  - extension: $EXT_DIR"
echo ""
if ! path_contains_dir "$GLOBAL_BIN_DIR"; then
  echo "[WARN] $GLOBAL_BIN_DIR is not on PATH."
  echo "       Add: export PATH=\"$GLOBAL_BIN_DIR:\$PATH\""
  echo ""
fi
echo "Next:"
echo "1. Open chrome://extensions and turn on Developer mode"
echo "2. First install only: click Load unpacked and pick: $EXT_DIR"
echo "   It updates itself every hour; never reload or replace it by hand."
echo "3. Run: rzn-browser supervisor ensure-ready"
