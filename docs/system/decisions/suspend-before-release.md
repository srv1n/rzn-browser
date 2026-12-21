---
kind: decision                # doc, proposal, or decision
subject: suspend-before-release            # unique key; the one right name for this document
keywords: []            # search aliases a reader might type instead of the subject
part_of: overview       # subject of the parent document this sits under
describes: []           # coarse repository paths this document explains
status: accepted        # proposed, accepted, or superseded
decides_for: overview  # proposal or spec subject this decision settles
code_conformance: not_applicable # unverified, matches, drift, or not_applicable; matches needs last_verified scope and stamp
created: 2026-12-15      # date this document was first written
last_verified:          # date @ commit this document was last checked against code
read_when: "Planning whole-job release verification" # one line: when a reader should open this
skip_when: "Implementing unrelated workflows" # one line: when a reader should look elsewhere
---

# Verify real Mac sleep before release

Sarav decided on 15 December 2026 that the real suspend check gates release, not queue development. WAS-G-0005 blocks WAS-T-0046 and replaces WAS-G-0004. WAS-T-0035 retains deadline cancellation, restart and site isolation checks.

Run the loopback control awake, then suspend the Mac while the second job is armed. Wake after its deadline. Record wall and active time, expired status, tab closure and absence of a subsequent page operation or replay. No synthetic clock result or ordinary test run satisfies this requirement.
