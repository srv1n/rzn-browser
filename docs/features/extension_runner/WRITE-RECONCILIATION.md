# WAS-T-0023 · Proposed cloud write contract

**Cloud writes remain blocked.** The types and comparison helpers in
[`fleet.rs`](../../../crates/rzn_contracts/src/fleet.rs) do not install a route,
change live poll or result handling, authorize an operation or prove durability.
WAS-T-0014 still needs a durable, identity-bound browser journal. No backend or
browser crash proof is claimed here.

## Backend gaps

Read-only source inspection of sibling `backend` at `47c6f2fe196b`, paths
relative to `crates/rzn-fleet/src/`:

| Row | Current behavior | Required change |
| --- | --- | --- |
| A1 | `submit.rs:160,278` ORs the request flag with a class substring check for `write`. `routes/poll.rs:162` forwards the stored flag. | Classify the exact pinned revision independently on both peers, including the revision resolved at claim. Never downgrade possible autosave or unknown effects. Reject an inconsistent assignment before opening the site. |
| A2 | `retry.rs:164` and `give_back.rs:110` already guard single delivery. `sweeps.rs:89–138` removes expired single-delivery claims as lost or cancelled. | Persist accepted intent before ack. Fence every dispatch path, including interruption, cancellation and give-back. Keep an uncertain outcome after removing the live claim. |
| A3 | `routes/results.rs:196–234` checks a live claim with optional lease or a recent post by the device. Its tests at lines 901 and 1490 cover deduping a changed payload and refusing a swept result. `outcomes.rs:147–181` keeps recent metadata in memory. | Retain a durable attempt record beyond the sweep and restart; compare exact evidence under the same transaction as the conditional terminal update. |

## Required protocol

1. Treat unsupported or unparseable revisions as blocked. `FleetDelivery`
   conservatively screens a typed manifest. The client must independently
   verify the pinned bytes and authorization. Single delivery alone grants
   nothing. Reserve the slot and bind the one-use confirmation before typing.
2. The service must issue a unique attempt ID and an immutable operation ID
   bound to the revision, site account, action, target and exact inputs. Match
   `FleetWriteIntent` against the authenticated tenant, requester, device and
   active job, attempt and operation. Never derive identity from the body or
   use a lease timestamp as an attempt ID.
3. Journal intent locally. Atomically persist the server binding, single-delivery
   fence and unique receipt ID before returning `FleetWriteIntentAck`. An exact
   replay returns the same acknowledgement without a new grant. Missing or
   mismatched acknowledgement, storage failure, expired authority or a lost
   reservation means zero actions. Recheck immediately before the first effect.
4. Once intent is accepted, a sweep, abort, generic failure, cancellation or
   timeout without verified completion leaves **Outcome unknown**. Never
   requeue or restore a suspended run. A saved success takes precedence over
   an interruption; retry delivery of the saved receipt only.
5. Only a verified success may resolve uncertainty automatically, including
   after sweep. Reauthenticate against the original binding and recompute
   `result_hash` over the canonical result (as in `wholeJob.ts`). Check the
   operation's actual completion evidence; a hash alone is insufficient.
   Compare `FleetWriteReceipt` with the durable acknowledgement and any saved
   receipt. Commit only if this is still the current original attempt. An exact
   duplicate is harmless. Quarantine mismatches for manual inspection without
   replacing an outcome, acknowledging delivery or reopening the assignment.
6. Retain the binding, intent acknowledgement, current attempt guard, receipt
   ID, disposition and verified digest independently of the raw payload's
   lifetime. Payload expiry or a login change must never clear the fence,
   disclose output or enable resubmission. Local jobs journal locally.

The contract cases `write_requires_single_delivery` and
`reconcile_original_attempt_only` cover comparisons only. The backend owner
still needs to prove all three rows, including `sweep_after_write_intent`,
with durable state, competing claims and restart. The release gate also needs
the controlled crash matrix before send, after autosave, after completion,
after lost acknowledgement and after sweep, observing zero second dispatches.
