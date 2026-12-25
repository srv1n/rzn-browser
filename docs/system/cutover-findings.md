---
kind: doc                # doc, proposal, or decision
subject: cutover-findings            # unique key; the one right name for this document
keywords: []            # search aliases a reader might type instead of the subject
part_of: overview       # subject of the parent document this sits under
describes: []           # coarse repository paths this document explains
status: current         # current, or superseded (then set superseded_by)
code_conformance: not_applicable # once describes lists code, set unverified (or matches with a last_verified stamp)
created: 2026-12-14      # date this document was first written
last_verified:          # date @ commit this document was last checked against code
read_when: "Checking whole-job cutover evidence and pending acceptance" # one line: when a reader should open this
skip_when: "Looking up published behavior" # one line: when a reader should look elsewhere
---

# cutover-findings

## 2026-12-17 — WAS-T-0043: existing-window default

Sarav requested reuse of the running browser and cleanup after tests. This supersedes the dedicated-window and idle parking default for ordinary jobs. At 6628526 the extension opens an inactive tab in the existing normal window, then closes it only while ownership and document checks still pass. Explicit local intervention workflows still use a separate window. Never use keep-tab-open for routine proof or infer ownership of old tabs from their URL.

676 unit tests and two focused Chromium cases passed (loading subframe and timed shared work tab). The timed case verified no activation or window focus event, seven timer samples, unchanged personal tab and removal of the work tab. Document visibility alone was not a reliable indicator. Backup verified before activation; Chrome confirmed 20261217T053329Z and whole_jobs=1. Live reddit/search local-9fa77d74-d0a2-4c3d-9643-ea057228dbd5 returned five items. Apple Events denied the live window count. Previous warm Home, restart and idle parking expectations need reconciliation before release.

Earlier live reads: reddit/whoami local-c90b2071-ff2d-4c2f-a892-fe11008f72cf returned an account; reddit/thread local-57c924b3-4395-4158-b466-4d2c19db55af matched the listing and returned six blocks; youtube/transcript local-2d04a72e-3025-4800-be38-cf0fb01b8d39 completed with 137 segments and 25,363 characters. chatgpt/read local-03c216b5-6bd8-402b-b778-197f930fab91 failed at s2 with WORK_TAB_UNAVAILABLE. Do not replay the send.

## 2026-12-17 — Live retries after owner authorization

Chrome 20261217T043259Z, whole_jobs=1. chatgpt/send local-1dbb5c45-4a69-4cc8-89b7-afea7ed94954 succeeded once. The returned conversation ID matched the supplied destination and the submitted message ID was present. No further send.

linkedin/whoami reached evaluation but the older selector failed. The current feed exposed two links in the identity card; the first agreed with the separate composer avatar. Workflow ac321b5 adds the scoped card selector. Installed catalog run local-01e42051-3904-4ffb-a612-7f4633c7cbb5 outside the repo and explicit branch workflow local-420dd4c8-455a-4498-b8c4-8ee803d23bbf returned the same nonempty account. The original main checkout still resolves its older workflow when run there. Fixture and seven contract tests passed. These runs do not establish user-tab event counts or a full daily-set pass.

## 2026-12-17 — Work tab regression, 6de16e9

Isolated Chromium with real native messaging, test bridge off, loopback site: holding a child frame open after the main document settled caused WORK_TAB_UNAVAILABLE at extraction on 2026.1217.320.55. The same whole-job-tabs.spec.ts subframe case passed on 2026.1217.432.59 while the child request remained outstanding. The personal fixture tab retained focus. All 676 extension tests passed, including rejection of pending navigation, token loss and focus takeover. The prior install and both binaries were backed up and verified before changing the manifest. No live retries. This proves one cause of the error, not which condition occurred on either live site.

## 2026-12-17 — WAS-T-0043, Chrome 20261217T032055Z

The targeted readiness probe matched Chrome and advertised whole_jobs=1. Gate WAS-G-0003 satisfied by automatic reload and the owner's named scratch thread. On the forward candidate aa27c6b:

- linkedin/whoami, local-de8e50e5-d517-4378-8c54-12e9f2fbf698: the one authorized retry failed WORK_TAB_UNAVAILABLE at s3 execute_javascript. No identity result.
- chatgpt/send, local-201cd9b6-51c8-480f-bfdf-7fcd66cfc3e8: failed WORK_TAB_UNAVAILABLE at s5 wait_for_element before s15 types or sends. No submission. Do not replay.

Neither result established a login wall or challenge. Independent visual inspection was unavailable. User-tab event counts and root cause remain unverified. The broker also uses this error as a fallback for uncoded exceptions; it does not prove the tab was closed.

## 16 December 2026 — cutover checks

[Live scope and retirement decision](decisions/live-cutover-scope.md). Candidate 2026.1216.459.58 built on c81ba39, bridge off. Published version and previous installation 2026.1208.1116.14. All 43 prior extension files, CLI, native host and Chrome registration copied and hash-checked under Downloads/rzn-cutover-k7vsocv2/restore. Idle supervisor shutdown confirmed. New Chrome target reported matching identity and signature 20261216T045958Z. Restore the previous files at their original paths only when idle; restart supervisor and verify the old signature after Chrome reload.

Before retirement, 671 extension tests passed, along with the Rust hash case. All three opt-in capture tests passed with local data. The real published ZIP and development-layout tests passed (five combined). Repeat these on the final build. No live sign-in or two-browser result is implied.

### Single-attempt signed-in results, 16 December

| Workflow | Job | Outcome |
|---|---|---|
| reddit/listing | local-4d3cffde-8ab9-46f8-9a0f-cd8f85c00ef0 | CLI succeeded: 25 distinct Reddit comment URLs, all titles nonempty. No second page. Independent visual comparison unavailable. |
| linkedin/whoami | local-cc6483e1-26af-4fbe-98cc-e58d7fb54cc2 | Failed at s3, execute_javascript, EVAL_ERROR. Fingerprint c0657ca1fd063876. CDP detached during Runtime.evaluate. No retry. No account data recorded. |

The saved error class is timeout but the underlying message is debugger detachment. No proof of a login wall or of its absence. Independent Chrome inspection was unavailable. Neither live zero-step counters nor user-tab event counts were captured, so do not mark A1 or A4 complete. No scratch send or personal cloud submission occurred.

The tracked caller audit found no external uses in the reviewed trees of Host::run or the SDK step lists. Review Host::plan_auto as well: a cached plan can enter the native loop. Preserve the desktop preset runner in rznapp/src-tauri/src/app_services/plugins.rs and the developer bridge in src/agent/bridge.ts as agent sessions per Sarav. Removal remains gated by live proof.

### Follow-up d2d71d2 — isolated debugger regression

The browser inventory run at ddaa6f5 validated 151 workflows (119 built-in, 32 personal). The extra LinkedIn workflow increased script-step checks to 28. At d2d71d2 the 15-second persisted lease sweep no longer detaches while the same tab is running a debugger command. Attach, evaluation and cleanup share a tab lock. The new loopback test held an evaluation across the real Chrome alarm and failed before the change. After the fix all 19 actions and LinkedIn policy checks passed, and 671/671 unit tests passed. This reproduces a defect consistent with the observed live error, not proof that the alarm actually fired during that read.

Corrected candidate 2026.1216.510.55 was copied into the existing versioned installation with manifest SHA-256 `0842476763f34cf58b3d8eab53077a7c4123fc707ade96dcc68f76dd70004e95`. Chrome subsequently reported one healthy, identity-matched target with signature 20261216T051055Z. CLI and host were byte-identical to those installed at the first switch. To roll back, first drain active jobs. Restore `rzn-extension` to ~/Downloads, the two backed-up executables to ~/Library/Application Support/rzn/bin and the registration to ~/Library/Application Support/Google/Chrome/NativeMessagingHosts. Shut down the idle supervisor, verify the runtime owner restarted the prior executable, reload Chrome and check the original signature. No push.

### All 25 skips at 47cecfb

| # | File | Test | Reason |
|---|---|---|---|
| 1 | e2e/account_signin.spec.ts | signs in with no code typed, captures to the own index, stops when revoked in the app | set RZN_E2E_SIGNIN=1 and the RZN_E2E_* variables (needs target/debug binaries and dist/chromium). Deleted since, by WAS-T-0052 |
| 2 | e2e/capture_pages.spec.ts | a page of a switched-on site is read in place and pushed in one batch; off, nothing is read | set RZN_E2E_CAPTURE=1 (needs target/debug binaries and dist/chromium) |
| 3 | e2e/capture_pages.spec.ts | pages opened one after another in one tab are each read, an in-site SPA link included | set RZN_E2E_CAPTURE=1 (needs target/debug binaries and dist/chromium) |
| 4 | e2e/capture_pages.spec.ts | an X post, a LinkedIn post and a Reddit thread are read in place by their site readers | set RZN_E2E_CAPTURE=1 (needs target/debug binaries and dist/chromium) |
| 5 | e2e/fleet_two_browsers.spec.ts | each browser is a device with its own accounts; jobs route to it and come back when it goes | set RZN_E2E_FLEET=1 and the RZN_E2E_* variables (needs target/debug binaries and dist/chromium). Deleted since, by WAS-T-0052 |
| 6 | e2e/native_host_smoke.spec.ts | chrome extension connects to native host and appears in browser targets | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 7 | e2e/native_host_smoke.spec.ts | edge extension connects to native host and appears in browser targets | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 8 | e2e/native_host_smoke.spec.ts | chromium extension connects to native host and appears in browser targets | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 9 | e2e/native_host_smoke.spec.ts | Chrome reconnects after the supervisor is replaced | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 10 | e2e/native_host_smoke.spec.ts | chaos: native host killed mid-run fails named and the next run succeeds | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 11 | e2e/native_host_smoke.spec.ts | chaos: native host respawns a killed supervisor and the next action succeeds | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 12 | e2e/native_host_smoke.spec.ts | chaos: extension service worker stopped mid-run fails named and the next run succeeds | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 13 | e2e/native_host_smoke.spec.ts | chaos: closing and relaunching the browser reconnects the same profile without manual wake | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 14 | e2e/native_host_smoke.spec.ts | chaos: restoring a removed native-host registration reconnects on browser timers | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 15 | e2e/native_host_smoke.spec.ts | chaos: cancelling a run stops typing in its retained page | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 16 | e2e/native_host_smoke.spec.ts | chaos: cancelled fill cannot submit when a button appears later | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 17 | e2e/native_host_smoke.spec.ts | chaos: click that navigates runs exactly once and the next step on the tab works | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 18 | e2e/native_host_smoke.spec.ts | Chrome and Edge can connect simultaneously and route separately | set RZN_E2E_NATIVE_HOST_SMOKE=1 to run local native-host smoke tests |
| 19 | join-page.spec.ts | join page: steps turn green when the extension answers | Sibling backend join template absent from temporary checkout |
| 20 | join-page.spec.ts | join page: another origin gets no answer | Sibling backend join template absent from temporary checkout |
| 21 | standalone-fixture.spec.ts | standalone_ready_without_helper: flat | requires the offline standalone fixture build |
| 22 | standalone-fixture.spec.ts | standalone_ready_without_helper: missing | requires the offline standalone fixture build |
| 23 | standalone-fixture.spec.ts | standalone_ready_without_helper: installed | requires the offline standalone fixture build |
| 24 | wait-timing.spec.ts | paired fixture timings with fixed inputs and identical deliberate dwell | Opt in with RZN_WAIT_BENCH_PAIRS=2–30; use at least 20 for a useful p95 |
| 25 | x-capture-no-debugger.spec.ts | only_owned_document_instrumented: no_capture_before_grant and hooks_removed_on_stop | requires the unpublished document capture build |

## 15 December 2026 — development unblocked

Sarav moved real sleep from queue acceptance to release. WAS-G-0004 is obsolete; its replacement WAS-G-0005 and WAS-T-0046 A5 require the same physical proof. See [the decision](decisions/suspend-before-release.md). Do not interpret the historical gate below as current.

The queue, owned tabs, CLI, cloud execution, source settings, version handshake, fixed recipe removal and paired-control removal tickets closed at 645942e. Today’s reruns passed: 51 queue checks plus two Chromium restart cases; 129 runner/lifecycle checks and 72 Home/lifecycle checks (overlap); six tab and Home browser cases; 250 fleet tests and six fleet/DOM cases; 279 fleet and Account checks and the Account browser case; all four CLI browser cases including real 150-second waiting and 11 flag comparisons. The full extension unit suite passed 666/666. Rust browser, native host and contract checks passed with the installed-catalog case ignored. The historical single call chain and the three Account screenshots below are the manual proof for WAS-T-0039 and WAS-T-0040.

### Candidate 47cecfb (runtime 4da93e1)

**Architect review: 17 of 20 cutover tickets closed (0030–0049). Not ready to publish.** The remaining tickets are 0043 live proof, 0044 retirement of native execution, and 0046 release. The earlier plan is separate. Main is unchanged locally. The original comparison code remains available. Review the SDK caller inventory below before deletion. No live comparison, physical wake test, deployment or release approval is implied by offline parity.

**Final offline proof — WAS-T-0041, 0047 and 0042.** At 47cecfb, `make test-ext-e2e` with two workers, the independent base binary and staged revision5 layout passed in 12.3 minutes. **141 passed, zero failed, zero flaky, 25 skipped**; no retry. All 35 whole-job cases passed, including 50 jobs across five sites. All 32 cases from the separate parity target ran again here: 17 daily/inventory, 4 action coverage, 4 CLI, 3 single-submit, 2 Home and 2 native. Agent CLI, MCP and desktop RPC sequence passed. All 16 daily outputs match; the 146-row inventory below is byte-identical. Relative to the older table, chatgpt/read now has paired result hash `bb9658dd1fe3809d3380eb4363b3d778e0247180ec1938ba8b62f453f899569e` and manifest hash `73c798d688a168fc4f6d34611f28a5dcdc2f8cd456489a7b7daed8a30f901424`; the attachment and PNG hashes below are unchanged.

Skips: 13 native smoke, 3 page captures, 3 standalone fixture, 2 join-page, 1 each sign-in, two-browser fleet, timing and X capture. Physical sleep excluded separately. A previous overloaded run was stopped after eight failures. The final two test-only commits wake the current service worker before navigation and concurrency probes. The concurrency suite passed 12/12 separately. No production bridge or account was used.

The isolated branch now includes upstream 432b8f8 (optional schema support). A local safety branch, was/pre-schema-proof, retains the original history through 734b502. Original main remains at 0d2fb52. No merge to main or push. The contracts expose optional schema derives on the new job messages and write receipts too. Workspace Rust: 676 passed, one ignored. Contract tests with schema enabled passed. The extension suite passed 667/667 in 83 files. No matches for RZN_WHOLE_JOB_DEMO in extension, scripts, crates or Makefile.

The broad run uncovered a missing managed-tab lookup in the background worker. Chromium tests now allocate independent profiles, wake the worker before broker calls and address the actual fixture tab instead of onboarding. A run overlapping the rebase was invalidated: 25 missing module errors and one Reddit Home failure before a click. The precise failing guard is unknown. An independent ownership race is fixed: the renderer checks the ownership marker immediately before clicking, with no yield between them. Absent, replaced and inaccessible markers prevent the click. This is not evidence of the earlier failure's cause.

Local staging only: installed extension 2026.1208.1116.14, revision5 candidate 2026.1215.649.43 (bridge off). Extension identity and native origin match. Preflight rejected a supplied published version equal to the candidate. The offline layout ZIP uses synthetic metadata, not a public signature.

| Revision 5 local artifact | SHA-256 |
| --- | --- |
| Manifest | `08088a34c629f15c3478742e0491ea2a07f7d34b8506b7ea44f899827d6e292b` |
| CLI | `343931d46ce80d1fadaa2bfeb2bc7b6ea69e5332956dac317f86f56b963ffb21` |
| Native host | `0246f5e718896949cde955e39de772c9bc5851a9c3433cc46130d8002349143e` |
| WASM | `6d31b2deb4376fe71ecbb73867b84cf84b295f6c1d443ec72b4244d437403b2d` |

Backup in rzn-candidate-okF0F6/restore under Downloads contains the original extension, CLI, native host and Chrome registration. Before switching verify the public version and supervisor identity. To restore, drain work, restore the original folder and matched binaries and registration, reconnect the supervisor and reload Chrome. No live job or profile change is claimed.

### Independent parity and browser verification — 15 December

At runtime revision 6fe7e27, 6adac10 adds only PNG diagnostics. Production manifest checks passed 14/14; runner/fleet checks 335/335 and the Rust agent session caller case passed. The independent 0d2fb52 base and candidate ran `make test-parity PARITY_WORKERS=2`: **32 passed, zero skipped**. All 16 daily pairs matched from unchanged manifests. The complete inventory below matched the current attachment exactly: 117 built-in plus 29 personal, 146 validated. All result hashes matched the prior table except chatgpt/read, whose two sides both produced `b81150ef37336de72b5cdead1007fddd3d358f074bae7525169608ba75d0f316`. This compares peers in the same run, not stability across runs.

| Equal file outputs | SHA-256 on both routes |
| --- | --- |
| page/shot_top screenshot and requested copy | `dbc6d934e35f77d7435b1adbc67ed948563de173b7794313061f1a5dfa664508` |
| x/screenshot and requested copy | `5d494e058306dfaa66dae916b98859b311df1219ef6635b748eef148405342aa` |
| chatgpt/read attachment | `e06597fcb615324ff0f5fac5d5996fe75ac6a6c221c4543c5b41aa676bda8057` |
| chatgpt/read download manifest | `c144f7d110f32fe1bb61ddfe74ea1686996996622e931efa2c185c7119c9efe0` |

One prior broad run (140 pass, 25 skips, 1 fail) returned a different page/shot_top PNG on the candidate (`af2c46902a0d2d1ea3ed5be49b0b332e6d38aaf88c9f99d0e855c196d4ec7a17`). The follow-up (135 passed, 26 skipped, 5 failed) reproduced that exact pair of hashes and retained the PNGs. Both were 1280×581. The candidate repeated the first rows of the heading at the bottom. The other four failures were bridge, deadline and reload timeouts under high load. No deadline or comparison threshold changed.

**Correction in bd0e047.** Instead of asking for a clip beyond the painted surface after the debugger attaches, capture the pre-attach tab dimensions at the page's pixel ratio and clear the temporary override in cleanup. An initial attempt using innerHeight produced 720px instead of the visible 581px and failed both page/shot_top comparisons. The corrected Chrome tab dimensions passed two page/shot_top and two x/screenshot comparisons with exact byte and canonical result equality, zero skips, zero retries. The full unit suite passed 667/667 again.
**Frame lifecycle in 4da93e1.** A cross-origin reload failed to locate the child session within 15 seconds. The old handler unconditionally cleared a frame when either renderer reported a process swap. A late swap now removes only its own mapping. This ordering is covered by a regression test; the original Chrome sequence was not recorded. The close assertion now polls the real tab ID instead of an undefined callback argument. Five separate Chromium runs passed navigation, child routing and cleanup. All 668 unit tests passed. The bridge-off build in revision5 supersedes all earlier staged folders.

**Session-close proof.** At bd0e047 and 4da93e1 each broad run had 140 passes and 25 skips. The first failed frame routing; the second passed frame routing but failed the synthetic broker session-close case. The latter used a 50ms sleep to guess when its first request held a lease and let a nonexistent native peer reconnect during the case. ff782f4 holds only the synthetic sleep callback, waits for it before issuing close and keeps the synthetic peer offline. The stale result must fail, only two mutations may happen, the order must match and idle state must be removed. Six focused repeats passed. No product timeouts changed. Separate real-peer cases exercise host registration and disconnects.

**Outstanding gates.** WAS-G-0003 requires the reloaded production candidate in Chrome and a named disposable chat. Current account approval covers Reddit and LinkedIn only. No other live site, send or personal fleet submission has been performed. Native removal waits for that record and the SDK and desktop caller decision below. WAS-G-0005 requires a physical suspend before release; it does not gate implementation. Push and CLI release require a separate decision. The full Tusker setup check still fails on both pre-existing SKILL_INSTALL_INCOMPATIBLE entries; documentation check passes.

### Native removal inventory (before deletion)

At 645942e, retain interactive desktop bridge calls and MCP/CLI tools through the site queue. The SDK session and tool actions (crates/rzn_sdk/src/session.rs lines 173 and 218–258, tools.rs lines 64 and 78) call BrokerClient in rzn_plan. Desktop agent/bridge.ts lines 454, 535, 555–572 and 609–717 also include fixed presets under workflow.run. Confirm their classification before removing workflow RPC support. The remaining native fleet path runs from supervisor.rs:5978 into supervisor_fleet/browsers.rs:265 and supervisor_fleet.rs:1104,1303,863. Preserve the readiness and event helpers imported by cli_jobs.rs when removing the loop. This is an inventory, not proof of deletion.

The SDK also exposes a non-interactive saved-workflow API. Host::run (crates/rzn_sdk/src/host.rs:313) enters Orchestrator::run (orchestrator.rs:1752,1811) and its Rust step loop, then execute_step_through_broker (orchestrator.rs:2850). BrowserTools::execute_steps (tools.rs:100) and DesktopSession::execute_steps (desktop_session.rs:44) accept action lists. The desktop bridge is disabled by default but can be explicitly enabled in a production build. Do not assume these callers can be deleted as test-only code.

## 14 December 2026 — architect review at 645942e

Local candidate was/whole-job, based on `0d2fb52`. Not released. The six previously accepted cutover tasks are still the only closed ones. The open Mac sleep gate WAS-G-0004 blocks WAS-T-0035 and its dependents. Real profile testing (WAS-G-0003), a personal fleet result, step-path retirement, the final release record and approval to push are outstanding. Do not infer support for a live account from these local runs.

- `make rust ARGS='test --workspace'`: 676 passed, 0 failed, 1 ignored (canonical ID resolution requires an installed workflow catalog). `make test-ext-unit`: 666 passed across 83 files, no skips. `git diff --check 0d2fb52` clean.
- CLI SHA-256 `b285e6aa912d177523e9c8609f1a4c99db8b8c470aed542ce626b5c97047a794`; native host `e02a8cbe2727c5b8acc65db18360fd3e38b6399793a4df829a923aa9b7b1af2e`; packaged WASM `6d31b2deb4376fe71ecbb73867b84cf84b295f6c1d443ec72b4244d437403b2d`. These are local proof artifacts, not release digests.
- Initial expanded browser run: 23/23. First combined parity run: 30/32, including all 16 daily comparisons. CLI flags lost a progress line; the supervisor could silently drop an event when a subscription held the route lock. 3849626 waits for that lock and releases it during artifact transfers. Both contention and same-socket artifact regressions passed. The LinkedIn off-site Home test reached its target instead of failing. Four focused Home reruns passed. 645942e prevents a failed warm adoption from turning into a direct cold navigation. The exact browser event behind the first failure was not captured.
- The viewport screenshot initially lost 53 rows when attaching the debugger. Capturing the pre-attach viewport restored byte-equal PNGs at 1280 × 581. Script-driven same-origin transitions recheck the prior token, tab, window, URL and committed document. CLI act now receives its DOM inventory with the correct request ID. The interactive fixture uses a loopback model; no subscription or paid model calls.
- WAS-T-0039 A3: `extension/src/background.ts:7483` installs fleet. extension/src/fleet/boot.ts:613,622,165 wires the dispatcher and consumer; extension/src/fleet/client.ts:307 passes accepted assignments through extension/src/fleet/boot.ts:308 to extension/src/fleet/jobs.ts:317,258. extension/src/runner/fleetConsumer.ts:108,92 queues and invokes the same WASM consumer (extension/src/runner/jobConsumer.ts:174). The recipient-bound result goes through extension/src/fleet/jobs.ts:298,301,216,177 for persistence and POST. The helper is not an execution fallback.
- WAS-T-0042 A2: recount of `steps[].action.kind` found 22 distinct kinds in 1,169 steps across 117 built-in and 29 personal manifests, not 24 in the plan. Tests exercise these 22 plus supplemental switch_to_tab and press_special_key. User manifest bodies and account data are excluded. The inventory below records validation, not successful execution of every manifest.

WAS-T-0035/0036/0040/0045/0047: 16/16 focused browser and transport checks passed (zero skips): fleet assignments and interruption, agent RPC/CLI/MCP, framed stdio, real native and helper-free fixture comparison, missing WASM refusal, worker restart with FIFO and route recovery, independent settings, work window focus, verified tab readoption, 50-job idle bound and rejection of a mismatched extension. A separate local/catalog DOM suite passed 1/1. The queue unit cases cover independent sites, same-site exclusion across accounts, challenge cooldown, and deadline fencing; these do not simulate a real Mac sleep.

For WAS-G-0004, start the manual suspend spec on a matched build only when the owner is present. Its awake control must reach the next page. At the sleep prompt, suspend the Mac and wake after the printed deadline. Require the original job to expire, the exact work tab to close and no next navigation or replay. Retain the clock bracket, expiry and request counts only. No automatic sleep scheduled.

WAS-T-0048/0049: the workspace tests cli_has_no_hardcoded_recipes and no_paired_actor_cloud passed. The ticket pattern searches returned zero files in the tracked candidate, the desktop source tree for both checks, and the Tauri and backend sources for the paired-control search. Command scans were run from the candidate and sibling scans from the primary checkout so the relative directories actually exist. The independent fleet Account UI and job path passed the loopback browser checks.

WAS-T-0040 Account page, isolated browser and fake fleet: [signed-out](assets/was-645942e/account-signed-out.png), [cloud-off](assets/was-645942e/account-cloud-off.png), [taking-workflows](assets/was-645942e/account-taking-workflows.png).

WAS-T-0038/0042: `make test-parity PARITY_WORKERS=5` passed 32/32, zero skipped, including the eleven CLI flag cases, real 150-second fixture, progress, Home, file delivery, write cancellation and interruption. A byte-equal output comparison does not require copying the old CLI's behavior of closing a borrowed tab. The candidate leaves it open. This proof covers the selected whole-job suite, not every unrelated Playwright test.

### WAS-T-0042 — daily fixture comparison at 645942e

The default daily set was not changed. Both sides ran identical manifest bytes on isolated loopback services. Each digest is the common SHA-256 of the canonical result; personal workflow bodies are excluded. PNG files and their requested copies were compared byte for byte. The download file and its manifest were compared separately.

| Workflow and variant | Result SHA-256 | Equal files |
| --- | --- | --- |
| chatgpt/read  | 22550c0d3c9dde494b3a54574c501364d451ef16c82a25ac01199dc9ddf7ff9f | 2 |
| chatgpt/recent_chats  | bd80a228be5d08dafb8830bcac1ae2be955f3ecf2c5529313ad3828bf91ffa8d | 0 |
| chatgpt/send no-upload | 01d0f39b30472a1c260e82e57fd9437ab82dd292e34e7fd3a729f83738d7d998 | 0 |
| chatgpt/send upload | 01d0f39b30472a1c260e82e57fd9437ab82dd292e34e7fd3a729f83738d7d998 | 0 |
| linkedin/profile  | 5a77295777779f74f6d398da5c85e050ac0854c38bc1eec63825f151ddc26e0c | 0 |
| linkedin/whoami  | 4c77c92a114bf61ef293607daeba27f4a33d7ee903879ddfd771c2de0aeeeada | 0 |
| page/shot_top  | d0b8aa3a65613ad523ee5da3aa8bbec986202f659e76bbcdf188c0c5e7f1e974 | 2 |
| reddit/listing  | f90ab743e680f51b8ccc080b463e366544413fee8f2b0f9ffe57c55b16e51efd | 0 |
| reddit/search  | 452b44fc732c866c54d7bb140c9bf716497d2151849d64dba173a84c0727f312 | 0 |
| reddit/thread  | d3823e0ce7d3060ad65792b2e377dfa37c6cf230cf33041bab0339219fe1d148 | 0 |
| reddit/whoami  | 3bcea7e7fac515e8d92df951e9214f19182063a4e8c39d5f04b5d3b12e7c582a | 0 |
| x/feed_read  | 433779d7d23d6af56a8a38bd5f279e281756280322e31661f3e51192d7f69d36 | 0 |
| x/open  | f17b419c78a0da81d62dbbe80d930d29a23352b48c192b83ede01addbe8b55df | 0 |
| x/screenshot  | 7c275e432a0d00dfeb1c7e92405f8b24738c5487ce7e0e21a684030e3e585a26 | 2 |
| x/search_posts  | 0e8de6c0be93e6e1a74b71f98fc5c9d37b9fd1926f845ffa7ca9ab4e3786f5ce | 0 |
| youtube/transcript  | e469b364514837da6077dba3a711a17bf89d2fe3d340b25ff3ad1fac754ed915 | 0 |

## 14 December 2026 — WAS-T-0030

The isolated worktree starts at b3d21c6 on was/whole-job, with main unchanged at 0d2fb52. Commit 1ec9b69 restores scrubbed diagnostic text, component and run IDs, status reasons and failure messages. A read of retained activity no longer rewrites surviving rows. The demo installer rewrite and both installer test changes were removed to avoid a new Python requirement; the four script paths match the original base by git diff. No public install or release was tried.

The browser and native host suites passed 427 checks with one ignored, including diagnostics_keep_text_and_scrub_secrets. The unfiltered default extension suite passed 589 with the native demo excluded. The Activity, log page and credential tests passed. This is integrated worktree evidence: the suites included concurrent engine changes, not a checkout of just the diagnostic commit. The separate demo clone's uncommitted live check was not copied.

## 14 December 2026 — engine and queue at 4cb213c

WAS-T-0031: 47 contract tests passed. Both languages checked the shared envelope, rejection of unknown fields, source binding, size limits and the 117 shipped manifest digests. Cloud hash lookup uses bare hex. See contracts-sdk for budgets. This verifies the contract, not migration of the existing demo RPC.

WAS-T-0032: 53 native runner tests passed. The packaged WASM tests observed run options in broker session and step calls, both snapshot modes, stored screenshot bytes referenced by URI, and ordered events. Late dwell was recorded and deadline failure retained. See extension-native-host for the option table. The screenshot broker was simulated; real capture of a background tab remains a daily parity concern.

WAS-T-0033 partial: local inline and loopback fleet catalog lookup by revision both produced exact fixture outputs for Reddit listing, arXiv search and App Store infinite scrolling. Real packaged WASM, simulated browser operations, no fallback. Canonical script source remains literal during parameter binding. This is not yet the default production consumer. The demo still pins a specific listing.

WAS-T-0035/36 partial: scoped jobs overlap across sites; same-site work waits through settlement even after expiry. Mixed-source tests cover parallel fleet and local execution and refusing a conflicting assignment. The Chromium queue test uses loopback tabs and worker callbacks. The pinned native CLI and helper-free fleet Chrome profiles produced aaa111, bbb222 in order with separate recipients, zero native steps and matching result SHA-256 a8234a45b6919be4545b0db0967fb52f893f76e356fb6dc5ec37c9020378d680. WASM SHA-256 6fbab40fbaf36a3c37a06fb2417ed698dd7da38637fce4ef015553ec4e528de0. Digest and missing-WASM denials passed. Recorded sockets were loopback; Chromium startup names appeared, UDP bytes sent zero. Two verified Reddit Home clicks preserved the personal draft. LinkedIn Home is synthetic only. Restart persistence, general session routing, live sites and daily parity remain open.

Checks: make test-whole-job-core (4 Rust, 101 extension), unfiltered demo make test-ext-unit (601/601 across 77 files), make test-ext-e2e-run with site-queue.spec.ts and whole-job-demo.spec.ts (2 passed). No release or normal profile involved.

## 14 December 2026 — Chromium consumer at 244f308

WAS-T-0033: the worker ran three manifests from both a local envelope and a catalog map in fresh isolated Chromium profiles. All six outputs matched their full golden data, including two reviews where the second only appears after scrolling. For every manifest, wrong hashes and undeclared inputs were refused before tab creation. Catalog submissions also rejected embedded manifests, borrowed tab references and keep-open requests with zero new tabs. The worker entry exists only for the test bridge. The catalog map and paired transport were injected; HTTP fleet delivery was tested separately with simulated page operations. Only the pinned Reddit demo has the complete CLI and fleet browser comparison.

Three browser specs passed together. After adding the cloud tab guard the focused browser spec passed again and all 294 runner/fleet tests passed. Before that last guard the default extension suite passed 600 with the demo case skipped. No timing benchmark rerun. A4 still fails in the demo-specific authority, consumer and projection modules. Do not close 0033 or ship this branch until the general consumer replaces the pinned dispatch and real transport integration passes.

## 14 December 2026 — general dispatch at 3bdeb02

WAS-T-0033 A1–A4: the general worker accepts paired native submissions and resolves personal cloud assignments by exact catalog revision. The old listing-specific grant, validator and projection are now in tests/fixtures/pinnedConsumer.ts for the isolated comparison build. The source scan found no listing ID or workflow imports in non-test extension/src files. Standard make test-ext-e2e with tests/whole-job.spec.ts passed after exporting the test-bridge flag on that target. The default extension suite passed 614 tests, one demo-only skip. Scope: real worker, WASM and DOM on loopback with injected transports, plus separate HTTP fake-fleet and local consumer checks. This is not acceptance of the new supervisor or real cloud service.

A switch test recorded poll capacity 0, 1, 0; only the middle assignment ran. A disabled source refused unsolicited assignments while its running job finished. Artifact storage tests do not prove native delivery.

## 14 December 2026 — generic native path and delivery at e46aa3f

WAS-T-0034: the native CLI and isolated Chromium test held the first navigation's HTTP response until progress appeared in stdout. It then verified each step event in order, the 113 by 47 PNG in the run directory, and byte identity with the output-file copy. A 5 MiB structured result arrived intact inline, a 9 MiB result matched its spill file, and a result over the 32 MiB cap returned result_too_large. Both native cases passed in a combined run whose separate worker restart cases failed on stale Playwright target handling. The ticket now includes the native command and opt-in, not just the consumer spec. The generic browser spec separately passed via make test-ext-e2e. Local routing and limits are in cli-runtime.

The Rust browser and host rerun passed (11 library, 388 browser binary, 8 download and 40 native-host checks, one ignored; one isolated child check also printed separately). This included requester isolation, event order, bridge selection, reconnect, screenshot integrity, spill integrity, capture, dashboard, popup, CLI retry and cancellation checks. The focused extension rerun passed 381, one demo skip. The real helper-free fleet spec passed five checks including explicit opt-in, Reddit and arXiv results posted separately, native reconnect attempts and interrupted delivery on worker death. The signed-in device was simulated and HTTPS resolved to loopback.

## 14 December 2026 — queue, tabs and CLI (partial, before final rebuild)

- WAS-T-0035: two native Chromium restart tests passed. Stopping the worker changed the boot ID but preserved the queue ID; the running read was interrupted, and two queued reads completed in FIFO order. After a native port reconnect, status and cancel still reached the original job. A separate focused 50-test run covered cancellation while a tab is being created and while navigation is pending. Real Mac suspend remains unproven (WAS-G-0004). This does not establish recovery across closing Chrome or fleet queue recovery.
- WAS-T-0036: 50 jobs across five fixture sites passed the idle-tab bound. Two initial focus and restart failures were traced to fixture selection; both passed after correction. A personal tab at the same URL was kept separate. No live account or Home selector has been verified.
- WAS-T-0038: a loopback adaptation of chatgpt/send returned after 150 seconds despite a 120-second manifest timeout. No external message was sent. Ctrl-C cancelled and released the site for the next run. Both required fixing the CLI preflight check for runner-owned wait steps. The first comparison with an independently compiled 0d2fb52 CLI exposed different output nesting for a root selector. With an explicit result selector the base CLI closed a borrowed tab when keep-tab-open was absent. Preserve personal tabs on the candidate; do not claim identical lifecycle behaviour.

## 14 December 2026 — WAS-T-0037, 1499fdf

The default Rust tree has no whole-job-demo or demo.job references. The browser and native host Make suite passed (11 library, 389 command, 8 download, 40 host; one ignored). At the framed bridge boundary, job_routes_to_selected_browser checked selection between two peers. dashboard_and_capture_use_whole_jobs_dashboard observed runs.start followed by runs.replay with a new ID and identical parameters, each submitting a job. The capture case exercised capture.page. Neither path issued a native workflow step. whole_job_recorded_in_run_store, popup_stop_cancels_job and job_rpc_requires_pairing passed. These are supervisor tests, not a live desktop application run. See cli-runtime for the local RPC reference.

## 14 December 2026 — architect checkpoint at 80018f1

The cutover is **not ready for release**. Six of the 20 cutover tickets are closed (0030–0034, 0037). The next dependency is real sleep and wake (0035 A5, gate WAS-G-0004). No live browser profile was used. No push or install was performed.

- Queue and restart (0035): 53 focused queue, gate and boot checks passed. Reddit and LinkedIn started concurrently; the old.reddit.com job under another account waited for Reddit to release. Another case confirmed FIFO and a timed cloud pause while other sites proceeded. Challenge cooldown survived worker replacement for 15 minutes of simulated time. A hung navigation did not surrender its slot before confirmed closure. Fleet recovery tests use the actual journal and a mocked runner; they verify queue order, cancellation, device changes, no running-job replay and compact quota failure delivery. They do not demonstrate a real suspend.
- Chromium: a combined 19-case run passed 15. Ctrl-C reported cancellation before tab release; two Home cases found visible links but did not click; one first submission in the 50-run test returned job_error without a diagnostic code. The five-case follow-up passed Ctrl-C, both Home cases, CLI flag parity and all 50 jobs after deferring cancellation publication until cleanup, explicitly encoding the accountless identity across script injection and rebuilding both ends. The single admission failure has no proven root cause. Do not count these as one 19/19 run.
- Home (0036): both exact-origin loopback HTTPS fixtures observed a real click before readiness and target navigation. Missing, ambiguous, new-window and off-site controls were refused. These tests prove profile-scoped behavior on fixtures only.
- CLI (0038): paired independent 0d2fb52 and candidate stacks passed the matrix. Each row checked the exit code, stable progress and workflow output, or the agent JSON, against the same fixture. Tab IDs, timestamps, snapshot hashes and temporary paths are not stable evidence. The application selector is $.result. A separate WASM test covers the root selector, nested result values and cloud separation.

| Flag | Additional observation |
| --- | --- |
| --param | Fixture marker returned |
| --browser | Missing target refused |
| --browser-instance | Missing target refused |
| --bridge | Missing target refused |
| --tab-ref | Explicit tab won over foreground decoy. Base closed borrowed tab; candidate kept it. |
| --keep-tab-open | Tab remained present |
| --snapshot | Snapshot progress emitted |
| --output-file | Markdown bytes matched |
| --download-dir | Cookieless asset and manifest matched |
| --max-download-mib | Oversized file rejected |
| --agent-output | Structured result matched |

The extension suite passed 646 checks across 82 test files with one skipped file. Make tests for browser, host, contracts and runner passed, with one ignored Rust test. These include the handshake and removal checks (0045, 0048). The tracked source scan and the sibling application source scan found no references to the retired commands. The production Account page fixture passed cloud opt-in and independent setting persistence across a browser restart. The live daily set, agent-session cutover, release build, and final removal of legacy paths remain unproven. No grant to publish is implied.

At 80018f1 a separate Chromium rerun of worker_restart_keeps_queue and route_survives_restart passed both tests (52.5 s). The suspend fixture is opt-in: with the owner ready to sleep and wake the machine, use RZN_E2E_MAC_SLEEP=1 RZN_E2E_NATIVE_JOBS=1 make test-ext-e2e-run ARGS='tests/whole-job-suspend.spec.ts --workers=1' after building the matching native binaries and test-bridge extension. It does not issue power commands. A real trace is still required.

## 14 December 2026 — matched-build rerun and production build inspection

At 80018f1 all 19 cases passed together in 6.8 minutes on the existing default engine, Chrome test bridge and isolated native helper. The same invocation included the separately built 0d2fb52 stack. Browser specs: extension-fleet-job, whole-job-cli, whole-job-home, whole-job-native, whole-job-restart, whole-job-settings and whole-job-tabs, one worker. The 50-job sequence passed. The previous failure coincided with replacement of the CLI before its matching extension was ready. A dedicated reproduction against the older extension produced job_error / whole_job_unsupported for mixed-0 in under five seconds, with no fixture requests or work tab. This is a likely explanation, not a recovered historical error code. Keep the three artifacts fixed throughout a suite; never retry a rejected job to hide a version mismatch.

The ordinary bundle uses productionTabs for local and fleet jobs, independent of the previous experiment-only registry. A subsequent production-only check detected leftover document experiment code. Direct build-time gating removed the hook and both experimental markers. All 14 manifest checks passed, including browser overlay equality and a scan of the actual built background script. A separate candidate inventory loaded, hashed and validated 117 built-in and 29 local manifests on 80018f1; validation is not execution parity. The later removal of paired actors and addition of agent sessions require their own rebuild and runtime verification.

### WAS-T-0042 A4 — 14 December 2026 candidate inventory

The rebuilt candidate passed the 146-manifest inventory with the CLI show/validate commands, canonical hash comparison, local envelope parsing, and packaged WASM pre-cancelled before transport. This records manifest acceptance only. No user manifest contents are reproduced.

| Workflow id | Source | Status | Reason |
| --- | --- | --- | --- |
| _smoke/fleet-tier1 | built_in | validated |  |
| airbnb/search | built_in | validated |  |
| amazon/product_key_facts_reviews | built_in | validated |  |
| amazon/product_with_profiles | built_in | validated |  |
| amazon/search | built_in | validated |  |
| apple_ads/keyword_recommendations | built_in | validated |  |
| apple_ads/keyword_suggest | built_in | validated |  |
| apple_ads/portal_report | built_in | validated |  |
| appstore/app_details | built_in | validated |  |
| appstore/search | built_in | validated |  |
| arxiv/html | built_in | validated |  |
| arxiv/search | built_in | validated |  |
| bing/images_download | built_in | validated |  |
| bing/images_search | built_in | validated |  |
| bing/news_search | built_in | validated |  |
| bing/videos_search | built_in | validated |  |
| bing/web_search | built_in | validated |  |
| book/get | built_in | validated |  |
| book/search | built_in | validated |  |
| capterra/product_details_reviews | built_in | validated |  |
| capterra/search | built_in | validated |  |
| chatgpt/artifact-url | built_in | validated |  |
| chatgpt/close | built_in | validated |  |
| chatgpt/export-markdown | built_in | validated |  |
| chatgpt/fetch-estuary-base64 | built_in | validated |  |
| chatgpt/images_download | built_in | validated |  |
| chatgpt/projects | built_in | validated |  |
| chatgpt/read | built_in | validated |  |
| chatgpt/recent_chats | built_in | validated |  |
| chatgpt/send | built_in | validated |  |
| claude/export_chat | built_in | validated |  |
| claude/recent_chats | built_in | validated |  |
| claude/send | built_in | validated |  |
| etsy/listing_details_reviews | built_in | validated |  |
| etsy/search | built_in | validated |  |
| finance/stock_price | built_in | validated |  |
| finance/yahoo_news | built_in | validated |  |
| g2/product_details_reviews | built_in | validated |  |
| g2/search | built_in | validated |  |
| goodreads/book | built_in | validated |  |
| goodreads/reviews | built_in | validated |  |
| goodreads/search | built_in | validated |  |
| goodreads/shelf | built_in | validated |  |
| goodreads/similar | built_in | validated |  |
| google_ads_transparency/search | built_in | validated |  |
| google/finance | built_in | validated |  |
| google/flights | built_in | validated |  |
| google/hotels | built_in | validated |  |
| google/images | built_in | validated |  |
| google/lens | built_in | validated |  |
| google/maps | built_in | validated |  |
| google/maps_directions | built_in | validated |  |
| google/scholar | built_in | validated |  |
| google/search | built_in | validated |  |
| google/translate | built_in | validated |  |
| google/trends | built_in | validated |  |
| google/weather | built_in | validated |  |
| hn/submit_comment | built_in | validated |  |
| hn/submit_link_post | built_in | validated |  |
| hn/submit_reply | built_in | validated |  |
| instagram/dm_send | built_in | validated |  |
| instagram/follow_account | built_in | validated |  |
| instagram/post_comment | built_in | validated |  |
| instagram/post_extract | built_in | validated |  |
| instagram/post_like | built_in | validated |  |
| instagram/profile_recent_posts | built_in | validated |  |
| instagram/search | built_in | validated |  |
| linkedin/company | built_in | validated |  |
| linkedin/company-jobs | built_in | validated |  |
| linkedin/feed_digest | built_in | validated |  |
| linkedin/job_detail | built_in | validated |  |
| linkedin/jobs_search | built_in | validated |  |
| linkedin/my_jobs | built_in | validated |  |
| linkedin/open | built_in | validated |  |
| linkedin/posts | built_in | validated |  |
| linkedin/profile | built_in | validated |  |
| linkedin/search | built_in | validated |  |
| linkedin/whoami | built_in | validated |  |
| meta_ad_library/search | built_in | validated |  |
| pubmed/extract | built_in | validated |  |
| pubmed/search | built_in | validated |  |
| reddit/comment | built_in | validated |  |
| reddit/dm | built_in | validated |  |
| reddit/flair_list | built_in | validated |  |
| reddit/listing | built_in | validated |  |
| reddit/messages | built_in | validated |  |
| reddit/profile-history | built_in | validated |  |
| reddit/search | built_in | validated |  |
| reddit/submit | built_in | validated |  |
| reddit/thread | built_in | validated |  |
| reddit/vote | built_in | validated |  |
| reddit/whoami | built_in | validated |  |
| sci/judgements-by-date | built_in | validated |  |
| sci/judgements-open | built_in | validated |  |
| sciencedirect/paper_access | built_in | validated |  |
| sciencedirect/search | built_in | validated |  |
| web/links | built_in | validated |  |
| web/page | built_in | validated |  |
| x/create_post | built_in | validated |  |
| x/export_account | built_in | validated |  |
| x/home_timeline_digest | built_in | validated |  |
| x/like_post | built_in | validated |  |
| x/list_timeline | built_in | validated |  |
| x/open | built_in | validated |  |
| x/open_dm_thread | built_in | validated |  |
| x/open_inbox | built_in | validated |  |
| x/profile_posts | built_in | validated |  |
| x/reply_dm_thread | built_in | validated |  |
| x/reply_post | built_in | validated |  |
| x/screenshot | built_in | validated |  |
| x/search_posts | built_in | validated |  |
| x/send_dm | built_in | validated |  |
| x/whoami | built_in | validated |  |
| youtube/channel | built_in | validated |  |
| youtube/playlist | built_in | validated |  |
| youtube/search | built_in | validated |  |
| youtube/video | built_in | validated |  |
| chatgpt/artifact_base64_proj_v6 | user | validated |  |
| chatgpt/artifact_by_message | user | validated |  |
| chatgpt/artifact_click_download | user | validated |  |
| chatgpt/artifact_dom_inspect | user | validated |  |
| chatgpt/artifact_url_proj | user | validated |  |
| chatgpt/fetch-interpreter-b64 | user | validated |  |
| instagram/account_search | user | validated |  |
| instagram/feed_read | user | validated |  |
| instagram/follow_profile | user | validated |  |
| linkedin/follow_profile | user | validated |  |
| linkedin/page_dump | user | validated |  |
| linkedin/photo_big | user | validated |  |
| linkedin/post_shot | user | validated |  |
| linkedin/search_posts | user | validated |  |
| page/ahrefs_dr | user | validated |  |
| page/deep_read | user | validated |  |
| page/read_text_url | user | validated |  |
| page/shot_top | user | validated |  |
| x/avatar_url | user | validated |  |
| x/feed_act | user | validated |  |
| x/feed_more | user | validated |  |
| x/feed_read | user | validated |  |
| x/follow_handle | user | validated |  |
| x/following_list | user | validated |  |
| x/mute_handle | user | validated |  |
| x/post_shot | user | validated |  |
| x/profile_stats | user | validated |  |
| x/profile_timeline | user | validated |  |
| youtube/transcript | user | validated |  |
