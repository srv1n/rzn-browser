# RZN Browser Automation Makefile

.PHONY: help build build-release build-rust build-rust-release build-ext build-ext-edge build-ext-chromium build-ext-release clean codebasezip logs-clear logs-follow logs-show test test-dom test-dom-units ads-smoke dev setup install reload-ext rust \
	test-ext-unit test-setup-ext-sync test-ext-e2e-install test-ext-e2e-run test-ext-e2e \
	test-release-extension test-release-install \
	index sg-find-stream sg-guards context-snippets agent-run agent-validate scope scope-q reducers-index invariants schema-check \
	plugins-keygen plugins-build-rzn-browser-macos plugins-verify bundle-macos-share \
	release x-export-threads

RZN_BROWSER ?= rzn-browser
SCCACHE ?= $(shell command -v sccache 2>/dev/null)

ifneq ($(CI),true)
ifeq ($(strip $(SCCACHE)),)
$(error sccache is required for Rust builds; install it and ensure it is on PATH)
endif

# Every recipe, including recipes that call helper scripts, inherits this wrapper.
export RUSTC_WRAPPER := $(SCCACHE)
else
# CI runners have no sccache; override the wrapper from .cargo/config.toml.
export RUSTC_WRAPPER :=
endif

# Default target
help:
	@echo "RZN Browser Automation - Development Commands"
	@echo ""
	@echo "Build Commands:"
	@echo "  make build         - Fast development build (debug Rust + Chrome extension)"
	@echo "  make build-release - Optimized Rust + supported Chromium extension targets"
	@echo "  make build-rust    - Build debug Rust components"
	@echo "  make build-rust-release - Build optimized Rust components"
	@echo "  make build-ext     - Build Chrome extension"
	@echo "  make build-ext-edge - Build Edge extension"
	@echo "  make build-ext-chromium - Build Chromium extension"
	@echo "  make build-ext-release - Build supported Chromium extension targets"
	@echo "  make rust ARGS='check -p <crate>' - Run a focused Cargo command through Make"
	@echo "  make clean         - Clean all build artifacts"
	@echo "  make codebasezip   - Create dated lean source ZIP for external code review"
	@echo ""
	@echo "Extension Commands:"
	@echo "  make reload-ext    - Reload the browser extension"
	@echo "  make dev           - Build extension in watch mode"
	@echo ""
	@echo "Logging Commands:"
	@echo "  make logs-clear    - Clear all log files"
	@echo "  make logs-follow   - Follow current log in real-time"
	@echo "  make logs-show     - Display current log"
	@echo "  make logs-view     - Advanced log viewer with filters"
	@echo "  make logs-archive  - Archive old log files"
	@echo "  make stop-logd     - Stop the logging daemon"
	@echo ""
	@echo "Testing Commands:"
	@echo "  make test          - Run all Rust tests"
	@echo "  make ads-smoke     - Ads packs live smoke lane (selector-drift check; exits non-zero on degraded output)"
	@echo "  make schema-check  - Verify actions schema ↔ generated types"
	@echo "  make test-ext-unit [ARGS='path'] - Run extension Vitest tests"
	@echo "  make test-whole-job-core - Exercise both transports and WASM with stubbed page steps"
	@echo "  make test-whole-job-demo - Exercise native and fleet jobs on loopback"
	@echo "  make test-setup-ext-sync - Verify canonical runtime extension sync"
	@echo "  make test-release-extension VERSION=1.2.3 - Build and validate the exact release extension path"
	@echo "  make test-release-install - Verify release installer upgrades and legacy-path refresh"
	@echo "  make test-ext-e2e  - Build + run extension Playwright e2e"
	@echo ""
	@echo "DOM Testing Commands:"
	@echo "  make test-dom      - Run DOM-focused Rust tests"
	@echo "  make test-dom-units - Run DOM unit tests only"
	@echo ""
	@echo "Setup Commands:"
	@echo "  make install       - Release install (CLI + native host + Chrome/Edge/Chromium extension bundles)"
	@echo "  make setup         - Dev setup (debug-first, lighter local wiring)"
	@echo "  make release VERSION=1.2.3 - Sync versions, tag v1.2.3, and push it so GitHub Actions publishes the release"
	@echo "  make release-extension [DRY_RUN=1] - Build, sign and upload the Chrome extension zip + latest.json"
	@echo "  make install-auto-release - launchd job: publish the extension whenever main changes it (every 10 min)"
	@echo "  make doctor        - Validate local wiring (sock/manifest)"
	@echo "  make run W=...     - Run a workflow via CLI factory"
	@echo "  make x-export-threads HANDLE=... [WINDOW=week|month|custom] [SINCE=YYYY-MM-DD UNTIL=YYYY-MM-DD] [MODE=live|top] [LIMIT=10] [DOWNLOAD=1]"
	@echo "  make skill-run CMD=... - Run a skill wrapper with normalized envelope"
	@echo "  make apple-ads-keyword-recs ADAM_ID=... ADGROUP_ID=... Q=... [STOREFRONT=us]"
	@echo "  make apple-ads-portal-report REPORT_TYPE=... START=... END=... [ORG_ID=...] [CAMPAIGN_ID=...]"
	@echo "  make appstore-snapshot TERM=... [COUNTRY=us]"
	@echo ""
	@echo "Plugin Bundle Commands (rznapp install-from-file loop):"
	@echo "  make plugins-keygen - Generate .secrets/plugin-signing keys"
	@echo "  make plugins-build-rzn-browser-macos - Build signed rzn-browser ZIP (macos_universal)"
	@echo "  make plugins-verify ZIP=... PUB=... - Verify bundle ZIP (signature + sha256)"
	@echo "  make bundle-macos-share - Build friend-share ZIP (includes extension + install scripts)"
	@echo ""
	@echo "Scoped Context Commands:"
	@echo "  make scope         - Build docs/index map+context+indexes"
	@echo "  make scope-q Q=... - Quick query across scoped files"
	@echo "  make sg-guards     - Guardrails (schema DDL outside migrations)"
	@echo "  make agent-run     - Prepare an agent run (shortlist)"
	@echo "  make agent-validate - Validate changes vs shortlist + guards"

# Fast local build: debug Rust and Chrome only.
build: build-rust build-ext
	@echo "✅ Development build complete!"

# Production/release build: optimized Rust and supported Chromium targets.
build-release: build-rust-release build-ext-release
	@echo "✅ Release build complete!"

# Ensure rzn_logd is running
ensure-logd:
	@if ! pgrep -x rzn_logd > /dev/null; then \
		echo "🚀 Starting rzn_logd..."; \
		./target/release/rzn_logd > /dev/null 2>&1 & \
		sleep 1; \
		echo "✅ rzn_logd started"; \
	else \
		echo "✅ rzn_logd already running"; \
	fi

# Build Rust components for local development.
build-rust:
	@echo "🦀 Building debug Rust components..."
	RZN_LOG_ENABLED=1 cargo build -p rzn-browser -p rzn-native-host

# Build optimized Rust components for distribution.
build-rust-release:
	@echo "🦀 Building release Rust components..."
	RZN_LOG_ENABLED=1 cargo build --release -p rzn-browser -p rzn-native-host

# Build the Chrome extension for local development.
.PHONY: build-ext-browser-proof
build-ext-browser-proof:
	cd extension && RZN_PAGE_TEST_BRIDGE_ENABLED=1 RZN_OFFLINE_FIXTURE=0 RZN_STANDALONE_FIXTURE=0 RZN_DOCUMENT_CAPTURE=0 bash build.sh chrome "$${RZN_EXTENSION_PROOF_ROOT:?}"

.PHONY: build-ext-production-proof
build-ext-production-proof:
	cd extension && RZN_PAGE_TEST_BRIDGE_ENABLED=0 RZN_OFFLINE_FIXTURE=0 RZN_STANDALONE_FIXTURE=0 RZN_DOCUMENT_CAPTURE=0 RZN_BUILD_SIGNATURE=20261214T010203Z bash build.sh chrome "$${RZN_EXTENSION_PROOF_ROOT:?}"

build-ext:
	@echo "🌐 Building Chrome extension..."
	cd extension && bun install --frozen-lockfile && bun run build:chrome

build-ext-edge:
	@echo "🌐 Building Edge extension..."
	cd extension && bun install --frozen-lockfile && bun run build:edge

build-ext-chromium:
	@echo "🌐 Building Chromium extension..."
	cd extension && bun install --frozen-lockfile && bun run build:chromium

# Build every supported browser extension target for distribution.
build-ext-release:
	@echo "🌐 Building supported Chromium extensions..."
	cd extension && bun install --frozen-lockfile && bun run build

# Run extension unit tests, optionally scoped with ARGS='src/foo.test.ts'.
test-ext-unit:
	@echo "🧪 Running extension unit tests..."
	cd extension && bun x vitest run $(ARGS)

# By hand before every catalog publish: each live workflow passes a server job's checks, and a person has
# looked at every click, submit and request in its scripts (docs/system/release.md).
.PHONY: check-live-workflows
check-live-workflows:
	cd extension && bun x vitest run src/runner/liveCatalog.test.ts --disable-console-intercept

test-setup-ext-sync:
	@echo "🧪 Verifying extension release install..."
	bash scripts/test_install_extension_release.sh

# Real launchd crash/hang recovery in a temporary profile; requires a clean macOS login.
.PHONY: test-supervisor-owner
test-supervisor-owner:
	python3 scripts/test_supervisor_owner_macos.py

test-release-extension:
	@if [ -z "$(VERSION)" ]; then \
		echo "Usage: make test-release-extension VERSION=1.2.3"; \
		exit 2; \
	fi
	@echo "🧪 Building and validating release extension v$(VERSION)..."
	python3 scripts/release/build_release_artifacts.py --version "$(VERSION)" --extension-only

test-release-install:
	@echo "🧪 Verifying release installer upgrades..."
	bash scripts/release/test_install_verification.sh

# Install Playwright browsers for extension e2e
test-ext-e2e-install:
	@echo "🧩 Installing Playwright Chromium (and deps) for e2e..."
	cd extension && bun x playwright install --with-deps chromium

# Run Playwright e2e against built extension
test-ext-e2e-run:
	@echo "🧪 Running extension e2e (Playwright)..."
	cd extension && bun x playwright test --project=chromium-extension --reporter=line $(ARGS)

# Convenience target: build extension and run e2e
test-ext-e2e: export RZN_PAGE_TEST_BRIDGE_ENABLED := 1
test-ext-e2e: export RZN_E2E_NATIVE_JOBS := 1
# A separately built base stack enables the actual side-by-side comparisons.
ifneq ($(strip $(RZN_BASE_BROWSER_BIN)),)
test-ext-e2e: export RZN_E2E_PARITY := 1
endif
test-ext-e2e: build-rust build-ext test-ext-e2e-install test-ext-e2e-run
	@echo "✅ Extension e2e complete"

# One controlled extraction over both transports. Build before Playwright install
# so the installer uses the repository's pinned browser revision even on a clean clone.
.PHONY: build-runner-wasm test-whole-job-core test-whole-job-demo
build-runner-wasm:
	@$(MAKE) rust ARGS='build -p rzn_runner --target wasm32-unknown-unknown --release'
	wasm-bindgen --target web --omit-default-module-path --out-dir extension/src/runner/pkg target/wasm32-unknown-unknown/release/rzn_runner.wasm

test-whole-job-demo: export RZN_E2E_NATIVE_JOBS := 1
test-whole-job-core test-whole-job-demo: export RZN_PAGE_TEST_BRIDGE_ENABLED := 1
test-whole-job-core: build-ext
	@$(MAKE) rust ARGS='build -p rzn-browser -p rzn-native-host'
	@$(MAKE) rust ARGS='test -p rzn-browser -p rzn-native-host'
	@$(MAKE) test-ext-unit ARGS='src/runner src/fleet/jobs.test.ts src/fleet/boot.test.ts'

test-whole-job-demo: test-whole-job-core
	@$(MAKE) test-ext-e2e-install
	@$(MAKE) test-ext-e2e-run ARGS='tests/whole-job-native.spec.ts tests/whole-job-restart.spec.ts tests/extension-fleet-job.spec.ts --workers=1'

# Compare independent stacks against loopback. Never substitute the current
# binary for the baseline, even if the base build is missing.
.PHONY: test-parity
PARITY_WORKERS ?= 1
test-parity:
	@test -x "$(RZN_BASE_BROWSER_BIN)" || { echo "Set RZN_BASE_BROWSER_BIN to the 0d2fb52 CLI with its matching host and extension"; exit 1; }
	@$(MAKE) build-rust
	@proof=$$(mktemp -d "$${TMPDIR:-/tmp}/rzn-parity.XXXXXX") || exit 1; \
	 RZN_EXTENSION_PROOF_ROOT="$$proof" $(MAKE) build-ext-browser-proof || exit 1; \
	 RZN_TEST_BUNDLE="$$proof/dist/chrome" RZN_E2E_NATIVE_JOBS=1 RZN_E2E_PARITY=1 $(MAKE) test-ext-e2e-run ARGS='tests/whole-job-daily.spec.ts tests/write-once.spec.ts tests/whole-job-cli.spec.ts tests/action-coverage.spec.ts tests/whole-job-native.spec.ts tests/whole-job-home.spec.ts --workers=$(PARITY_WORKERS)'

# Verify generated action types match schema
schema-check:
	@node scripts/check-actions-schema.js

# Run e2e using Chrome channel (uses separate temp profile, not your main profile)
test-ext-e2e-chrome: build-ext
	@echo "🧪 Running extension e2e with Chrome channel..."
	cd extension && RZN_PW_CHANNEL=chrome bun x playwright test --project=chromium-extension --reporter=line

# Phase 2 done: enhanced actions e2e
	@echo "🎉 Phase 2 validation complete"

# Generate dev signing keys used for local install-from-file
plugins-keygen:
	@echo "🔑 Generating plugin signing keypair..."
	cargo run -p rzn_plugin_devkit -- keygen --out .secrets/plugin-signing

# Build a signed rzn-browser bundle for rznapp "Install from file..."
# Notes:
# - This repo builds the supervisor CLI (`rzn-browser`) and native messaging host
#   (`rzn-native-host`) so the browser toolchain is developed and released together.
plugins-build-rzn-browser-macos:
	@echo "📦 Building rzn-browser plugin ZIP (macos_universal)..."
	@KEY_PATH="$${RZN_PLUGIN_SIGNING_KEY:-.secrets/plugin-signing/ed25519.private}"; \
	if [ ! -f "$$KEY_PATH" ] && [ -f "../rznapp/.secrets/plugin-signing/ed25519.private" ]; then \
		KEY_PATH="../rznapp/.secrets/plugin-signing/ed25519.private"; \
	fi; \
	if [ ! -f "$$KEY_PATH" ]; then \
		echo "[ERROR] Missing signing key at $$KEY_PATH"; \
		echo "       Run: make plugins-keygen"; \
		echo "       Or set: RZN_PLUGIN_SIGNING_KEY=/path/to/ed25519.private"; \
		exit 1; \
	fi; \
	cargo build --release -p rzn-browser; \
	cargo build --release -p rzn-native-host; \
	RZN_BROWSER_BIN_MACOS="$(PWD)/target/release/rzn-browser" \
	RZN_NATIVE_HOST_BIN_MACOS="$(PWD)/target/release/rzn-native-host" \
	cargo run -p rzn_plugin_devkit -- build \
		--config scripts/plugins/config/rzn-browser.json \
		--platform macos_universal \
		--key "$$KEY_PATH" \
		--out dist/plugins

plugins-verify:
	@if [ -z "$(ZIP)" ] || [ -z "$(PUB)" ]; then \
		echo "Usage: make plugins-verify ZIP=dist/plugins/.../rzn-browser-...zip PUB=.secrets/plugin-signing/ed25519.public"; \
		exit 1; \
	fi
	cargo run -p rzn_plugin_devkit -- verify --zip "$(ZIP)" --public "$(PUB)"

# Build a shareable macOS bundle for friends (extension + native host + CLI + setup scripts).
bundle-macos-share:
	@echo "📦 Building macOS friend-share bundle..."
	@bash scripts/package_macos_arm64_bundle.sh

OUTPUT_DIR ?= artifacts

# Package only source/config files for external code review.
# Optional: make codebasezip OUTPUT_DIR=/tmp
codebasezip:
	@bash scripts/package-code-for-architect.sh --output-dir "$(OUTPUT_DIR)"

# Clean build artifacts
clean:
	@echo "🧹 Cleaning build artifacts..."
	cargo clean
	rm -rf extension/dist
	rm -rf logs/*.log

# Development mode for extension
dev:
	@echo "👨‍💻 Starting extension development mode..."
	cd extension && bun x vite

# Clear logs
logs-clear:
	@echo "🧹 Clearing logs..."
	@rm -rf logs/*.log
	@if [ -f ~/rzn_build.log ]; then \
		mv ~/rzn_build.log ~/rzn_build.log.$(date +%Y%m%d_%H%M%S); \
		echo "✅ Archived rzn_build.log"; \
	fi
	@./scripts/logger.sh clear

# Follow logs
logs-follow:
	@if [ -f ~/rzn_build.log ]; then \
		echo "📊 Following unified log (Ctrl+C to stop)..."; \
		tail -f ~/rzn_build.log; \
	else \
		./scripts/logger.sh follow; \
	fi

# Show current log
logs-show:
	@if [ -f ~/rzn_build.log ]; then \
		cat ~/rzn_build.log; \
	else \
		./scripts/logger.sh show; \
	fi

# Archive old logs
logs-archive:
	@echo "📦 Archiving old logs..."
	@mkdir -p logs/archive
	@if [ -f ~/rzn_build.log.old ]; then \
		mv ~/rzn_build.log.old logs/archive/rzn_build_$(date +%Y%m%d_%H%M%S).log; \
		echo "✅ Archived old log"; \
	fi
	@find logs -name "*.log" -mtime +7 -exec mv {} logs/archive/ \;
	@echo "✅ Logs archived"

# Advanced log viewer
logs-view:
	@./scripts/view-logs.sh -h

# Run all tests
test:
	@echo "🧪 Running Rust tests..."
	cargo test

# Focused Rust checks/tests/runs. Example: make rust ARGS='test -p rzn_plan'.
rust:
	@if [ -z "$(strip $(ARGS))" ]; then \
		echo "Usage: make rust ARGS='<cargo subcommand and arguments>'"; \
		exit 2; \
	fi
	@cargo $(ARGS)

# Full setup (dev-first defaults; avoids heavy release builds unless you ask for them)
setup:
	@echo "📦 Running setup..."
	bash ./setup.sh

# Install release artifacts into stable locations and expose the CLI on PATH.
install:
	@echo "📦 Running install (release + global CLI wiring)..."
	bash ./install.sh

release:
	@if [ -z "$(VERSION)" ]; then \
		echo "Usage: make release VERSION=1.2.3 [RELEASE_PUSH=0] [RELEASE_SKIP_CHECKS=1]"; \
		exit 1; \
	fi
	@echo "🏷️ Preparing release v$(VERSION)..."
	bash ./scripts/release/release.sh "$(VERSION)"

# Publish the extension on its own: a launchd job on this Mac runs
# scripts/auto_release_extension.sh every 10 minutes and releases whenever extension code on
# origin/main differs from the published release. launchd may not read ~/Downloads, so the job
# runs from its own GitHub clone, script copy and release-key copy under AUTO_RELEASE_STATE.
.PHONY: install-auto-release uninstall-auto-release
AUTO_RELEASE_LABEL := ai.rzn.extension-autorelease
AUTO_RELEASE_PLIST := $(HOME)/Library/LaunchAgents/$(AUTO_RELEASE_LABEL).plist
AUTO_RELEASE_STATE := $(HOME)/Library/Application Support/rzn-release
install-auto-release:
	@mkdir -p "$(HOME)/Library/LaunchAgents" "$(AUTO_RELEASE_STATE)"
	@test -d "$(AUTO_RELEASE_STATE)/rzn-browser/.git" || git clone -q "$$(git remote get-url origin)" "$(AUTO_RELEASE_STATE)/rzn-browser"
	@test -d "$(AUTO_RELEASE_STATE)/rzn-browser/extension/node_modules" || cp -c -R extension/node_modules "$(AUTO_RELEASE_STATE)/rzn-browser/extension/node_modules"
	@install -m 600 .secrets/extension-release/ed25519.private.pem "$(AUTO_RELEASE_STATE)/release-key.pem"
	@install -m 755 scripts/auto_release_extension.sh "$(AUTO_RELEASE_STATE)/auto_release_extension.sh"
	@printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' \
	  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' \
	  '<plist version="1.0"><dict>' \
	  '<key>Label</key><string>$(AUTO_RELEASE_LABEL)</string>' \
	  '<key>ProgramArguments</key><array><string>/bin/bash</string><string>$(AUTO_RELEASE_STATE)/auto_release_extension.sh</string></array>' \
	  '<key>StartInterval</key><integer>600</integer>' \
	  '<key>RunAtLoad</key><true/>' \
	  '</dict></plist>' > "$(AUTO_RELEASE_PLIST)"
	@launchctl bootout gui/$$(id -u)/$(AUTO_RELEASE_LABEL) 2>/dev/null || true
	launchctl bootstrap gui/$$(id -u) "$(AUTO_RELEASE_PLIST)"
	@echo "auto-release installed; log: $(HOME)/Library/Application Support/rzn-release/auto-release.log"

uninstall-auto-release:
	launchctl bootout gui/$$(id -u)/$(AUTO_RELEASE_LABEL) 2>/dev/null || true
	rm -f "$(AUTO_RELEASE_PLIST)"

# Publish the Chrome extension for the join page and the self-updater (open-pool spec 4.4):
# dist/release/{rzn-extension/,rzn-extension.zip,latest.json}, signed, then uploaded to R2.
# DRY_RUN=1 builds and signs only. See extension/scripts/release.ts.
.PHONY: release-extension
release-extension:
	cd extension && DRY_RUN=$(DRY_RUN) bun scripts/release.ts check-clean
	cd extension && bun scripts/release.ts ensure-key
	$(MAKE) build-ext
	cd extension && DRY_RUN=$(DRY_RUN) bun scripts/release.ts publish

# Validate local native-host wiring for primary Chromium-family browsers.
doctor:
	@$(RZN_BROWSER) native-host doctor --browser chrome
	@$(RZN_BROWSER) native-host doctor --browser edge
	@$(RZN_BROWSER) native-host doctor --browser chromium

# Run a workflow via the CLI factory path (pipe)
# Usage: make run W=workflows/google/google-search.json PARAMS='--param search_query="rust lang"'
run:
	@if [ -z "$(W)" ]; then \
		echo "Usage: make run W=path/to/workflow.json [PARAMS='...']"; \
		exit 1; \
	fi
	@cargo run -p rzn-browser -- run "$(W)" $(strip $(PARAMS))

# Run workflow skill wrapper (normalized JSON envelope)
# Usage: make skill-run CMD=amazon_search ARGS='--query "wireless mouse"'
skill-run:
	@if [ -z "$(CMD)" ]; then \
		echo "Usage: make skill-run CMD=<amazon_search|amazon_product|appstore_search|appstore_details|g2_search|g2_product|capterra_search|capterra_product|etsy_search|etsy_listing|apple_ads_keyword_recs|apple_ads_keyword_suggest|apple_ads_portal_report|appstore_search_snapshot> [ARGS='...']"; \
		exit 1; \
	fi
	@./skills/amazon-appstore-workflows/scripts/run_workflow.sh "$(CMD)" $(ARGS)

# One-command skill targets (no env setup)
# Usage: make amazon-search Q="wireless mouse"
amazon-search:
	@if [ -z "$(Q)" ]; then \
		echo "Usage: make amazon-search Q=\"<search query>\""; \
		exit 1; \
	fi
	@./skills/amazon-search/scripts/run.sh --query "$(Q)" $(ARGS)

# Usage: make amazon-product URL="https://www.amazon.com/dp/B07FZ8S74R"
amazon-product:
	@if [ -z "$(URL)" ]; then \
		echo "Usage: make amazon-product URL=\"<amazon product url>\""; \
		exit 1; \
	fi
	@./skills/amazon-product/scripts/run.sh --product-url "$(URL)" $(ARGS)

# Usage: make appstore-search Q="notion"
appstore-search:
	@if [ -z "$(Q)" ]; then \
		echo "Usage: make appstore-search Q=\"<app query>\""; \
		exit 1; \
	fi
	@./skills/appstore-search/scripts/run.sh --query "$(Q)" $(ARGS)

# Usage: make appstore-details ID="1232780281"
appstore-details:
	@if [ -z "$(ID)" ]; then \
		echo "Usage: make appstore-details ID=\"<app id>\""; \
		exit 1; \
	fi
	@./skills/appstore-details/scripts/run.sh --app-id "$(ID)" $(ARGS)

# Usage: make g2-search Q="project management"
g2-search:
	@if [ -z "$(Q)" ]; then \
		echo "Usage: make g2-search Q=\"<search query>\""; \
		exit 1; \
	fi
	@./skills/g2-search/scripts/run.sh --query "$(Q)" $(ARGS)

# Usage: make g2-product URL="https://www.g2.com/products/notion/reviews"
g2-product:
	@if [ -z "$(URL)" ]; then \
		echo "Usage: make g2-product URL=\"<g2 product url>\""; \
		exit 1; \
	fi
	@./skills/g2-product-details-reviews/scripts/run.sh --product-url "$(URL)" $(ARGS)

# Usage: make capterra-search Q="crm"
capterra-search:
	@if [ -z "$(Q)" ]; then \
		echo "Usage: make capterra-search Q=\"<search query>\""; \
		exit 1; \
	fi
	@./skills/capterra-search/scripts/run.sh --query "$(Q)" $(ARGS)

# Usage: make capterra-product URL="https://www.capterra.com/p/.../"
capterra-product:
	@if [ -z "$(URL)" ]; then \
		echo "Usage: make capterra-product URL=\"<capterra product url>\""; \
		exit 1; \
	fi
	@./skills/capterra-product-details-reviews/scripts/run.sh --product-url "$(URL)" $(ARGS)

# Usage: make etsy-search Q="leather wallet"
etsy-search:
	@if [ -z "$(Q)" ]; then \
		echo "Usage: make etsy-search Q=\"<search query>\""; \
		exit 1; \
	fi
	@./skills/etsy-search/scripts/run.sh --query "$(Q)" $(ARGS)

# Usage: make etsy-listing URL="https://www.etsy.com/listing/..."
etsy-listing:
	@if [ -z "$(URL)" ]; then \
		echo "Usage: make etsy-listing URL=\"<etsy listing url>\""; \
		exit 1; \
	fi
	@./skills/etsy-listing-details-reviews/scripts/run.sh --listing-url "$(URL)" $(ARGS)

# Usage: make apple-ads-keyword-recs ADAM_ID="123" ADGROUP_ID="456" Q="budget app" STOREFRONT="us"
apple-ads-keyword-recs:
	@if [ -z "$(ADAM_ID)" ] || [ -z "$(ADGROUP_ID)" ] || [ -z "$(Q)" ]; then \
		echo "Usage: make apple-ads-keyword-recs ADAM_ID=\"<adam id>\" ADGROUP_ID=\"<adgroup id>\" Q=\"<keyword seed>\" [STOREFRONT=\"us\"]"; \
		exit 1; \
	fi
	@./skills/apple-ads-keyword-recs/scripts/run.sh --adam-id "$(ADAM_ID)" --adgroup-id "$(ADGROUP_ID)" --query "$(Q)" $(if $(STOREFRONT),--storefront "$(STOREFRONT)",) $(ARGS)

# Usage: make apple-ads-portal-report REPORT_TYPE="campaigns" START="2026-02-01" END="2026-02-15" ORG_ID="123"
apple-ads-portal-report:
	@if [ -z "$(REPORT_TYPE)" ] || [ -z "$(START)" ] || [ -z "$(END)" ]; then \
		echo "Usage: make apple-ads-portal-report REPORT_TYPE=\"<report type>\" START=\"<YYYY-MM-DD>\" END=\"<YYYY-MM-DD>\" [ORG_ID=\"<org id>\"] [CAMPAIGN_ID=\"<campaign id>\"]"; \
		exit 1; \
	fi
	@./skills/apple-ads-portal-report/scripts/run.sh --report-type "$(REPORT_TYPE)" --start-date "$(START)" --end-date "$(END)" $(if $(ORG_ID),--organization-id "$(ORG_ID)",) $(if $(CAMPAIGN_ID),--campaign-id "$(CAMPAIGN_ID)",) $(ARGS)

# Usage: make appstore-snapshot TERM="budget app" COUNTRY="us"
appstore-snapshot:
	@if [ -z "$(TERM)" ]; then \
		echo "Usage: make appstore-snapshot TERM=\"<search term>\" [COUNTRY=\"us\"]"; \
		exit 1; \
	fi
	@./skills/appstore-search-snapshot/scripts/run.sh --term "$(TERM)" $(if $(COUNTRY),--country "$(COUNTRY)",) $(ARGS)

# Ads packs smoke lane (ADI-T-0004): run each ads pack at a small cap and validate
# its manifest against schema/ads-manifest.json + a per-source field baseline.
# Exits non-zero on empty / schema-invalid / degraded output, so a site changing
# its markup (selector drift) fails loudly. Suggested cadence: daily (scheduled)
# and before a release. Needs Chrome + the RZN extension (live runs).
# The offline schema/field checks run with no browser via:
#   cargo test -p rzn_core --test ads_smoke_test --test ads_manifest_contract
ads-smoke:
	@cargo build -q -p rzn_core --bin ads-smoke
	@fail=0; \
	echo "🔎 Meta Ad Library (keyword) smoke..."; \
	rzn-browser run meta_ad_library search --param query=shoes --param country=US --param cap=5 2>&1 | ./target/debug/ads-smoke - || fail=1; \
	echo "🔎 Google Ads Transparency smoke..."; \
	rzn-browser run google_ads_transparency search --param advertiser=Nike --param cap=5 2>&1 | ./target/debug/ads-smoke - || fail=1; \
	exit $$fail

# Reload extension (requires extension ID)
reload-ext:
	@echo "🔄 Reloading extension..."
	@echo "Note: This requires manual reload in chrome://extensions/"
	@echo "1. Open chrome://extensions/"
	@echo "2. Find 'RZN'"
	@echo "3. Click the refresh button"
	@open -a "Google Chrome" "chrome://extensions/"

# Stop logging daemon
stop-logd:
	@echo "🛑 Stopping rzn_logd..."
	@pkill -x rzn_logd || true
	@echo "✅ rzn_logd stopped"

# ============ DOM Testing Targets ============

# Run the maintained DOM-focused Rust tests
test-dom: test-dom-units
	@echo "✅ DOM test suite complete!"

# Run DOM unit tests only
test-dom-units:
	@echo "🦀 Running DOM unit tests..."
	@cargo test --package rzn_plan --test dom_integration_test -- --test-threads=1

# DOM validation workflow
dom-validate: build-rust test-dom-units
	@echo "✅ DOM validation complete!"

# ============ Scoped Context: Index / Guards / Agent Flow ============

SHELL := /bin/bash

index:
	@mkdir -p docs/index
	@./scripts/gen-tree.sh > docs/index/TREE.md
	@DEPTH=$${DEPTH:-3} ./scripts/gen-tree.sh $$DEPTH > docs/index/TREE_DEPTH_$$DEPTH.md
	@rg -n --hidden -S \
		-e "chrome\\.runtime\\.onMessage|chrome\\.runtime\\.sendMessage|chrome\\.tabs\\.sendMessage|window\\.postMessage|__rznExecuteStep|captureEnhancedDOMSnapshot|dispatch\\(|createSlice\\(|builder\\.addCase|serde_json|tokio|mpsc|websocket|postMessage" \
		--glob '!target/**' --glob '!extension/dist/**' --glob '!node_modules/**' \
		| tee docs/index/HOTSPOTS.rg >/dev/null
	@echo "✅ Wrote docs/index/TREE.md and HOTSPOTS.rg"

sg-find-stream:
	@if command -v sg >/dev/null 2>&1; then \
		sg -p scripts/ast-grep/streaming/find_ts_runtime_listeners.yaml || true; \
		sg -p scripts/ast-grep/streaming/find_rust_runtime_emits.yaml || true; \
	else \
		rg -n "chrome\\.runtime\\.onMessage|window\\.addEventListener\\([^)]*message|port\\.onMessage|browser\\.runtime\\.onMessage" extension/src || true; \
		rg -n "send_message|emit|post_message|mpsc|tokio|serde_json" crates || true; \
	fi

sg-guards:
	@STRICT=$${STRICT:-0} bash -lc './scripts/sg-guards.sh'

context-snippets:
	@./scripts/gen-context.sh

reducers-index:
	@./scripts/gen-reducers-index.sh

invariants:
	@./scripts/gen-invariants.sh

agent-run:
	@./scripts/agent/agent-run.sh

agent-validate:
	@./scripts/agent/agent-validate.sh

scope: index context-snippets reducers-index invariants
	@./scripts/scope.sh

scope-q:
	@./scripts/scope-q.sh "$$Q"
