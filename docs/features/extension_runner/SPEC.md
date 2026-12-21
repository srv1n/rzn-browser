---
title: "RZN Browser • One extension runner for desktop and cloud jobs"
status: draft
read_when: "Reviewing the first whole-job demonstration or the proposed cutover."
skip_when: "Looking for released behavior or operating instructions."
sources:
  - REVIEW.md
  - DECISIONS.md
  - README.md
  - ../../../extension/tests/extension-runner-spike.spec.ts
  - ../../../extension/tests/extension-fleet-job.spec.ts
  - ../../../crates/rzn_browser/src/site_queue.rs
  - ../../../scripts/auto_release_extension.sh
decisions_locked:
  - "Pre-release product. No backwards compatibility or consent migration."
  - "The extension runs whole jobs in WASM and returns results to their requester."
  - "Desktop and cloud sources are independent. Public data updates do not require sign-in."
  - "Allow different actions by site and workflow. Preserve intentional pacing."
updates:
  - ../../system/architecture.md
  - ../../system/extension-native-host.md
  - ../../system/installation-operations.md
  - ../../system/workflow-authoring.md
---

# One extension runner for desktop and cloud jobs

**Draft after review · 12 December 2026** · [Task contracts](STORIES.md) · [Decision record](DECISIONS.md) · [Review findings](REVIEW.md)

## Decision requested

Approve a **four-task demonstration**. Hold the broader rollout. There are no shipped customers to migrate, but the release pipeline can already update test browsers. These are different risks. This proposal makes no change to the running product, published builds or current system guides.

The extension accepts a complete job from the desktop or cloud, executes it through the same bundled WebAssembly (WASM) runner and returns the outcome to the requester. An extension-only user can take cloud work without the desktop app. A local user can keep cloud work off. A user can enable both. The desktop ultimately transports jobs and replies. Browser operations remain inside the extension.

## First demonstration

| Order | Task | What must be true |
| --- | --- | --- |
| 1 | WAS-T-0020 | Record a dedicated unpublished integration branch based on a known commit. Keep it off main and use an isolated Chrome profile with production updates disabled. No release setting needs to change |
| 2 | WAS-T-0001 | Implement the smallest complete job and result contract with its first WASM consumer. The existing fake fleet can run the pinned `reddit/listing` fixture |
| 3 | WAS-T-0003 | Send one whole job from the actual CLI through the native host. The extension returns the result on that connection. No local step loop runs for this request |
| 4 | WAS-T-0017 | Compare two independent requests against the same controlled page. Record the same workflow digest, WASM build, expected item IDs, ordered fields and correct recipients |

```mermaid
flowchart TD
    CLI["CLI"] --> Bridge["Native messaging"]
    Bridge --> E["Extension accepts a complete job"]
    Fleet["Fake personal fleet"] --> E
    E --> W["One WASM runner"]
    W --> T["Owned tab on local Reddit fixture"]
    T --> R["Typed result"]
    R -->|Local job| L["Paired CLI response"]
    R -->|Fleet job| C["Fake fleet result endpoint"]
```

**The fixture is deliberate.** Both existing tests use a local HTTPS server for the Reddit page. The experiment proves browser execution of an unchanged manifest on controlled data. It says nothing about live Reddit access. The second request represents the owner's personal cloud job, never a shared contributor assignment. Preinstall the exact reviewed script-bearing manifest in the test environment. The fake fleet selects that digest and cannot supply or replace executable code.

Use separate job IDs, identical typed inputs and a deterministic fixture. Compare canonical result fields against a known expected record as well as each other. Ignore attempt IDs, timestamps, build-specific metrics and transport metadata. Require one WASM invocation for each accepted request, zero native execution attempts, zero cross-delivery and no dependency on desktop software in the fleet-only profile. A deliberately mismatched digest and a missing WASM module must fail without opening a page or falling back.

Keep the old native implementation available only as a **separate reference build** for parity comparisons. No request may switch engines after failing. No permanent compatibility switch, migration protocol, rewrite of the catalog, real accounts, write support, account dashboard, installer changes or updater work is required for this demo.

**Early real-site proof.** Immediately after the demo, WAS-T-0021 gets one day to test packaged functions under the LinkedIn policy fixture and document-scoped capture. Use a separate authorized test profile for a small live read. Pick an approved alternative site if the candidate cannot meet its access requirements. Record fixture and live outcomes independently. Do not wait for the updater, Contribute or broad catalog changes. A login wall or missing proof means unsupported. It cannot be scored as a successful empty result.

## Contract demonstrated first

| Operation | Behavior |
| --- | --- |
| Submit | Supply a stable job ID, workflow ID and typed inputs. Bind source, requester and reply channel to the authenticated transport. Resolve an approved revision and pin its digest. Cloud assignments include a device-bound attempt and lease |
| Queued or accepted | Return the same job ID. The CLI waits for the result. Receipt of an acceptance message does not mean the workflow succeeded |
| Execute | The extension owns sequencing, policy, timing and output assembly. Browser operations use the current reservation and owned tab. Reject loose step messages, caller-supplied callback URLs and jobs outside their grant |
| Complete | Return the workflow digest, job ID, terminal status, typed output or a concrete failure, and a result digest. Route data only to the submitting principal. Save outcomes before delivery once durable recovery is implemented |

The demo exercises one job at a time. Queue durability, reconnect, conflicting IDs and cancellation are separate cutover requirements. Do not build a generic distributed scheduler, second network service or second runner.

## Cutover after proof

### Move waiting into the extension

Port the behavior in `crates/rzn_browser/src/site_queue.rs` before deleting native execution. The extension owns a bounded local queue ordered by arrival within each site and account. Start with one active browser job per profile. Select fairly among eligible sites. A paused site cannot block runnable work elsewhere. Respect site cooldowns and parked-tab ownership. A desktop caller waits through ordinary contention, sees queue status, and can cancel. When the queue is full, apply backpressure at the bridge. Waiting is bounded by caller deadlines. A timeout, explicit denial, lost authorization or cancellation has a real reason. Ordinary occupancy never terminates a CLI run as busy.

Advertise zero fleet capacity when no slot is available. Recheck after an asynchronous poll. If the slot was lost, release an unstarted safe read under the fleet contract. Do not accept a cloud write until its slot is reserved. A stale owner cannot act on or release another job. Deduplicate by authenticated requester and job ID. Reject changed payloads under an existing ID.

### Keep useful workflows working

The current tree has **117 manifests using the workflow schema, 91 with 220 JavaScript steps**. `reddit/listing` itself contains one. A universal script ban would invalidate the demonstration and much of the product.

| Source | What may run | Consent boundary |
| --- | --- | --- |
| Paired desktop or local extension request | Existing built-ins and operator-authored workflows, including scripts and user workflow files | A trusted local author can enroll a workflow revision. Resolve the approved bytes on the local side and verify the binding in the extension. Display that scripts have code-level authority within the allowed site |
| My cloud jobs | An already approved, locally pinned revision or reviewed packaged operations | A cloud request names the revision. It cannot install, edit or select arbitrary local code. Require separate personal-cloud permission and explicit confirmation before external changes |
| Contribute, deferred | Only an individually admitted workflow using bounded packaged operations and approved data fields | Reject scripts, generic arbitrary clicks, unapproved inputs and unknown effects before site access. No debugger attachment. Server eligibility and extension consent must both pass |
| Anonymous catalog | Signed, constrained data and metadata for compatible approved operations | Downloading a public update conveys no permission to execute code. Never replace user workflows or inherit their local trust |

A script cannot be reliably constrained to read-only just by inspecting its declaration. Treat opaque scripts conservatively for authorization and retries. A personal-cloud script without a verified effect classification stays unavailable for unattended execution. The controlled demo uses a fixed reviewed read. A write-capable local grant must identify the trusted author or pairing, workflow revision, site, account, action and allowed input scope. Changing executable bytes or widening the grant requires renewed approval. Use separate namespaces so a cloud ID cannot shadow a user file.

**Daily parity gate, WAS-T-0022.** Inventory the installed built-ins and the operator's user workflows without uploading their contents. Compare unchanged manifests on controlled data using separate reference and candidate builds. Include `reddit/listing`, the locally used `chatgpt_send` workflow if available, a user-authored script, login checks, parked tabs, repeated concurrent requests, file output and a controlled write. Record missing fixtures and unsupported operations explicitly. A read-only inventory or a single successful fixture cannot establish daily parity. Keep the native path in the reference build until the agreed daily set passes, then remove native execution, independent claiming and raw step transport together before merging. No dual production path.

### Timing is part of the workflow

Classify each `wait_for_timeout` before removing it. Some intervals are intentional on **unattended runs**, even when the tab is inactive. Keep site-specific choices in workflow data. The extension worker owns the clock. Page visibility and page timers do not determine completion.

| Purpose | Rule |
| --- | --- |
| Readiness | Observe the correct new result, account, route or explicit empty state. Check immediately and on relevant changes. A quiet network, stale row or elapsed wait alone never qualifies |
| Intentional dwell | Apply the declared interval on local and cloud runs, including background runs. A workflow may specify a typical 20 seconds with proposed 15 and 25 second bounds. Select a bounded interval once per step execution. Equal bounds preserve fixed waits. An absent dwell adds no time |
| Observation and scrolling | Collect changing data within a stated window. Scroll only to obtain requested items. Stop at a target, end marker, repeated lack of progress or budget |
| Site cooldown | Respect the earliest allowed action. Do not shorten it to meet a deadline |

Start dwell only at its declared point. A step needing fresh results waits for readiness first. Use an elapsed-time deadline inside a living worker and recheck cancellation, grant, account and remaining lease when it wakes. Delayed wakeups may overshoot. Never compress missed actions or treat a pause as authorization. Keep a deterministic clock and selectable test samples. Report readiness, dwell, observation and cooldown separately. No behavioral impersonation or challenge bypass is part of this contract.

The WASM stack is in memory. A worker loss ends the attempt. A safe read may start from step one with fresh authorization and a new time budget. A write with uncertain effect enters reconciliation. There is no step checkpoint or promise to recover a previously sampled interval.

### Site access and tabs

For the isolated, trusted demo keep the current host permission footprint and disclose it. Broad permission does not establish consent. Do not add global collection. Use an isolated profile with only fixture tabs because the current manifest still injects broadly. Before allowing general browsing in a pilot profile, narrow instrumentation to owned tabs and prove that unrelated documents receive no hooks. Later optional host permissions require an explicit dashboard action. A missing grant produces an actionable request with a timeout, never indefinite silent waiting.

WAS-T-0021 tests whether first-response instrumentation can be safely armed for the intended document before the trigger. Test two tabs on the same origin, redirects, frames, early responses and cleanup after cancellation. If early capture cannot be scoped, mark it unsupported or use a later approved trigger for a safe read. Do not collect unrelated traffic first. Normal page CDN requests need no extension access. Direct extension downloads and embedded frames require separate origin, path, size, content and redirect checks.

Open an inactive owned tab. Reuse a clean parked tab only when the browser session, source, account, site and document are verified. Accept known state, use a workflow-defined Home action or navigate to an approved safe start. Leave personal tabs, dirty forms and user takeovers alone. On login, challenge or identity mismatch stop and request help. Never claim to eliminate account restrictions or detection.

### Consent and confirmed changes

Offer basic site cards with source, account, granted actions and recipient. Expand to workflow, output field and destination exceptions. Explicit denies win. Separate public reads, private reads, reactions, fill, submit, publish, message, upload and destructive actions. A read never implies a reaction. A form can autosave on the first keystroke.

For trusted local use, allow a revocable standing grant for a named workflow within the exact approved scope. This preserves unattended local handoff. Before a cloud change require a one-use confirmation bound to the actual account, operation, target and content. A changed preview invalidates it. Local grants never cross to the cloud. Block unresolved autosave risk before typing. Keep paid engagements and destructive operations outside the pilot. Sign-in enables no source by itself. Check site accounts on request and verify the expected identity before sensitive work.

### Prevent replay and preserve evidence

Current server submission already forces `single_delivery` when it recognizes a declared write. The retry and sweep paths respect that flag. Classification based on a class name containing `write` is insufficient for autosave and ambiguous operations. The extension currently drops conflicting or expired pending results. The server can accept a late reply while the same claim still stands. After the sweep, an expired single-delivery job can be lost. This is where reconciliation needs a new contract.

1. **Before dispatch**, classify effects on the server and extension. Force single delivery for any potential cloud write. Refuse an assignment where the client detects a write and the server did not set the flag. Block unknown remote effects. The service must not reassign an uncertain write to another device.
2. **Before the first possible side effect**, persist local intent. For cloud work require a durable, idempotent server acknowledgement of write intent bound to tenant, job, attempt, device and operation. If acknowledgement fails, take no action. Recheck authorization and deadline before acting. Local jobs journal intent locally and remain independent of the network.
3. **On success**, save the verified outcome and receipt atomically before delivering. A delivery failure retries the receipt only. Deduplicate acknowledgements. A saved success takes precedence over interrupted status on startup.
4. **On interruption**, distinguish a verified safe read from a possibly sent change. Never automatically replay the latter. Present **Outcome unknown** locally and on the server. Preserve that status across lease expiry and cancellation. A crash before dispatch can mean zero submissions. A crash after the fixture recorded a change must leave exactly one.
5. **After expiry or conflict**, keep evidence pending. Authenticate late reconciliation against the original tenant, requester, device, job, attempt and receipt. Accept a matching receipt idempotently after the sweep without reopening work or overwriting a newer claim. Quarantine conflicting evidence. A generic conflict response is never proof of delivery. Restrict retention, prevent cross-account upload and provide a manual outcome check.

The guarantee is **at most one automated submission per approved job**. A third-party site may commit an action without returning a receipt. Never claim exactly-once results.

## Deferred delivery work

- **Standalone setup and updates.** A trusted tester extracts the release in Chrome's configured downloads directory and loads the unpacked folder once. Keep signed public workflow data refresh on by default, including signed-out and local-only mode. Give users a separate switch for background RZN traffic. Check a small index when due, fetch changed digests, verify integrity and activate atomically without a reload. Keep a valid previous revision on failure. Never silently activate new executable code.
- **Software releases.** Stage a signed version separately, verify installed bytes, switch the manifest last when safe, and reload automatically. An hour is a check target. Document moved folders, prompts, shared folders, offline devices, blocked downloads and manual restore. Prove each supported real Chrome platform before advertising unattended updates.
- **Distribution.** Keep credentials out of page messages, CLI output, logs and support exports. Prove scoped capture, delivery, rollback and user controls before wider distribution. Do not imply that the internal demonstration approves Contribute, paid participation or a main-branch merge.

See [release gates and future checks](STORIES.md#release-gates). The historical [prototype notes](README.md) are retained unchanged pending approval. The current system guides remain untouched until the design is approved and implementation lands.
