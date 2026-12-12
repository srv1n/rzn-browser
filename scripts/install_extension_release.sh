#!/usr/bin/env bash
# Install only the published extension, without setting up the desktop runtime.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec sh "$SCRIPT_DIR/release/install-runtime.sh" --extension-only
