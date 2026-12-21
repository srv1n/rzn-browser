---
schema: "tusker.project-skill/v7"
kind: "project_skill"
name: "project-knowledge"
project: "rzn-browser"
status: "current"
description: "Route agents through this repository's domain canon without publishing task proof or runtime state."
capsule:
  skip_when: []
  use_when: []
  what: ""
operator_skill: "tusker"
source_of_truth:
  - "knowledge/domains"
canonical_files:
  - "SKILL.md"
  - "knowledge/domains/*/INDEX.md"
  - "knowledge/domains/*/CANON.md"
created_at: "2026-12-12T11:21:27Z"
updated_at: "2026-12-12T11:21:27Z"
state_rev: "sha256:d85d3244f887a8fe8556eb44d1e1c4610454ddccddf3596cf5ca1e89e11ed827"
---

# Project Knowledge Skill

This is the project knowledge skill for this repository. Use it after the Tusker operator skill. Durable knowledge lives in `docs/system/`; this file only points there.

## Find and read

- `tusker docs find <terms>` finds a doc and says when to read it; `tusker docs tree [--domain <d>]` shows how the docs are organised; the map is `docs/system/INDEX.md`.
- `tusker show <subject-or-path>` reads one doc; `--outline` lists its headings with line numbers, `--section <heading>` reads one.
- `tusker show <TASK-ID>` prints a whole task ticket; read only the files its spec refs and contract name.

## Write

- `docs/system/` is the project canon (chapters, `proposals/`, `decisions/`); other files under root `docs/` are repository guides. Update the narrowest owning doc when durable truth changes.
- Create docs, proposals and decisions with `tusker new doc`, never by hand, then run `tusker check --only docs`.
- Do not publish task records, evidence logs, attempts, event files, generated output, runtime state, local absolute paths or raw logs as project skill source. Raw external input belongs in `knowledge/domains/<domain>/sources/`.

## Legacy domain routes

Compatibility pointers to `knowledge/domains/<domain>/INDEX.md` and `CANON.md`; new knowledge goes in `docs/system/`.

| Domain | Read when | Read first | Canon |
|---|---|---|---|
| project | You need durable project canon before implementing a task. | `docs/system/domains/project/00-index.md` | `docs/system/domains/project/00-index.md` |

## Repo Command Policy

- Put repository-specific command rules here or in routed runbooks: validation commands, build-lock/status commands, token/noise wrappers, and forbidden expensive probes.
- Keep root `AGENTS.md` and `CLAUDE.md` as managed Tusker bootstrap pointers; do not copy Tusker workflow mechanics there.

## Validation

- `tusker check --only skills --strict` checks this package; `tusker check --only validate` checks domain layout and task-domain coverage.
