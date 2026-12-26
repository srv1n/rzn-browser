---
title: "Workflow authoring"
subject: workflow-authoring
keywords: [workflow, JSON, catalog, authoring]
part_of: overview
kind: doc
lifecycle: current
code_conformance: unverified
read_when: "You need to add or change a workflow."
skip_when: "You need runtime or extension code. Open architecture."
---

# Workflow authoring

A workflow is one JSON file that describes a repeatable browser task. Start
from a nearby workflow and keep the task specific.

```mermaid
flowchart LR
  copy["copy a workflow for<br/>the same site"] --> edit["edit the manifest"]
  edit --> valid["validate --strict"]
  valid --> smoke["safe smoke run"]
  smoke --> submit["submit with proof"]
```

## Start with a nearby file

Put a production workflow in `workflows/<system>/`. Copy a workflow for the
same site and action shape. Keep selectors and site logic in JSON. Keep shared
engine code generic.

## Edit the manifest

Include:

- stable `id`, `name`, `system`, and `capability`;
- typed parameters in `params.properties`;
- ordered actions in `steps`;
- honest top-level and step side effects;
- an output selector and output schema;
- a `help` block with examples and notes.

Parameter kinds:

| Kind | Use | Validation |
| --- | --- | --- |
| `String` | Text input | Optional regex or non-empty rule |
| `Number` | Integer or float | Numeric bounds |
| `Boolean` | Flag | Boolean coercion |
| `Secret` | Credential input | Redacted in logs and telemetry |

Mark secret inputs as sensitive. Do not write secret values to the file or a
log.

### Work tabs and navigation on the whole-job branch

The extension queues work by site, across accounts and callers. A Reddit job
can overlap a LinkedIn job. Two Reddit jobs wait their turn. A live interactive
session holds the same site slot as a workflow.

For an ordinary job, start with an explicit navigation. No policy file is
required. A response capture may precede the navigation: the extension arms it
on a new owned blank tab before loading the page. No active personal tab is
used to stage capture. The selected work tab lives in a separate unfocused
window. Open, switch and close operations are confined to the job's tabs.
A local caller may lend an exact tab with `--tab-ref`; the runner does not
close it. Local `--keep-tab-open` hands the result tab to the user. Cloud
jobs cannot borrow a tab or require an existing personal session.

Clean tabs can be parked for up to five minutes, with at most three idle.
After worker restart the browser must still prove the tab, window, exact URL
and ownership token. An uncertain tab is left alone. A managed script can
trigger same-origin navigation: the worker checks the committed document and
the prior session token before continuing. It does not repeat the script.

Only Reddit and LinkedIn currently package a Home reset. To opt in, put
`site` and `home` in `workflows/<system>/policies/work-tab.json`. The
Home object names an exact `url`, a `linkSelector`, a `readySelector`
and optionally a `label`. The control must be unique, visible, enabled and
point to the expected same-origin destination. The runner rechecks ownership,
account and readiness. Other sites have no inferred Home link. The fixture
checks do not establish that these selectors match a live signed-in page.

### Read what the page already loaded

A read workflow makes no request of its own: no `fetch`, `XMLHttpRequest`,
`navigator.sendBeacon`, `WebSocket` or `EventSource` in a script, no
`same_origin_request` step, no per-item lookups. Keep a copy of the responses
the site's own app downloads instead:

```json
{ "id": "capture", "action": { "kind": "capture_responses",
  "inputs": { "url_pattern": "/graphql/[^/?]+/UserTweets\\?", "methods": ["GET"] },
  "side_effects": ["browser_state"] } }
```

Put it before `navigate_to_url`; the tab then opens blank, starts capturing and
navigates, so the first batch is kept too. `url_pattern` is a JavaScript regular
expression tested against each response URL. Optional: `resource_types`
(default `["XHR", "Fetch"]`, `["*"]` for any), `methods`, `max_responses` (200),
`max_body_bytes` (8 MiB) and `max_total_bytes` (24 MiB). `{"stop": true}` ends a
capture early; otherwise it ends with the run. The extension reads bodies the
browser already received (CDP `Network.getResponseBody`), so nothing is sent.
If it cannot watch the tab, the step fails with `CAPTURE_ATTACH_FAILED`.

A later `execute_javascript` step with `"captured_responses": true` gets
`params.captured_responses`: `{ url_pattern, responses: [{ seq, url, method,
status, mime_type, resource_type, bytes, json | text }], duplicates, dropped,
detached }`, in arrival order, identical bodies once. Map those; read the DOM
only for what no response carried. `x_profile_posts` shows the pattern. The lint
`READ_WORKFLOWS_MAKING_REQUESTS_BASELINE` counts read workflows still making
their own requests; lower it in the change that moves one.

Keep timing out of page JavaScript. Chrome throttles timers in background tabs
to about once a minute, so `setTimeout` loops and `simulate_human_behavior`
stall there. Put pauses in `wait_for_timeout` steps, which the runner executes.
Wait for content with a `MutationObserver`. Give `wait_for_navigation` a
`url_pattern`, because without one it waits for the full load event, which slow
ads can delay past the step timeout. The G2 and Capterra packs show the pattern.

## Home navigation on the whole-job branch

Keep Home rules in the packaged site configuration. Specify an exact same-origin
`url` without query or fragment, a `linkSelector` for a single visible Home anchor,
a destination `readySelector` and, when needed, its exact `label`. Do not use a
script as a Home rule. Test the source page and destination separately.

On warm reuse the runner checks ownership and account, clicks the verified link
and waits for the exact destination and marker. Missing or ambiguous controls,
a different origin or lost ownership must stop the reset. Cold navigation and
an explicitly borrowed tab are separate cases. A passing loopback check does
not establish that a live site still has the same controls.

## Shipped packs

Production packs live in `workflows/<system>/`: search and research (Google,
Bing, YouTube, PubMed, arXiv, ScienceDirect, Goodreads, Local Book Search, Yahoo Finance),
commerce and reviews (Amazon, Etsy, G2, Capterra, App Store, Airbnb), ads and
market intelligence (Meta Ad Library, Google Ads Transparency, Apple Ads), AI
apps (ChatGPT, Claude), and social (X, Reddit, Hacker News, Instagram,
LinkedIn). Each pack keeps site logic in JSON and shares the generic engine.

## Declare the output contract

Every manifest sets `result.contract`:

- `rzn.items/v2` (a page) or `rzn.item/v2` (one item) for a read workflow whose output feeds an
  index. The shape is rzn-tools `rzn_tools_core::item`, vendored as `schema/rzn.item.v2.json`,
  `schema/rzn.items.v2.json` and `schema/rzn.describe.v2.json` (each names the rzn-tools commit and
  file hash it follows). Do the site mapping in the workflow's final step, usually
  `execute_javascript`; keep the engine generic.
- `none` for write, utility and not-yet-moved read workflows.

An item contract also needs:

- `workflows/<system>/samples/<file stem>.sample.json`:
  `{"sample_of": "<workflow id>", "source": "recorded" | "hand-built", "output": <result>}`. The
  output must pass the vendored schema and the rules a schema cannot express: full items carry
  `author`, `published_in` and `blocks`, and `published_at` (RFC 3339) only when the site gives an
  exact time; keys are `<site>:<kind>:<id>`;
  `listing` is `full` or `feed` (say `feed` unless the pages name every item in scope).
- On a page, `stop_reason` and `account` (`crates/rzn_contracts/src/listing.rs`, below).
- In a family with a listing (`rzn.items/v2`), `workflows/<system>/describe.json`: the family's
  `rzn.describe/v2`, naming workflows of that family as `list_tool` and `get_tool`.

Every page says how it ended. `continue` carries `next_cursor` (the listing's `cursor` input) and
nothing else does. `exhausted` means the site showed its end; a scroll or item bound is `limit`, a
sign-in page `auth`, a bot check `challenge`, and `error` carries
`{"class": "transient" | "rate_limited" | "permanent", "retry_after_s"?, "code"?, "message"?}`. An
earlier step can end the listing with `{"stop_workflow": true, "stop_reason": "auth", "account": ...}`.
The runner fills a missing `stop_reason` as `continue` or `limit`, never `exhausted`, and refuses a
contradictory page or a repeated cursor. A listing stopped before any item fails the run and the
failed result still carries the typed page.

`account` is `{"context": "public"}`, `{"context": "account", "ref": "<system>:<handle>"}` or
`{"context": "unknown"}`. Read it from the page in the same script that reads the items. With the
`expect_account` input, a page another account produced is refused.

A date the site gives only as a label ("2w") goes in `fields.published_label` with
`fields.published_label_observed_at`; leave `published_at` out.

`READ_WORKFLOWS_ON_NONE_BASELINE` in `crates/rzn_browser/src/workflow_contract_lint.rs` counts read
workflows (no `external_write`) still on `none`. Lower it in the change that moves one; never raise it.

## Validate

```sh
rzn-browser workflow validate workflows/<system>/<name>.json --strict --json
rzn-browser workflow inspect <system> <name>
rzn-browser workflow validate-catalog --strict --json
```

Validate the changed file directly. The catalog check is a second check. It can
choose an effective source and does not replace file review.

Use these commands when source selection is unclear:

```sh
rzn-browser workflow dirs
rzn-browser workflow list --all-sources
rzn-browser workflow inspect <system> <name>
```

## Smoke safely

Run a read-only workflow through the normal path:

```sh
rzn-browser run <system> <name> --param <name>=<value>
```

For a workflow that posts, sends, votes, follows, uploads, or deletes, stop at
the draft or review step unless the operator approved the final action. Read
[Security](security.md) for side-effect and approval rules.

## Submit

Before a workflow goes to the live catalog, follow [Publish the workflow catalog](release.md#publish-the-workflow-catalog).

Include the workflow JSON, pack documentation when needed, a focused check or
smoke result, the browser and login state used, and the input class. Do not
include page content, credentials, or private account data.

## Known limits of youtube/transcript

The workflow stops at YouTube's bot check and marks what it could not read in full. These cases are
named wrongly or not seen:

- A bot check that YouTube reports as `UNPLAYABLE` or `ERROR` is called `video_unavailable`, so the
  site is not paused.
- A sign-in demand in another language, without YouTube's own age-gate flag, is called `bot_check`
  and pauses the site, whether it is about age, a private video or a bot. So is a player error screen
  with a sign-in link.
- Text that sits beside child elements in a line reads as empty.
- With no captions listed the workflow returns at once, so a check that comes later is not seen.
- A transcript whose last line starts well before the video ends is marked
  `transcript_partial:ends_early`, also when nobody speaks at the end.

## Known limits of naming a page the site sent away

When a site moves a job's page to Google's bot check (`/sorry`) or to a cookie choice, the job fails
with `SITE_CHALLENGE` or `CONSENT_REQUIRED`. Two cases keep a less exact error:

- A job on `www.google.com` itself: `/sorry` is on the job's own site, so the page is not lost. The
  check is named when a navigation step lands on it, not when it arrives in the middle of another step.
- A clicking or writing step whose script ends before Chrome reports the navigation keeps
  `EXEC_CONTEXT_DESTROYED`. A step that only reads is run again and then named.
