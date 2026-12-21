---
kind: decision                # doc, proposal, or decision
subject: live-cutover-scope            # unique key; the one right name for this document
keywords: []            # search aliases a reader might type instead of the subject
part_of: overview       # subject of the parent document this sits under
describes: []           # coarse repository paths this document explains
status: accepted        # proposed, accepted, or superseded
decides_for: overview  # proposal or spec subject this decision settles
code_conformance: not_applicable # unverified, matches, drift, or not_applicable; matches needs last_verified scope and stamp
created: 2026-12-16      # date this document was first written
last_verified:          # date @ commit this document was last checked against code
read_when: "Preparing the signed-in Chrome cutover, retiring SDK paths or running final smoke tests" # one line: when a reader should open this
skip_when: "Working on unrelated browser workflows" # one line: when a reader should look elsewhere
---

# live-cutover-scope

Sarav, 16 December 2026. On the backed-up production candidate, run the daily reads once in signed-in Chrome. Stop the sequence at a login wall or challenge, without retry. Only one send is permitted, in the scratch ChatGPT conversation identified by Sarav. One read-only personal cloud job is authorized. No shared jobs. Use current LinkedIn data. No push.

After live proof, remove unused SDK whole-workflow and step-list execution following caller verification. Preserve desktop presets as agent sessions through the queue. After WAS-T-0044 repeat only reddit/listing, linkedin/whoami and one read-only personal cloud job on the final build. List all prior skips, run sign-in, capture, two-browser and ZIP tests and keep physical sleep as a release check. Ask before pushing.
