---
title: "CLI and runtime"
subject: cli-runtime
keywords: [CLI, supervisor, workflow, cloud, fleet]
part_of: architecture
kind: doc
lifecycle: current
code_conformance: unverified
read_when: "You need the command or local runtime state."
skip_when: "You need bridge internals. Open extension-native-host."
---

# CLI and runtime

The `rzn-browser` command-line interface starts workflows and manages the local
runtime. Use one command for each operation. Every operational command works
against the same local supervisor.

The command definitions live in
[`main.rs`](../../crates/rzn_browser/src/main.rs).

## Commands by need

| Need | Command |
| --- | --- |
| Run a known workflow | `rzn-browser run <system> <workflow>` |
| List workflows | `rzn-browser workflow list` |
| Inspect a workflow | `rzn-browser workflow inspect <system> <workflow>` |
| Validate a workflow | `rzn-browser workflow validate <path> --strict --json` |
| Validate the catalog | `rzn-browser workflow validate-catalog --strict --json` |
| Show workflow source dirs | `rzn-browser workflow dirs` |
| Check supervisor state | `rzn-browser supervisor status` |
| Wait for browser readiness | `rzn-browser supervisor ensure-ready` |
| Repair the local runtime | `rzn-browser heal` |
| Update CLI, host, extension, catalog | `rzn-browser update` |
| List browser bridges | `rzn-browser browser targets` |
| Find an open tab's exact ref | `rzn-browser browser tabs --url x.com/cerebras` |
| Check installation | `rzn-browser native-host doctor --browser chrome --json` |
| Register the native host | `rzn-browser native-host install --browser chrome` |
| Discover an unknown task | `rzn-browser llm-auto "<task>"` |
| Serve MCP tools | `rzn-browser mcp browser` |
| Manage owned devices | `rzn-browser fleet enroll`, `status`, or `disable` |

## Run path

```mermaid
flowchart TD
  run["rzn-browser run"] --> load["load + validate workflow JSON"]
  load --> conn["start or connect to supervisor"]
  conn --> ready["runtime.ensure_ready"]
  ready --> steps["execute steps over local JSON-RPC"]
  steps --> result["run result"]
```

The entry functions are
[`handle_run`](../../crates/rzn_browser/src/main.rs) and
[`run_supervisor_workflow`](../../crates/rzn_browser/src/native_runner.rs). The
supervisor method router is
[`SupervisorState::dispatch`](../../crates/rzn_browser/src/supervisor.rs).

## Local state

The runtime root is selected by
[`runtime_paths.rs`](../../crates/rzn_core/src/runtime_paths.rs). It contains,
as applicable:

- `run/` for the supervisor socket and lock.
- `secure/` for the supervisor token and private artifacts.
- `workflows/builtin/` for installed workflows.
- `workflows/user/` for user workflows.
- Saved run data managed by
  [`run_store.rs`](../../crates/rzn_browser/src/run_store.rs).

Use `--app-base` for a separate local root. Set fleet path variables too when
you need a disposable fleet test. A supervisor restart clears in-memory browser
sessions. It does not remove saved workflow results or user workflows.

## Readiness

`connected: true` is not enough. Readiness also checks bridge response health,
required extension capabilities, target identity, and native transport.

```mermaid
flowchart LR
  conn["connected"] --> health["bridge responds"]
  health --> caps["capabilities present"]
  caps --> ident["target identity matches"]
  ident --> ready["ready"]
```

Use `supervisor ensure-ready` before a run. Use `rzn-browser heal` when the
readiness report provides a recovery path. `heal` restarts a stuck supervisor,
re-registers the native host, restarts the extension bridge, and reports what
is left.

## Cloud and fleet

Cloud and fleet are coordination layers. Cloud pairs an actor and dispatches
commands over its own connection. Fleet enrolls a device, polls for jobs,
fetches workflow data, and posts results. Each job still enters the local
supervisor and extension path.

## Local whole-job RPC on was/whole-job (unreleased)

Use the authenticated supervisor socket. The supervisor derives the pairing from its local credential, and binds the accepting browser instance and queue. A different browser is not a fallback. The supervisor's routing memory is process-local.

- `job.submit`: pass `{job, browser_target?}`. The job includes job_id, workflow_id, workflow_hash, manifest, params and options. A queued or running reply acknowledges admission, not completion.
- `job.events`: pass `{job_id, after}`, initially cursor zero. Consume the ordered messages and use the returned cursor for the next wait. Progress is best effort and a slow listener does not hold up execution.
- `job.status` and `job.cancel`: pass `{job_id}`. Status is the reconnect path. Never infer that effects did not happen from a disconnected client. Only interrupted read-only runs are eligible for one automatic CLI retry.

The native host forwards job notifications. The supervisor retrieves artifacts from the bound browser in 512 KiB chunks, verifies SHA-256 and writes the run's files under runs/artifacts. Results above 8 MiB use a JSON artifact. The serialized run result has a 32 MiB hard limit; larger replies return result_too_large. These limits do not increase cloud result limits.

### Queue and cancellation on the cutover branch

One Chrome profile runs at most one workflow per site, across accounts and sources. For example, LinkedIn need not wait for Reddit, but a second Reddit read waits even if its hostname or account differs. Separate profiles have independent queues. A queue admits up to 32 waiting jobs, with at most ten minutes waiting for a slot. A site challenge pauses that site for 15 minutes. Server pauses can also apply.

The worker saves queue identity and waiting order in browser session storage. On worker replacement, ask for status with the original ID: a previously running job becomes interrupted rather than silently starting over. This does not promise persistence through browser exit. Reads may be retried once by the CLI; for an interrupted external write, check the outcome manually before deciding what to do. A run has no overall CLI time limit unless you pass --timeout in seconds; individual steps still have deadlines. Ctrl-C requests cancellation. An occupied site remains reserved until execution settles or its browser operations have been positively stopped.

## Which window a work tab opens in

A workflow or agent session opens its page as an unselected tab in the last used
Chrome window that is on screen. Adding a tab to a minimized window makes Chrome
restore and focus it, so when every window is minimized, or none is open, the
extension opens a window behind the user's apps with a blank first tab. Jobs share
that window, and it closes with the last of them. Before this, every run failed at
its first navigation with `WORK_TAB_UNAVAILABLE`.

## Running in a tab you name

`--tab-ref` runs in that exact tab and never swaps it for another one: a closed tab
fails with `TAB_MISSING`. `browser tabs --url <address>` prints the refs of the open tabs showing
that address or a page below it, the tab used last first. It cannot list every open tab, and
it leaves private windows out.

X and LinkedIn can leave lists empty when Chrome does not draw the page. For sites with
`render: true` in `work-tab.json`, local runs try to keep unselected tabs drawn with debugger
focus emulation. Server runs never attach the debugger. They open the page as the selected tab
of a separate, unfocused window and close it after the run unless the user takes over.
On macOS Chrome may stop drawing a fully covered window. Capture of opened pages skips
every tab a run is using.

## How a failed listing reports itself

A run of an `rzn.items/v2` workflow that fails exits 1 and still prints its run result, whose
`output` is a page with a `stop_reason`: `auth` (sign-in page), `challenge` (bot check) or `error`
with a class (`transient`, `rate_limited`, `permanent`), a `code` when there is one, and a message.
That includes a run Chrome never started. `--agent-output` carries the page in `result`. Ctrl-C and
invalid parameters print no page.

A script step that only reads runs again, at most twice, when the site replaces the page under it.
So a sign-in page that appears during a read is reported as `auth`.

## Interactive agent sessions on the whole-job branch

Desktop, MCP and interactive CLI tools choose the next operation after seeing
the page. They open a local session. Opening with a URL returns a session ID
and queue position; the first operation waits for the site slot and work tab.
Opening without a URL defers admission to the first navigation. Sessions
hold the same per-site slot as workflows. A transfer must reserve the new
site before moving and cannot wait on another session holding that site.

The session can target only its own tab. Another tab yields
`session_tab_mismatch`, a busy destination yields `session_site_busy`, and a
wait exceeding the request budget yields `session_queue_timeout`. Closing,
pressing Stop or reaching the idle limit (ten minutes unless specified at
open) releases the slot. A click or script that opens another page on the same
site keeps the session; the next operation waits for that page. Leaving the site
any other way than an explicit navigation ends it. When the worker is replaced or
the supervisor restarts, open sessions end and free their sites: `session_lost`
means open a fresh session; no prior action is replayed. The local source switch also
governs new sessions.
