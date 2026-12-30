---
schema: "tusker.epic/v7"
kind: "epic"
id: "WAS"
project: "rzn-browser"
title: "Run every browser job in the extension's WASM runner"
status: "ready"
owner: "human:sarav"
priority: "p2"
domains: []
spec_refs:
  - "docs/features/extension_runner/SPEC.md"
next_task_number: 1
next_gate_number: 1
next_decision_number: 1
created_at: "2026-12-12T11:21:57Z"
updated_at: "2026-12-30T07:39:35Z"
state_rev: "sha256:5ca87aeb08f82b251439709155e63504dd077d4862582e768fc969984c46de26"
capsule:
  skip_when: "Skip when you need a specific task contract, proof row, gate, or attempt."
  use_when: "Use to triage this workstream's scope, active tasks, and durable direction."
  what: "WAS epic: Run every browser job in the extension's WASM runner."
---

# WAS · Run every browser job in the extension's WASM runner

## Thesis

Accept whole jobs from the desktop, the extension UI and the cloud. Enforce consent and pacing in one browser-owned executor and return each outcome to its requester.

## Success criteria

- [ ] Define success criteria.

## Current decision

TBD.

## Open gates

<!-- tusker:generated open-gates -->

| Gate | Owner | Blocks | Action |
|---|---|---|---|
| [[WAS-G-0005]] | human:sarav | [[WAS-T-0046]] | Suspend the Mac during the armed loopback job and wake after its deadline before release. |

## Active work

<!-- tusker:generated active-work -->

| Task | Status | Next owner | Next action |
|---|---|---|---|
| [[WAS-T-0004]] | backlog | blocked_dependency | Wait for dependency WAS-T-0020 to reach done. |
| [[WAS-T-0005]] | backlog | blocked_dependency | Wait for dependency WAS-T-0004 to reach done. |
| [[WAS-T-0006]] | backlog | blocked_dependency | Wait for dependency WAS-T-0020 to reach done. |
| [[WAS-T-0007]] | backlog | blocked_dependency | Wait for dependency WAS-T-0021 to reach done. |
| [[WAS-T-0008]] | backlog | blocked_dependency | Wait for dependency WAS-T-0007 to reach done. |
| [[WAS-T-0009]] | backlog | blocked_dependency | Wait for dependency WAS-T-0021 to reach done. |
| [[WAS-T-0011]] | backlog | blocked_dependency | Wait for dependency WAS-T-0017 to reach done. |
| [[WAS-T-0012]] | backlog | blocked_dependency | Wait for dependency WAS-T-0011 to reach done. |
| [[WAS-T-0013]] | backlog | blocked_dependency | Wait for dependency WAS-T-0007 to reach done. |
| [[WAS-T-0014]] | backlog | blocked_dependency | Wait for dependency WAS-T-0001 to reach done. |
| [[WAS-T-0015]] | backlog | blocked_dependency | Wait for dependency WAS-T-0017 to reach done. |
| [[WAS-T-0016]] | backlog | blocked_dependency | Wait for dependency WAS-T-0004 to reach done. |
| [[WAS-T-0018]] | backlog | blocked_dependency | Wait for dependency WAS-T-0007 to reach done. |
| [[WAS-T-0019]] | backlog | blocked_dependency | Wait for dependency WAS-T-0022 to reach done. |
| [[WAS-T-0023]] | backlog | blocked_dependency | Wait for dependency WAS-T-0020 to reach done. |
| [[WAS-T-0024]] | backlog | blocked_dependency | Wait for dependency WAS-T-0007 to reach done. |
| [[WAS-T-0043]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0044]] | ready | blocked_dependency | Wait for dependency WAS-T-0043 to reach done. |
| [[WAS-T-0046]] | ready | human:sarav | Accept, waive, or return rework for WAS-G-0005. |
| [[WAS-T-0050]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0051]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0052]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0053]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0056]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0057]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0058]] | ready | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0059]] | backlog | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0060]] | backlog | agent | Implement the contract, commit, then run tusker done. |
| [[WAS-T-0061]] | rework | agent | Implement the contract, commit, then run tusker done. |

## Recently completed

<!-- tusker:generated recently-completed -->

| Task | Accepted by | Closed at |
|---|---|---|
| [[WAS-T-0030]] |  | 2026-12-14T03:39:51Z |
| [[WAS-T-0031]] |  | 2026-12-14T03:49:19Z |
| [[WAS-T-0032]] |  | 2026-12-14T03:49:20Z |
| [[WAS-T-0033]] |  | 2026-12-14T04:06:08Z |
| [[WAS-T-0034]] |  | 2026-12-14T04:17:31Z |
| [[WAS-T-0035]] |  | 2026-12-15T06:02:53Z |
| [[WAS-T-0036]] |  | 2026-12-15T06:05:10Z |
| [[WAS-T-0037]] |  | 2026-12-14T04:30:06Z |
| [[WAS-T-0038]] |  | 2026-12-15T06:09:44Z |
| [[WAS-T-0039]] |  | 2026-12-15T06:05:46Z |
| [[WAS-T-0040]] |  | 2026-12-15T06:06:43Z |
| [[WAS-T-0041]] |  | 2026-12-15T07:20:45Z |
| [[WAS-T-0042]] |  | 2026-12-15T07:20:54Z |
| [[WAS-T-0045]] |  | 2026-12-15T06:10:18Z |
| [[WAS-T-0047]] |  | 2026-12-15T07:20:47Z |
| [[WAS-T-0048]] |  | 2026-12-15T06:09:55Z |
| [[WAS-T-0049]] |  | 2026-12-15T06:06:45Z |
| [[WAS-T-0054]] |  | 2026-12-26T15:41:27Z |
| [[WAS-T-0055]] |  | 2026-12-27T03:41:56Z |
