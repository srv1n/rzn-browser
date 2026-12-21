---
title: "System overview"
subject: overview
keywords: [system, architecture, install, workflow]
kind: doc
lifecycle: current
code_conformance: unverified
read_when: "You need the map of the product."
skip_when: "You need one subsystem rule. Open that subsystem page."
---

# System overview

RZN Browser runs browser tasks on a local machine. It drives a browser profile
that you own, with your real sessions and logins. A workflow is one JSON file
that describes a repeatable task. An agent or a human runs it with one command.

The product exists to remove per-run LLM cost. A site is figured out once, by a
human or by `llm-auto`, and stored as a workflow. Every replay after that is
deterministic and needs no model.

## Execution path

```mermaid
flowchart TD
  cli["rzn-browser run"] --> runner["native_runner"]
  runner --> wf["workflow_runner"]
  wf -->|local JSON-RPC, authenticated socket| sup["supervisor"]
  sup -->|native messaging| nh["rzn-native-host"]
  nh --> ext["extension service worker"]
  ext --> cs["content script"]
  ext --> cdp["CDP fallback"]
  cs --> page["web page"]
  cdp --> page
```

Each hop has one job:

| Hop | Job |
| --- | --- |
| CLI (`rzn-browser`) | Parses commands, loads workflows, talks to the supervisor. |
| `workflow_runner` | Executes steps, retries, timeouts, and result assembly. |
| Supervisor | Owns local readiness, browser targets, runs, and method dispatch. |
| Native host | Forwards frames between the supervisor and the browser. It chooses no policy. |
| Extension | Performs the page work through content scripts or CDP. |

The supervisor, native host, and extension are the bridge. The browser is the
only component that touches the page.

## Coordination paths

Cloud and fleet are optional coordination layers. They do not replace the local
path.

- **Cloud** pairs an actor and dispatches commands over a WebSocket.
- **Fleet** enrolls a device, polls for jobs over HTTP, fetches workflow data,
  and posts results.

Both paths end in the same local supervisor and extension chain on a machine
that the operator owns.

## Reading order

Read the pages in this order:

1. [Architecture](architecture.md) — component boundaries and the run path.
2. [CLI and runtime](cli-runtime.md) — commands and local runtime state.
3. [Extension and native host](extension-native-host.md) — the browser bridge.
4. [Contracts and Rust SDK](contracts-sdk.md) — data shapes and embedding.
5. [Workflow authoring](workflow-authoring.md) — write or change a workflow.
6. [Installation and operations](installation-operations.md) — install and diagnose.
7. [Testing](testing.md) — pick a check, report proof.
8. [Release](release.md) — package and publish.
9. [Security](security.md) — permissions, side effects, and LLM data.
10. [Developer guide](developer-guide.md) — build and check the repository.
11. [Documentation guide](documentation.md) — write or update these pages.

## Key sources

| Path | Role |
| --- | --- |
| [`crates/rzn_browser/src/main.rs`](../../crates/rzn_browser/src/main.rs) | Command definitions. |
| [`crates/rzn_browser/src/native_runner.rs`](../../crates/rzn_browser/src/native_runner.rs) | CLI adapter into the runtime. |
| [`crates/rzn_browser/src/workflow_runner/`](../../crates/rzn_browser/src/workflow_runner/) | Shared execution loop. |
| [`crates/rzn_browser/src/supervisor.rs`](../../crates/rzn_browser/src/supervisor.rs) | Local method router and runtime state. |
| [`extension/src/background.ts`](../../extension/src/background.ts) | Extension service worker. |
| [`workflows/`](../../workflows/) | Built-in workflow catalog. |

<!-- tusker:docs-map:begin -->
```mermaid
graph TD
  n_architecture["Architecture"]
  n_cli_runtime["CLI and runtime"]
  n_contracts_sdk["Contracts and Rust SDK"]
  n_cutover_findings["cutover-findings"]
  n_developer_guide["Developer guide"]
  n_documentation["Documentation guide"]
  n_extension_native_host["Extension and native host"]
  n_extension_runs_every_job["extension-runs-every-job"]
  n_installation_operations["Installation and operations"]
  n_live_cutover_scope["live-cutover-scope"]
  n_live_read_browser_profile["live-read-browser-profile"]
  n_overview["System overview"]
  n_release["Release"]
  n_runner_architect_review["runner-architect-review"]
  n_runner_fixture_review["runner-fixture-review"]
  n_security["Security and privacy"]
  n_site_execution_order["site-execution-order"]
  n_suspend_before_release["suspend-before-release"]
  n_testing["Testing"]
  n_whole_job_cutover_plan["whole-job-cutover-plan"]
  n_workflow_authoring["Workflow authoring"]
  n_architecture -->|link| n_cutover_findings
  n_architecture -->|part of| n_overview
  n_cli_runtime -->|part of| n_architecture
  n_contracts_sdk -->|part of| n_architecture
  n_cutover_findings -->|link| n_live_cutover_scope
  n_cutover_findings -->|link| n_suspend_before_release
  n_cutover_findings -->|part of| n_overview
  n_developer_guide -->|link| n_testing
  n_developer_guide -->|part of| n_overview
  n_documentation -->|part of| n_overview
  n_extension_native_host -->|part of| n_architecture
  n_extension_runs_every_job -->|decides for| n_whole_job_cutover_plan
  n_extension_runs_every_job -->|part of| n_overview
  n_installation_operations -->|part of| n_developer_guide
  n_live_cutover_scope -->|decides for| n_overview
  n_live_cutover_scope -->|part of| n_overview
  n_live_read_browser_profile -->|decides for| n_overview
  n_live_read_browser_profile -->|part of| n_overview
  n_overview -->|link| n_architecture
  n_overview -->|link| n_cli_runtime
  n_overview -->|link| n_contracts_sdk
  n_overview -->|link| n_developer_guide
  n_overview -->|link| n_documentation
  n_overview -->|link| n_extension_native_host
  n_overview -->|link| n_installation_operations
  n_overview -->|link| n_release
  n_overview -->|link| n_security
  n_overview -->|link| n_testing
  n_overview -->|link| n_workflow_authoring
  n_release -->|part of| n_overview
  n_runner_architect_review -->|link| n_runner_fixture_review
  n_runner_architect_review -->|part of| n_overview
  n_runner_fixture_review -->|part of| n_overview
  n_security -->|part of| n_overview
  n_site_execution_order -->|decides for| n_overview
  n_site_execution_order -->|part of| n_overview
  n_suspend_before_release -->|decides for| n_overview
  n_suspend_before_release -->|part of| n_overview
  n_testing -->|part of| n_overview
  n_whole_job_cutover_plan -->|part of| n_overview
  n_whole_job_cutover_plan -->|source| n_extension_runs_every_job
  n_whole_job_cutover_plan -->|source| n_live_read_browser_profile
  n_whole_job_cutover_plan -->|source| n_runner_architect_review
  n_whole_job_cutover_plan -->|source| n_runner_fixture_review
  n_whole_job_cutover_plan -->|updates| n_architecture
  n_whole_job_cutover_plan -->|updates| n_cli_runtime
  n_whole_job_cutover_plan -->|updates| n_extension_native_host
  n_whole_job_cutover_plan -->|updates| n_release
  n_whole_job_cutover_plan -->|updates| n_testing
  n_whole_job_cutover_plan -->|updates| n_workflow_authoring
  n_workflow_authoring -->|link| n_security
  n_workflow_authoring -->|part of| n_overview
```
<!-- tusker:docs-map:end -->
