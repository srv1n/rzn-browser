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

- The extension tells the supervisor in its bridge hello that it claims fleet jobs itself
  (`claims_fleet_jobs`). The supervisor then skips its fleet loop for that browser.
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

Not run yet (BFL-T-0033). To record here: WebAssembly or TypeScript, module size, load time, one
`reddit-listing` run, and what the extension's existing `executeWorkflow` lacks next to the Rust runner.

## LinkedIn and the debugger

Not investigated yet (BFL-T-0038).

## Updating the extension

A Load-unpacked extension never updates itself. When the server's minimum extension version is above
the one installed, the Account page and the toolbar badge say "Update needed" with a download link.
To update:

1. Download the current extension from the link in the notice.
2. Replace the extension folder you loaded with the downloaded one (same path, so Chrome keeps the
   extension and its sign-in).
3. Open `chrome://extensions`, find the extension card and press Reload.

The notice clears on the next check-in after the reload. Until then the browser keeps checking in but is
given no jobs.
