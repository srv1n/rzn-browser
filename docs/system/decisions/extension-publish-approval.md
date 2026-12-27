---
title: "Extension updates are published without asking each time"
subject: extension-publish-approval
keywords: [publish, release, extension, approval, push]
part_of: release
kind: decision
status: accepted
decides_for: release
created: 2026-12-27
code_conformance: not_applicable
read_when: "You are about to publish an extension update by pushing main."
skip_when: "You deploy the live server, delete data or spend money. This does not cover that."
---

# Extension updates are published without asking each time

Ruling by Sarav, 27 Dec 2026: "ok to publish from here on. dont ask again to publish an update".

- An extension update that is tested and reviewed may be pushed to main, which publishes it, without a new approval.
- After each one, say in plain words what changed and read back the published version.
- The ruling does not name live server deploys, deleting data, spending money or work on real people's data. Those still need their own approval.
