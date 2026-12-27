---
title: "Release"
subject: release
keywords: [release, package, install, checksum]
part_of: overview
kind: doc
lifecycle: current
code_conformance: unverified
read_when: "You need to build or publish an installable package."
skip_when: "You only need a local debug build. Open developer-guide."
---

# Release

## Package shape

The artifact builder stages:

- `bin/rzn-browser`;
- `bin/rzn-native-host`;
- `extension/dist/chrome`;
- workflow and example catalogs;
- runtime resources and skills;
- shell and PowerShell installers;
- release metadata and checksum sidecars.

The implementation is
[`build_release_artifacts.py`](../../scripts/release/build_release_artifacts.py).
The packaged installer is
[`install-runtime.sh`](../../scripts/release/install-runtime.sh).

The release installer registers Chrome. Source setup supports Chrome, Edge, and
Chromium. Do not describe the packaged artifact as an Edge or Chromium bundle.

## Checks

Use Make for source checks:

```sh
make build-release
make test
make test-ext-unit
make test-ext-e2e
make schema-check
```

There is no `release-artifacts` Make target. Use the artifact builder from the
release workflow when you need an archive. Run the installer verification
scripts, then run `native-host doctor` against the installed files.

## Publish

The release command prepares the repository and pushes the release tag:

```sh
make release VERSION=1.2.3
```

Check the branch, remote, version files, and permission to push first. If a
check fails, inspect the changed files. Do not reset them without approval.

Plugin build and verify targets have recipes. Plugin publish targets do not.
Do not document them as working publish commands.

## Publish the workflow catalog

The catalog on the server is published from the backend repo, apart from the extension. Three rules:

1. **Before every catalog publish, run the check by hand:**

   ```sh
   make check-live-workflows
   ```

   It fails for a workflow in `extension/live-workflows.json` that a server job would refuse, and for
   every script in one that nobody has read as it is now. Read the whole script, then record in
   `extension/live-workflows-reviewed.json` what it does, in one line, under the hash of its text. A
   workflow declared a read must not post, send or change anything on the site: the extension runs a
   failed read again and does not check that claim. The check also prints the clicks, submits, sent
   events and requests it finds in the text. That is a hint for the reader, not proof. The publisher
   does not run the check, and the server's own (backend BFL-T-0057) is not there yet.
2. **A changed packed script needs the extension release first, then the catalog publish.** Packed are
   the scripts with a CDP flag: today in `linkedin/open`, `linkedin/posts`, `linkedin/whoami` and
   `x/whoami`. The same holds for their arguments, parameters and ids. In the other order server jobs
   and the account Check are refused until the browsers have the new extension. Every other script can
   be repaired in the catalog alone.
3. **What starts an extension release:** a change on `origin/main` under `RELEASE_SOURCE_PATHS` in
   `extension/scripts/release.ts`: `extension/` without its tests, `crates/rzn_runner/`, the packed
   workflow files, the whoami workflows compiled into the runner, and `workflows/*/policies/`. The
   release job (`scripts/auto_release_extension.sh`) runs from an installed copy: a changed script
   takes effect only after `make install-auto-release`.

Every release holds `v/<version>/packaged-scripts.json`, named with its hash in `latest.json`: for each
packed script the sha256 of its text, and for each use the workflow id, the step id, the fixed arguments
(`null` for a parameter) and the parameter names. The server reads it, so keep the shape. It is public:
`publish` in `extension/scripts/release.ts` refuses a release in which any value is not from a workflow
committed at HEAD, or where there is no git to ask. A plain build does not check.

## Proof

Report these gates separately:

```mermaid
flowchart LR
  a["1. source build + tests"] --> b["2. archive contents,<br/>metadata, checksums"]
  b --> c["3. installer result<br/>on target system"]
  c --> d["4. native-host +<br/>extension readiness"]
  d --> e["5. read-only workflow<br/>in installed browser"]
  e --> f["6. human acceptance for<br/>write or signed-in workflow"]
```

A green source build is not installed-release or human-acceptance proof.

## Whole-job cutover (candidate, not released)

Release the matching CLI and native host together first. After separate push approval, publish the extension through the normal main-branch publisher. Check the published version, wait for the installed extension to reload, confirm its ping advertises whole_jobs version 1, and run the approved smoke set. The two halves may be incompatible for up to an hour while browsers update. An old extension may not understand a request to check for updates; update and reload it manually if necessary. A raw workflow step is not a fallback for a rejected whole job.

For rollback, stop accepting new jobs and record the outcome of active jobs, especially writes. Restore the last known working extension source through a reviewed revert and the normal publisher with a newer release sequence. Verify installed extension identity. Reinstall the matching previous CLI and native host from their verified release archive, restart the supervisor and reconnect Chrome. Recheck target registration and a read-only smoke before resuming. If either half cannot be restored, leave the incompatible path disabled. Do not replay uncertain writes.
