---
kind: doc                # doc, proposal, or decision
subject: runner-fixture-review            # unique key; the one right name for this document
keywords: []            # search aliases a reader might type instead of the subject
part_of: overview       # subject of the parent document this sits under
describes: []           # coarse repository paths this document explains
status: current         # current, or superseded (then set superseded_by)
code_conformance: not_applicable # once describes lists code, set unverified (or matches with a last_verified stamp)
created: 2026-12-13      # date this document was first written
last_verified:          # date @ commit this document was last checked against code
read_when: "Reviewing whole-job fixture coverage" # one line: when a reader should open this
skip_when: "Changing unrelated workflows" # one line: when a reader should look elsewhere
---

# What the extension runner fixture proves

The extension ran the same pinned Reddit listing for a local CLI and a helper-free fake fleet. Both produced the two expected items in order. This is a loopback test. It establishes neither live-site access nor release readiness.

## 13 December 2026 — review correction

The overnight count was tracker state, not acceptance. All ten historical closures need review. Five additional repair contracts cover the unit baseline, diagnostics, output isolation, polling and sleep. No live approval, deployment, migration or native retirement follows from this evidence.

The tested branch is **was/whole-job-demo** at `ba95ef5`, based on `0d2fb52`. Keep it off main: extension and runner changes on origin/main trigger automatic publication. The original checkout now has the local branch. The earlier overnight patch still represents f3da3a1. The cumulative review-repair.patch in docs/features/extension_runner has SHA-256 `5eba5082e7d6f611320ecf31bfb0eb25acac323525eb78ba94085470c80bfce0`. Applying it to a private index at the base reproduced the branch tree.

### Reproduction and results

Use a disposable profile and the fixture Make targets in the isolated checkout. The cached run set PLAYWRIGHT_BROWSERS_PATH=/tmp/was-cdn, BUN_INSTALL_CACHE_DIR=/tmp/was-buncache, CARGO_PROFILE_DEV_DEBUG=0 and CARGO_INCREMENTAL=0. The demo uses RZN_WHOLE_JOB_DEMO=1 and RZN_PAGE_TEST_BRIDGE_ENABLED=1.

- WAS-T-0025: unfiltered `make test-ext-unit` initially failed two cancellation cases. The harness needed the guard map. A second run exposed out-of-order credential checks. After both fixes the default suite passed 532 with one native test skipped. With a demo-enabled CLI and flags, 533 passed across 72 files with zero skips. A default CLI rejects demo-job; rebuild through Make before the flagged suite.
- WAS-T-0020/0027: existing dist/chrome tree hash before and after both builds: `6a78c56fc8f051bf04e207203b1e8c48dc286fb701dc0b90f6226ca0e5731b12` (sorted relative paths, NUL and binary SHA-256 per file). Manifest key hash prefixes: existing 1e693d47, whole-job bb0fd607, offline 79f40c06. Test bundles live under extension/.build/{whole-job-demo,offline-fixture}/dist/chrome. No fresh release build or installer proof.
- WAS-T-0001/0003/0017: `make test-whole-job-core` passed 4 Rust and 58 extension checks. Then `make test-ext-e2e-run ARGS='tests/whole-job-demo.spec.ts --workers=1'` passed once in 12.8 seconds. The combined ticket command is `make test-whole-job-demo` including browser installation. A stubbed WASM test is not a browser comparison.
- Chromium confirmed the paired host. local-demo and fleet-demo went to separate requesters, one invocation each for the compared listing and zero native steps. Ordered golden IDs: aaa111, bbb222. Bad digest and missing module cases failed before work. Local sockets were loopback only; fleet routes were poll and job results, no catalog or updater. Chromium startup hostnames and UDP connect attempts appeared, with zero UDP bytes sent. Missing-module profile: no sockets.
- Workflow SHA-256: `536110a0daa8e5f0b78c46b345071915ee05358c96f4f5ebb29cd738bdcd12d3`. WASM: `5e15ecaec6a553d14d37d8475d0a94e4c729b1683b6b03d85c6687dca9905525`. Canonical result: `a8234a45b6919be4545b0db0967fb52f893f76e356fb6dc5ec37c9020378d680`.
- WAS-T-0002/0028: default polls ignore orphan server metadata but respect local holds. Demo queues fence expired work and wait for settlement before dispatch. A stuck callback can still block capacity. Restart recovery, orphan tabs, duplicate retention and activation during creation remain open (0010).
- WAS-T-0006/0015: public-catalog and granted-files Chromium specs passed (2). Only preapproved variants and account separation were tested. Pending results now share 512 KiB including keys and JSON overhead, at most eight entries. Expired grant cleanup, aggregate file quota, diagnostic usefulness and redaction across logs.tail, status and exports remain open. Grants, script authority and catalog are fixture-only.
- WAS-T-0011/0012: offline build with demo off, bridge on, RZN_OFFLINE_FIXTURE=1 and RZN_SPIKE_LIVE_REDDIT=0. Four Chromium cases passed: stale_to_fresh_or_empty and worker_dwell_inactive_tab in extension-runner-spike, bounded_scroll_progress and arxiv in wait-timing. No new benchmark, universal 250 ms bound, suspend proof, cumulative unique item count or worker-loss guarantee.

### Proposed scope for WAS-G-0001 — not approved

The generic gate is insufficient. Require explicit approval for one read of `https://old.reddit.com/r/NewParents/top/?t=all&limit=25&after=` via the local CLI and extension, signed out in a new disposable profile. No account, cookies imported from another profile, follow-up pagination, fleet submission, writes or challenge bypass. Stop on login, challenge or off-scope redirect. The human gate remains open; this proposal grants no access.
