#!/bin/bash
set -euo pipefail

echo "===== RZN Browser Setup ====="

# This setup is intentionally "dev-first" to avoid macOS SIGKILL from heavy release builds.
# Override with RZN_SETUP_PROFILE=release if you need release binaries.
PROFILE="${RZN_SETUP_PROFILE:-debug}" # debug | release
SKIP_RUST="${RZN_SETUP_SKIP_RUST:-0}"
SKIP_EXT="${RZN_SETUP_SKIP_EXT:-0}"
SKIP_MANIFEST="${RZN_SETUP_SKIP_MANIFEST:-0}"
INSTALL_GLOBAL_BIN="${RZN_SETUP_INSTALL_GLOBAL_BIN:-0}"
GLOBAL_BIN_DIR="${RZN_SETUP_GLOBAL_BIN_DIR:-}"
GLOBAL_CLI_NAME="${RZN_SETUP_GLOBAL_CLI_NAME:-rzn-browser}"
INSTALL_CODEX_SKILL="${RZN_SETUP_INSTALL_CODEX_SKILL:-${RZN_INSTALL_CODEX_SKILL:-0}}"
CODEX_SKILL_SCOPE="${RZN_SETUP_CODEX_SKILL_SCOPE:-${RZN_INSTALL_CODEX_SKILL_SCOPE:-global}}"

# Use the desktop app's native-host name by default so the CLI/dev loop matches production wiring.
# Override with RZN_NATIVE_HOST_NAME if you intentionally want an isolated manifest.
HOST_NAME="${RZN_NATIVE_HOST_NAME:-com.rzn.browser.broker}"
MANIFEST_NAME="${HOST_NAME}.json"

# Deterministic extension ID derived from extension/src/manifest.base.json "key".
DEFAULT_EXTENSION_ID="bogjdnehdficgkhklinmnbgiiofbamji"
EXTENSION_ID="${RZN_CHROME_EXTENSION_ID:-$DEFAULT_EXTENSION_ID}"

path_contains_dir() {
  local dir="${1:-}"
  [[ -n "$dir" ]] && [[ ":$PATH:" == *":$dir:"* ]]
}

extension_bundles_ready() {
  local target
  for target in chrome edge chromium; do
    if [[ ! -f "extension/dist/$target/manifest.json" ]]; then
      return 1
    fi
  done
  return 0
}

default_global_bin_dir() {
  if [[ -n "$GLOBAL_BIN_DIR" ]]; then
    echo "$GLOBAL_BIN_DIR"
  elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "win32" ]]; then
    echo "$APPDATA\\RZN\\bin"
  elif path_contains_dir "$HOME/.local/bin"; then
    echo "$HOME/.local/bin"
  elif path_contains_dir "$HOME/bin"; then
    echo "$HOME/bin"
  else
    echo "$HOME/.local/bin"
  fi
}

guarded_rm_rf() {
  local target="${1:-}"
  local expected_root="${2:-}"
  local label="${3:-path}"

  if [[ -z "$target" || -z "$expected_root" ]]; then
    echo "[ERROR] Refusing to remove empty $label." >&2
    return 1
  fi
  if [[ "$target" != /* ]]; then
    echo "[ERROR] Refusing to remove non-absolute $label: $target" >&2
    return 1
  fi
  if [[ "$expected_root" != /* ]]; then
    echo "[ERROR] Refusing to remove $label; expected root is not absolute: $expected_root" >&2
    return 1
  fi

  target="${target%/}"
  expected_root="${expected_root%/}"
  if [[ -z "$expected_root" || "$expected_root" == "/" ]]; then
    echo "[ERROR] Refusing to remove $label; expected root is unsafe: $expected_root" >&2
    return 1
  fi
  case "$target" in
    *"/../"*|*"/..")
      echo "[ERROR] Refusing to remove $label containing '..': $target" >&2
      return 1
      ;;
  esac
  case "$target" in
    "$expected_root"/*) rm -rf "$target" ;;
    *)
      echo "[ERROR] Refusing to remove $label outside expected root: $target" >&2
      return 1
      ;;
  esac
}

strip_launch_xattrs() {
  local path="${1:?missing path}"
  if [[ "${RZN_INSTALL_ARTIFACT_SHA256_VERIFIED:-0}" != "1" ]]; then
    return 0
  fi
  if command -v xattr >/dev/null 2>&1; then
    xattr -d com.apple.provenance "$path" 2>/dev/null || true
    xattr -d com.apple.quarantine "$path" 2>/dev/null || true
  fi
}

install_bin_entry() {
  local src="${1:?missing src}"
  local dest="${2:?missing dest}"
  if ln -sfn "$src" "$dest" 2>/dev/null; then
    return 0
  fi
  install_file_atomic "$src" "$dest"
}

install_file_atomic() {
  local src="${1:?missing src}"
  local dest="${2:?missing dest}"
  local dest_dir
  local tmp
  dest_dir="$(dirname "$dest")"
  mkdir -p "$dest_dir"
  tmp="$(mktemp "$dest_dir/.tmp.$(basename "$dest").XXXXXX")"
  cp -f "$src" "$tmp"
  chmod +x "$tmp" 2>/dev/null || true
  strip_launch_xattrs "$tmp"
  mv -f "$tmp" "$dest"
}

prepare_managed_runtime_upgrade() {
  local runtime_root="$1"
  local old_cli="$runtime_root/bin/rzn-browser"
  [[ -x "$old_cli" ]] || return 0

  if "$old_cli" supervisor status --app-base "$runtime_root" --json >/dev/null 2>&1; then
    local service_status
    service_status="$("$old_cli" supervisor service status --app-base "$runtime_root" --json 2>/dev/null || true)"
    if grep -Eq '"supported"[[:space:]]*:[[:space:]]*true' <<<"$service_status" \
      && grep -Eq '"installed"[[:space:]]*:[[:space:]]*true' <<<"$service_status"; then
      return 0
    fi
    echo "[ERROR] A legacy supervisor is running without the managed launchd owner; no runtime files were replaced." >&2
    echo "        Let active workflows finish, run: \"$old_cli\" supervisor shutdown, then rerun setup." >&2
    exit 1
  fi

  local lock_path="$runtime_root/run/rzn-supervisor.lock"
  if [[ -f "$lock_path" ]]; then
    local lock_pid
    lock_pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$lock_path")"
    if [[ -n "$lock_pid" ]] && kill -0 "$lock_pid" 2>/dev/null; then
      echo "[ERROR] A running supervisor could not authenticate with the installed CLI (pid $lock_pid); no runtime files were replaced." >&2
      echo "        Stop it cleanly after confirming no workflow is active, then retry setup." >&2
      exit 1
    fi
  fi
}

if [[ "$PROFILE" != "debug" && "$PROFILE" != "release" ]]; then
  echo "[ERROR] Invalid RZN_SETUP_PROFILE=$PROFILE (expected debug|release)"
  exit 1
fi

echo "Profile: $PROFILE"
echo "Host name: $HOST_NAME"
echo "Extension ID: $EXTENSION_ID"
echo "Install global bin links: $INSTALL_GLOBAL_BIN"
echo "Install Codex skill: $INSTALL_CODEX_SKILL"

if [[ "$OSTYPE" == "darwin"* ]]; then
  # macOS can SIGKILL heavy builds (OOM/resource pressure). Also, we've seen sporadic
  # dependency-ordering failures on highly parallel builds; default to 1 job for setup.
  export CARGO_BUILD_JOBS="${RZN_SETUP_JOBS:-${CARGO_BUILD_JOBS:-1}}"
fi

if [[ "$SKIP_RUST" != "1" ]]; then
  echo "Building Rust components (rzn-native-host + rzn-browser)..."
  build_rust() {
    if [[ "$PROFILE" == "release" ]]; then
      cargo build --release -p rzn-native-host -p rzn-browser
    else
      cargo build -p rzn-native-host -p rzn-browser
    fi
  }

  # Work around sporadic `E0463 can't find crate for phf` build failures by retrying
  # after a clean. This has been observed when build artifacts get into a bad state.
  tmp_log="$(mktemp -t rzn_setup_rust.XXXXXX.log)"
  set +e
  build_rust 2>&1 | tee "$tmp_log"
  rust_status=${PIPESTATUS[0]}
  set -e
  if [[ "$rust_status" != "0" ]]; then
    if grep -q "error\\[E0463\\]: can't find crate for \\`phf\\`" "$tmp_log" 2>/dev/null; then
      echo "[WARN] Rust build hit E0463(phf). Running cargo clean and retrying once..."
      cargo clean
      build_rust
    else
      echo "[ERROR] Rust build failed. Log: $tmp_log"
      exit "$rust_status"
    fi
  fi
else
  echo "[INFO] RZN_SETUP_SKIP_RUST=1: skipping Rust build"
fi

if [[ "$SKIP_EXT" != "1" ]]; then
  if [[ "${RZN_SETUP_FORCE_EXT_BUILD:-0}" != "1" ]] && extension_bundles_ready; then
    echo "[INFO] extension/dist/{chrome,edge,chromium} already exists; skipping extension build"
    echo "       Set RZN_SETUP_FORCE_EXT_BUILD=1 to rebuild"
  else
    if ! command -v bun >/dev/null 2>&1; then
      if extension_bundles_ready; then
        echo "[WARN] bun is not installed; reusing existing extension/dist/{chrome,edge,chromium}"
      else
        echo "[ERROR] bun is required to build the extension, and extension/dist/{chrome,edge,chromium} is incomplete"
        exit 1
      fi
    else
    echo "Building Chrome, Edge, and Chromium extension bundles..."
    cd extension
    if [ -f "bun.lock" ]; then
      echo "Installing extension dependencies (bun install --frozen-lockfile)..."
      bun install --frozen-lockfile
    elif [ ! -d "node_modules" ]; then
      echo "Installing extension dependencies (bun install)..."
      bun install
    else
      echo "Dependencies already installed, skipping bun install."
    fi

    echo "Running bun build for extension..."
    bun run build
    cd ..
    fi
  fi
else
  echo "[INFO] RZN_SETUP_SKIP_EXT=1: skipping extension build"
fi

if [[ "$SKIP_MANIFEST" == "1" ]]; then
  echo "[INFO] RZN_SETUP_SKIP_MANIFEST=1: skipping native host manifest install"
  echo "Done."
  exit 0
fi

# Get absolute path to native host executable
NATIVE_HOST_BUILT_PATH="$(pwd)/target/${PROFILE}/rzn-native-host"
CLI_BUILT_PATH="$(pwd)/target/${PROFILE}/rzn-browser"
if [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "win32" ]]; then
  # Windows needs .exe extension
  NATIVE_HOST_BUILT_PATH="${NATIVE_HOST_BUILT_PATH}.exe"
  CLI_BUILT_PATH="${CLI_BUILT_PATH}.exe"
fi

# Install the native host binary into a stable location outside the repo (recommended on macOS).
# This avoids issues when the repo lives under protected folders (e.g. Downloads) and Chrome
# launches the native host with restricted access.
NATIVE_HOST_INSTALL_DIR=""
if [[ "$OSTYPE" == "darwin"* ]]; then
  NATIVE_HOST_INSTALL_DIR="$HOME/Library/Application Support/RZN/bin"
elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
  NATIVE_HOST_INSTALL_DIR="$HOME/.local/share/rzn/bin"
elif [[ "$OSTYPE" == "msys"* ]] || [[ "$OSTYPE" == "win32" ]]; then
  NATIVE_HOST_INSTALL_DIR="$APPDATA\\RZN\\bin"
fi

NATIVE_HOST_PATH="$NATIVE_HOST_BUILT_PATH"
CLI_PATH="$CLI_BUILT_PATH"
RUNTIME_ROOT_DIR=""
if [ -n "$NATIVE_HOST_INSTALL_DIR" ]; then
  RUNTIME_ROOT_DIR="$(dirname "$NATIVE_HOST_INSTALL_DIR")"
  if [[ "$OSTYPE" == "darwin"* && "$PROFILE" == "release" ]]; then
    prepare_managed_runtime_upgrade "$RUNTIME_ROOT_DIR"
  fi
  echo "Installing native host binary to: $NATIVE_HOST_INSTALL_DIR"
  mkdir -p "$NATIVE_HOST_INSTALL_DIR"
  NATIVE_HOST_PATH="$NATIVE_HOST_INSTALL_DIR/$(basename "$NATIVE_HOST_BUILT_PATH")"
  install_file_atomic "$NATIVE_HOST_BUILT_PATH" "$NATIVE_HOST_PATH"
  if [[ "$OSTYPE" == "darwin"* && "$PROFILE" == "debug" ]]; then
    echo "[INFO] Leaving debug CLI in the repo build dir on macOS."
    echo "       Copied debug binaries under ~/Library/Application Support/RZN/bin can be exec-killed by macOS."
    CLI_PATH="$CLI_BUILT_PATH"
  else
    CLI_PATH="$NATIVE_HOST_INSTALL_DIR/$(basename "$CLI_BUILT_PATH")"
    install_file_atomic "$CLI_BUILT_PATH" "$CLI_PATH"
  fi
  # Only strip downloaded launch metadata after the bootstrapper has verified the artifact checksum.
  if [[ "$OSTYPE" == "darwin"* ]]; then
    strip_launch_xattrs "$NATIVE_HOST_PATH"
    if [[ "$CLI_PATH" == "$NATIVE_HOST_INSTALL_DIR/"* ]]; then
      strip_launch_xattrs "$CLI_PATH"
    fi
  fi
fi

if [[ -n "$RUNTIME_ROOT_DIR" ]]; then
  BUILTIN_WORKFLOWS_DIR="$RUNTIME_ROOT_DIR/workflows/builtin"
  USER_WORKFLOWS_DIR="$RUNTIME_ROOT_DIR/workflows/user"
  INSTALLED_EXTENSION_ROOT="$RUNTIME_ROOT_DIR/extension/dist"
  INSTALLED_EXTENSION_DIR="$INSTALLED_EXTENSION_ROOT/chrome"

  echo "Installing stable extension copies to: $INSTALLED_EXTENSION_ROOT"
  bash "$(pwd)/scripts/install_extension_runtime.sh" "$(pwd)/extension/dist" "$RUNTIME_ROOT_DIR"

  echo "Installing bundled workflows and examples into: $BUILTIN_WORKFLOWS_DIR"
  RZN_RUNTIME_DIR="$RUNTIME_ROOT_DIR" "$CLI_PATH" workflow pull --repo-root "$(pwd)"

  if [[ "$OSTYPE" == "darwin"* && "$PROFILE" == "release" ]]; then
    # The runtime owner is a per-user launchd agent in the user's screen session. A user with
    # no screen session (an SSH-only account) has none: say so and finish the rest, since the
    # browser that would use it runs in that session too.
    if launchctl print "gui/$(id -u)" >/dev/null 2>&1; then
      echo "Installing the per-user launchd runtime owner"
      "$CLI_PATH" supervisor service install --app-base "$RUNTIME_ROOT_DIR" --restart --json
    else
      echo "[WARN] $(id -un) has no screen session on this Mac, so the launchd runtime owner was not"
      echo "       installed. Run make install again from a Terminal in the account whose browser joins the fleet."
    fi
  fi
fi

GLOBAL_BIN_TARGET_DIR=""
if [[ "$INSTALL_GLOBAL_BIN" == "1" ]]; then
  GLOBAL_BIN_TARGET_DIR="$(default_global_bin_dir)"
  echo "Installing PATH-facing binaries to: $GLOBAL_BIN_TARGET_DIR"
  mkdir -p "$GLOBAL_BIN_TARGET_DIR"
  install_bin_entry "$CLI_PATH" "$GLOBAL_BIN_TARGET_DIR/rzn-browser"
  if [[ "$GLOBAL_CLI_NAME" != "rzn-browser" ]]; then
    install_bin_entry "$CLI_PATH" "$GLOBAL_BIN_TARGET_DIR/$GLOBAL_CLI_NAME"
  fi
  install_bin_entry "$NATIVE_HOST_PATH" "$GLOBAL_BIN_TARGET_DIR/rzn-native-host"
fi

echo "Installing native host manifests for Chrome, Chromium, Edge and Brave..."
"$CLI_PATH" native-host install \
  --browser chrome,chromium,edge,brave \
  --native-host-path "$NATIVE_HOST_PATH"

echo "Installed native host registrations:"
"$CLI_PATH" native-host list --browser chrome,chromium,edge,brave || true

if [[ "$INSTALL_CODEX_SKILL" != "0" && -x "$(pwd)/scripts/install_rzn_workflow_builder_skill.sh" ]]; then
  echo "Installing Codex workflow-builder skill (${CODEX_SKILL_SCOPE})..."
  case "$CODEX_SKILL_SCOPE" in
    global|project)
      bash "$(pwd)/scripts/install_rzn_workflow_builder_skill.sh" "--${CODEX_SKILL_SCOPE}" --force
      ;;
    *)
      echo "[WARN] Unsupported RZN_SETUP_CODEX_SKILL_SCOPE=$CODEX_SKILL_SCOPE (expected global|project). Skipping skill install."
      ;;
  esac
fi

echo "===== Setup Complete ====="
echo ""
EXTENSION_HANDOFF_DIR="${INSTALLED_EXTENSION_ROOT:-$(pwd)/extension/dist}/chrome"
echo "IMPORTANT: Next steps to complete setup:"
echo "First install in a browser (Chrome, Brave, Edge; once per browser profile):"
echo "1. Open chrome://extensions (brave://extensions, edge://extensions) and turn on 'Developer mode'."
echo "2. Drag the 'chrome' folder from the Finder window this opened onto that page"
echo "   (or click 'Load unpacked' and pick it): $EXTENSION_HANDOFF_DIR"
echo "3. Verify the extension ID is: $EXTENSION_ID"
echo "4. Quit and reopen the browser so it finds the native host."
echo "Already installed: click the reload arrow on the RZN card in chrome://extensions; the folder"
echo "is updated in place, so nothing needs loading again."
echo ""
# Show the folder instead of making people browse ~/Library: Finder with it selected, and the
# extensions page in Chrome. Only on a Mac with a screen session (not over SSH);
# RZN_SETUP_OPEN_EXTENSION=0 turns it off.
if [[ "$OSTYPE" == "darwin"* && -z "${SSH_CONNECTION:-}" && "${RZN_SETUP_OPEN_EXTENSION:-1}" == "1" \
      && -d "$EXTENSION_HANDOFF_DIR" ]]; then
  open -R "$EXTENSION_HANDOFF_DIR" || true
  if [[ -d "/Applications/Google Chrome.app" ]]; then
    open -a "Google Chrome" "chrome://extensions/" || true
  fi
fi
if [[ "$INSTALL_GLOBAL_BIN" == "1" ]]; then
  echo "Installed CLI/runtime binaries:"
  if [[ "$GLOBAL_CLI_NAME" != "rzn-browser" ]]; then
    echo "  - $GLOBAL_BIN_TARGET_DIR/$GLOBAL_CLI_NAME"
  fi
  echo "  - $GLOBAL_BIN_TARGET_DIR/rzn-browser"
  echo "  - $GLOBAL_BIN_TARGET_DIR/rzn-native-host"
  if ! path_contains_dir "$GLOBAL_BIN_TARGET_DIR"; then
    echo "[WARN] $GLOBAL_BIN_TARGET_DIR is not currently on PATH."
    echo "       Add this to your shell profile:"
    echo "       export PATH=\"$GLOBAL_BIN_TARGET_DIR:\$PATH\""
    echo ""
  fi
fi
echo "Installed workflow directories:"
echo "  - builtin: $BUILTIN_WORKFLOWS_DIR"
echo "  - user: $USER_WORKFLOWS_DIR"
echo "Installed extension directory:"
echo "  - Chrome:   $INSTALLED_EXTENSION_ROOT/chrome"
echo "  - Edge:     $INSTALLED_EXTENSION_ROOT/edge"
echo "  - Chromium: $INSTALLED_EXTENSION_ROOT/chromium"
echo "To run workflows (unified desktop wiring):"
echo "1. Open the target browser. The extension will connect to '$HOST_NAME', causing the browser to launch rzn-native-host."
echo "2. Run a workflow through the local supervisor:"
if [[ "$INSTALL_GLOBAL_BIN" == "1" && "$GLOBAL_CLI_NAME" != "rzn-browser" ]]; then
  echo "   $GLOBAL_CLI_NAME run google search --param search_query=\"rust lang\""
  echo "   # or"
fi
echo "   rzn-browser run google search --param search_query=\"rust lang\""
echo "   # umbrella CLI wrapper: rzn browser run google search --param search_query=\"rust lang\""
echo "3. Installed CLI path:"
echo "   $CLI_PATH"
echo "4. List installed workflows:"
echo "   rzn-browser workflow list google"
echo "5. Refresh bundled workflows/examples later:"
echo "   rzn-browser workflow pull"
echo "6. Import your own workflow JSON:"
echo "   rzn-browser workflow add /path/to/my-workflow.json --system google --name my-flow"
echo "7. Extension folders to load:"
echo "   Chrome:   $INSTALLED_EXTENSION_ROOT/chrome"
echo "   Edge:     $INSTALLED_EXTENSION_ROOT/edge"
echo "   Chromium: $INSTALLED_EXTENSION_ROOT/chromium"
echo "8. Optional: install the bundled Codex workflow-builder skill:"
echo "   bash scripts/install_rzn_workflow_builder_skill.sh --global"
echo "   # or"
echo "   bash scripts/install_rzn_workflow_builder_skill.sh --project"
echo "   # or install it during setup/install:"
echo "   RZN_INSTALL_CODEX_SKILL=1 RZN_INSTALL_CODEX_SKILL_SCOPE=global bash ./install.sh"
echo ""
