# Whole-job demonstration · 12 December 2026

The four-task comparison below is the original milestone. For subsequent tests, the 10 closed tickets and the cumulative private patch, use [overnight evidence](OVERNIGHT-PROOF.md).

**Chromium fixture passed on macOS.** The real CLI bridge and a helper-free personal fleet profile independently extracted the same two ordered threads from a loopback HTTPS page. Each accepted job invoked the packaged WASM once. Neither attempted a native step. No live Reddit read, general account isolation, write, daily parity, cutover or release is established.

## WAS-T-0020 · Preflight and network evidence

The implementation started on the private branch `was/whole-job-demo` at `0d2fb520f23e98c1b5375c20c837e8af5d9f46c9`. The separate clone has no remote. The publisher in `scripts/auto_release_extension.sh` compares the published commit against **origin/main** over `extension/` and `crates/rzn_runner/`. Keep this experiment off main. No publisher change, merge, push or release. The original Bing edits were left alone.

The [19-file patch](whole-job-demo.patch) includes all new sources via intent-to-add. The generated binary diff passed `git apply --check` against both the original checkout and its unchanged index before replacement. Apply only in a separate unpublished checkout at the base. The test bridge and broad host permissions require a disposable profile. There is no demo update source: the worker asserted the updater was null. Both the native host name and temporary registration are demo-only.

| Input or output | SHA-256 |
| --- | --- |
| Patch | `93e2c406230a64517146e94783882902b543402f0cee774a3c3938fcc011f0ab` |
| Canonical packaged reddit/listing | `536110a0daa8e5f0b78c46b345071915ee05358c96f4f5ebb29cd738bdcd12d3` |
| WASM read from disk and both workers | `9aa2af0a0234172fc0bd1b68c6268e5d79ce5d7ea730edbdc3f0ca025a5f2336` |
| Canonical status, output and null error, both routes | `a8234a45b6919be4545b0db0967fb52f893f76e356fb6dc5ec37c9020378d680` |

Sanitized Chromium NetLog, launch through close, closure 7.8 s run. Separate temporary homes and profiles, no proxy, old.reddit.com mapped to loopback, other names blocked. No RZN production, software updater, catalog or workflow download request. TCP attempts were limited to the two loopback listeners.

| Launch | Observed fixture requests |
| --- | --- |
| CLI, signed out | One listing and favicon on the HTTPS fixture. No fleet connection |
| Fake personal fleet | Poll, one listing and favicon, one result each for fleet-demo and three deliberate denials |
| CLI, WASM removed from a copy | No fixture request or TCP attempt |

Chromium itself attempted clients2.google.com and accounts.google.com at startup. Both failed in each launch. android.clients.google.com also failed in the first two launches. NetLog recorded a UDP connect to `[2001:4860:4860::8888]:443` but zero UDP send events. This is browser evidence, not a machine-wide packet capture. Raw NetLogs were deleted with the temporary profiles.

## WAS-T-0001, WAS-T-0003 and WAS-T-0017 · Comparison

Both used the unchanged listing with subreddit NewParents and limit 25. Both fetched exactly `/r/NewParents/top/?t=all&limit=25&after=`. The test checks the full golden object independently and then compares the two results.

| Route | Trace and recipient |
| --- | --- |
| CLI | Chromium launched the host, confirmed its port and registered one target matching the extension origin and ID. `local-demo` → `native-host-d1c8b08a-40f2-4ffd-ae3f-82f24cc8f720` → reply on port epoch 1. CLI verified the terminal job ID, workflow, status and digest. Zero fleet results |
| Personal fleet | After CLI disconnect, zero supervisor targets. While the page was held, poll reported `fleet-demo` active, capacity zero and no result. After release, one authenticated POST to `/v1/fleet/jobs/fleet-demo/result` with matching job and run IDs. No native confirmation or whole-job frames |

Golden `rzn.items/v2` feed, null cursor: `reddit:thread:aaa111` then `reddit:thread:bbb222`. For each ID the test checked item type, thread kind, title, canonical URL, author ID/name/URL, publication timestamp (2025-12-03 00:00 UTC), community ID/name/URL, domain, link, self and adult flags, score 42 and 7 comments. See `extension/tests/whole-job-demo.spec.ts` in the patch for the exact objects.

- An extension page trying to submit a native job received `native_port_required`. Wrong digest on either route returned `workflow_digest_mismatch`. A replacement manifest and caller-supplied callback each returned `invalid_job` only to their own fleet result path. Missing WASM returned `RUNNER_WASM_LOAD_FAILED`. No negative job invoked the engine or reached the listing. The digest, replacement, callback and missing-module checks observed no new work tab.
- The first CLI retry evaluated the worker before chrome.runtime existed. Polling for API and build readiness resolved that race. The older zero-target timeout and earlier Crashpad 1100 were separate observations; the original timeout cause was not isolated.
- A subsequent run received two fleet posts. Completion cleared the active job before its first POST settled, allowing a check-in to retry the held result. The runner now keeps delivery active through acknowledgement and guards overlapping flush and interrupt. A regression test overlaps all three.

## Reproduce in the isolated clone

```sh
export PLAYWRIGHT_BROWSERS_PATH=/tmp/was-cdn BUN_INSTALL_CACHE_DIR=/tmp/was-buncache
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
export RZN_WHOLE_JOB_DEMO=1 RZN_PAGE_TEST_BRIDGE_ENABLED=1
make test-whole-job-core
make test-ext-e2e-run ARGS='tests/whole-job-demo.spec.ts --workers=1'
```

Core: 2 Rust and 54 extension tests passed. Focused Chromium: 1 passed. Additional checks: `make rust ARGS='test -p rzn_contracts'` (40 passed), `make test-ext-unit ARGS='src/fleet'` (178 passed, overlaps core), `make rust ARGS='test -p rzn-browser -p rzn-native-host'` (426 passed, one installed-catalog test ignored; includes bridge epoch fencing). Rust used Make and sccache.

## Closure · 12 December 2026

WAS-T-0020, 0001, 0003 and 0017 closed against the isolated commit aa7c60f2d987d62de7c7552ac6eba73a7cf6e5de. The original vault recorded the tested Git object via a detached worktree. Main did not move. The patch above reconstructs this milestone only.

Seven reference cases passed in 10.4 s with the normal catalog and runner spike active. These include worker interruption, missing helper, extraction, watchdog and cancellation. Use the same cache and bridge environment above with:

    RZN_SPIKE_LIVE_REDDIT=0 RZN_WHOLE_JOB_DEMO=0 RZN_OFFLINE_FIXTURE=1 make test-ext-e2e ARGS='tests/extension-runner-spike.spec.ts tests/extension-fleet-job.spec.ts'

The offline flag keeps the helper name private and updater disabled. Rebuild the demo before returning to the comparison. Rechecked contracts, transport, fleet, core and comparison at the closure commit. The two incompatible Tusker skill installations are separate from the passing ticket checks. This is fixture evidence only.
