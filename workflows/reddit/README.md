# Reddit Workflows

Discover the installed Reddit routes and their effective source:

```bash
rzn-browser workflow list reddit
rzn-browser workflow list reddit --json
```

Inspect a route before running it:

```bash
rzn-browser workflow show reddit/profile-history
rzn-browser workflow inspect reddit profile-history --json
```

## Items for an index

`reddit/thread` returns one `rzn.item/v2`; `reddit/listing` and `reddit/search` return
`rzn.items/v2` pages (listing `feed`) of thread entries. Keys and fields are the rzn-tools Reddit
connector's (`reddit:thread:<id>`, `u/<name>`, `r/<subreddit>`, counts `score`/`upvote_ratio`/
`comments`), so a thread read here and through rzn-tools lands as one document. A thread with more
comments than the page shows, behind "load more comments" or "continue this thread", comes back
`truncated` and is not indexed. Thread and listing open the old.reddit.com page a person would
open and read what it rendered; they make no request of their own (no `.json` fetch). `describe.json` is the family's `rzn.describe/v2`; `samples/` holds the outputs the lint
checks (hand-built until recorded, see `scripts/workflow_samples/`).

## Which account the browser holds

`reddit/whoami` opens old.reddit.com and returns `{"account": "<username>"}` (lowercase, no
`u/`) from the header the page shows; logged out it fails `login required: reddit is logged out
in this browser`. A run with `expect_account` runs it first (see the X README, "Account-bound
runs").

## Profile history without OAuth

`reddit/profile-history` drives the rendered `www.reddit.com` profile feed
through the connected browser bridge. It does not use Reddit's API or `.json`
endpoints.

The normal public-profile call is:

```bash
rzn-browser run reddit profile-history --param username=example_user
```

Useful bounded variants:

```bash
rzn-browser run reddit profile-history --param username=example_user --param mode=comments --param limit=50
rzn-browser run reddit profile-history --param username=example_user --param mode=posts --param limit=50
```

The default accepts the browser's anonymous cookies when Reddit renders public
history without an account login. Such output reports `authenticated=false`
and `history_may_be_partial=true`. Require an account-authenticated session
only when the caller needs that stronger contract:

```bash
rzn-browser run reddit profile-history --param username=example_user --param require_login=true
```

If no browser bridge is connected, inspect and repair the local path first:

```bash
rzn-browser browser targets
rzn-browser heal --json
```

The command's standard missing-parameter help, typed defaults, enum validation,
examples, result schema, and side-effect declarations come from the workflow
manifest, so callers do not need to open the JSON file.
