# Resume RZN Browser whole-job demo on macOS · 12 December 2026

Continue implementation and testing interactively. I want you to run the commands, diagnose failures, edit the isolated demo, iterate and collect evidence yourself. I moved to the CLI because manually ferrying commands and logs between sessions was painful. If macOS sandboxing blocks a test, request approval for that specific test through the CLI. Keep normal sandbox protections for other work. Do not ask me to paste logs you can read. I previously requested multiple GPT-6.2 agents for independent work where available. Keep one owner for edits and test runs. No tracker daemon, unattended dispatch or nested agent CLIs.

## Start here

- Original checkout at /Users/sarav/Downloads/side/rzn/rzn-browser is on main. Read AGENTS.md there and in the demo. Preserve unrelated edits to workflows/bing/README.md and workflows/bing/bing_images_download.json. The original holds untracked planning docs, patch and .tusker. Do not clean, reset or overwrite them.
- Implementation is already present as uncommitted changes across 17 files in /tmp/rzn-was-demo (macOS also calls it /private/tmp/rzn-was-demo). This separate local clone has no remote, branch was/whole-job-demo, base 0d2fb520f23e98c1b5375c20c837e8af5d9f46c9. Run git status -sb, git rev-parse HEAD, git remote -v and git diff --stat HEAD there. Make all runtime and test changes only in the isolated branch. Do not reapply the patch there.
- Origin/main automatically publishes extension/ and crates/rzn_runner/ via launchd every ten minutes when changed. Existing self-updating folders may pick releases up within an hour. No push, merge, release, publisher changes, personal profile, production traffic, live accounts or shared jobs. Never install this demo in a normal profile. The test bridge is enabled and the updater is disabled.
- Read docs/features/extension_runner/{DEMO-PROOF,DECISIONS,REVIEW,SPEC,STORIES}.md in the ORIGINAL checkout. DEMO-PROOF and this handoff describe progress. Earlier draft planning language predates my instruction to build the four-task demo. The full cutover remains on hold. Use the actual code and latest evidence over stale draft claims.

## Tracker and scope

Use the original checkout for Tusker. Read .tusker/work/epics/WAS.md and inspect the four contracts with tusker show or .tusker/work/tasks/WAS-T-NNNN.md. STORIES.md indexes all dependencies and acceptance cases. All 24 tasks still have backlog status. The original 19-task plan was revised after review. Code progress is ahead of tracker status. Follow the repo's proof and lifecycle rules, record sanitized evidence, and respect dependencies. Do not mark a ticket done just because code exists. Previously tusker check reported two skill-install issues. Recheck before attributing any failure to this work.

| Execution order | Evidence and remaining work |
| --- | --- |
| WAS-T-0020 | Isolation in place. Verify sanitized browser network trace and absence of production/updater calls. |
| WAS-T-0001 | Pinned personal job and WASM consumer implemented. Fake HTTP fleet round trip and negative tests passed with simulated page operations. Verify browser extraction. |
| WAS-T-0003 | Actual CLI, supervisor and native host passed framed stdio test with a simulated Chrome peer. Prove Chromium itself connects and receives one job. This is the current blocker. |
| WAS-T-0017 | Compare both routes on the same deterministic Reddit fixture in Chromium. Core result hashes agree. Real DOM, recipient isolation and browser negative cases remain unverified. |

Deferred backlog copied from STORIES.md for orientation. Consult live tickets for current status.

| Ticket | Outcome | Dependencies |
| --- | --- | --- |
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

## Product direction to preserve

One extension-owned WASM executor takes complete jobs and returns each result only to its requester. Desktop/CLI via native messaging and signed-in personal cloud polling are independent opt-ins. Cloud can run without the desktop helper. Direct unpacked distribution first. Public compatible workflow data refresh should work while signed out. Treat browser software updates separately. No legacy customer migration is needed. Retain native execution as a comparison build until daily workflow parity, never as silent fallback.

Keep user tabs untouched. Reuse owned work tabs safely, keep site specifics in workflow data, preserve queueing and waiting on busy. Use verified readiness and separately declared dwell even for background work. Minimize debugger dependence. Scope instrumentation to approved documents. Separate site/account grants for reading, reacting, filling and submitting. Personal and shared jobs must not inherit unrestricted local script privileges. Review found 91/121 workflows used JavaScript and the earlier LinkedIn script experiment failed without the debugger. Revalidate counts before generalizing. Later test packaged operations before choosing pilot sites. For future writes, review single delivery, acknowledged intent before action, uncertain outcomes after crashes and late reconciliation. No blind replay. These later decisions are outside the fixture demo.

## First action after checking isolation

The previous terminal run in /tmp/rzn-chrome-proof.log predates the harness fix. Chromium launched and a service worker appeared. At the old line 121 browser targets stayed at zero for 25 seconds. Neither workflow ran. Root cause unknown. The prior Work Mode sandbox separately blocked Chromium startup with Crashpad Mach bootstrap_check_in error 1100. Do not conflate these failures.

The revised extension/tests/whole-job-demo.spec.ts writes isolated manifests under both profile and temporary Chromium home, waits for socket and token, passes explicit paths through a private launcher, runs native --self-test, checks worker identity/build flags and logs Native handshake transitions. Self-test found exactly one correct endpoint. No successful post-fix Chromium run has been observed. Use the existing build first. Run this yourself in zsh and inspect the log even on failure.

```sh
cd /tmp/rzn-was-demo || exit 1
set -o pipefail
export PLAYWRIGHT_BROWSERS_PATH=/tmp/was-cdn BUN_INSTALL_CACHE_DIR=/tmp/was-buncache
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
export RZN_WHOLE_JOB_DEMO=1 RZN_PAGE_TEST_BRIDGE_ENABLED=1
make test-ext-e2e-run ARGS='tests/whole-job-demo.spec.ts --workers=1' 2>&1 | tee /tmp/rzn-chrome-cli-proof.log
```

Re-export these settings for each new shell. If build artifacts are missing or runtime source changes, use make test-whole-job-core to build the flagged binaries and extension and run focused tests. Prior result was 2 Rust and 53 extension tests passing. Use make test-whole-job-demo for full build, core, browser install and proof when needed. For a populated browser cache, core followed by the focused command avoids reinstalling. Use Make for all project compilation including make rust ARGS='…'. Never invoke Cargo or Bun directly. Keep sccache enforcement.

## Debugging and exit criteria

1. If hostLaunched is false, check actual extension origin, worker initialization, Chromium manifest lookup, executable permissions and native disconnect reason. Compare extension/tests/e2e/native_host_smoke.spec.ts. If launched but unconfirmed, check framed stdio, host stderr, socket/token selection and extension ping. If confirmed with zero targets, examine supervisor registration and browser.targets metadata. Avoid lengthening the timeout without evidence. Never expose token values.
2. Trace crates/rzn_browser/src/{demo_job,supervisor,main}.rs, crates/rzn_native_host/src/main.rs, extension/src/background.ts, extension/src/runner/{wholeJob.ts,nativeDemo.test.ts,wholeJobWasm.test.ts}, extension/src/fleet/{boot,jobs}.ts and extension/tests/fixtures/fake-reddit-fleet.ts. Inspect actual job dispatch and gate behavior. Preserve real browser and host boundaries. No simulated success, no relaxing assertions.
3. Verify separate isolated local and helper-free fleet profiles. Both must run the same pinned reddit/listing revision and WASM bytes against loopback HTTPS mapped to old.reddit.com. Check two ordered items aaa111 and bbb222 including all golden fields, equal canonical result hashes, matching job IDs, one invocation per source, zero native step attempts, correct separate recipients, no extra catalog fetch or outbound production traffic. Verify bad digest and missing WASM fail before opening a work tab. Compare tests with ticket acceptance criteria and add missing proof where appropriate. This is a fixture, not a live Reddit read.
4. Update the original DEMO-PROOF.md and tracker evidence with dated results, sanitized traces, hashes and gaps. Preserve new files in the diff using git add -N for new source files in the isolated clone. Run git diff --check. Regenerate git diff --binary HEAD from the clone to a temporary patch and verify git apply --check from the original base before replacing docs/features/extension_runner/whole-job-demo.patch and updating its SHA-256. Preserve any newer edits. Never apply to main.
5. Stop after the four-task comparison. Report what passed, what failed and which approvals or evidence remain. WAS-T-0021 is a separate authorized-site decision. No live-site run, write, native deletion or release in this session.

## Recovery if temporary storage disappeared

The original docs/features/extension_runner/whole-job-demo.patch matched the complete demo diff at handoff. SHA-256 was 63b7db816e54cea3b819a2665881a29dc4e8d85565d6ac1636122f58859c3012. Check DEMO-PROOF.md for later revisions. Only if the clone is gone, create a fresh isolated local clone from the original checkout with git clone --no-local, remove its origin, create was/whole-job-demo at the recorded base, verify the patch then apply it there with git apply --intent-to-add. Rebuild via make test-whole-job-demo with the environment above. Never overwrite an existing checkout or assume a differing diff is disposable.
