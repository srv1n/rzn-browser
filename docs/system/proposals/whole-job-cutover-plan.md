---
kind: proposal
subject: whole-job-cutover-plan
keywords: [whole job, cutover, WASM runner, WAS, W-0001, job contract, take workflows, parity, native removal]
part_of: overview
describes: []
status: proposed
code_conformance: not_applicable
created: 2026-12-13
last_verified:
read_when: "Implementing or reviewing any WAS task from WAS-T-0030 onward"
skip_when: "Looking for released behaviour"
updates: [architecture, extension-native-host, cli-runtime, workflow-authoring, release, testing]
sources: [extension-runs-every-job, live-read-browser-profile, runner-architect-review, runner-fixture-review]
decisions_locked: false
---

# Whole-job cutover: from the demo branch to a build that can be pushed

**13 December 2026, updated 14 December.** Twenty tasks, WAS-T-0030 to WAS-T-0049 (wave W-0001), in six groups, take the branch `was/whole-job-demo` to a merge candidate in which the extension runs every browser job. The ruling behind it is `extension-runs-every-job`. Nothing here is built yet.

## Where the branch stands

The engine is further along than the demo's framing suggests, and the wrapper around it is narrower.

- **Already true on `main`.** The run loop is one crate, `crates/rzn_runner`, compiled natively for the CLI and to WASM for the extension. Production already runs any catalog workflow in WASM for cloud jobs.
- **What the branch added.** A whole-job path for local callers (`rzn-browser demo-job`), an extension-side queue, owned work tabs, and delivery bookkeeping.
- **Why it only runs one workflow.** The manifest is imported at build time, parameters are checked with Reddit-only rules, and the result filter turns any other output into a failure. All of it sits behind a build flag and a cargo feature.
- **What the CLI still does itself.** Manifest lookup, parameter help, `--output-file`, `--download-dir`, run history, progress lines, the per-site queue, and waiting for a free run slot.
- **Two things claim cloud jobs.** The extension and the helper each have a claim loop; the helper steps back when the extension says it claims.

The inventory on 13 December 2026 found 117 built-in and 29 personal manifests using 24 step kinds, with no nested steps. 46 built-in and 20 personal steps use the debugger. Three built-ins upload a file, nine take screenshots or capture responses, and three open or close tabs.

## Target

```mermaid
flowchart TD
    CLI["CLI"] --> Sup["Helper: job RPC"]
    Desk["Desktop app"] --> Sup
    Dash["Extension dashboard"] --> Sup
    Agent["Agent sessions: desktop agent, MCP, observe, act"] -->|step by step| Sup
    Sup --> Port["Native messaging"]
    Port --> Q["Extension queue: one job per site"]
    Cloud["Cloud, when Take workflows is on"] --> Q
    Q --> W["WASM runner"]
    W --> T["Owned work tab"]
    W --> R["Result"]
    R -->|local job| Sup
    R -->|cloud job| Cloud
```

- **One contract.** A job is an id, a workflow id, a canonical hash, parameters and options. A local job also carries the manifest. A cloud job names a catalog hash and can never carry code.
- **The requester gets everything back.** A local requester receives the full run result, progress events, and screenshots on disk. A cloud requester receives what production sends today.
- **The CLI keeps its own file work.** `--output-file` and `--download-dir` run in the CLI on the returned result.
- **Local runs have no deadline unless asked.** The native CLI has none, and manifests declare run timeouts shorter than their own steps. `--timeout` sets one.
- **Work tabs are not hidden.** A hidden tab throttles page timers and stalls site checks, so the owned tab is the selected tab of its own window during a run.
- **The extension owns waiting.** One job per site, fair across sites, with challenge cooldowns. The queue and tab ownership survive a restart of the extension's worker; the job that was running is reported as interrupted and is never replayed by the extension.
- **Sources are settings.** `sources.cloud` is off until the signed-in user presses "Take workflows". `sources.local` is on and can be turned off. Neither selects an engine.
- **No fallback.** If the WASM module is missing, the job fails. After WAS-T-0044 there is no native loop to fall back to.
- **Agent sessions are not jobs.** An AI that picks each step at run time keeps the step RPC, but its session queues in the extension and works in an owned tab like a job.
- **No backward compatibility.** Nothing is migrated; mismatched extension and CLI versions refuse each other with a clear message.

## Groups

Twenty tasks, WAS-T-0030 to WAS-T-0049, in six groups. Run the groups in order and the tasks inside a group one at a time: several tasks edit the same files (`crates/rzn_browser/src`, `extension/src/background.ts`), so parallel lanes would collide. Each group ends in a state that can be tested on its own. `tusker list --next --epic WAS` always gives the next task.

| Group | Ends with | Tasks |
| --- | --- | --- |
| A. Engine | Any workflow runs as a whole job in WASM and the requester gets everything back | 0030, 0031, 0032, 0033, 0034 |
| B. Queue and tabs | One site queue in the extension; queue and work tabs survive a worker restart | 0035, 0036 |
| C. Local jobs | CLI, desktop app, dashboard and capture submit whole jobs; hard-coded recipes gone | 0037, 0038, 0045, 0048 |
| D. Cloud jobs | Cloud jobs use the same path; "Take workflows" and source guards; old control plane gone | 0039, 0040, 0049 |
| E. Agent sessions | Step-by-step AI sessions queue in the extension and use owned tabs | 0047 |
| F. Prove and ship | Production build, parity, live run, native loop removed, release record | 0041, 0042, 0043, 0044, 0046 |

| Task | Outcome | Needs |
| --- | --- | --- |
| WAS-T-0030 | Cutover branch created; log, status and Activity text restored; installer rewrite taken out | none |
| WAS-T-0031 | One job contract and one hash rule for every source | 0030 |
| WAS-T-0032 | WASM runner honours the same run options as the CLI; a late dwell no longer fails the job | 0030 |
| WAS-T-0033 | Any workflow runs as a whole job; Reddit-only checks and result filter removed | 0031, 0032 |
| WAS-T-0034 | Progress, screenshots and large results reach the requester | 0031, 0033 |
| WAS-T-0035 | Extension queue is the only site queue; survives worker restart; hung jobs are aborted | 0033 |
| WAS-T-0036 | Every workflow gets an owned work tab; tab ownership survives restart; tab steps work | 0035 |
| WAS-T-0037 | CLI, desktop app, dashboard and capture all submit through one job RPC | 0031 |
| WAS-T-0038 | `rzn-browser run` submits whole jobs with unchanged flags and output | 0034, 0035, 0037 |
| WAS-T-0045 | Clear error when extension and CLI versions differ; rollout order written | 0038 |
| WAS-T-0048 | `quick-extract` and `test-browser` deleted | 0038 |
| WAS-T-0039 | Cloud jobs use the same consumer and queue | 0033, 0035 |
| WAS-T-0040 | "Take workflows" switch and source guards; no migration of old state | 0039 |
| WAS-T-0049 | Paired-actor cloud control plane deleted | 0039 |
| WAS-T-0047 | Agent sessions queue in the extension and use owned work tabs | 0035, 0036, 0037, 0040 |
| WAS-T-0041 | One production build with no demo flags or test hooks | 0038, 0039 |
| WAS-T-0042 | Parity on the daily set and on every step kind | 0036, 0038, 0041 |
| WAS-T-0043 | Daily set run live in Sarav's Chrome | 0040, 0042, gate WAS-G-0003 |
| WAS-T-0044 | Native step loop, site queue and helper cloud claiming removed; step RPC kept for agent sessions only | 0042, 0043, 0047, 0048, 0049 |
| WAS-T-0046 | Guides updated, release record written, push decision requested | 0044, 0045 |

## Step-by-step callers

Some callers drive the page one step at a time over `browser.session_open`, `browser.execute_step` and `browser.session_close` instead of handing over a whole job. They fall into three groups (ruling of 14 December 2026):

| Group | Callers | Fate | Task |
| --- | --- | --- | --- |
| Agent sessions: an AI picks each step at run time | Desktop app agent via the MCP browser server (`rzn-browser mcp browser`) and the desktop bridge; `observe`, `act`, `observe-llm`, `extract-schema`, `llm-auto` | Stay step by step, but queue in the extension like jobs, hold the site slot, use an owned work tab, close on idle | WAS-T-0047 |
| Fixed recipes coded in Rust | `quick-extract`, `test-browser` | Deleted; `google/search` and `amazon/search` cover them | WAS-T-0048 |
| Paired-actor cloud control plane | `rzn-browser cloud serve`, `pair`, `run-workflow`, `exec-step` and the rest; the helper's `cloud.*` methods; the old cloud panel in the extension | Deleted; "cloud" means the fleet service only | WAS-T-0049 |

After WAS-T-0044 the step RPC serves agent sessions only. Any other caller found during the removal stops the task and goes to Sarav.

## Daily set

The daily set is a test list, not a product grouping. It is the short list of workflows that must produce identical results before and after the cutover (WAS-T-0042) and that are then run once each, live, in Sarav's Chrome (WAS-T-0043). It mixes the workflows he uses most with ones that exercise risky features. Every other manifest is still loaded, hashed and validated, and every one of the 24 step kinds gets an offline test.

| Site | Workflows | Why |
| --- | --- | --- |
| Reddit | `listing`, `thread`, `search`, `whoami` | Daily use; signed-in read |
| ChatGPT | `send` (with and without a file), `read` (with `--download-dir`), `recent_chats` | Upload, download, long runs |
| X | `open`, `search_posts`, `screenshot` | Screenshots, `--output-file` |
| LinkedIn | `whoami`, `profile` | Debugger evaluation on every step |
| Personal | `youtube/transcript`, `page/shot_top`, `x/feed_read` | Debugger, current-tab run, personal manifests |

Sarav may swap entries at any time. If he has not by the time WAS-T-0042 starts, this list is used.

## Rules for the implementer

- Work on `was/whole-job`. Never push and never merge to `main`. A push to `main` that touches `extension/` or `crates/rzn_runner/` publishes the extension within the hour.
- Build and test only through Make. Check free disk before a large build; the machine has been at 97 to 99 percent full.
- `crates/rzn_runner` is shared with today's production runs. Every change there needs a native test.
- Do not copy personal workflow contents into the repository, the tracker or reports. Use ids.
- Live runs happen only in WAS-T-0043, in Sarav's main Chrome, one run per workflow.

## Settled on 14 December 2026

- **No backward compatibility.** Every device starts with cloud off; old settings and fleet state are not migrated; re-signing in is fine (WAS-T-0040).
- **Step-by-step callers** are grouped as above (WAS-T-0047, 0048, 0049).
- **Daily set** defaults to the list above unless Sarav swaps entries.

Nothing in the plan waits on an answer. The only human steps are gate WAS-G-0003 before the live run and the push decision in WAS-T-0046.

## What happened to the earlier tickets

| Earlier ticket | Now |
| --- | --- |
| WAS-T-0001, 0003, 0017, 0020 (four-task demo) | Superseded by 0031, 0033, 0037, 0038, 0042, 0030 |
| WAS-T-0002, 0010 (queue, tabs) | Superseded by 0035, 0036 |
| WAS-T-0021 (live read), 0022 (parity and removal) | Superseded by 0043, and by 0042 with 0044 |
| WAS-T-0025 to 0029 (repairs after review) | Superseded: fixed on the branch or folded into 0030, 0035, 0041 |
| WAS-T-0011, 0012 (timing evidence), 0006 (signed public catalog), 0015 (result privacy) | Backlog. The code stays on the branch; the unused parts stay out of the production bundle |
| WAS-T-0004, 0005, 0016 (installer, first-run sample, software updates) | Backlog, unchanged |
| WAS-T-0007, 0008, 0009, 0013, 0018, 0024 (consent screens, scoped capture, shared jobs) | Backlog, unchanged |
| WAS-T-0014, 0023 (write intent and server reconciliation) | Backlog. Cloud writes keep today's production behaviour until these are done |
| WAS-T-0019 (release decision) | Backlog. WAS-T-0046 is the release record for this cutover |

## Risks carried into the cutover

- **A write interrupted mid-run has an unknown outcome.** The CLI reports it and does not resubmit. There is no journal that proves whether the site received it.
- **Cloud write retries are unchanged from production.** The reconciliation contract with the backend is not part of this wave.
- **Extension and CLI update separately.** For up to an hour after a push they can disagree; WAS-T-0045 makes that a clear error, not a hang.
- **The debugger is still used** by workflows that set a CDP flag. WAS-T-0042 checks it attaches only to the job's own tab.
