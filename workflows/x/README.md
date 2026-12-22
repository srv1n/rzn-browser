# X Workflows

Canonical pack for automating `x.com` via the authenticated Chrome session. Workflows use dedicated workflow tabs by default, so multiple flows can run in parallel against the same logged-in profile.

## Pack

| Workflow | Purpose | Required params |
| --- | --- | --- |
| `x_home_timeline_digest` | Scroll the home timeline and return a bounded digest. | — |
| `x_open` | Open one post URL and return the post, the author's self-thread around it, or the article as one `rzn.item/v2`, from the responses the page itself loads. | `url` |
| `x_screenshot` | Capture one post, reply, or longform article as a tightly cropped PNG. | `url` (+ optional `mode`) |
| `x_open_inbox` | Open the DM inbox read-only. `pin_required: true` means X asks for the chat PIN first; only the account owner can enter it. | — |
| `x_open_dm_thread` | Open one DM thread URL read-only. | `thread_url` |
| `x_like_post` | Like one post after a review gate. | `post_url` |
| `x_reply_post` | Reply to one post after a review gate. | `post_url`, `reply_text` |
| `x_create_post` | Publish one top-level post after a review gate. | `post_text` |
| `x_send_dm` | Start a new DM with a handle after a review gate. | `recipient_handle`, `message_text` |
| `x_reply_dm_thread` | Reply inside an existing DM thread after a review gate. | `thread_url`, `message_text` |
| `x_search_posts` | Search posts from a handle, optionally within a date window (top/latest/live); returns `rzn.items/v2`. | `handle` (+ optional `since_date`, `until_date`, `timeline_mode`) |
| `x_profile` | Read one account's bio, badge type, organization affiliation, website, bio links, join date and id as one `rzn.item/v2`. | `handle` |
| `x_profile_posts` | Return up to 20 recent posts from one profile; returns `rzn.items/v2`. | `handle` |
| `x_timeline_full` | Scroll one profile for about 30 screens and return every post seen, with counts. Slower and deeper than `x_profile_posts`; returns plain JSON. | `handle` |
| `x_list_timeline` | Scroll one list and return its posts from every member; returns `rzn.items/v2`. | `list_id` (+ optional `max_posts`, `expect_account`) |
| `x_whoami` | Return the logged-in account as `{"account": "<screen name>"}`; fails `login required` when logged out. | — |
| `x_export_account` | Export one account over a date range in one tab, including full text, media URLs, articles when exposed by X, and detected threads. | `handle`, `since_date`, `until_date` |

All mutating flows (`x_like_post`, `x_reply_post`, `x_create_post`, `x_send_dm`, `x_reply_dm_thread`) pause at an in-page review gate (`approval_mode: "ask_user"`, `continue_on_timeout: false`) and only send on explicit continue.

## Items for an index

`x_profile_posts`, `x_search_posts` and `x_list_timeline` declare `result.contract: rzn.items/v2` and
return one `rzn.item/v2` per thread (key `x:post:<first post id>`), listing `feed`, in page order. They
make no request of their own. X puts the first posts into the page itself, so a scroll step reads every
card as the page draws it; later posts also arrive in the GraphQL batches a first `capture_responses`
step keeps, and a post found there is read from there. Both of X's web clients are read. The one of
December 2026 has no `data-testid` and no `<time>`: the time comes from the post id. A post is
`truncated` when its text stays cut (`text_collapsed`) or it is an article (`article_body_not_loaded`).
Reposts and ads are dropped; a thread whose first post was not listed is not indexed.

The card reader is one block of code (`// --- x page reader`) copied into each read workflow;
`x_page_reader.test.mjs` fails when the copies differ.
`describe.json` is the family's `rzn.describe/v2` (connector `x-browser`); `samples/` holds the
outputs the lint checks (hand-built until recorded, see `scripts/workflow_samples/`).

## Account-bound runs

A workflow that declares the optional `expect_account` param (`x_list_timeline`) first runs
`x/whoami` in the same tab. The runner compares handles lowercase without `@`; another account
ends the run `auth wall: x account is <found>, expected <expected>`, and a logged-out browser
`auth wall: x is logged out, expected <expected>` (class `auth_wall`). The same holds for
`reddit/whoami` and `linkedin/whoami` (`crates/rzn_browser/src/workflow_runner/expect_account.rs`).

## Auth

The workflows reuse the Chrome browser's logged-in `x.com` session. No cookie export, no separate credential store. The native host + extension need to be connected before a run.

## Running

```bash
rzn-browser run x home-timeline-digest
rzn-browser run x open --param url="https://x.com/elonmusk/status/2046981493197586714"
rzn-browser run x open --param url="https://x.com/addyosmani/status/2053231239721885918" --output-file ./article.md --download-dir ./assets/
rzn-browser run x open --param url="https://x.com/felixrieseberg/status/123" --param mode="thread"
rzn-browser run x screenshot --param url="https://x.com/felixrieseberg/status/123"
rzn-browser run x search-posts --param handle="felixrieseberg" --param since_date="2026-03-10" --param until_date="2026-03-18" --param timeline_mode="live"
rzn-browser run x export-account --param handle="heyblake" --param since_date="2026-08-21" --param until_date="2026-09-22" --output-file ./heyblake.md --download-dir ./heyblake-assets
rzn-browser run x create-post --param post_text="Today's a great day"
rzn-browser run x reply-post --param post_url="https://x.com/elonmusk/status/2046981493197586714" --param reply_text="I love your content, cheers"
rzn-browser run x like-post --param post_url="https://x.com/elonmusk/status/2046981493197586714"
rzn-browser run x send-dm --param recipient_handle="jack" --param message_text="Today's a great day"
rzn-browser run x reply-dm-thread --param thread_url="https://x.com/messages/123-456" --param message_text="Today's a great day"
```

## Design rules

- **One workflow per distinct capability.** `x_open` handles post, article, and
  thread URLs; `x_search_posts` handles time-window and top-post searches.
- **Dedicated tab by default.** Parallel runs do not collide.
- **JavaScript first, CDP only when forced.** Composer activation and final send clicks use `click_element { use_cdp: true }` because X gesture-gates those surfaces. Non-composer actions, such as opening the DM composer or clicking Like, should start with the standard non-CDP `click_element` path and rely on follow-up assertions to catch ignored clicks.
- **Review gates are mandatory for mutating flows.** `request_user_intervention` with `approval_mode: "ask_user"` and `continue_on_timeout: false` — timing out stops the workflow rather than falling through to send.

## Notes and limits

- x.com is a fast-moving SPA; selectors can drift. Probe live DOM via the Claude-in-Chrome extension before editing.
- `x_search_posts` builds its URL and navigate via `setTimeout(() => location.assign(url), 0)` because awaiting `location.assign` inside an eval kills the execution context.
- Landing-page consent banners can intercept clicks on the search box but do not block `location.assign` — direct URL navigation is used everywhere.
- X Chat may redirect `/messages` → `/i/chat` and gate the inbox behind passcode onboarding. `x_send_dm` and `x_reply_dm_thread` treat that onboarding surface as a first-class state with its own review gate.
- Operators can override approval behavior at runtime with `RZN_APPROVAL_MODE` / `RZN_INTERVENTION_POLICY` and `RZN_CONTINUE_ON_TIMEOUT` / `RZN_APPROVAL_CONTINUE_ON_TIMEOUT`.
