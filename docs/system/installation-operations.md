---
title: "Installation and operations"
subject: installation-operations
keywords: [install, runtime, doctor, paths]
part_of: developer-guide
kind: doc
lifecycle: current
code_conformance: unverified
read_when: "You install the product or diagnose local wiring."
skip_when: "You only need a source build. Open developer-guide."
---

# Installation and operations

## Source and packaged installs

The two installers use different extension layouts.

| Install | Extension path | Native-host registrations |
| --- | --- | --- |
| Source `make install` | `~/Downloads/rzn-extension` (published release zip, self-updating) | Chrome, Edge, Chromium |
| Packaged release (macOS/Linux) | `~/Downloads/rzn-extension` (published release zip, self-updating) | Chrome |

Source setup is in [`setup.sh`](../../setup.sh). Release setup is in
[`scripts/release/install-runtime.sh`](../../scripts/release/install-runtime.sh)
and its PowerShell counterpart.

## Planned: the extension as the runner

Not built. Today every machine that takes fleet jobs needs the helper (supervisor and native host)
installed. The plan is for the extension to sign in, check in, claim server jobs and run them itself,
with the helper needed only for local CLI and desktop-app runs. A fleet-only browser will then need no install beyond Load unpacked. What changes in this repo is in
[`docs/features/extension_runner/README.md`](../features/extension_runner/README.md); the product spec is in the backend repo at
`docs/plans/browser-fleet/extension-runner.md`.

## Runtime roots

Default roots are selected by
[`runtime_paths.rs`](../../crates/rzn_core/src/runtime_paths.rs):

| System | Default root |
| --- | --- |
| macOS | `~/Library/Application Support/RZN` |
| Linux | `~/.local/share/RZN` |
| Windows packaged install | `%LOCALAPPDATA%\\RZN` |

The root can contain binaries, extension files, workflows, private tokens, and
saved runs. User workflows are separate from built-in workflows.

## Native host

The native host name is `com.rzn.browser.broker`. Use the CLI to write the
registration:

```sh
rzn-browser native-host install --browser chrome
rzn-browser native-host doctor --browser chrome --json
```

Repeat the install for Edge or Chromium after a source install. Do not write a
manifest by hand unless you are debugging the installer.

## Diagnosis

Use this order:

```mermaid
flowchart TD
  ext["1. Find the exact extension dir<br/>loaded by the browser"] --> doctor["2. native-host doctor<br/>--extension-dir"]
  doctor --> status["3. supervisor status"]
  status --> targets["4. browser targets"]
  targets --> ready["5. supervisor ensure-ready"]
  ready --> smoke["6. one read-only workflow"]
```

```sh
rzn-browser native-host doctor --browser chrome --json \
  --extension-dir "/exact/path/loaded/by/chrome"
rzn-browser supervisor status
rzn-browser browser targets
rzn-browser supervisor ensure-ready
```

`doctor` can pass when Chrome is closed. It is not live runtime proof.

## Cleanup

Do not delete the whole application root to fix one test. It can contain user
workflows, device tokens, and saved results. Use an explicit disposable
`--app-base` and fleet path for a test, inspect `supervisor status`, then remove
only that owned root.
