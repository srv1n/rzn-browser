---
title: "WAS • Four-task demonstration and deferred backlog"
status: draft
read_when: "Reviewing the next browser demonstration, dependencies and evidence."
skip_when: "Looking for released features or permission to publish."
sources:
  - SPEC.md
  - REVIEW.md
  - DECISIONS.md
---

# One extension runner · Tusker backlog

**Hold the full cutover. Review the four-task demo first.** [Draft spec](SPEC.md) · [Review findings](REVIEW.md) · [Decisions](DECISIONS.md)

The tracker contains 24 backlog items. Only the first four are proposed for the demo. The remaining 20 preserve later decisions and proof obligations. The task ID is stable, regardless of delivery order. All proof below is planned. No implementation, task dispatch or release is authorized here.

## First decision

| Order | Tusker task | Result |
| --- | --- | --- |
| 1 | WAS-T-0020 | Confirm the integration branch cannot update users' browsers |
| 2 | WAS-T-0001 | Prove one complete contract with a real WASM consumer and fake personal fleet |
| 3 | WAS-T-0003 | Run that job from the real CLI over native messaging |
| 4 | WAS-T-0017 | Compare both results against the same known fixture and verify isolation |

Stop after this comparison. The first authorized site read and document-scope experiment are in WAS-T-0021, immediately after this proof. No installer, account dashboard or updater work is on that path.

## Dependency index

Use `tusker show WAS-T-0017` to inspect a complete contract. Task 20 is the only root. A prerequisite means the work depends on that outcome. Separate scope decisions still apply. The BFL references below point into the backend tracker and do not issue work there.

| Task | Outcome | Hard prerequisites |
| --- | --- | --- |
| WAS-T-0020 | Isolate the demo from automatic publication before editing runtime code | None |
| WAS-T-0001 | Build the first whole-job contract with its WASM consumer | WAS-T-0020 |
| WAS-T-0003 | Send a complete CLI job and receive its result through native messaging | WAS-T-0001 |
| WAS-T-0017 | Prove the same Reddit listing through CLI and fake fleet | WAS-T-0003 |
| WAS-T-0021 | Timebox site capability checks and the first authorized live read | WAS-T-0017 |
| WAS-T-0002 | Move site queues and waiting into the extension | WAS-T-0017 |
| WAS-T-0010 | Reuse a work tab without taking over the browser | WAS-T-0002 |
| WAS-T-0011 | Implement readiness and declared dwell together in the runner | WAS-T-0017 |
| WAS-T-0012 | Classify fixed waits and measure useful execution time | WAS-T-0011 |
| WAS-T-0007 | Separate trusted local scripts from cloud workflow authority | WAS-T-0021 |
| WAS-T-0008 | Approve a site and confirm the right account | WAS-T-0007 |
| WAS-T-0023 | Define and prove server reconciliation for uncertain writes | WAS-T-0020 |
| WAS-T-0014 | Persist write intent and reconcile interrupted outcomes | WAS-T-0001, WAS-T-0023 |
| WAS-T-0018 | Honor standing local grants and confirm cloud changes once | WAS-T-0007, WAS-T-0014, WAS-T-0008 |
| WAS-T-0022 | Prove daily workflow parity before removing native execution | WAS-T-0002, WAS-T-0010, WAS-T-0011, WAS-T-0007, WAS-T-0014, WAS-T-0018 |
| WAS-T-0004 | Install from a real release without a helper | WAS-T-0020 |
| WAS-T-0005 | Run a sample and choose connections independently | WAS-T-0004, WAS-T-0017 |
| WAS-T-0006 | Receive compatible workflow changes while signed out | WAS-T-0020 |
| WAS-T-0009 | Instrument only the approved page | WAS-T-0021 |
| WAS-T-0013 | Enforce personal cloud eligibility and local veto | WAS-T-0007, WAS-T-0002 |
| WAS-T-0015 | Keep results and credentials private | WAS-T-0017 |
| WAS-T-0016 | Update software safely while idle | WAS-T-0004, WAS-T-0014 |
| WAS-T-0019 | Decide what can be released | WAS-T-0022, WAS-T-0004, WAS-T-0005, WAS-T-0006, WAS-T-0009, WAS-T-0013, WAS-T-0015, WAS-T-0016, WAS-T-0018, WAS-T-0012 |
| WAS-T-0024 | Admit one shared workflow using bounded packaged operations | WAS-T-0007, WAS-T-0008, WAS-T-0009, WAS-T-0013, WAS-T-0015, WAS-T-0021 |

## Demonstration contracts

## WAS-T-0020 · Isolate the demo from automatic publication before editing runtime code

As the release owner, I want experiments to stay on a private development branch so machines already pointed at the updater cannot receive half a cutover.

**Evidence.** A dated preflight recording the local branch, base commit, test profile, test update source, protected paths and the decision to keep main unchanged.

### Implementation notes

**Requires** none. Read `scripts/auto_release_extension.sh` and the repository release rules. Use a dedicated unmerged integration branch for all implementation. Avoid real credentials, production result endpoints and the automatic updater in the test profile. No pause, push, merge, release or change to the running publisher is authorized here.

| Acceptance | Verification |
| --- | --- |
| The implementation checkout is off main before the first product edit. Identify the base and the publication trigger covering extension and runner changes | Compare the branch and base with the release script and document the isolation boundary |
| Only an isolated profile and fixture services are selected. No production write, updater request or publication occurs | Inspect test configuration and a sanitized fixture network trace before the demo |

## WAS-T-0001 · Build the first whole-job contract with its WASM consumer

As a requester, I can send one pinned listing job and receive a typed result from the browser. I need a working example before we generalize the contract.

**Evidence.** One successful fake personal-fleet round trip and negative traces for wrong revision, wrong sender and missing engine.

### Implementation notes

**Requires** WAS-T-0020. Use `crates/rzn_contracts/src/fleet.rs`, `extension/src/fleet/{contract,jobs}.ts`, `extension/src/runner/index.ts` and `crates/rzn_runner/src/wasm.rs`. Extend the existing local HTTPS fixture and fake fleet. Preinstall the exact reviewed `reddit/listing` bytes. Include job ID, inputs, pinned digest, authenticated source, attempt where relevant, status and result. Keep queue durability, general catalog conversion and live activation out of this slice.

| Acceptance | Verification |
| --- | --- |
| Fake personal fleet selects the known manifest and receives the expected item schema through the packaged engine once | Contract and demo checks, `personal_fixture_wasm_roundtrip` |
| A forged source, remote script replacement, wrong digest or missing WASM module fails closed without a native retry | Fleet and demo checks, `fixture_pin_and_sender_required` |
| Request correlation and result delivery distinguish acceptance from completion. No job supplies a reply address | Contract and fleet checks, `authenticated_reply_only` |

## WAS-T-0003 · Send a complete CLI job and receive its result through native messaging

As a desktop user, I can request the same listing through the real command line, with cloud work turned off and no separate native workflow loop for this job.

**Evidence.** An end-to-end trace from CLI input to the extension and back, including request ID, trusted pairing, WASM identity and native invocation count.

### Implementation notes

**Requires** WAS-T-0001. Integrate `crates/rzn_browser/src/{main,supervisor}.rs`, `crates/rzn_native_host/src/main.rs` and `extension/src/background.ts` with the consumer in WAS-T-0001. The native host forwards whole messages. Do not remove `site_queue.rs` or the reference runner until parity. An unsupported request must never silently switch engines. Coordinate BFL-T-0031.

| Acceptance | Verification |
| --- | --- |
| The real CLI sends one complete job over the paired bridge. It waits for the matching final result and receives the expected listing without fleet credentials | Transport and demo checks, `cli_to_extension_listing` |
| No native workflow loop or remote step stream runs for the request. An unrelated connection cannot receive its response | Transport and demo checks, `paired_reply_no_native_steps` |
| The local trial needs no real RZN traffic. The standalone fleet fixture remains functional without the host | Demo checks, `standalone_after_local_disconnect` |

## WAS-T-0017 · Prove the same Reddit listing through CLI and fake fleet

As the product owner, I want the smallest credible demonstration that both sources can request the same browser work and get correct independent results.

**Evidence.** A single comparison showing two source traces, expected items, canonical results, manifest and engine digests, invocation counts and recipients. Label the evidence as a fixture.

### Implementation notes

**Requires** WAS-T-0003. Build on `extension/tests/extension-fleet-job.spec.ts` and `extension/tests/extension-runner-spike.spec.ts`. Use the unchanged `workflows/reddit/reddit-listing.json` on the same controlled HTTPS fixture. Exercise the real CLI bridge and fake personal fleet with distinct job IDs. No live site, shell installer, dashboard, catalog refresh or Contribute dependency. Stop for a decision after this demo.

| Acceptance | Verification |
| --- | --- |
| Each request executes exactly once in the same WASM build against the same workflow digest, with zero native steps | Demo and transport checks, `one_build_two_sources` |
| Compare fields and item order with the expected fixture and each other, excluding transport and timing metadata. Reject equal but empty outputs | Demo checks, `listing_matches_golden_both_sources` |
| Each response reaches its original requester only. A rejected digest reaches neither site nor fallback. The fleet path also works without the bridge | Demo checks, `isolated_result_routes` |

## After the demo · Evidence and cutover

The one-day site experiment precedes broader capability work. Queue ownership and worker-clock timing can proceed independently. Port cooldowns and parked tabs before removing the native path. The server contract is separate from the extension's local persistence work.

## WAS-T-0021 · Timebox site capability checks and the first authorized live read

As the pilot owner, I need an honest supported-site decision immediately after the demonstration, before investing in a new handler format.

**Evidence.** A one-day findings table separating the policy fixture, two-tab document-scope experiment and an authorized real read. Record the selected site and unsupported cases.

### Implementation notes

**Requires** WAS-T-0017. Run the LinkedIn policy fixture in `extension/tests/linkedin-csp-eval.spec.ts` with a reviewed packaged function and no debugger. Test scoped document-start capture in two same-origin tabs, redirects and a frame. Inspect `extension/src/{pageBridge,pageCaptureBackend,background}.ts`. Use a dedicated test profile and approved account. No weakening site controls. If LinkedIn fails, choose another authorized site. Treat the cutoff as a decision deadline, not a success guarantee.

| Acceptance | Verification |
| --- | --- |
| Record actual fields or a precise unsupported reason for packaged extraction under the strict policy. Zero debugger attachments | Policy checks, `packaged_extraction_strict_policy` |
| Show which authorized early responses are available. Unrelated documents receive no captured data. Defer early capture if this is unachievable | Policy checks, `two_tab_capture_scope` |
| Record a genuine successful authorized read separately from fixture proof. If no approved site passes, record the blocker and make no support claim | Compare the output with the visible expected fields on the approved site and document login or challenge failures |

## WAS-T-0002 · Move site queues and waiting into the extension

As a desktop user, I can submit overlapping requests and keep working while they wait. Occupancy alone should never fail a command.

**Evidence.** A timeline with overlapping same-site requests, an unrelated eligible site, a paused site, a simultaneous poll, cancellation and a desktop reconnect.

### Implementation notes

**Requires** WAS-T-0017. Port the site ordering, cooldowns and parked-tab references from `crates/rzn_browser/src/site_queue.rs` to the extension gate. Use `extension/src/fleet/{gate,boot,jobs}.ts` and the CLI bridge. Use one active profile reservation, bounded queue, caller backpressure, fair selection, deadline and identity-scoped status. Preserve the old implementation as comparison only.

| Acceptance | Verification |
| --- | --- |
| Competing CLI calls wait and finish in order. A paused site cannot starve another. No terminal busy response, duplicate job or unbounded queue growth | Transport and fleet checks, `queued_local_waits_no_busy` |
| Reconnect returns scoped status. Cancellation or deadline removes a waiting request before any page operation. Stale owners cannot act | Fleet and transport checks, `cancel_queued_and_reconnect` |
| Fleet sees zero capacity when occupied. Simultaneous offers produce at most one holder and no write claimed without a reservation | Fleet checks, `site_queue_and_poll_race` |

## WAS-T-0010 · Reuse a work tab without taking over the browser

As a user, I want my current tab and drafts left intact while RZN reuses its own clean tabs.

**Evidence.** A recording with a personal active tab, a matching personal background tab, a managed tab, a draft, a closed tab and a manual takeover. Include counts for tab creation, reuse, focus changes and unexpected closes.

### Implementation notes

**Requires** WAS-T-0002. Trace `extension/src/runner/index.ts`, `crates/rzn_runner/src/wasm.rs`, `extension/src/{navigationReuse,workflowTabLifecycle,workflowTabRetention}.ts` and `extension/src/ui/fleetWindow.ts`. Preserve source, account, session and retention metadata across the WASM boundary. Verify parked-tab continuity against the current site queue before native removal. Keep Home steps in system workflow data.

| Acceptance | Verification |
| --- | --- |
| A cold run creates its own inactive tab. A warm run uses the same clean tab and verified state. A matching personal tab is never selected or closed | Tab and browser checks, `owned_warm_reuse_only` |
| A changed account, dirty state, user takeover, uncertain ownership, discarded tab or unexpected redirect prevents reuse. No blind Back, form resubmission or window close | Tab checks, `relinquish_on_takeover` |
| Idle cleanup respects the time and count limits. A failed Home transition allows only the reviewed safe fallback | Tab checks, `bounded_idle_tabs` and `home_state_verified` |

## WAS-T-0011 · Implement readiness and declared dwell together in the runner

As a workflow author, I can wait for real results and separately allow time to observe them on any run. An inactive tab must make progress without a person watching it.

**Evidence.** Comparable traces for immediate readiness, stale rows, verified empty, late results, a background observation step, a cancelled wait and a terminated worker.

### Implementation notes

**Requires** WAS-T-0017. Extend `crates/rzn_runner`, `extension/src/runner/index.ts` and `extension/src/contentScript.ts`. Separate DOM readiness, worker-clock dwell, rate limits and scroll progress. Author bounded duration data in the workflow with a 20-second typical value and proposed 15–25 second limits. Honor existing fixed intervals until classified. No page timer dependency, user-visible countdown requirement or step resume. Recheck document and deadline after waking.

| Acceptance | Verification |
| --- | --- |
| Stale rows, missing spinners and unrelated mutations fail to prove readiness. Verified empty, blocked, partial and timed-out results remain distinct | Browser and runner checks, `stale_to_fresh_or_empty` |
| Local and fleet background jobs both honor declared dwell without focus. Equal bounds are fixed. Missing dwell adds zero. Invalid bounds are rejected. Test the two bounds and typical value with a fake clock | Runner and browser checks, `worker_dwell_inactive_tab` |
| Cancel interrupts the wait. A slow wake never skips a cooldown or repeats a write. A terminated read can restart from step one only under renewed authority | Runner and fleet checks, `worker_loss_ends_attempt` |

## WAS-T-0012 · Classify fixed waits and measure useful execution time

As an operator, I need to know which delays are intentional and which are unnecessary before declaring a workflow faster.

**Evidence.** An inventory by workflow and step, a before-and-after comparison with identical dwell settings, and traces for a list that stops growing.

### Implementation notes

**Requires** WAS-T-0011. Use the timing controls from WAS-T-0011. Inspect `workflows/` and `docs/system/workflow-authoring.md`. Start with the 217 declared waits in the reviewed tree and recount before editing. Keep site rules in workflow data. Track deliberate dwell separately from runtime savings. Port one supported search and one scrolling workflow first.

| Acceptance | Verification |
| --- | --- |
| Classify each wait as readiness, dwell, observation, cooldown or unresolved. Preserve unresolved waits until verified | Review inventory against the catalog and explain additions since the initial count |
| Stop scrolling on item target, end marker, repeated no-progress or deadline. Changed content must satisfy the requested identity | Runner and browser checks, `bounded_scroll_progress` |
| Report cold and warm median and p95, output correctness, timeout and debugger counts. A reduction in intentional dwell never counts as engine improvement | Compare paired fixture runs with identical site data and dwell selections |

## WAS-T-0007 · Separate trusted local scripts from cloud workflow authority

As a local author, I can still run my existing scripts. A remote sender cannot treat my browser as a general script executor.

**Evidence.** A source-by-source test table covering built-ins, a user workflow, a pinned personal read, executable replacements and a shared assignment.

### Implementation notes

**Requires** WAS-T-0021. Separate namespaces in `crates/rzn_contracts/src/fleet.rs`, `crates/rzn_runner` and `extension/src/fleet/contract.ts`. Bind explicit local code trust to pairing, workflow revision, origin and approved scope. Verify script bytes from the enrolled local source. Generic script declarations never prove read-only safety. Align with BFL-T-0013. Shared conversion belongs to WAS-T-0024.

| Acceptance | Verification |
| --- | --- |
| Reviewed built-ins and user-authored script manifests run unchanged via the local CLI. Changing executable bytes requires renewed trust | Transport and runner checks, `trusted_local_scripts_preserved` |
| The owner’s personal request can select an approved pinned revision only. A remote payload, namespace collision, unknown effect or altered digest cannot create authority | Contract and fleet checks, `no_remote_code_substitution` |
| A shared job containing executable script is refused by both guards. Local script authority cannot be borrowed by either cloud lane | Guard and fleet checks, `shared_script_rejected` |

## WAS-T-0008 · Approve a site and confirm the right account

As a participant, I can allow public LinkedIn reading, block a specific workflow and separately permit a Reddit operation for my own jobs. I can change one decision without losing the rest.

**Evidence.** A short walkthrough from the basic card through workflow exceptions, a successful account check, a different-account warning and revocation during a run.

### Implementation notes

**Requires** WAS-T-0007. Align with BFL-T-0027, BFL-T-0028 and BFL-T-0034. Use `extension/src/dashboard/account/`, `extension/src/fleet/{accounts_list,pool}.ts` and `crates/rzn_runner/src/expect_account.rs`. Generalize the existing account check across account-bound workflows. Check manually at setup and verify the binding at execution time with a scoped, reviewed check. Avoid scheduled identity scans.

| Acceptance | Verification |
| --- | --- |
| Basic choices reveal recipients and actions. Advanced choices expose per-workflow exceptions. Block wins after restart. Declining Chrome permission leaves this site disabled | UI checks, `site_block_beats_workflow_grant` |
| A wrong, unverifiable or switched account stops before protected work. Only an explicit reconfirmation binds a replacement. A public no-login task needs no account probe | Runner and fleet checks, `identity_changed_stops_run` and `public_run_skips_identity` |
| The setup summary shows the actual source, permitted actions and recipient. Site revocation takes local effect immediately, even offline | UI and guard checks, `scope_summary_and_revoke` |

## WAS-T-0023 · Define and prove server reconciliation for uncertain writes

As a requester, I need a server-side guarantee that a lease expiry cannot create a second attempt at an uncertain change.

**Evidence.** A backend contract and linked evidence for single delivery, durable intent acknowledgement, lease sweep, replayed receipts and a conflicting device.

### Implementation notes

**Requires** WAS-T-0020. Coordinate with the backend owner. `submit.rs` already forces single delivery for recognized declared writes. Review classification gaps in `declares_write`, `retry.rs`, `sweeps.rs` and `routes/results.rs`. Specify the shared wire changes in `crates/rzn_contracts/src/fleet.rs`. Bind intent and reconciliation to tenant, device, attempt and operation. An accepted intent closes automatic redelivery. Reconciliation never reopens an assignment. This browser ticket is not permission to modify another checkout.

| Acceptance | Verification |
| --- | --- |
| Declared write, implicit autosave and unknown potentially mutating jobs cannot be downgraded by a caller. A client observing an inconsistent flag refuses to act | Contract and guard checks, `write_requires_single_delivery` |
| A repeated write-start acknowledgement is idempotent. Lease expiry and generic interruption after intent lead to outcome unknown with zero new dispatches | Guard checks, `sweep_after_write_intent` |
| A matching late receipt may reconcile after the sweep. Duplicate is harmless. Wrong tenant, device, attempt or conflicting receipt cannot overwrite a newer record | Guard and contract checks, `reconcile_original_attempt_only` |

## WAS-T-0014 · Persist write intent and reconcile interrupted outcomes

As a user, I want to see whether a change might already have happened after a crash. Retrying a receipt must never submit the form again.

**Evidence.** Crash matrix covering interruption before intent, after acknowledgement, after autosave, after completion, after a lost receipt and after the server sweep.

### Implementation notes

**Requires** WAS-T-0001, WAS-T-0023. Use `extension/src/fleet/{jobs,gate,self_reload,client}.ts`. Replace session-only pending state with durable intent and an identity-bound result journal. For cloud changes obtain server intent acknowledgement before acting. Save local write intent without network dependency. Never silently discard ambiguous receipts on conflict. Reads restart from step one on a valid new attempt. No suspended WASM stack is restored.

| Acceptance | Verification |
| --- | --- |
| Storage or intent acknowledgement failure causes zero site writes. A crash after possible action fences replay and shows outcome unknown on both sides | Fleet and guard checks, `intent_required_before_autosave` |
| Saved success survives restart. A matching late receipt reconciles once after expiry. Conflicts stay visible. A new login cannot access the pending output | Fleet and guard checks, `late_receipt_survives_conflict` |
| An authorized safe read restarts at step one. Aborting a potentially mutating job never enters the generic read requeue path | Runner and fleet checks, `restart_by_effect_class` |

## WAS-T-0018 · Honor standing local grants and confirm cloud changes once

As a local operator, I can let a known handoff workflow run unattended. A remote change must show me exactly what will happen and must never inherit that local grant.

**Evidence.** A controlled autosave and submit counter, local handoff fixture, rejected preview, changed destination and crash before and after the first effect.

### Implementation notes

**Requires** WAS-T-0007, WAS-T-0014, WAS-T-0008. Use `crates/rzn_runner`, the extension dashboard and packaged operations. Bind a local standing grant to the paired requester, revision, site, account, action and input scope. For personal cloud bind confirmation to the exact job, target and payload. Check before typing wherever autosave is possible. Keep live external messages out of tests.

| Acceptance | Verification |
| --- | --- |
| Two distinct in-scope local handoff jobs complete without a click. A changed revision or revoked grant blocks further changes | Runner and transport checks, `standing_local_grant_scoped` |
| Cloud requires one-use confirmation. A changed preview invalidates it. An autosaving field cannot be touched under a fill-only grant | Browser and fleet checks, `cloud_confirmation_before_autosave` |
| Kill before dispatch and see zero submissions. Kill after the counter increments and see one submission, server uncertainty and no second-device claim. A valid late receipt resolves uncertainty | Browser and guard checks, `crash_after_counter_increment` |

## WAS-T-0022 · Prove daily workflow parity before removing native execution

As a daily user, I need my actual CLI and user-authored workflows to keep working before the old implementation is removed.

**Evidence.** Inventory and parity report by workflow, source, digest, input fixture, output fields, errors, tab reuse, file results, grant behavior and number of effects. Include the cutover diff and final smoke results.

### Implementation notes

**Requires** WAS-T-0002, WAS-T-0010, WAS-T-0011, WAS-T-0007, WAS-T-0014, WAS-T-0018. Compare separate baseline and candidate builds. Exercise built-ins and local user manifests without rewriting them. Cover `reddit/listing`, an available `chatgpt_send` example on a controlled target, account checks and a user script. After the daily set passes, retire the native product loop, duplicate fleet claiming and raw step transport from `crates/rzn_browser/src` and `crates/rzn_native_host/src`. Preserve the extension queue and parked tabs.

| Acceptance | Verification |
| --- | --- |
| Inventory all installed manifests and record unsupported cases. Every agreed daily fixture passes with original workflow bytes. A missing required example blocks removal | Compare separate builds with an operator-approved local fixture list and no real messages or production writes |
| Concurrent calls wait, a clean parked tab survives reuse, and confirmed or standing-grant actions return only once | Transport and browser checks, `daily_parity_before_removal` |
| After removal both sources still reach WASM. A missing module fails with zero native fallback, raw step dispatch or competing cloud claims | Demo and transport checks, `no_native_product_execution` |

## Deferred · Setup, distribution and participation

The catalog can be built before onboarding. Host narrowing, privacy exports, the updater and shared participation stay off the first demo path. The initial personal release can keep Contribute disabled.

## WAS-T-0004 · Install from a real release without a helper

As a tester, I can install from one download, recognize the right folder and know when setup is complete. I can distinguish “desktop disconnected” from an installation failure.

**Evidence.** A fresh-profile recording, an extracted release tree and an install matrix with browser, OS, folder, extension ID, version and result. Include a failed install and its recovery.

### Implementation notes

**Requires** WAS-T-0020. Reconcile BFL-T-0051 and BFL-T-0054. Inspect `extension/scripts/release.ts`, `scripts/install_extension_release.sh`, `scripts/release/install-runtime.sh` and both installer test fixtures. The reviewed release placed the worker under the version directory. The installer rejected it for missing root-level `background.js`. Use the current versioned layout in consumers and tests. Drop obsolete flat-layout assumptions.

| Acceptance | Verification |
| --- | --- |
| Clean unpacked install starts with no helper, token or site permission. The dashboard identifies standalone mode | Install + package checks and real Chrome observation, case `standalone_ready_without_helper` |
| Ship a single versioned layout with the WASM module and worker. The desktop integration consumes that same artifact. Invalid manifest targets or incomplete assets fail before replacing a working install | Install checks, cases `versioned_release_installs` and `missing_worker_keeps_previous` |

## WAS-T-0005 · Run a sample and choose connections independently

As someone trying RZN, I can run a bundled local example without signing in, choose my work sources and see exactly what still talks to RZN when I turn off cloud jobs.

**Evidence.** Before and after screenshots of first run, settings and recent activity. Include redacted request counts for signed-out, local-only, paused and fully disconnected background modes.

### Implementation notes

**Requires** WAS-T-0004, WAS-T-0017. Start in `extension/src/dashboard/account/{index,standalone,signin,pool_card}.ts` and `extension/src/fleet/{boot,account,client}.ts`. Use a deterministic extension-owned sample that exercises the real extension WASM runner without accessing a third-party site. Keep unavailable switches disabled until enforcement ships.

| Acceptance | Verification |
| --- | --- |
| A fresh profile can finish the sample offline. No polling for jobs, reporting of sites or sign-in happens by default | UI and fleet checks, `sample_offline_no_token` |
| Cloud off permits public update checks only among RZN background requests. All background traffic off survives restart and reconnect. The UI shows retained data and pending withdrawals | Fleet checks, `background_off_survives_restart` and a network trace |
| A fresh profile starts with no source grants. Enabling one source never enables another | UI checks, `fresh_profile_independent_grants` |

## WAS-T-0006 · Receive compatible workflow changes while signed out

As a user, I can get a repaired workflow without installing new software. I can also tell which version ran and why an update is waiting.

**Evidence.** Publish two fixture revisions to a test index. Record request counts, bytes, active digest, running digest and extension version before and after. Include a corrupt update and an offline restart.

### Implementation notes

**Requires** WAS-T-0020. Reuse `extension/src/fleet/{catalog,client,boot}.ts` and existing IndexedDB storage. Define the anonymous signed index separately from authenticated fleet routes. Use conditional fetches, immutable hashes, bounded downloads and one activation transaction. Avoid full-catalog synchronization on the job claim path.

| Acceptance | Verification |
| --- | --- |
| A signed-out update sends no account identifiers. Unchanged indexes fetch zero workflow bodies. Changing one item fetches only its missing content. No worker reload is required | Catalog checks, `anonymous_delta_only` and `no_reload_for_data` |
| An in-flight job stays pinned. Incompatible, damaged, expired, replayed and revoked content cannot start. A public ID cannot replace a private one | Catalog checks, `pinned_digest_survives_swap` and `namespace_and_revocation` |
| A broader revision needs new approval. Failed refresh preserves a valid prior version. Public updates never expand executable authority or replace local user files | Catalog checks, `data_cannot_install_code` |

## WAS-T-0009 · Instrument only the approved page

As someone using the browser for other things, I want unrelated pages and frames left alone, including other tabs on an approved site.

**Evidence.** Record injected script counts per tab, document and origin. Show zero hooks on an unrelated site, a personal tab on the same site and an undeclared frame. Include an image that displays normally and a separate direct download that is denied.

### Implementation notes

**Requires** WAS-T-0021. Change `extension/src/manifest.base.json`, `background.ts`, `pageBridge.ts`, `contentScript.ts` and `pageCaptureBackend.ts` under `extension/src`. Replace unconditional all-site and all-frame injection. For the isolated demo leave broad host grants unchanged. Narrow injection first. If moving to optional hosts, require a dashboard gesture, a clear waiting state and a finite deadline for CLI jobs. Protect page-to-extension messages. Preserve a separate user-initiated capture path.

| Acceptance | Verification |
| --- | --- |
| Before wider use, targeting is restricted to a verified tab and live document. A copied page message, stale navigation or undeclared iframe cannot obtain access | Browser checks, `only_owned_document_instrumented` |
| Ordinary CDN loading needs no new grant. A direct fetch validates scheme, host, port, path, redirect policy, MIME type and size. A deceptive suffix or disallowed redirect fails | Browser checks, `cdn_display_vs_export` |
| Hooks stop after cancellation, revoke or navigation. Early data missed before authorization yields an explicit incomplete outcome | Browser checks, `no_capture_before_grant` and `hooks_removed_on_stop` |

## WAS-T-0013 · Enforce personal cloud eligibility and local veto

As an owner, I want to enable my own cloud jobs while keeping shared participation disabled. Revocation must work even if the service has stale information.

**Evidence.** A paired decision table showing sign-in, source opt-in, identity changes, quota, stale policy, digest mismatch and disablement while offline.

### Implementation notes

**Requires** WAS-T-0007, WAS-T-0002. Use `extension/src/fleet/{pool,client,jobs}.ts`, `crates/rzn_contracts/src/fleet.rs` and coordinate with backend fleet guards. Route through WAS-T-0001 and the extension queue. Require an exact approved revision. Leave Contribute disabled pending WAS-T-0024. Gate cloud writes on server recovery and confirmation.

| Acceptance | Verification |
| --- | --- |
| Sign-in alone cannot claim. Personal work does not enroll the device in the pool. Turning off cloud cannot trigger native claims | Fleet and guard checks, `personal_only_no_pool` |
| Stale revision, account mismatch or local deny stops before site access. A declined read does not repeatedly consume quota | Guard and contract checks, `stale_personal_assignment` |
| Personal cloud cannot submit executable replacements or use local standing permission. Only approved output reaches its requester | Fleet and guard checks, `personal_cannot_borrow_local_trust` |

## WAS-T-0015 · Keep results and credentials private

As a participant, I can see what left the device, who received it and how to remove local files. Support information must be safe to share.

**Evidence.** A sanitized activity view, a sample support export and a data inventory showing destination, retention, size limit and deletion for each record type. Seed unique fake credentials, form values and unrelated page text in the test, then verify their absence from outputs.

### Implementation notes

**Requires** WAS-T-0017. Inspect `extension/src/fleet/{account,activity,external,files,files_sink}.ts`, `crates/rzn_browser/src/{supervisor_control,fleet_cli,cloud}.rs` and extension message handlers. Use allowlisted diagnostic fields, including nested status responses. Restrict token storage to trusted contexts. Define limits before recruiting. Proposed defaults are seven days for local activity metadata and at most 24 hours for undelivered payloads, subject to stricter server deadlines. Show explicit expiry and failed delivery. Expiring raw payloads must not clear the minimum reconciliation record or unlock a repeat action.

| Acceptance | Verification |
| --- | --- |
| Sensitive values do not appear in CLI status, logs, support exports, page events or unrelated account views. Forged senders fail closed | Transport and fleet checks, `nested_credentials_redacted` and `untrusted_context_denied` |
| Only reviewed fields reach the approved recipient. Raw responses, private files and screenshots require independent grants. Local output never enters the shared result route | Fleet checks, `project_only_granted_fields` |
| Quota, expiry, deletion and device revocation have visible outcomes. Files stay locally accessible only within the applicable account and grant | Fleet checks, `retention_and_revoke` |

## WAS-T-0016 · Update software safely while idle

As a tester, I want routine updates to take effect without clicking Reload. If Chrome cannot do this safely, I need one clear recovery path that preserves my choices.

**Evidence.** Capture an actual transition between two signed builds, an interrupted update, a blocked download, a moved folder and a simulated new-worker startup failure. Show installed, staged and healthy versions at each point.

### Implementation notes

**Requires** WAS-T-0004, WAS-T-0014. Coordinate with BFL-T-0052 and BFL-G-0007. Review `extension/src/fleet/{updater,self_reload,release_verify}.ts`, `extension/src/runner/build-wasm.sh`, `extension/build.sh` and `scripts/auto_release_extension.sh`. Prove the packaged WASM corresponds to runner sources and transitive inputs. Check the signing path separately from the download path. Use isolated test keys and releases.

| Acceptance | Verification |
| --- | --- |
| A valid version stages under its own directory. An active run or unresolved write holds activation. A healthy new worker verifies persisted outcomes and restores settings before cleanup | Update and package checks, `waits_for_safe_idle` and `health_before_cleanup` |
| Invalid signatures, old revisions, partial writes, path escapes and corrupted files cannot activate. Recovery works even if the new worker does not start | Update checks, `rejects_unsafe_release`, plus a manual recovery recording |
| Sleep and wake trigger one overdue check. A renamed folder, custom downloads setting, prompt or held file produces a useful fallback with no prompt loop | Update checks, `probe_failure_is_visible`, and the physical platform matrix |
| Setup explains the writable-folder risk and supports only one automatic writer per folder. A second profile can use manual software updates while still receiving workflow data | Two-profile setup recording, case `separate_profile_update_paths` |

## WAS-T-0019 · Decide what can be released

As the person inviting users, I need evidence of what works on their machines, a support guide for what fails and a way to stop a bad rollout.

**Evidence.** A dated release decision with platform and workflow coverage, benchmark report, proof links, rollback rehearsal, residual issues and named support owner. Include the exact archive, source revision, catalog digest and build provenance.

### Implementation notes

**Requires** WAS-T-0022, WAS-T-0004, WAS-T-0005, WAS-T-0006, WAS-T-0009, WAS-T-0013, WAS-T-0015, WAS-T-0016, WAS-T-0018, WAS-T-0012. Update `docs/system/architecture.md`, `installation-operations.md`, `extension-native-host.md` and `workflow-authoring.md` under `docs/system`. Reconcile backend fleet plans, capability-specific consent text, onboarding and public setup instructions with demonstrated behavior. Check the initial release isolation again. Keep main untouched without separate publication authorization. Contribute also requires WAS-T-0024.

| Acceptance | Verification |
| --- | --- |
| Documentation distinguishes released, unsupported and proposed behavior. Every supported platform has a recovery route and every supported workflow has a capability list | Read through onboarding from a fresh profile and check the release matrix |
| A bad catalog entry can be revoked, cloud work stopped and a prior compatible build restored without broadening permissions | Isolated rollback rehearsal and recovery evidence |
| The actual candidate meets the relevant release gates in STORIES.md. Unsupported claims are removed before inviting users | Signed-off release record tied to the tested digests |

## WAS-T-0024 · Admit one shared workflow using bounded packaged operations

As a contributor, I want to understand exactly what each shared workflow can do and which fields leave my browser. Personal and local jobs must remain independent.

**Evidence.** One tiny reviewed workflow template, a comparison with its original output, a scope-preserving data update and denial fixtures for altered behavior.

### Implementation notes

**Requires** WAS-T-0007, WAS-T-0008, WAS-T-0009, WAS-T-0013, WAS-T-0015, WAS-T-0021. After the private pilot, define the smallest packaged operation format for one system. Restrict selectors to approved roles, routes and fields. Bind server admission to an approved digest, effects and outputs. Convert one workflow at a time. No catalog-wide conversion or generic remote script support. Keep sharing disabled until the service and the device agree.

| Acceptance | Verification |
| --- | --- |
| A shared script, unbounded action or unexpected output is rejected before site access even if signed. An unchanged local script remains usable | Contract and guard checks, `shared_template_only` |
| One approved shared workflow completes on a verified site with named fields and zero debugger attachments. A selector-only repair can activate without reload within its reviewed boundary | Browser and catalog checks, `admitted_shared_data_update` |
| Joining and leaving are explicit. A grant for personal work cannot authorize a shared job and offline revocation fences actions immediately | UI and fleet checks, `shared_consent_independent` |

## Verification commands

These are checks for later implementation. A named case has to exist in its corresponding suite before a passing command counts. Use local test keys, isolated profiles and deterministic inputs. Backend proof requires its own authorized checkout and is linked to the browser ticket.

| Check | Command from the browser repository |
| --- | --- |
| Contract | `make rust ARGS='test -p rzn_contracts'` |
| Runner | `make rust ARGS='test -p rzn_runner'` |
| Transport | `make rust ARGS='test -p rzn-browser -p rzn-native-host'` |
| Fleet | `make test-ext-unit ARGS='src/fleet'` |
| Catalog | `make test-ext-unit ARGS='src/fleet/catalog.test.ts src/fleet/client.test.ts'` |
| Ui | `make test-ext-unit ARGS='src/dashboard/account'` |
| Install | `make test-setup-ext-sync && make test-release-install` |
| Update | `make test-ext-unit ARGS='src/fleet/updater.test.ts src/fleet/self_reload.test.ts'` |
| Package | `make test-ext-e2e ARGS='tests/release-loads.spec.ts tests/self-update.spec.ts tests/self-reload.spec.ts'` |
| Tab | `make test-ext-unit ARGS='src/navigationReuse.test.ts src/workflowTabLifecycle.test.ts src/workflowTabRetention.test.ts src/ui/fleetWindow.test.ts'` |
| Browser | `make test-ext-e2e ARGS='tests/extension-fleet-job.spec.ts tests/x-capture-no-debugger.spec.ts tests/linkedin-csp-eval.spec.ts'` |
| Guard | `cd ../backend && make cargo-any CARGO_ARGS="test --profile iter -p rzn-fleet"` |
| Demo | `make test-ext-e2e ARGS='tests/extension-runner-spike.spec.ts tests/extension-fleet-job.spec.ts'` |
| Policy | `make test-ext-e2e ARGS='tests/linkedin-csp-eval.spec.ts tests/x-capture-no-debugger.spec.ts'` |

## Release gates

| Decision | Evidence required | Stop condition |
| --- | --- | --- |
| Internal demo | Four tasks, known page fixture, two correct independent outputs, identical engine and manifest digests, zero native steps or production requests | Wrong result, accidental native execution, ambiguous recipient, changed main or live publication |
| Site support | First-party test account or authorized public read. Verify expected fields and distinguish empty, blocked, partial and timed-out states. Test policy and first-response scope separately | Advertise no site based only on a simulated page. Disable any unproved capture path |
| Native removal | Compare the agreed daily list on separate builds. Include unchanged user scripts, local handoff grants, queue contention, tab reuse and late-result behavior | A missing required fixture or unexplained regression prevents removal |
| Performance | Use identical replay fixtures, settings and dwell samples. Compare at least 50 cold and warm runs per build. Record median and p95, failure rate, waits by purpose, output accuracy and debugger count | Do not claim a speedup from shorter deliberate pauses, fewer returned rows or more failures |
| Cloud writes | Persist and acknowledge intent. Kill before send and after a controlled counter increments. Sweep the lease and replay a valid late receipt. Verify no second-device action | Any duplicate, discarded uncertainty or unauthenticated receipt blocks writes |
| Personal pilot | Prove installation and recovery on each advertised platform. Verify owned-document access, credentials, revocation, background traffic, denial, timing, rollback and data retention | Hold release until applicable checks pass. Keep main isolated pending separate authorization |
| Contribute | Require WAS-T-0024 for each admitted workflow and explicit shared consent. No script, undeclared output or debugger use | Keep sharing off for every unapproved workflow |

Use controlled fixtures for repeated measurements. Never generate bulk actions against a live third-party site. Paid participation requires a separate decision.
