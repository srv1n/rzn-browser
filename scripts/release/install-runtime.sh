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

install_extension_release() {
  ext_dir=${RZN_EXTENSION_DIR:-"$HOME/Downloads/rzn-extension"}
  ext_url=${RZN_EXTENSION_RELEASE_URL:-"https://files.rzn.ai/extension/rzn-extension.zip"}
  if [ -f "$ext_dir/manifest.json" ]; then
    echo "[INFO] Extension already at $ext_dir; it updates itself every hour, leaving it untouched."
    return 0
  fi
  mkdir -p "$(dirname "$ext_dir")"
  ext_tmp=$(mktemp -d)
  ext_staged=$(mktemp -d "$(dirname "$ext_dir")/.rzn-extension.new.XXXXXX")
  echo "[INFO] Downloading $ext_url"
  if ! curl -fsSL "$ext_url" -o "$ext_tmp/rzn-extension.zip" \
    || ! unzip -q "$ext_tmp/rzn-extension.zip" -d "$ext_staged"; then
    rm -rf "$ext_tmp" "$ext_staged"
    echo "[ERROR] Could not download the RZN extension from $ext_url" >&2
    return 1
  fi
  for required in manifest.json background.js dashboard.html; do
    if [ ! -f "$ext_staged/$required" ]; then
      rm -rf "$ext_tmp" "$ext_staged"
      echo "[ERROR] Downloaded extension is incomplete; missing $required" >&2
      return 1
    fi
  done
  rm -rf "$ext_dir"
  mv "$ext_staged" "$ext_dir"
  rm -rf "$ext_tmp"
  echo "[OK] Extension installed: $ext_dir"
}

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

mkdir -p "$BIN_DIR" "$CHROME_HOST_DIR" "$GLOBAL_BIN_DIR"

prepare_supervisor_upgrade

echo "[INFO] Installing binaries into: $BIN_DIR"
install_file_atomic "$SCRIPT_DIR/bin/rzn-browser" "$BIN_DIR/rzn-browser"
install_file_atomic "$SCRIPT_DIR/bin/rzn-native-host" "$BIN_DIR/rzn-native-host"
stop_previous_supervisor

install_extension_release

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
