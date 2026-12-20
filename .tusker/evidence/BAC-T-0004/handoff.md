# Browser handoff for SRC-T-0111

Pin rzn-browser `b4f3aae58e0f507f77b2c875c662ceda0bf76614` (local `main`, not pushed). rzn_contracts 0.1.7,
rzn-browser 0.1.6. Page parser: rzn-tools `0cd117f`. Host: macOS 27.3 arm64, 20 Dec 2026.

Pin rzn-tools `0cd117f` in the backend before these workflows are released: the current pin
(`e2891ab`) refuses a full item without `published_at`, and web/page now leaves an unknown date out.

## Wire

- `stop_reason`, `error {class, retry_after_s, code, message}`: the rzn-tools names.
- `account`: `{"context":"public"}`, `{"context":"account","ref":"<system>:<handle>"}` or
  `{"context":"unknown"}`. Added by the browser; rzn-tools `ItemsPage` drops it, so read it from
  the raw run output.
- A listing stopped before any item is a failed run (`auth_wall`, `site_challenge`, ...) whose
  `run_result.output` is still the typed page. One with items succeeds with a partial `stop_reason`.
- `rzn_contracts::listing::PageWalk` refuses cursor loops and account changes across pages.

## Live, public, signed out (throwaway Chrome for Testing 154 profile, extension runner)

`RZN_PW_EXECUTABLE=<Chrome for Testing> node tests/e2e/live/listing_public.mjs <out> https://blog.rust-lang.org/ '/20[0-9]{2}/[0-9]{2}/[0-9]{2}/'` from `extension/`, after `bun run build:dev`.

- web/links: 412 entries, `exhausted`; web/page on the first dated entry returned the same key, 25 blocks.
- reddit/listing: Reddit answered with its bot check; typed `challenge`, no items.
- Some first runs in a new profile failed with `CONTENT_SCRIPT_ERROR` (stale broker lease), typed
  `error`/`transient`; the script's next try succeeded.

web/links, first entry only:
```json
{
 "account": {
  "context": "unknown"
 },
 "items": [
  {
   "key": "web:page:https://blog.rust-lang.org/",
   "kind": "page",
   "title": "Rust Blog",
   "type": "rzn.item/v2",
   "url": "https://blog.rust-lang.org/"
  }
 ],
 "listing": "feed",
 "next_cursor": null,
 "stop_reason": "exhausted",
 "type": "rzn.items/v2"
}
```
reddit/listing:
```json
{
 "account": {
  "context": "unknown"
 },
 "items": [],
 "listing": "feed",
 "next_cursor": null,
 "stop_reason": "challenge",
 "type": "rzn.items/v2"
}
```

## Replay (fixtures, not provider evidence)

- `make rust ARGS='test --no-fail-fast'`: 684 passed, 1 failed (below).
- Playwright `listing_stops`, `capture_readers`: 19 passed; `extension-fleet-job` and
  `extension-runner-spike`: 10 passed. The fleet spec posts real result bodies to a fake fleet server:
  end, local bound, wrong account, sign-in page, bot check.
- All 11 samples and the 3 live outputs parse with rzn-tools `items_page_from_value` / `item_from_value`.

## Gaps

- `make test` fails at `every_production_workflow_is_on_the_item_contract_lint`: 87 read workflows on
  `none`, baseline 85. The same count holds at 485dcf5, before this work.
- The backend get sends `item_ref` (the key); reddit/thread takes `post`, the others take `url`. A listed
  item's `url` resolves; its key does not until one side maps it.
- web/links and web/page read the open tab and do not navigate, so a fleet job cannot use them alone.
- No successful live Reddit, X or LinkedIn page. Signed-in checks need account access.
- The CLI with a native host was not run live; its path is covered by the run-loop tests.
- capture delivers a page that does not say who is signed in; it holds a page that names another account.
