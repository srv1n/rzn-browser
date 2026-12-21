> **13 December correction:** The closure count below is historical. All ten were reopened for review. See [current verification and gaps](../../system/runner-fixture-review.md).

# Extension runner · 12 December 2026 · overnight evidence

**10 of 24 closed in Tusker.** The four demo tasks plus queueing, inactive tabs, dwell, wait inventory, signed-out data revisions and fixture privacy. Of the 14 open tickets, five have partial implementation or experiments (0004, 0007, 0009, 0021, 0023). Nine remain downstream. This is fixture proof, not daily parity or release readiness.

**Recovery:** private clone /tmp/rzn-was-demo, branch was/whole-job-demo, no remote, HEAD f3da3a127da3e28c636b5c34167af06913939a23. [Cumulative patch](overnight.patch) SHA-256 2c5c85baba8cbc5189fedf5f778f1a910acb703ad71debbe64cbb00e02464497 spans 90 paths from 0d2fb520f23e98c1b5375c20c837e8af5d9f46c9. git diff --check and git apply --check passed at the original base. Use only in a fresh isolated clone at that base, never on top of the earlier patch. The original four-task patch remains separate.

**Next decisions:** WAS-G-0001 covers only WAS-T-0021 A3. No live site or account was used. A live read needs explicit site, route and account scope. Server reconciliation needs separately scoped backend work. Release and updater testing require a separate distribution decision. No native deletion. Tusker records checks reported at tested Git objects, not independent machine receipts.

All implementation commits are local to the private demo branch, based on 0d2fb520. No publication or main-branch runtime changes. No product rollout is implied. The first four tasks are closed at aa7c60f2; see [demo evidence](DEMO-PROOF.md).

## Browser capability · WAS-T-0021 · c1da27f

The packaged, fixed DOM operation returned Feed | LinkedIn policy fixture, Fixture feed, Fixture Author and 2026-12-03T12:00:00Z under the historical script policy on a loopback page. Inline script and dynamic string evaluation failed. Neither experiment attached the debugger. No live site support established.

The second experiment found the early Fetch and XHR in the owned document. No clone in its child frame. The unrelated top-level tab cloned its response despite being excluded from the job result. The same-origin redirect outside the approved route contributed its response to that result. Closing the session disarmed the retained document, but a new document again cloned a response. **Defer early capture.** Passing here means the test reproduced the limitation.

Run the demo build with both flags set and make test-ext-e2e ARGS='tests/linkedin-csp-eval.spec.ts tests/x-capture-no-debugger.spec.ts'. Two policy cases passed in 6.2 s, four separate legacy comparisons excluded by build mode. The initial harness selected an onboarding tab; it now resolves the fixture page by exact URL.

## Versioned installer · WAS-T-0004 · ced43b0

Both make test-setup-ext-sync and make test-release-install passed against local ZIPs and fake binaries, with network and platform tools stubbed. Unix desktop and standalone consumers accept the same versioned manifest and reject missing worker, missing WASM and misdirected assets. A complete install remains untouched. A failed validation preserves previous files. The first install needs Python 3. No release published or installed on a real machine. Real Chrome standalone startup, optional permissions and other operating systems are unproven.

## Write contract · WAS-T-0023 · f09062f

make rust ARGS='test -p rzn_contracts' passed 42 tests. Added checks distinguish possible autosave, unclassified operations and single delivery, and reject late receipts for mismatched attempts. Contract types only. No backend changes or crash proof. The backend still needs durable acknowledged intent, sweep handling and reconciliation before enabling writes.

## Waiting and queueing · WAS-T-0011, WAS-T-0002

At d1f5a49, 49 runner tests and 185 fleet tests passed. Fake time selects 15/20/25 s with 250 ms overshoot, exercises equal and invalid bounds, interrupts dwell, drops a running read with no checkpoint, checks document identity on restart and verifies no repeated write on delayed wake. Synthetic operations only. The worker can report an interruption; no automatic write recovery.

The CLI queue comparison passed in 16.4 s. The native port reconnected at epoch 3 with one confirmed target. While the first listing response was held, the second job stayed queued. A duplicate submission did not start another run. Cancellation and expiry survived reconnect and neither opened the listing. First and second returned the golden hash in order. The helper-free fleet advertised zero slots while occupied. The same browser route was available on reconnect; this test does not cover another browser replacing it. The browser run preceded the extra per-site startup cap, which is covered in the 185 unit tests. No write-capable server was contacted.

After using a real account.status extension message before inspecting test hooks, the offline reference build passed seven fleet, X and LinkedIn browser regressions (two other build cases skipped), plus eight spike and timing cases (paired run separate). The browser checked stale vs fresh, empty, blocked, partial and timeout, cancellation and inactive dwell on local and fleet source contexts with a test step transport; it did not exercise a real account. The separate fleet browser test stopped the worker mid-job and observed interrupted delivery on restart. Two fixture pilots verified scroll stop reasons and requested query identity.

## Queue and recipient checks · c53bcdf

On top of ea5fe25 and ec0d639: 427 browser/native-host Rust tests passed; one installed-catalog test ignored. Two feature-specific route tests separately proved no owner on explicit backpressure and no reconnect to the wrong worker. Queue scope is in memory and cannot survive supervisor replacement. Fleet tests: 212 passed. With a stored pause, the deterministic dispatch timeline was a1, b1, c1, a2, b2, a3; p1 resumed when the pause expired. Admission reserves another site's slot even during startup. A simultaneous local admission defeated a pending poll; a known safe read was returned, two offers created at most one holder, and single-delivery jobs were refused. This is a read-only fixture contract, not evidence of write-capable backend reservation.

The first simulated-peer check lacked profile and worker identity after tightening route selection. Supplying those in the framed ping restored the check. make test-whole-job-core passed 4 Rust and 57 extension tests. Chromium passed in 8.2 s, using one inactive tab across three local reads, the original two golden items, equal hashes and no non-loopback transport. The same listing on the fleet route ran once without a helper. A typed draft triggered blocked browser autofill lookups in the first trial; the isolated run now disables autofill server communication and uses an editable document.

WAS-T-0015 partial: stale poll and stale 403 responses discarded; reflected errors removed; held output retried without rerunning; sign-out cancels the slot and purges pending data. Projection strips artifacts, credentials outside the allowed shape and debug data before hashing; malformed row identities fail. This does not establish file grants, full support-export coverage or user-visible deletion and retention across every surface.

## Work tab ownership · WAS-T-0010 · 8063dbd

Chromium event recording in whole-job-demo.spec.ts, 10.8 s pass. Beginning with a personal foreground tab and a matching-site background listing with an unsaved editable draft: local-demo created inactive A, queue-first and queue-second reused A with zero activations or closes. Manual selection of A made it personal. The next run created inactive B. The user closed B. Another run created inactive C. Recorded events in order: create A, activate A (user), create B, close B (user), create C. Totals: 3 created, 2 reuses, 0 automatic focus changes, 0 unexpected closes. A stayed selected and the original draft remained intact. Each read returned the expected hash. Five CLI page operations, one separate fleet listing, zero native step attempts. Only loopback sockets, no UDP sends. Both routes loaded WASM 5e15ecaec6a553d14d37d8475d0a94e4c729b1683b6b03d8… (full digest recorded below).

43 tab unit cases passed, including changed account, dirty state, challenge, lost ownership, idle count and expiration, and Home fallback restrictions. Offline fleet/X/LinkedIn regression suite: 7 passed, 2 demo-only cases excluded. The switch to a real wake message also prevented an early worker probe failure in the expanded harness.

Tab comparison digests: WASM 5e15ecaec6a553d14d37d8475d0a94e4c729b1683b6b03d85c6687dca9905525. Canonical result sha256:a8234a45b6919be4545b0db0967fb52f893f76e356fb6dc5ec37c9020378d680. Workflow sha256:536110a0daa8e5f0b78c46b345071915ee05358c96f4f5ebb29cd738bdcd12d3.

## Scoped instrumentation · WAS-T-0009 · 935a2bc

With both demo flags and RZN_DOCUMENT_CAPTURE=1, the separate opt-in build removed automatic scripts. The initial test reached 90 s without a useful stack. The same build passed with Playwright API tracing (1.9 s) and three more times serially without tracing (5.9 s total). No cause assigned to the first timeout. All 11 injections targeted the verified live document. Only the post-grant matching fetch was cloned. No unrelated origin, sibling tab, frame, copied grant or redirect capture. Early capture explicitly incomplete. Cancellation restored fetch and a new document did not inherit authority. No debugger, non-loopback sockets or UDP sends. Whole-job comparison on this build passed in 9.4 s. No claim for early XHR, authorized live use, or a direct CDN export path. The original failure reproducer remains available with the capture flag off.

WAS-T-0007 partial at ec0d639: local enrollment digest and requester separation, namespace collision, personal revocation and shared rejection covered by extension unit cases. The CLI still accepts only the reviewed listing. No arbitrary local script enablement, backend validation or shared execution.

## Unpacked standalone fixture · d296bef · WAS-T-0004

With RZN_WHOLE_JOB_DEMO=0 and RZN_STANDALONE_FIXTURE, RZN_PAGE_TEST_BRIDGE_ENABLED and RZN_OFFLINE_FIXTURE set to 1, make build-ext staged a separate offline bundle. tests/standalone-fixture.spec.ts passed both Chromium profiles (3.9 s). The existing worker and Account dashboard reported ready only with the packaged runner; a copy missing its WASM displayed failure. Storage and alarms permissions only, no granted origins, no helper or account, sign-in and native wake refused, no automatic page instrumentation. Offline fixture only; this does not verify a real release, installation on every supported platform or user acceptance.

## Signed-out catalog · WAS-T-0006

32 catalog and client tests passed, including changed authority, namespace separation, executable content, corruption, forged signature, revocation, replay, expiry, compatibility and offline checks. The isolated worker exposes a test-only refresh endpoint to its worker harness with a temporary Ed25519 verification key and a loopback port. It has no page command, production URL, schedule or claim-time refresh. Public data lives in a separate IndexedDB metadata record; activation is generation-checked, with a signed revocation floor recorded even if staging fails. pin() verifies the signed index and body again, checks expiry and returns an immutable selection. Only two preapproved operation names and their known variants were exercised.

Real Chromium, tests/public-catalog.spec.ts, 11.9 s, extension 2026.1212.1728.18 throughout. Eight GETs with no credential, account, device or referrer headers. Body bytes: initial index 447 + two 47-byte bodies; conditional 304 with 0; revised index 447 + one 45-byte body; third index 447 + damaged 7-byte body rejected. Held revision bcd67790c95db7272cb59cf840408df56cc9a653ce5f5ea7ad3cb58d0a146d7d; active 04c33784038d309f37b4663c1db148808c5426fa6097e40039512d56c29d12c1 on repair and again after browser restart with the server stopped. The test holds a pin across refresh, not an executing site job. No publisher or production user interface wired.

Follow-up pin proof (2.4 s pass): started an approved synthetic read_title operation before refresh and held its input. The same input produced Original title on that run and Repaired title on a newly pinned run after activation. The signed data supplies neither code nor selectors. No live job or automatic refresh enabled.

## Wait inventory and paired timings · WAS-T-0012

workflows/wait-audit.py reproduced workflows/wait-inventory.tsv at the base revision: 117 schema manifests, 220 JavaScript steps and the same 217 fixed waits as the initial count (86 readiness, 39 dwell, 2 observation, 0 verified cooldown, 90 unresolved). Additional controls are different categories, not extra fixed sleeps: 132 conditional waits, 10 operator controls, 51 action timing controls and 279 embedded timing or observer locations. An independent recursive count on the isolated tree found 91 of 117 schema manifests with at least one top-level execute_javascript step, 220 such steps total. The earlier denominator of 121 does not match this revision. The isolated fixture pilots leave catalog manifests unchanged, including the unresolved 6 s App Store hydration wait. Readiness matches the requested query; scroll terminates at target, end marker, no progress or deadline.

Offline reference build 112c7f5, RZN_WAIT_BENCH_PAIRS=20, tests/wait-timing.spec.ts --grep paired --workers=1. One frozen copy of the bundle per suite; fresh profiles per variant, cold module load included and warm cached run, alternating variant order. 17.4 min. 160/160 correct, paired outputs deeply equal, 0 timeouts and 0 debugger attempts. No declared dwell in either pilot. Times in ms, nearest-rank p95.

| Fixture | Version | Phase | Median | p95 |
|---|---|---|---:|---:|
| arxiv | before | cold | 2409.0 | 4342.0 |
| arxiv | before | warm | 2088.5 | 2409.5 |
| arxiv | after | cold | 361.9 | 2971.1 |
| arxiv | after | warm | 112.5 | 272.2 |
| appstore | before | cold | 8823.5 | 38724.6 |
| appstore | before | warm | 8721.6 | 8846.5 |
| appstore | after | cold | 7995.1 | 11688.6 |
| appstore | after | warm | 7773.0 | 10279.4 |

Warm App Store p95 regressed. Several cold runs approached 39 s. Other local builds and tests ran concurrently. These figures are the requested paired fixture comparison, not the 50-per-build release gate or a general speed claim. Earlier failed starts and standalone transport errors are excluded. Steps originally used a native connection epoch even without a helper. The reference harness now dispatches inside the worker and explicitly wakes it before checking hooks.

## Result privacy · WAS-T-0015 · 3914c23

427 browser/native host Rust tests passed (one installed-catalog exclusion), 221 fleet tests passed. The dashboard and fleet check before the additional file case passed 228 tests. Focused build passed 4 Rust + 57 extension cases. The default integrated Chromium suite passed 4 applicable cases (5 gated by build mode). Final browser file grant and whole-job pair passed in 9.4 s. Browser probe in the isolated content world could not retrieve the stored account. Forged page senders rejected. No shared route enabled.

A disconnect during a status poll previously exited with native stdin closed. Only accepted status polls now retry this host disconnect; changed owners still fail. A separate repeat sometimes saw a target while testing disconnection. The harness now holds the port offline across alarms, requires zero supervisor targets and then a different bridge ID for the same browser. Three consecutive Chromium comparisons passed in 1.2 min. This does not prove recovery across a supervisor process restart.

| Record | Where and what | Limit and removal |
|---|---|---|
| Credentials | Trusted local storage, one fixture account. Device credential authenticates only the bound poll and result endpoint. | Sign-out removes the account; device removal forgets its credential. |
| Pending delivery | Trusted session storage; requester binding and projected listing or sanitized error. | 8 entries, 512 KiB per entry. Ninth held result reports quota. Cleared on acknowledgement, refusal, sign-out, revocation or browser exit. Lease or 24 h, whichever is earlier; independent minute alarm sweeps on wake, including while polling is dormant. |
| CLI replies | Worker memory and paired CLI only. | 128 records; forget at the later of deadline and two minutes after completion, or worker exit. |
| Activity | Local metadata for this device only, separate execution and delivery outcomes, no item text. | 200 summaries, 7 days, pruned on access. Clear local history checks the current account and view and preserves pending deliveries. Chromium confirmed removal after reload. |
| Local files | The listing has no file grant or screenshot sink. A separate worker-only test exercised synthetic local exports using actual origin-private storage. | 200 MiB default per grant. Isolated by recipient, grant, run, purpose and expiry. Change or expiry denies access; the owner can erase the directory. Expiry does not itself erase file bytes. No live file onboarding. |
| Support export | [Sanitized test ZIP](fixture-support.zip) created by the real Rust exporter. | Up to 20 run summaries, 500 log times and levels, version. Local file deleted by its owner. SHA-256 cf2ea7d4b6aad0ff5beb348a16f15329b17b9252ce62d4d1c6fab5cd19597158. |

Inspected every decompressed member: one failed run with timestamps and step metadata, one warning level and timestamp, and browser version 0.1.6. No seeded credential, form text or unrelated page text. Chromium Activity displayed the delivery result without listing text, and no run-file directory existed. Account change, stale clear and forged clear failed in unit cases. An interrupted or failed run remains failed even after delivery succeeds. The private fixture does not establish how to handle arbitrary live fields, raw contributions, or a minimum write reconciliation record.

## Local ZIP install matrix · WAS-T-0004 · f3da3a1

On macOS, Chromium 140.0.7339.16, standalone fixture version 2026.1212.1745.47. Used layoutRelease only, a local ZIP and the Unix extension installer with a file URL, temporary home and install directory. No signing key, release command, hosted download or publisher. The first versioned attempt rejected missing contentScript.js. The installer now accepts a package with no page assets only for the restricted offline manifest with no hosts or external entry points, only storage and alarms, and exact self-only connection policy. A script-capable package missing pageBridge.js still fails. Both Make installer suites passed, including preservation and recovery. Three standalone profiles passed in 4.8 s:

| Temporary folder | Extension ID | Worker | Observed |
|---|---|---|---|
| bundle (flat copy) | pmlomodpcjlpkldbjcldhbhhbnkhdomp | background.js | Ready |
| bundle (copy without WASM) | ebcelkdghlhjobepicbcdcakohhfhlfl | background.js | Explicit failure |
| bundle (installer output) | eligbogpofajpainpbdebgopbpgfplcj | v/2026.1212.1745.47/background.js | Ready |

Installed root contained only manifest.json and v/. Dashboard, popup and runner/rzn_runner_bg.wasm are under the same v/<version>/ prefix as the worker. No grant, helper or sign-in. The public release, Chrome observation, real desktop installation and updater/reload suite are still outside this offline proof. Do not install this test build into a personal profile.
