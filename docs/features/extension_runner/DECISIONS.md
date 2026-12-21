---
title: "Extension runner • Direction and proposals after review"
status: draft
read_when: "Checking why the demo is small and which decisions await approval."
skip_when: "Looking for a task contract. See STORIES.md."
sources:
  - SPEC.md
  - REVIEW.md
  - README.md
---

# Decision record · 12 December 2026

[Draft spec](SPEC.md) · [Task contracts](STORIES.md) · [Review findings](REVIEW.md)

## Direction confirmed by the owner

- There is no released customer base to migrate. Use one extension-owned WASM executor for complete local and cloud jobs. Return results to the requester. No permanent second execution path.
- Install the extension directly for trusted early users. The desktop app is a local source. Standalone operation and public workflow data updates must work independently of desktop installation. Signing in and accepting cloud work are separate decisions.
- Let each user choose which sites, accounts and operations to authorize. Reading, reacting, form filling and submitting are different permissions. The product is not limited to extraction.
- Keep personal tabs untouched and reuse owned work tabs when safe. Keep site behavior in workflows. Minimize debugger dependencies. Honor intentional pauses as well as verified readiness.

## Recommendations following the supplied review

These are proposals. The review did not authorize product changes.

| Choice | Recommendation | Reason |
| --- | --- | --- |
| First milestone | Limit the first decision to WAS-T-0020, 0001, 0003 and 0017 | Two sources and one known output expose the actual transport and execution gaps |
| Release protection | Work on a dedicated branch, with isolated test profiles and no production publishing | The automatic publisher watches main even though the product is pre-release. Changing the publisher is unnecessary for a branch-only demonstration |
| Local catalog | Trust exact local revisions explicitly. Preserve operator-authored scripts. Allow personal cloud to reference approved pinned content only | Scoping a job by requester protects local authoring without turning the fleet into a code distribution channel |
| Shared jobs | Defer Contribute. Package a constrained operation only for each admitted workflow | A general handler migration was a separate project and would block most workflows |
| Timing | Keep explicit, bounded dwell on unattended runs. Use the worker clock. Apply readiness before dwell where required | An inactive tab must make progress. Use a fresh attempt when a safe read restarts |
| Local changes | A standing grant may cover an exact local handoff. Cloud changes require a fresh preview and approval | Repeated prompts break local handoff. A remote sender must never borrow its authority |
| Queue and tabs | Preserve waiting and site cooldowns in the extension before retiring native execution | Removing the old path first would throw away queue and parked-tab behavior |
| Access | Use a dedicated profile for the demo. Test document-scoped access before claiming support. Defer optional host prompts | Broad access is a privacy cost. An unattended CLI invocation cannot supply a dashboard gesture |
| Site choice | Prove the strict-policy fixture and then a real authorized read within a one-day investigation. Switch candidate sites if needed | The existing LinkedIn experiment used string evaluation. It does not prove that a packaged operation succeeds |
| Recovery | Preserve single delivery and add acknowledged intent plus late evidence reconciliation | A receipt can outlive the lease. The timer cannot establish whether an external change occurred |
| Cutover | Compare daily workflows using separate builds before removing the old browser loop | Reference comparison gives a rollback point without creating dual production execution |

## Decisions reserved for later

Select the daily workflow set from the operator's actual installed catalog. Keep the 15–25 second example, queue capacity, idle tab limits, retention periods and benchmark targets provisional. Keep an unverified site outside the advertised set. Decide on paid participation and the long-term distribution channel separately.

## Ownership

The browser project's `WAS` epic holds 24 pending tasks. Run `tusker list tasks --epic WAS --limit 40` to see all of them. The [dependency index](STORIES.md#dependency-index) distinguishes the four-task demonstration from later work. WAS-T-0023 records a required backend contract and evidence. No task was created in another repository. The existing prototype README and current system guides are retained as they were. Approve the design before revising current behavior documentation alongside implementation.
