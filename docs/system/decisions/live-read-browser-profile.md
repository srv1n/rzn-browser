---
kind: decision
subject: live-read-browser-profile
keywords: [live read, main chrome, disposable profile, WAS-G-0001, WAS-G-0002, WAS-T-0021]
part_of: overview
describes: []
status: accepted
decides_for: overview
code_conformance: not_applicable
created: 2026-12-13
last_verified:
read_when: "Planning or running a live-site read for the extension runner"
skip_when: "Working on loopback fixtures only"
---

# Live reads run in Sarav's main Google Chrome

**Decided by Sarav, 13 December 2026.** A live-site read for the extension runner (WAS-T-0021 row A3) runs in his everyday Google Chrome profile. Do not build or launch a disposable profile, a separate Chromium, or a throwaway sign-in for it.

His words: "just use my main chromium. Don't use like some other thing. It's okay, it's fine." He then corrected "chromium" to Google Chrome.

## What this replaces

`runner-fixture-review.md` proposed one signed-out read in a new disposable profile. That profile requirement is withdrawn. The rest of that proposal was not discussed and is kept as the default until he says otherwise: one read of the r/NewParents top listing on old.reddit.com, no pagination, no fleet submission, no writes, no challenge bypass, stop on login, challenge or off-scope redirect.

## Approved sites

Reddit and LinkedIn, signed in. His words to the agent running the reads, the same day: "run reddit and linkedin. you can run with signed in." Gate WAS-G-0002 stays open in Tusker only because its dependency tasks (WAS-T-0001, 0003, 0017, 0020) are back in rework; the approval itself is given.

## What it does not decide

- Any other site, any write, fleet submission or pagination.
- Merging, publishing, or installing the demo build permanently.

## Consequences for whoever runs the read

- The read uses whatever accounts his main profile is signed into. Treat every site as a real account with real bot-detection risk: one read, no retries in a loop.
- Playwright cannot drive his running Chrome, and branded Chrome ignores `--load-extension`. The demo extension has to be loaded unpacked in `chrome://extensions`. It has its own key, so it sits beside the installed RZN extension rather than replacing it.
- The demo build injects its page bridge into every page, with the test bridge enabled, and holds debugger and all-sites permission. Load it for the read and remove it straight after, along with any temporary native-host registration.
- Never paste cookies, tokens or session values into Tusker, logs or reports.
