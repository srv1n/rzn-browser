---
kind: decision
subject: extension-runs-every-job
keywords: [whole job, WASM runner, cutover, take workflows, sources, opt-in, native execution, WAS]
part_of: overview
describes: []
status: accepted
decides_for: whole-job-cutover-plan
code_conformance: not_applicable
created: 2026-12-13
last_verified:
read_when: "Deciding how a browser job gets executed, or whether to add an engine flag or fallback"
skip_when: "Authoring a single workflow"
---

# The extension runs every job, from every source

**Decided by Sarav, 13 December 2026.** The extension is the one place browser work runs. It takes a complete job, runs all of it in its own WASM runner, and returns the result to whoever asked. This is the product flow, to be finished and pushed so it is used day to day. It is not a demonstration and not an opt-in second path.

## What was decided

- **Three sources, one executor.** Jobs arrive from the desktop app (the only external local caller today), from the CLI, and from the cloud. All three hand over a whole job. None of them drives the browser step by step.
- **No engine opt-in.** There is no flag, setting or fallback that chooses between the old native step loop and the extension runner. A job that the extension cannot run fails with a reason; it never switches engines.
- **Cloud work needs sign-in plus an explicit switch.** Signing in alone takes no cloud work. A signed-in user turns on a "Take workflows" control, and from then the extension takes cloud jobs.
- **Source guards are allowed.** A setting such as "cloud jobs only" or "no local jobs" may limit which sources are accepted. A guard limits sources. It never selects an engine.

His words: "it's supposed to take jobs both by something external, currently it's just going to be the desktop. There's also the CLI, and then there's the cloud. So it should be able to take jobs and do the task that needs to be fully done. So no opt in and all, that's the flow. If they sign in and they have a button that says take workflows, then they can do it. Maybe we can add a guard saying no local jobs or only cloud jobs."

## Added 14 December 2026

- **No backward compatibility.** There is one signed-in device. Every device starts with cloud off until "Take workflows" is pressed, including one signed in before the cutover. Old settings and fleet state are not migrated; signing in again is acceptable. An extension and CLI from different releases refuse each other with a clear message rather than adapting. His words: "don't worry, it's only one device, so we can always re sign in and do whatever needs to be done. There's no backward compatibility."
- **Step-by-step callers are sorted into groups so each can be worked as a unit.** He asked: "With interactive commands, can we start grouping them so that it's very easy for these agents to pick up work and finish them?" The grouping, adopted as the default in `whole-job-cutover-plan`:
  - *Agent sessions*, where an AI picks each step at run time (the desktop app's agent, the MCP browser server, `observe`, `act`, `observe-llm`, `extract-schema`, `llm-auto`), stay step by step. They queue in the extension like jobs and use owned work tabs. They are not jobs, so the first bullet above ("none of them drives the browser step by step") applies to jobs only.
  - *Fixed recipes coded in Rust* (`quick-extract`, `test-browser`) are deleted; catalog workflows cover them.
  - *The paired-actor cloud control plane* (`rzn-browser cloud ...`) is deleted; "cloud" means the fleet service only.

## Added 26 December 2026

- **One sign-in, shared.** A person signs in to RZN once and the extension and the desktop helper both use it. His words: "There needs to be only one sign in through and through that needs to be shared." The extension owns the session, because it must work without a helper. The build is WAS-T-0054.

### Account boundaries (Sarav, 26 December 2026, WAS-T-0054)

- The helper may retire old credentials only in RZN's default location or after proving the old format. An app base selected by an option or environment variable is never the built-in default. Check the format in all directories and never delete an explicit RZN_FLEET_CONFIG_PATH or its neighbours. Report it for manual cleanup.
- A repair belongs to its original server, browser and device. Hold unbound repairs until the person submits them again. Only the supervisor writes proposals. Save each acknowledgment before the next send. The server recognizes the same tenant, workflow and canonical manifest hash while the candidate exists.
- Serialize every change to the extension account, including token rotation and device removal. A late revocation must still match the current enrollment. Sign-out always wins: interrupt requests, clear local access first and notify the server best effort. Device removal stops device work immediately but lets an outstanding rotation commit before clearing the device. A lost rotation response requires fresh sign-in, not reconnect. Account requests have a 15-second deadline through body consumption.
- When a page save gets HTTP 401, refresh once and retry once for that enrollment. Hold the batch if authentication still fails. Keep failed batches separate, at most 25 items each and 200 total, in memory only. A newer read supersedes any held copy of that page for the same enrollment, including a retry returning from an in-flight request. A refusal discards only its batch. Drop the oldest batch on overflow and discard retired enrollments. Show the number lost. A helper restart loses held saves.
- Show each browser's own account, server response and loop state together.
- A press of Sign in in the popup starts authorization. The Account tab owns the return from sign-in because opening a tab closes the popup. A removed browser's popup shows signed out without the retained account name.
- Show Take workflows above Workflow sources immediately after sign-in and in the popup while off. Only a person's press turns it on.

## What this replaces

`docs/features/extension_runner/SPEC.md` asked for approval of a four-task demonstration and held the wider cutover. That hold is lifted. The demonstration branch is the starting point for the real path, laid out in `whole-job-cutover-plan`.

## What it does not decide

- Pushing to `main`. Each push still needs his go-ahead, because a push publishes the extension automatically.
- Shared contributor jobs, paid participation, and the per-site consent screens. These stay deferred.
- Any change to how cloud writes are retried. They keep today's production behaviour until the deferred reconciliation work is taken up.
