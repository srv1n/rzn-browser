---
kind: decision                # doc, proposal, or decision
subject: site-execution-order            # unique key; the one right name for this document
keywords: []            # search aliases a reader might type instead of the subject
part_of: overview       # subject of the parent document this sits under
describes: []           # coarse repository paths this document explains
status: proposed        # proposed, accepted, or superseded
decides_for: overview  # proposal or spec subject this decision settles
code_conformance: unverified # unverified, matches, drift, or not_applicable; matches needs last_verified scope and stamp
created: 2026-12-14      # date this document was first written
last_verified:          # date @ commit this document was last checked against code
read_when: "Scheduling extension jobs and resetting reusable work tabs" # one line: when a reader should open this
skip_when: "Maintaining unrelated CLI output" # one line: when a reader should look elsewhere
---

# site-execution-order

## One running job per system

Sarav specified on 14 December 2026 that a Reddit job and a LinkedIn job can run concurrently. Two Reddit jobs must wait their turn, even with different tabs, accounts, subdomains or request sources. Preserve arrival order within each system. Do not impose a global completion order. Agent sessions must reserve a destination before continuing on a different site.

## Returning Home

Sarav proposed a Home workflow per system. Use reviewed workflow data for the visible control, expected destination and readiness evidence. A warm reset must not guess a selector, navigate a borrowed personal tab or treat a URL match alone as proof. Where a site lacks a verified control, report that limitation. This is a navigation and state-reset choice; it makes no claim about site detection. Direct entry for cold starts and workflows that require a specific page remains distinct from a warm reset.

## Proof required

Exercise same-site exclusion with simultaneous cross-site work, including cancellation and worker loss. Check Home with missing and ambiguous links, redirection, account change and user takeover. Fixture success does not imply live support.
