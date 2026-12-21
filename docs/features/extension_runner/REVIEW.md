# Response to the supplied architecture review

**Recommendation · Hold the full cutover. Prove one listing job through both sources first.** The review supplied by the owner and the follow-up checks here are static. No new runtime result, production observation or independent model review is claimed.

[Revised spec](SPEC.md) · [Detailed backlog](STORIES.md) · [Decisions](DECISIONS.md)

## What the checkout establishes

| Finding | Evidence and qualification | Change in the plan |
| --- | --- | --- |
| The universal script ban breaks the primary use case | A recursive scan under `workflows/` found 117 JSON files declaring `rzn.workflow_manifest`. Of these, 91 have 220 top-level `execute_javascript` actions. The supplied review counted 121 total. The installed user catalog was not part of this scan. The actual [listing manifest](../../../workflows/reddit/reddit-listing.json) includes a script | WAS-T-0007 separates local, personal and shared authority. WAS-T-0024 owns the first shared conversion |
| Existing proof has a limited scope | The [runner spike](../../../extension/tests/extension-runner-spike.spec.ts) and [fleet job test](../../../extension/tests/extension-fleet-job.spec.ts) point the site at a local HTTPS fixture. Neither establishes a live-site result or the whole CLI round trip | WAS-T-0017 compares both routes with the same expected fields. WAS-T-0021 records live evidence separately |
| LinkedIn needs a capability decision | The [recorded experiment](README.md#linkedin-and-the-debugger) and [policy fixture](../../../extension/tests/linkedin-csp-eval.spec.ts) address string evaluation. Removing a debugger flag or waiting longer cannot prove a packaged function works | Timebox WAS-T-0021 before any broad handler work. No automatic debugger escalation |
| The release boundary matters immediately | The [publishing script](../../../scripts/auto_release_extension.sh) compares the extension and runner paths against origin/main. The supplied review reported a loaded job and a live version. Their current status was not independently checked | WAS-T-0020 is first. Use a branch and isolated test configuration. No live launch job changes |
| The desktop already queues work | [Site queue](../../../crates/rzn_browser/src/site_queue.rs) holds per-site ownership, tracks cooldowns and remembers parked tabs | WAS-T-0002 and 0010 preserve those semantics. WAS-T-0022 removes native execution only after parity |
| Timing intent matters | The [authoring guide](../../system/workflow-authoring.md) places pauses in runner steps for background tabs. The working tree contains 217 fixed timeout actions. They are not all recoverable delay | WAS-T-0011 implements readiness and dwell together. WAS-T-0012 audits the inventory and measurements |
| The earlier proposal overreached | The draft anticipated shipped customers and represented the cutover in current docs before approval | Restored the complete historical README, current system guides and their original generated maps. Kept the revised proposal in this feature folder |

## Write recovery requires a more precise diagnosis

The [extension job client](../../../extension/src/fleet/jobs.ts) can turn an orphaned attempt into an interrupted result and discard conflicting or expired delivery. A generic interrupted result alone does **not** establish that a correctly declared write will be requeued.

In the sibling backend under `crates/rzn-fleet/src`, `submit.rs` already forces `single_delivery` for recognized writes. Its classifier checks for an effect class containing `write`. `retry.rs`, `give_back.rs` and `sweeps.rs` exclude single-delivery jobs from normal redelivery. `routes/results.rs` accepts an expired claim while it still belongs to the device. After a sweep the job can be lost and the original claim may no longer accept a result.

Two distinct failures need evidence.

1. **Misclassified effect.** A form autosaves even though the declared scope was fill only. A retryable attempt can repeat the change. Prevent this before the first keystroke with a conservative effect classification, a single-delivery check and durable intent acknowledgement.
2. **Correct classification, missing receipt.** The job is single-delivery and reached the site, then the worker died or the acknowledgement was lost. Preserve uncertainty and reconcile the original receipt after the sweep without granting a second attempt.

WAS-T-0023 covers server behavior. WAS-T-0014 covers the browser journal. WAS-T-0018 proves the combined result with a controlled counter and a second device. Before dispatch the count must remain zero. After an observed effect it must remain one. A stopped worker has no resumable WASM stack.

## What would change the recommendation

Advance past the demo only when both requesters receive independently correct results from the same engine build without a native step loop. Require separate proof for real-site access, daily-workflow cutover and production writes. A passing demonstration cannot authorize distribution.
