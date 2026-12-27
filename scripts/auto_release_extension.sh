#!/usr/bin/env bash
# Publishes the extension whenever extension code on origin/main differs from the published
# release, so every browser on the self-updating folder (~/Downloads/rzn-extension) gets it
# within the hour. Run by launchd every 10 minutes on the release Mac
# (`make install-auto-release`); safe to run by hand.
#
# - Builds in its own clone of GitHub, checked out at origin/main, never in a working checkout,
#   so nobody's uncommitted edits ship. The clone, a copy of this script and of the release key
#   live in ~/Library/Application Support/rzn-release: macOS does not let a launchd job read
#   ~/Downloads, where the working checkout is. `make install-auto-release` sets them up.
# - Compares the commit named in the public latest.json with origin/main over the paths that
#   go into the release (`paths` below; without the extension's tests). No change: nothing happens.
# - Runs the extension unit tests first; a red run publishes nothing, notifies, and is not
#   retried until main moves again. Each test gets 60 s: this Mac is often busy, and at the
#   default 5 s sound tests timed out.
# - Signs with the copied release key (RZN_RELEASE_KEY) and uploads with this user's `cf` login (`cf auth login`).
set -euo pipefail

STATE="${RZN_AUTO_RELEASE_STATE:-$HOME/Library/Application Support/rzn-release}"
TREE="$STATE/rzn-browser"
LOG="$STATE/auto-release.log"
LATEST_URL="${RZN_RELEASE_LATEST_URL:-https://files.rzn.ai/extension/latest.json}"
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export RZN_RELEASE_KEY="${RZN_RELEASE_KEY:-$STATE/release-key.pem}"

mkdir -p "$STATE"
exec >>"$LOG" 2>&1
say() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

# RELEASE_SOURCE_PATHS in extension/scripts/release.ts; release.test.ts compares the two.
paths=(
  'extension'
  'crates/rzn_runner'
  ':(glob)workflows/*/policies/*.json'
  'workflows/linkedin/linkedin_open.json'
  'workflows/linkedin/linkedin_posts.json'
  'workflows/linkedin/linkedin_whoami.json'
  'workflows/reddit/reddit-whoami.json'
  'workflows/x/x_whoami.json'
  'workflows/web/web_page.json'
  'workflows/x/x_open.json'
  'workflows/reddit/reddit-thread.json'
)

# One run at a time.
LOCK="$STATE/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [[ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]]; then rmdir "$LOCK"; mkdir "$LOCK"; else exit 0; fi
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

if [[ ! -d "$TREE/.git" ]]; then say "no clone at $TREE; run make install-auto-release"; exit 1; fi
git -C "$TREE" fetch -q origin main
target="$(git -C "$TREE" rev-parse origin/main)"
released="$(curl -fsS "$LATEST_URL?t=$(date +%s)" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("commit",""))' || true)"
if [[ -z "$released" ]]; then say "cannot read the released commit from $LATEST_URL; trying again next run"; exit 0; fi
if ! git -C "$TREE" cat-file -e "$released^{commit}" 2>/dev/null; then
  say "released commit $released unknown here; publishing $target"
elif git -C "$TREE" diff --quiet "$released" "$target" -- "${paths[@]}" \
  ':(exclude)extension/tests' ':(exclude,glob)extension/**/*.test.ts'; then
  exit 0
fi
if [[ -f "$STATE/failed" && "$(cat "$STATE/failed")" == "$target" ]]; then exit 0; fi

say "extension changed since ${released:0:12}; releasing ${target:0:12}"
git -C "$TREE" checkout -q --detach "$target"
git -C "$TREE" reset -q --hard "$target"

if ! (cd "$TREE/extension" && bun install --frozen-lockfile >/dev/null && bun x vitest run --testTimeout 60000 >"$STATE/last-tests.log" 2>&1); then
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
