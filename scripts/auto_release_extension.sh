#!/usr/bin/env bash
# Publishes the extension whenever extension code on origin/main differs from the published
# release, so every browser on the self-updating folder (~/Downloads/rzn-extension) gets it
# within the hour. Run by launchd every 10 minutes on the release Mac
# (`make install-auto-release`); safe to run by hand.
#
# - Builds in its own worktree at origin/main, never in the working checkout, so nobody's
#   uncommitted edits ship and nobody's checkout is moved.
# - Compares the commit named in the public latest.json with origin/main over the paths that
#   go into the release (extension/, crates/rzn_runner/). No change: nothing happens.
# - Runs the extension unit tests first; a red run publishes nothing and is retried only when
#   main moves again.
# - Signs with the repo's release key (RZN_RELEASE_KEY) and uploads with this user's wrangler login.
set -euo pipefail

REPO="${RZN_AUTO_RELEASE_REPO:-$(cd "$(dirname "$0")/.." && pwd -P)}"
STATE="${RZN_AUTO_RELEASE_STATE:-$HOME/Library/Application Support/rzn-release}"
TREE="$STATE/rzn-browser"
LOG="$STATE/auto-release.log"
LATEST_URL="${RZN_RELEASE_LATEST_URL:-https://files.rzn.ai/extension/latest.json}"
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export RZN_RELEASE_KEY="${RZN_RELEASE_KEY:-$REPO/.secrets/extension-release/ed25519.private.pem}"

mkdir -p "$STATE"
exec >>"$LOG" 2>&1
say() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

# One run at a time.
LOCK="$STATE/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [[ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]]; then rmdir "$LOCK"; mkdir "$LOCK"; else exit 0; fi
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

git -C "$REPO" fetch -q origin main
target="$(git -C "$REPO" rev-parse origin/main)"
released="$(curl -fsS "$LATEST_URL?t=$(date +%s)" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("commit",""))' || true)"
if [[ -z "$released" ]]; then say "cannot read the released commit from $LATEST_URL; trying again next run"; exit 0; fi
if ! git -C "$REPO" cat-file -e "$released^{commit}" 2>/dev/null; then say "released commit $released unknown here; publishing $target";
elif git -C "$REPO" diff --quiet "$released" "$target" -- extension crates/rzn_runner; then exit 0
fi
if [[ -f "$STATE/failed" && "$(cat "$STATE/failed")" == "$target" ]]; then exit 0; fi

say "extension changed since ${released:0:12}; releasing ${target:0:12}"
if [[ ! -d "$TREE/.git" && ! -f "$TREE/.git" ]]; then
  git -C "$REPO" worktree add -q --detach "$TREE" "$target"
  # Warm dependencies, cloned copy-on-write from the working checkout.
  [[ -d "$REPO/extension/node_modules" ]] && cp -c -R "$REPO/extension/node_modules" "$TREE/extension/node_modules"
else
  git -C "$TREE" checkout -q --detach "$target"
  git -C "$TREE" reset -q --hard "$target"
  git -C "$TREE" clean -qfd -- extension crates/rzn_runner
fi

if ! (cd "$TREE/extension" && bun install --frozen-lockfile >/dev/null && bun x vitest run >"$STATE/last-tests.log" 2>&1); then
  say "unit tests failed at ${target:0:12}; nothing published (see $STATE/last-tests.log)"
  echo "$target" >"$STATE/failed"
  osascript -e 'display notification "Extension tests failed on main; nothing published." with title "RZN release"' >/dev/null 2>&1 || true
  exit 0
fi
rm -f "$STATE/failed"

if (cd "$TREE" && make release-extension); then
  say "published ${target:0:12}"
else
  say "release failed at ${target:0:12}; retrying next run"
fi
