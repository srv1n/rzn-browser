---
kind: doc                # doc, proposal, or decision
subject: runner-architect-review            # unique key; the one right name for this document
keywords: []            # search aliases a reader might type instead of the subject
part_of: overview       # subject of the parent document this sits under
describes: []           # coarse repository paths this document explains
status: current         # current, or superseded (then set superseded_by)
code_conformance: not_applicable # once describes lists code, set unverified (or matches with a last_verified stamp)
created: 2026-12-13      # date this document was first written
last_verified:          # date @ commit this document was last checked against code
read_when: "Reviewing the isolated whole-job candidate at af53f6c" # one line: when a reader should open this
skip_when: "Maintaining unrelated browser workflows" # one line: when a reader should look elsewhere
---

# runner-architect-review

**13 December 2026 · Recommendation: accept the offline comparison as fixture evidence. Hold the merge and production cutover.** The CLI and fake fleet run a pinned workflow through one packaged engine. The tests do not establish durable execution after worker loss, live-site support, or release safety.

## Candidate and review boundary

Review local branch was/whole-job-demo at af53f6c8e580de7caf1b15d50e0c8edf84b92736 against 0d2fb520f23e98c1b5375c20c837e8af5d9f46c9. The second repair pass starts after ba95ef5. Main and origin/main remain at the base. Nothing was pushed or installed in a personal profile. The local was/proof-archive branch preserves the proof material independently of the temporary clone.

The cumulative [review patch](../features/extension_runner/architect-review.patch) has SHA-256 3b4985b15bc6af22279c0e7ca6523f048e4f342a3581b9c3fd8d89598aa236f2. Git apply --check succeeded against a separate index at the base; the resulting tree matched the candidate. Do not stack the earlier patches. The [prior evidence](runner-fixture-review.md) describes the first repair pass and the proposed access scope. Its old engine hash is superseded.

## What ran

| Check | Result and limit |
| --- | --- |
| Browser Rust suite | 390 passed, one ignored across browser test binaries, including nested diagnostic projection. Run before the final timing changes. |
| Runner Rust suite | 51 passed including simulated sleep, clock rollback, late dwell and cancellation. |
| Rebuilt demo core | Four filtered Rust and 58 extension checks. These overlap broader suites. |
| Full extension unit suite | 537 passed across 72 files with demo flags. Default: 536 passed and one opt-in native test skipped. |
| Demo Chromium | Three passed in 12.7 s: whole-job comparison, grant isolation and signed catalog fixture. |
| Offline reference Chromium | Four passed in 7.5 s: stale results, inactive dwell, scrolling including recycled rows, and query identity. |
| Exclusions | No real suspend, live sites, actual release ZIP, full browser matrix, new benchmark or daily parity trial. Earlier timing numbers are historical. |

Reproduce in an isolated clone using Make with sccache. Set the browser and package caches as described in the prior evidence. Rebuild with make build-runner-wasm test-whole-job-core. For demo tests export RZN_WHOLE_JOB_DEMO=1 and RZN_PAGE_TEST_BRIDGE_ENABLED=1; run make test-ext-unit and make test-ext-e2e-run with the three specs below. Unset both flags for default units. For reference tests rebuild with demo off, bridge on, RZN_OFFLINE_FIXTURE=1 and RZN_SPIKE_LIVE_REDDIT=0.

```sh
make rust ARGS='test -p rzn-browser'
make rust ARGS='test -p rzn_runner'
# Demo environment, after rebuilding the flagged CLI
make test-ext-e2e-run ARGS='tests/whole-job-demo.spec.ts tests/granted-files.spec.ts tests/public-catalog.spec.ts --workers=1'
# Offline reference environment only
make test-ext-e2e ARGS='tests/wait-timing.spec.ts tests/extension-runner-spike.spec.ts --grep "bounded_scroll_progress|arxiv|stale_to_fresh_or_empty|worker_dwell_inactive_tab" --workers=1'
```

The comparison uses disposable profiles and loopback HTTPS mapped to old.reddit.com. The paired CLI and helper-free fleet produced aaa111 then bbb222 with matching golden fields, isolated replies and zero native step attempts. The spec also checks negative inputs and network destinations. No live read was attempted.

- Workflow SHA-256: 536110a0daa8e5f0b78c46b345071915ee05358c96f4f5ebb29cd738bdcd12d3
- Packaged WASM: 6330fff2a7073234c72f49a410dded24953098e6671c522e3d1097b62d243a1f
- Canonical result: a8234a45b6919be4545b0db0967fb52f893f76e356fb6dc5ec37c9020378d680 (unchanged)

## Decisions for the architect

1. **Worker lifetime and authority (0002, 0010, 0014).** Queue entries and tab authority are memory-only. Expired callbacks now block successors until settlement; a hung callback can block indefinitely. Selection during tab creation cancels adoption. A replacement worker still cannot prove ownership of old tabs, and completion deduplication is bounded. Require an interruption journal, restart tests and reconciliation before authorizing replay or cleanup. Never infer ownership from a matching URL.
2. **Production diagnostics (0026).** Review 9d075f6 and ef70e9a separately. Activity renders safe failure classes, and status, support and logs.tail project known crash/revocation messages. Other log text is withheld. This changes RPC utility and shape. Confirm consumer compatibility and define additional structured events before merge. The projection test is not a full remote-client test.
3. **Timing (0011, 0012, 0029).** cf070bd uses monotonic time with a nondecreasing wall offset; forward adjustments may end work early. Probes share one budget excluding measured pauses. A dwell overrun above 250 ms rejects the attempt after cooldown; it cannot force Chromium to wake on time. An earlier implementation skipped cooldown and failed a regression test. The corrected suite checks both sides of the threshold. Verify actual sleep and wake before treating this as lease proof.
4. **Retention (0015).** 33981b0 serializes granted writes in one worker and checks a shared 200 MiB default. Matching grant identity can delete after expiry but cannot read. There is no automatic sweeper when the identity disappears, cross-worker lock or production grant integration. Pending replies share 512 KiB and eight slots. Require cleanup, quota recovery and revocation evidence.
5. **Distribution and capability.** Fixture outputs have independent keys and directories. Signed catalog variants, script authority and grants remain experimental. The Python installer dependency and published ZIP are unvalidated. Keep native comparison until daily parity. Do not publish: origin/main changes can trigger automatic release.

Tusker has 29 open tasks, including five corrective contracts. Evidence is submitted for review, not automatic acceptance. The docs check passes; the full check still reports the two pre-existing skill provenance errors. The human gate WAS-G-0001 remains open and too generic. Require the exact signed-out, disposable-profile read scope in the prior evidence before any external trial. No authorization for writes, shared jobs, publication or native retirement is inferred.

## Daily-use follow-up · b3d21c6

The archive and patch above cover af53f6c, not this subsequent local branch commit. A read-only scan of installed JSON manifests with steps found 117 built-ins and 29 user workflows. Counting explicit execute_javascript actions yielded 91 and 29 respectively. Of the built-ins, 114 matched a same-named repository file byte for byte. Verify bing/images_download, reddit/dm and linkedin/whoami against their installed revisions before claiming parity. No user manifest content was copied or executed.

The new supervisor returns worker_interrupted with outcome unknown on same-profile worker replacement rather than forwarding to a different worker. Transient local queue capabilities no longer persist like desktop broker sessions. Cached replies last through the original deadline plus the reconnect window. This is bounded interruption handling, not durable recovery or a deduplication ledger. Six Rust demo checks, 538 flagged extension tests and one Chromium comparison passed. Worker replacement was exercised by a simulated bridge test, not a forced browser crash. The whole-job resolver still supports one pinned guest read. Retain native execution pending approved daily examples and trust validation.
