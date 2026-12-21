---
title: "Testing"
subject: testing
keywords: [tests, validation, smoke, proof]
part_of: overview
kind: doc
lifecycle: current
code_conformance: unverified
read_when: "You need to select a check or report proof."
skip_when: "You need to change behavior. Open architecture first."
---

# Testing

## Choose a check

| Change | Check |
| --- | --- |
| Rust code | `make test` or `make rust ARGS='test -p <crate>'` |
| Extension TypeScript | `make test-ext-unit ARGS='src/example.test.ts'` |
| Browser extension behavior | `make test-ext-e2e` |
| Action schema or generated types | `make schema-check` |
| Workflow JSON | Strict validation and one safe smoke run |
| Native-host files and registration | `make doctor` |

Use the smallest check that can fail if the change breaks. Then run the wider
check that the change can affect.

## What each check proves

```mermaid
flowchart LR
  a["focused source check"] --> b["full source check"]
  b --> c["installed artifact check"]
  c --> d["live browser check"]
  d --> e["human acceptance"]
```

Each level proves more and assumes the level before it. Do not claim a level
you did not run.

`make test` does not prove Chrome, the native host, a signed-in site, or an
installed artifact. `make doctor` checks local files and registration; it does
not perform a browser action. Playwright uses local test pages. Native-host
smoke is opt-in. The fleet smoke script is not a substitute for browser proof.

## Layers

- Rust unit and integration tests run through `cargo` via `make test` and
  `make rust ARGS='test -p <crate>'`.
- Extension unit tests use Vitest under Bun: `make test-ext-unit`.
- Playwright end-to-end suites live in `extension/tests/e2e/` and run through
  `make test-ext-e2e`. They drive a persistent Chromium context against local
  fixtures in `extension/tests/fixtures/` and cover frame routing, content
  actions, DOM snapshots, extraction, and multi-workflow concurrency.
- `workflows/<system>/*.test.mjs` harnesses exercise selector robustness and
  state transitions for a pack.

## Whole-job cutover checks (was/whole-job)

Production builds leave `RZN_PAGE_TEST_BRIDGE_ENABLED` off. The browser test build enables
the bridge to inspect jobs, tabs and delivery. Both use the same extension WASM executor.
Use `make test-ext-unit ARGS='src/manifestGeneration.test.ts'` to check the production
manifest and absence of test hooks. A bridge build is never an install candidate.

Set `RZN_BASE_BROWSER_BIN` to the independent 0d2fb52 CLI with its companion host and
extension. With that baseline, `make test-ext-e2e` enables both native jobs and parity.
Use `RZN_RELEASE_DIR` for the separate package-load checks. `make test-parity` builds
in a private output folder and compares the same fixture inputs, including file outputs.
The catalog inventory needs the owner’s workflow root; never include its contents in reports.

Physical sleep is a separate release check. Only opt in with `RZN_E2E_MAC_SLEEP=1`
when the owner is ready to suspend the Mac. A normal green suite does not prove wake behavior.

## Whole-job comparison

Use `RZN_BASE_BROWSER_BIN=/absolute/path/to/base/target/debug/rzn-browser make test-parity`
with the CLI, native host and test-enabled extension built together at
`0d2fb52`. Install the Playwright browser first with `make test-ext-e2e-install`
if the cache is empty. The candidate build uses a new private extension
directory. Do not replace an executable while a suite is using it.

Each side gets its own Chrome profile, supervisor, native manifest and
loopback service. Compare the original manifest bytes, canonical output and
artifact hashes. Browser identities are verified before normalizing profile
IDs. The result JSON and inventory table are Playwright attachments. The
write fixture counts actual POSTs, including after cancellation and worker
interruption. A loopback success does not prove a live account or real sleep.

## Runtime proof

Build and load the exact extension bundle before a browser smoke. Check the
native host. Run a read-only workflow before a write workflow.

Record the exact command, exit status, and useful error text. State whether a
failure is in changed code, host setup, browser state, or an unrelated
baseline.

## Proof boundary

Keep these claims separate:

1. Focused source check.
2. Full source check.
3. Installed artifact check.
4. Live browser check.
5. Human acceptance.

Do not call a focused green test a release or listening gate.
