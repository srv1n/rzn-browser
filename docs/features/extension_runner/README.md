# The extension as the runner

Status: planned, 3 Dec 2026. Nothing here is built. The product spec, proof rows and review questions are
in the backend repo: `../backend/docs/plans/browser-fleet/extension-runner.md`. Tasks: BFL-T-0033 to
BFL-T-0041 in the backend's Tusker. This file says what changes in this repo.

## What changes for a person

| | Today | After |
|---|---|---|
| Join the fleet | Run `make install` (or the Windows installer), load the extension, sign in | Load the extension, sign in |
| Local runs from the CLI or desktop app | Need the helper | Unchanged; still need the helper |
| Both on one browser | The helper claims server jobs and drives local runs | The extension claims server jobs itself; the helper only drives local runs; one job at a time |
| Workflow updates | The helper syncs the catalog to disk | The extension syncs the catalog to its own storage |
| Extension updates | `make install` rebuilds | Manual: download, replace the folder, Reload. The Account page says when one is needed |

## Why the helper cannot ship inside the extension

Chrome gives an extension no way to install or start a native program. A native-messaging host is
registered by a file on disk (macOS, Linux) or a registry key (Windows) that only an installer can write.

## Where each part lives

| Part | Today | After |
|---|---|---|
| Step handlers (page scripts, click, type, scroll, capture, screenshot) | Extension | Extension, unchanged |
| Workflow runner | `crates/rzn_browser/src/workflow_runner/` inside the helper | A shared crate with no file, env or network use. Linked natively by the CLI and supervisor; built as WebAssembly for the extension |
| Sign-in and enrollment | Account page opens the server's page; `fleet_cli/signin.rs` trades the code and enrolls | `extension/src/fleet/account.ts` does both with `fetch`; tokens in `chrome.storage.local` |
| Check-in, claim, result | `supervisor_fleet.rs` | `extension/src/fleet/client.ts` and `jobs.ts`, on a 30 s `chrome.alarms` alarm |
| Catalog | `fleet_catalog.rs`, files under the app folder | `extension/src/fleet/catalog.ts`, IndexedDB, same sha256 rule |
| Account report and `expect_account` | `supervisor_fleet/accounts.rs`, `workflow_runner/expect_account.rs` | The whoami workflows run through the in-extension runner; `expect_account` is in the shared crate |
| Files a run produces | Disk | Standalone: the extension's origin-private storage with a download list. With the helper: disk |
| Native broker | Required | Optional. Tried at start and on a slow alarm; a missing host means standalone |

`extension/src/fleet/` and the shared runner crate (proposed name `rzn_runner`) do not exist yet.

## The two task sources

```
server ──HTTPS──► fleet client ──┐
                                 ├──► job gate (one at a time) ──► runner ──► step handlers
CLI / desktop ──native broker────┘        local runs keep the native Rust runner and send steps
```

- Only the extension claims (WAS-T-0052). Its bridge hello always says so (`claims_fleet_jobs`),
  so an older supervisor skips its fleet loop for that browser; the supervisor itself has no claim.
- While a local session is open the extension claims nothing and reports busy.
- While a server job runs, a local session is refused with `BROWSER_BUSY_FLEET_JOB`.

## Manifest changes

- `content_security_policy.extension_pages` gains `'wasm-unsafe-eval'` to load the runner module.
- No new permissions: `alarms`, `storage`, `downloads`, `scripting`, `debugger` and `<all_urls>` are
  already declared. `nativeMessaging` stays for the optional broker.

## The debugging banner

Chrome shows it only while `chrome.debugger` is attached. Script steps use `chrome.scripting` by default
and show nothing. On 3 Dec, across the X, Reddit and LinkedIn workflows:

- Reddit read workflows: no debugger.
- X `x_search_posts`, `x_list_timeline`, `x_profile_posts`, `x_open`, `x_export_account`: `capture_responses`
  attaches it. Planned: capture in `pageBridge` by wrapping `fetch` and `XMLHttpRequest` (BFL-T-0038).
- LinkedIn: 26 script steps in 10 workflows set `use_cdp_eval`. Why is not yet known (BFL-T-0038).

## What does not change

- The workflow manifest format, the step types and every workflow file.
- The CLI, the supervisor's local method router and the native host for local runs.
- The server's fleet API, apart from one optional field (minimum extension version) in the check-in reply.
- The Web Store position: workflows are code the server sends, so the extension stays Load unpacked.

## Spike result

3 Dec 2026, BFL-T-0033. **Decision: WebAssembly.** The Rust runner compiled for
`wasm32-unknown-unknown` without rewriting `rzn_core::dsl` or the run loop, and ran
`reddit/listing` inside the extension with no helper process.

### What moved

- New crate `crates/rzn_runner`: the run loop and `expect_account` (moved from
  `crates/rzn_browser/src/workflow_runner/`), the param substitution (`workflow_params.rs`, moved
  whole), the pure half of `workflow_failure_report.rs` (`WorkflowRunFailure`, the report context
  builder) and the failure classes and fingerprint from `workflow_health.rs`. No file, environment,
  process or network use.
- Time goes through a `Timer` trait (`timer.rs`): tokio natively, `Date.now()` and `setTimeout`
  in the browser. Step watchdog, transient retry, run deadline, cancellation polling and the
  session-close bound all use it.
- The manifest arrives as a value (`load_manifest_value`); screenshot bytes go to
  `RunEventSink::on_screenshot`, which returns the URI the result lists; the step grace and the
  approval overrides arrive in `RunOptions` (`step_rpc_grace_ms`, `step_overrides`).
- `rzn_browser/src/workflow_runner/mod.rs` is now the native glue: file reads, the `RZN_*`
  environment settings, writing screenshots under the run's artifact folder, and the
  `schema/actions.json` step lint. The CLI, supervisor, fleet loop, capture and cloud callers are
  unchanged.
- `rzn_core::dsl` needed nothing: the run loop never called it. Its only use, the pre-run step lint
  (`jsonschema`, which does not build for WebAssembly), stays in the CLI glue. Duplicated: the
  40-line base64 decoder (also in `main.rs`).
- Tests: the 1,523 lines of runner tests moved with the crate (44 tests including the param tests,
  `cargo test -p rzn_runner`); `rzn-browser` keeps one test for writing screenshots to disk, and its
  full suite (368 + 11 + 8) passes.

### In the extension

- `extension/src/runner/pkg/` is the generated module (committed, so the extension builds without a
  Rust toolchain); `extension/src/runner/build-wasm.sh` regenerates it (wasm-bindgen 0.2.100, the
  version the crate pins). `build.sh` copies the `.wasm` to `runner/` in every build.
- `extension/src/runner/index.ts`: the step function maps the runner's four calls onto the broker
  dispatcher the native host feeds (`browser.session_open` mints a session id,
  `browser.execute_step` and `browser.session_close` become the `execute_step` and `session_close`
  broker messages, `browser.snapshot` is not wired). The module loads on first use with `fetch` +
  `WebAssembly.instantiateStreaming`; service workers cannot `import()`.
- Dev builds only (`RZN_PAGE_TEST_BRIDGE_ENABLED=1`): the message
  `{ cmd: 'rzn_runner_spike_run', manifest, params }` from an extension page runs the manifest and
  answers with the `RunResult`, the event types and the timings. A module that does not load answers
  `RUNNER_WASM_LOAD_FAILED`; broker runs are unaffected. The hook in `background.ts` is one marked import and one
  marked five-line block.
- `manifest.base.json`: `extension_pages` is now `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`.

### Numbers (MacBook, headless Chromium 140, Playwright)

| | |
|---|---|
| Module | 477,762 bytes `.wasm` (184,296 gzipped), 17 KB JS glue; release profile `opt-level = "z"`, LTO, stripped, no `wasm-opt` |
| Production `background.js` | up to about 7.5 KB of minified glue stays in (the module's top-level state survives tree shaking); the dev message is dropped |
| Load (fetch + instantiate, first use in a fresh worker) | 2.3 to 4.7 ms over four runs |
| `reddit/listing` end to end (3 steps, session open to result) | 89 to 130 ms over four runs; returns `rzn.items/v2` with the fixture's three posts (the promoted row skipped) and `next_cursor` |

`extension/tests/extension-runner-spike.spec.ts` runs the catalog's `reddit-listing.json` unchanged.
Live old.reddit.com sends a logged-out headless browser to `/login?reason=lor2` (seen 3 Dec), and
Playwright's routing does not see the tab the extension opens, so the spec maps `old.reddit.com` to a
local HTTPS server (`--host-resolver-rules`, self-signed certificate) serving a listing fixture.
`RZN_SPIKE_LIVE_REDDIT=1` runs it against the live site. The spec also checks the failure cases on the
browser side, with the same outcomes as the native tests: a step that outlives its watchdog fails the run
with `timed out after 200ms` and class `timeout`; cancellation mid-step ends it `cancelled` /
`run_cancelled`; both close the session.

### `executeWorkflow` next to the Rust runner

`executeWorkflow` (`background.ts`, about 1,230 lines) runs a broker task's `steps` array. It has its
own copy of the step handling for navigation, waits, page source and more, rather than calling the
`execute_step` dispatcher. Next to the Rust runner it lacks:

| | Rust runner | `executeWorkflow` |
|---|---|---|
| Input | Canonical manifest + params: validation, defaults, enum and type checks, `{param}` substitution, script param injection | Pre-built executor steps; no params |
| Transient retry | Up to 2 retries on bridge errors, never on rate limits | Only `get_page_source` retries its own script call |
| Write guard | Steps declaring `external_write` are never retried | None |
| Account check | `expect_account` runs the site's whoami first and ends the run as an auth wall on a mismatch | None |
| Output | `result.output_selector` step and path; `rzn.run_result` envelope | `{ results: [...] }` of every step, plus HTML for page-source steps |
| Stop | `stop_workflow` from a step ends the run early as a success | Not read |
| Step watchdog and run deadline | Per step (timeout + grace) and per run | Per action timeouts; the broker lease watchdog over the whole task |
| Failure report | `failure_summary` class, failing step, fingerprint; snapshot on error | `STEP_EXECUTION_ERROR` with a message |
| Cancellation | Polled before and during every step; the session is closed | The broker lease is cancelled; the response is dropped |

So the build runs the Rust runner over the `execute_step` dispatcher and does not grow
`executeWorkflow` into a third runner.

### Left for the build tasks

- Screenshots stay in the step output in the extension (`screenshots: false`); origin-private storage
  is section 3.5.
- `browser.snapshot` (snapshot modes) is not wired in the step function.
- The failure-report `platform` field comes from the compile target and reads `linux` in WebAssembly;
  the extension submits no reports today.
- The `.wasm` ships in production builds although only the dev message uses it so far.

## Server jobs and the gate

3 Dec 2026, BFL-T-0036 and BFL-T-0037 (with the BFL-T-0034, 0035 and 0040 modules wired in).

- `extension/src/fleet/boot.ts` is the service-worker wiring: `installFleet()` at the top of
  `background.ts` keeps the 30 s check-in alarm, routes the `fleet_account` message, forgets a
  revoked device, and turns the update notice into the toolbar badge (`UPD`) and an "Update
  needed" banner on the Account page. No device token (signed out, or a helper-enrolled browser)
  means no check-in and no claiming.
- `extension/src/fleet/jobs.ts`: the claimed job goes to `chrome.storage.session` before any work,
  its manifest comes from the catalog store (or by its exact hash, verified), and it runs through
  the WASM runner over an in-worker broker dispatch. The result is the helper's `FleetResultPost`;
  it stays in session storage until the server takes it, is posted again after each check-in while
  the lease lasts, and a 409 is dropped. A worker that restarts with a job on record posts the
  helper's restart result (aborted, `browser_unavailable`), so the job is requeued unspent.
  Handed back to the same browser, it runs once more only when its manifest only reads
  (`onlyReads` in `fleet/contract.ts`, the helper's rule too) and it is not single-delivery. An ended
  job that may have changed something is remembered for 48 hours, also across a full browser restart
  (`fleet.finishedJobs`), and never runs again. It is marked there before its first step, so an extension
  reload in the middle of it does not lose it: handed out again, it answers `outcome_unknown`. The mark goes
  only if the job ends before its first step. If the mark cannot be saved, the job does not start and is
  given back, the Account page says why, and no job is taken until a save works again (tried at each
  check-in). The 48 hours follow the computer's clock: set forward by two days, it ends them early. A read is not remembered: handed out again under a
  later lease, it runs again. Only one that stopped the worker twice within two minutes is kept there too.
  When a job comes back under a later lease while its result is still held, the answer to that
  result was lost. It is handed in under the new lease, the only one the server still takes. A
  held give-back or restart report is no result: the job runs again if `mayRun` in `fleet/queue.ts`
  allows it. A held result carries the workflow hash it was made under. When the new lease names
  another hash, or the result names none (held before this rule), it is never handed in: a read runs
  again, anything else is reported as `job_conflict`. A job that is paused before
  anything of it ran is always answered with `tasks_paused`, also when its deadline ran out or the
  worker restarted meanwhile. Known limit: a job that was running when the whole browser stopped leaves no record. A
  read may then run again; for a write only the server's single delivery stops a second run. A
  `chrome.runtime.getPlatformInfo` call every 20 s keeps the worker awake during a job.
- `extension/src/fleet/gate.ts`: one holder, `server:<job_id>` or `local:<session_id>`, each with a
  lease, mirrored to session storage. A local run's step (native `execute_step`) takes or renews a
  2 minute hold; `session_close` frees it. While a server job holds the gate a local step is
  refused with `BROWSER_BUSY_FLEET_JOB` and the job's remaining time; a job that arrives while a
  local run holds it waits inside its deadline, else ends `timed_out`. While a local run holds it
  the check-in asks for no job.
- The ping reply's `capabilities.claims_fleet_jobs` is always true, signed in or not
  (WAS-T-0052): a helper from before that ticket reads it on every ping and its fleet loop for that
  browser stays quiet (state `extension_claims`), finishing a job it already holds. `fleet_jobs`
  beside it says whether this browser takes jobs and in words why not; `fleet status` prints it.
- **Pause tasks** (Settings) is kept apart from **Take workflows**, so resuming brings back what the
  person had. With a desktop helper there is one pause for the computer: a press goes to the helper
  (which holds local runs), and every browser that uses it follows within half a minute. With no
  helper it pauses this browser alone. A press the helper did not hear counts here at once and is
  passed on when it is back; the newest press wins, and a resume older than two minutes is dropped,
  so it cannot lift a pause set since in another browser. The first claim of a new worker waits up
  to two seconds for the helper's answer. A server job that has not started when the pause comes
  (or when Take workflows is switched off), also one arriving just then, is given back as `browser_unavailable`; one already running goes on.
  An arriving job is dealt with before a new catalog is fetched, and waits at most 20 seconds for its
  own workflow; a catalog that does not come in a minute is left for the next check-in.
- The helper never checks in, so after 14 days the server calls its device dormant and may refuse
  it the catalog (401 or 403). The helper keeps the workflows it has, says so in `fleet status` and
  asks again every ten minutes. Only an answer naming `device_revoked` stops it.
- No native host installed: noted once in session storage, then retried every 5 minutes, also
  across worker restarts; the 30 s keepalive alarm no longer reconnects in that state.
- Site accounts: each check-in with no job running reads one due site with the catalog's
  `<site>/whoami` (daily per site, as the helper). The read takes the gate like a job, so it never
  runs beside a server job or a local run; a held gate skips it until a later check-in. Check-ins
  carry the result in `accounts`; the Account page lists them and keeps a typed account.
- `fleet_jobs` is read from the stored device when the worker starts; the ping reply waits
  for that read (250 ms at most), so the first ping after a restart already carries it.
- A helper that does not know `claims_fleet_jobs` keeps claiming for its browsers. The helper's `account.status`
  now carries `understands_claims_fleet_jobs: true`; when the broker is connected and the helper
  holds a device for this browser without that field, the extension refuses to sign in or add the
  browser and says to update the desktop helper or move the browser to the extension.
- Proof so far: `src/fleet/{boot,jobs,gate}.test.ts`; `tests/extension-fleet-job.spec.ts` (headless,
  loopback fake fleet: a `reddit/listing` job claimed, run and posted; a worker stopped mid-job
  reports the job interrupted on restart; and the same job beside a connected, enrolled helper);
  `cargo test -p rzn-browser fleet`.

## LinkedIn and the debugger

3 Dec 2026, BFL-T-0038. **The page's security policy blocks string evaluation, so every LinkedIn
script step needs the debugger. No flag was removed; `linkedin_whoami` gained the one it lacked.**

- A workflow script is a string. Without the debugger the extension runs it with
  `chrome.scripting` in the page's world by building an `AsyncFunction` from it. That is string
  evaluation, which the page's Content-Security-Policy governs. The only fallback is a `<script>`
  element that carries the page's nonce.
- LinkedIn's signed-in pages send a `script-src` of hashes and hosts, with no `'unsafe-eval'` and no
  nonce. The `/feed/` response, read with `curl -sI` on 3 Dec without a login, shows this.
  `AsyncFunction` throws, no nonce is found, and the step fails with "CSP blocks unsafe-eval and no
  script[nonce] available on the page" before its first line runs. Guest pages
  (`www.linkedin.com/`, `/login`) sometimes carry a nonce, so a logged-out check can pass and
  mislead.
- `use_cdp_eval` sends the step to `Runtime.evaluate` through `chrome.debugger`. The page's policy
  does not apply there, and the debugger is what brings up the banner.
- No trusted-types header (`require-trusted-types-for`) was seen. The block is the policy alone.
- Proof: `extension/tests/linkedin-csp-eval.spec.ts` serves a page at `www.linkedin.com` with that
  policy and runs all 27 LinkedIn script steps with the flag off. Each fails with the error above.
  The same kind of step with the flag on runs.
- That set includes `linkedin_whoami` step `s3`, which ran on `/feed/` without the flag and would fail
  the same way on a signed-in browser. It now sets `use_cdp_eval`. Not yet confirmed live: no
  LinkedIn login was available.

**26 Dec 2026, WAS-T-0055: server jobs and the account Check run these scripts without the debugger.**
The build (`extension/packagedScriptsBuild.ts`) turns the scripts with a CDP flag, of the read-only
workflows listed in `extension/live-workflows.json`, into functions of the extension, found by the hash
of the script's text. The page's policy does not govern those. Local jobs still use the debugger.

- A server job whose script the extension has no copy of is refused: "A managed read cannot attach the
  debugger, and this extension has no copy of the script. Update the RZN extension."
- Each copy knows the workflows it was packed for, their arguments and the site. It runs for no other
  workflow or argument and does nothing on another site. `extension/src/serverScript.ts` decides.
- A script without a CDP flag runs as the catalog's text (ruled 26 Dec 2026), so a broken site can be
  repaired without an extension release. Packed or text, it goes into the exact document that was
  checked for the job's site; a page that changed meanwhile refuses it.
- **31 Dec 2026, WRK-T-0023:** For a server job on a site with `render: true` (X and LinkedIn),
  the extension attaches to the new, unselected job tab solely to send
  `Emulation.setFocusEmulationEnabled`. Chrome shows its debugging banner during the attachment.
  The page then reports itself as visible and focused to X or LinkedIn, as in local jobs.
  The selected tab and window keep focus. The extension detaches when the job ends, fails, is
  cancelled or loses the tab; a new worker detaches orphaned sessions without closing tabs.
  If Chrome refuses or the person dismisses the banner, the job continues. The job warns
  `render_unavailable`. Activity shows it on success or for hidden pages and missing posts;
  other failures keep their own reason. Account Check and Activity test runs do not request drawing.
- The debugger is refused where it attaches (`extension/src/cdp/attach.ts`), for every step kind, in a
  tab opened for a server job, an account Check or a test run on the Activity page. It
  stays refused until the tab is closed, also after the job ended and the person took the tab over: a
  script the job put into the page can still be running there (WAS-T-0057).
- Known limit: a local workflow that needs the debugger, or needs the tab drawn (X, LinkedIn), fails in
  such a tab with "Open the page in a new tab to run this." The list of such tabs outlives the
  extension's worker, but not a reload or an update of the extension.
- A test run on the Activity page passes the same checks as a server job (`siteAccess` in
  `extension/src/runner/fleetConsumer.ts`): the added account, where the workflow uses the signed-in
  session, and only the site its manifest declares, whatever address a parameter holds.
- A scope that is a host stands for that host and what is under it, on https. `*` (only `web/article`)
  stands for any public https site and needs no account: no IP address, `localhost`, `.local`,
  `.internal`, `.lan`, `.home.arpa` or name without a dot. A public name that resolves to a private
  address is not caught. A word ("local_output") stands for no site. A workflow with the signed-in
  session and no scope opens nothing. `src/runner/siteAccess.test.ts` has a row for every workflow.
- Known limit: a job closes its own tab when it ends, but if the extension's worker dies during the job
  the tab stays open, unselected, until the person closes it. A new worker cannot tell a job's tab from
  one the person has taken over since, so it closes none.
- So a changed script in a live LinkedIn workflow, or in `x/whoami`, needs an extension release first,
  then the catalog.
- Before a workflow goes live: add its id to `live-workflows.json` and give it a page in
  `extension/tests/fixtures/liveSites.ts`. `src/runner/liveCatalog.test.ts` names any workflow a server
  job would refuse. The publisher in the backend repo does not run this check: run
  `make check-live-workflows` by hand (`docs/system/release.md`, "Publish the workflow catalog").
- Proven on fixture pages with LinkedIn's signed-in policy. Not yet confirmed on the live site.

Not used: `chrome.userScripts.execute` (Chrome 135 and later) runs a code string under a policy the
extension sets, but needs the `userScripts` permission and the person must switch on "Allow user
scripts".

## Updating the extension

A Load-unpacked extension never updates itself. When the server's minimum extension version is above
the one installed, the Account page and the toolbar badge say "Update needed" with a download link.
To update:

1. Download the current extension from the link in the notice.
2. Replace the extension folder you loaded with the downloaded one (same path, so Chrome keeps the
   extension and its sign-in).
3. Nothing else: the extension sees the new version in its folder and reloads itself.

The notice clears on the next check-in after the reload. Until then the browser keeps checking in but is
given no jobs.

### Reloads itself (BFL-T-0049)

`fleet/self_reload.ts` reads its own `manifest.json` from disk (uncached) every 5 s while a dashboard page
is open, on each check-in alarm and at each worker start. A different version reloads the extension when
the job gate is free. A running job or local run is waited on for up to 10 minutes; then the job is posted
back as interrupted (the server requeues it) and the extension reloads. It reloads once per on-disk
version (`fleet.selfReload` in `chrome.storage.local`). After any reload or update, open tabs of catalog
sites (the top sites and every host in a held workflow) get the content script again.

- Every dev build stamps a new version from the build time (`scripts/build-ext.ts`), writes
  `manifest.json` last through a rename, and keeps the loaded folder in place while vite runs. So after
  `make build-ext` the extension reloads itself within about 5 s with a dashboard open (measured 4.9 s,
  `tests/self-reload.spec.ts`), or within 30 s otherwise.
- Chrome closes extension pages on a reload, so the dashboard tab goes away; reopen it if wanted.
- A reload needs Developer mode on (Chrome disables a reloaded unpacked extension without it). It is on
  for anyone who used Load unpacked.

### Updates itself (BFL-T-0052)

`fleet/updater.ts` writes a newer release into its own folder, so a person who unzipped the release to
`Downloads/rzn-extension` never updates by hand.

- Hourly (alarm `rzn-extension-update`), and within 5 minutes of a check-in that says this version is
  below the server's minimum, it fetches `https://files.rzn.ai/extension/latest.json` and verifies the
  signature against the key compiled into the extension. A list that fails is ignored; a version at or
  below the running one is ignored.
- It probes once per running version that `chrome.downloads` lands in its own folder, writes every file
  of the new version under `v/<version>/` (downloads bubble hidden, each file read back and its sha256
  checked), then `manifest.json` last from bytes checked before writing. Self-reload then reloads when
  idle. The next version deletes the files the extension downloaded for older versions.
- Fallback, "Update RZN" on the Account page and at most one notification a day, both linking
  `https://app.rzn.ai/join`: the probe fails (folder not in Downloads, "Ask where to save each file" on),
  a file does not land exactly, or Windows (way A untested there, gate BFL-G-0007). A failed update never
  writes `manifest.json`, so the old version keeps running and the next hour retries.
- A flat dev build (`dist/chrome`) never updates itself. Code finds its own files in both layouts through
  `src/assetPath.ts`.
- Proof: `tests/self-update.spec.ts` (new version running with no click; bad signature and bad hash
  leave the old one; probe failure shows the notice), `tests/release-loads.spec.ts` (the released zip
  injects its content script, opens its dashboard and loads the runner).

## Accounts and notifications

Accounts are added by the person. After sign-in the extension reads no site on its own.

- The setup screen (shown once, right after the first sign-in) and the Account page list X, Reddit and
  LinkedIn, each with a **Check** button. Check runs that one site's `<site>/whoami` once, through the
  job gate, in a background tab, and says "Signed in as ..." (with **Add this account**) or "Not signed
  in" (with a sign-in link). If a job or a local run holds the browser it says "busy, try in a minute".
- A typeahead lists every catalog site. A site without a whoami takes a typed handle, shown as "added by
  you, not checked". **Remove** drops an account.
- The list is `fleet.addedAccounts` in `chrome.storage.local` (`fleet/accounts_list.ts`). Only active
  entries ride the check-in, so only they get jobs. Signing out of RZN keeps the list.
- The daily re-check runs for added, checked accounts only (one per check-in, never beside a job). A
  logout or a different handle stops that site being reported; a different handle shows "Confirm account".
- The earlier background whoami for every catalog site is gone. The helper's own whoami
  (`supervisor_fleet/accounts.rs`) is untouched.
- Both screens show: "RZN is in beta. Use a spare account, not your main one. Jobs run in your browser as
  that account and a site may limit or suspend it."

The switch "Email me if my browser stops working for RZN" (setup screen and Settings) is off by default and is the person's choice for all their devices: the worker reads and writes it on the server (`GET`/`PUT /v1/fleet/device/email-alerts`, device token, `fleet/email_alerts.ts`), shows the server's error and keeps the old value when a call fails, and is disabled with a note when the browser is not signed in through the extension.

Notifications (`fleet/notify.ts`, section 3.9 first layer): the switch "Notify me when RZN needs me" is on
by default, on the setup screen and in Settings; off means none at all. Five reasons, each at most once a
day per reason and site (state in `chrome.storage.local`), each opening the page that fixes it:

| Reason | Opens |
| --- | --- |
| An added account is signed out (re-check) | the site's login page |
| A re-check found a different account | the Account page |
| RZN signed this browser out, or the device was removed or went inactive | the Account page |
| Three failed jobs in a row on one site (a success or a cancelled job resets or skips; one failure is silent) | Runs, filtered to the site |
| The extension is below the server's minimum version | the download link |

The helper's per-run notices (`ui/notifications.ts`) feed the same three-in-a-row count instead of
notifying per run. If `chrome.notifications` is missing or throws, it is logged once and nothing else
changes. Notifications reach the person only while the browser runs; the email layer is server-side.

## Self-update spike

BFL-T-0050, run 3 Dec 2026 on macOS (Darwin 25.5, Apple silicon) in Playwright's bundled Chromium
140.0.7339.16, headless, a fresh profile whose downloads folder was a test `Downloads`. Never in a
person's Chrome. Code: `extension/spikes/self-update/` (`bun spikes/self-update/run.ts`, and `... ask`).
A toy extension (`manifest.json` at the root, everything else under `v/1/`) was unzipped to
`Downloads/rzn-extension`, loaded with `--load-extension`, and its worker ran each probe.

| # | Question | Result on macOS |
| --- | --- | --- |
| 1 | Way A: does `chrome.downloads.download` with `filename: 'rzn-extension/v/2/x'` and `conflictAction: 'overwrite'` land in the loaded folder? | Yes. Each file landed at `Downloads/rzn-extension/v/2/...` and read back through `chrome.runtime.getURL` at once. A second download to the same name overwrote it (no ` (1)` copy); `manifest.json` at the root was overwritten the same way. A `data:` URL works too, so the updater can verify bytes first and then write them |
| 1 | Held as dangerous? | No. `.js`, `.wasm`, `.html`, `.json` all finished `complete` with `danger: safe`. macOS puts `com.apple.quarantine` on each file; Chrome loads them anyway. Caveat: this Chromium has no Safe Browsing key; Google Chrome also runs Safe Browsing download checks, not run here |
| 1 | What the person sees | `chrome.downloads.setUiOptions({ enabled: false })` succeeds (needs the `downloads.ui` permission, which the RZN manifest lacks today); `chrome.downloads.erase` clears each entry from the list. The bubble itself cannot be seen headless: not observed |
| 1 | "Ask where to save each file" on | Way A fails: every download ends `interrupted`, `USER_CANCELED`, with `saveAs: false` as well as with it left out. Headless cancels the dialog; a person would get a Save dialog per file. The probe catches it, so this goes to the fallback |
| 2 | Way B: `showDirectoryPicker` on the extension folder, grant after a restart, worker writes with a stored handle | Not answered. The picker needs a person's click and Chromium has no test mode for it (Playwright handles only `<input type=file>`). Way A works on macOS, so way B is only needed where way A fails |
| 3 | Worker, content scripts and `web_accessible_resources` under `v/<version>/` | All accepted: the worker ran from `/v/1/sw.js` (and `/v/2/sw.js`), the content script from `v/1/cs.js` injected into a page, and a web page could fetch `v/1/war.txt` but not a file the manifest does not list |
| 4 | Does `chrome.runtime.reload()` pick up a rewritten `manifest.json` with a new worker path? | Yes. After writing `v/2/*` and then `manifest.json` (version 2.0, worker `v/2/sw.js`) by way A, the reload started version 2.0 from `/v/2/sw.js`; the content script and the resource switched to `v/2/` and `v/1/war.txt` was no longer reachable. Needs Developer mode on (as in section "Reloads itself") |
| 5 | Deleting old `v/` folders | Way A: `chrome.downloads.removeFile(id)` deletes a file this extension downloaded (it then 404s through `getURL`), and `erase` drops the entry. Files that came in the zip have no download id, so way A cannot delete them; they stay (small). Keep the ids of each version's downloads in `storage.local` to remove them later. Way B `removeEntry`: not answered (see 2) |
| 6 | Windows | Not run: no Windows machine here. Gate for Sarav's PC. From memory, unverified: Chrome on Windows treats `.js` downloads as dangerous file types, which would hold way A |

Decision:

- **macOS: way A.** Probe once (spec step 2); if the probe fails (folder not in `Downloads`, "Ask where to
  save" on, a held file), show the fallback notice.
- **Windows: unknown until run on Sarav's PC.** Ship the fallback notice there; enable way A only if the
  PC run shows `.js` is not held.
- **Way B: not built** for now. It needs a person's click and was not testable; revisit only if Windows
  holds `.js`.
- **Folder layout:** `manifest.json` alone at the root; every other file (worker, content scripts, pages,
  wasm, icons, web-accessible resources) under `v/<version>/`. No root `sw-<version>.js` is needed.
  Add `downloads.ui` to the manifest so the updater can hide the downloads bubble and erase its entries.
