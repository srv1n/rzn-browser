---
schema: "tusker.domain/v7"
kind: "domain"
id: "project"
project: "rzn-browser"
title: "Project"
status: "current"
summary: "Durable project knowledge."
capsule:
  skip_when: "Skip when another domain is narrower or task proof/gates are the target."
  use_when: "Use when a task touches project behavior or needs the domain reading order."
  what: "Domain index for Project; routes agents to canon and owned knowledge files."
source_of_truth:
  - "knowledge/domains/project/CANON.md"
canonical_files:
  - "INDEX.md"
  - "CANON.md"
created_at: "2026-12-12T11:21:27Z"
updated_at: "2026-12-13T14:27:50Z"
state_rev: "sha256:1ae80928b94221b0eb3d44562c6b7e9e2d0e516b39573f94d98d4c8492568d0f"
---

# Project

## Summary

Durable project knowledge.

## Read This When

- You need current source-of-truth context for project.
- You are changing behavior owned by this domain.

## Canonical Files

- CANON.md - current durable truth.
- INDEX.md - domain map and routing hints.

## Runbooks

- _None yet._

## Interfaces

- _No stable interfaces declared yet._

## Invariants

- Keep durable truth in CANON.md.
- Put procedural guidance in runbooks/.

## Sources

- Raw external input belongs in sources/. Do not treat root docs/ or site output as domain canon.

## Glossary

- See glossary.md.

## Current Work

- _No current work linked._
