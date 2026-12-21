#!/usr/bin/env python3
"""WAS-T-0043: inspect explicitly supplied local artifacts and emit a live evidence worksheet.

This script never installs, launches, contacts, or modifies anything. Use `template`
to print the worksheet before candidate artifacts exist, or `check --help` for inputs.
"""

import argparse
import base64
import hashlib
import json
import os
import re
from pathlib import Path


HOST = "com.rzn.browser.broker"
DAILY_SET = (
    ("reddit/listing", "r/NewParents, top, limit 25; compare visible titles and permalinks"),
    ("linkedin/whoami", "Compare the account field with the visible own-profile slug"),
    ("reddit/thread", "Compare the visible thread and returned content"),
    ("reddit/search", "Compare visible results for the selected query"),
    ("reddit/whoami", "Compare with the visible signed-in account"),
    ("chatgpt/read", "Use a dedicated download directory; compare contents if a download is offered"),
    ("chatgpt/recent_chats", "Compare visible recent chats; omit private titles from this record"),
    ("x/open", "Compare the opened post with the requested URL"),
    ("x/search_posts", "Compare visible results for the selected query"),
    ("x/screenshot", "Use a dedicated output path; inspect the capture locally"),
    ("linkedin/profile", "Compare requested visible profile fields"),
    ("youtube/transcript", "Compare returned transcript text with visible evidence"),
    ("page/shot_top", "Use a designated work tab and inspect its capture locally"),
    ("x/feed_read", "Compare returned posts with the displayed feed"),
    ("chatgpt/send", "Only after Sarav names the scratch chat; one send"),
)


def chrome_version(value):
    part = r"(?:0|[1-9][0-9]{0,4})"
    if not isinstance(value, str) or not re.fullmatch(rf"{part}(?:\.{part}){{0,3}}", value):
        raise ValueError("expected a Chrome manifest version with one to four numeric parts")
    parts = tuple(map(int, value.split(".")))
    if not any(parts) or max(parts) > 65535:
        raise ValueError("Chrome manifest version parts must be at most 65535 and cannot all be zero")
    return parts + (0,) * (4 - len(parts))


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as artifact:
        for block in iter(lambda: artifact.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def manifest_at(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("expected a JSON manifest object")
    return data


def extension_asset(root, relative):
    asset = (root / relative).resolve(strict=True)
    if not asset.is_relative_to(root.resolve()) or not asset.is_file():
        raise ValueError("extension asset must be a file inside its release directory")
    return asset


def extension(root):
    manifest = root / "manifest.json"
    data = manifest_at(manifest)
    version = data["version"]
    chrome_version(version)
    worker_rel = Path(data["background"]["service_worker"])
    if worker_rel.parts[:2] != ("v", version) or ".." in worker_rel.parts:
        raise ValueError("extension service worker must be under v/<manifest version>/")
    extension_asset(root, worker_rel)
    key = base64.b64decode(data["key"], validate=True)
    if not key:
        raise ValueError("extension manifest has no identity key")
    id_alphabet = str.maketrans("0123456789abcdef", "abcdefghijklmnop")
    extension_id = hashlib.sha256(key).hexdigest()[:32].translate(id_alphabet)
    return version, extension_id, sha256(manifest)


def executable(path):
    resolved = path.resolve(strict=True)
    if not resolved.is_file() or not os.access(resolved, os.X_OK):
        raise ValueError("CLI and native-host paths must be executable files")
    return resolved


def report_preflight(args):
    current = extension(args.installed_extension)
    candidate = extension(args.candidate_extension)
    if current[1] != candidate[1]:
        raise ValueError("candidate extension ID differs from the installed extension")
    if chrome_version(candidate[0]) <= chrome_version(current[0]):
        raise ValueError("candidate version must exceed the installed version")
    if args.published_version and chrome_version(candidate[0]) <= chrome_version(args.published_version):
        raise ValueError("candidate version must exceed both installed and supplied published versions")
    wasm = extension_asset(args.candidate_extension, f"v/{candidate[0]}/runner/rzn_runner_bg.wasm")
    with wasm.open("rb") as artifact:
        if artifact.read(8) != b"\x00asm\x01\x00\x00\x00":
            raise ValueError("candidate runner must be a WebAssembly module")

    host = manifest_at(args.installed_host_manifest)
    if (
        host["name"] != HOST
        or host["type"] != "stdio"
        or not isinstance(host["allowed_origins"], list)
        or f"chrome-extension://{current[1]}/" not in host["allowed_origins"]
        or not Path(host["path"]).is_absolute()
    ):
        raise ValueError("installed native manifest must register the RZN broker for the extension ID")

    old_cli = executable(args.installed_cli)
    old_host = executable(Path(host["path"]))
    new_cli = executable(args.candidate_cli)
    new_host = executable(args.candidate_host)
    if new_cli.parent != new_host.parent or new_cli.name != "rzn-browser" or new_host.name != "rzn-native-host":
        raise ValueError("stage candidate rzn-browser and rzn-native-host as siblings")
    if any(new.samefile(old) for new in (new_cli, new_host) for old in (old_cli, old_host)):
        raise ValueError("candidate binaries must not share files with the installed binaries")

    fingerprints = (
        ("Installed extension manifest", current[0], current[2]),
        ("Candidate extension manifest", candidate[0], candidate[2]),
        ("Candidate runner WASM", "artifact fingerprint", sha256(wasm)),
        ("Installed CLI", "record --version locally", sha256(old_cli)),
        ("Candidate CLI", "record --version locally", sha256(new_cli)),
        ("Installed native registration", "record backup path locally", sha256(args.installed_host_manifest)),
        ("Installed native host", "artifact fingerprint", sha256(old_host)),
        ("Candidate native host", "artifact fingerprint", sha256(new_host)),
    )
    print(f"Extension ID: `{current[1]}`.")
    if args.published_version:
        print(f"Published version supplied by operator: `{args.published_version}`.\n")
    else:
        print("LOCAL ONLY: published version unverified. Do not install.\n")
    print("| Local artifact | Version or identifier | SHA-256 |")
    print("| --- | --- | --- |")
    for label, version, digest in fingerprints:
        print(f"| {label} | {version} | `{digest}` |")
    print()


def worksheet():
    print("""## Live run record — WAS-T-0043

Date/time with timezone: pending. Candidate commit and production build provenance: pending.
Confirm test bridge disabled, no push to main, no active jobs, and candidate Chrome Account
version, CLI, native host and running supervisor pairing before starting.

Observe only the necessary live pages in Sarav's main Google Chrome. Run once per workflow,
spaced out, without pagination. Stop on login or challenge and record the reason. Use `pass`,
`blocked` or `fail` for observed outcomes; an empty login-wall result is never a pass.
Count focus, navigation and close events on Sarav's pre-existing tabs. Use `unobserved`
when event evidence is unavailable. Keep account data, chat contents, cookies, tokens,
session values and raw logs out of the report.

| Workflow | Visible comparison to perform | Time / status / reason / observed comparison | Job ID / native steps | User tabs focused / navigated / closed |
| --- | --- | --- | --- | --- |""")
    for workflow, comparison in DAILY_SET:
        print(f"| `{workflow}` | {comparison} | pending | pending | pending |")

    print("""
Personal cloud job (one): record workflow ID, fleet job ID, terminal fleet status, requester
receipt, and tab event counts. After the run, restore the prior Take workflows setting.

Restore: before installation, copy the entire extension folder and the original Chrome
native host manifest aside. Keep existing CLI and host binaries in place. Record both
versions, backup paths and the prior supervisor executable and service state locally.
After the last run and with no job active, restore the native registration and previous
supervisor selection, return to the original CLI path, and put the backed-up extension
folder back at its original path. Have Sarav reload it and confirm the prior Account
version, CLI version and native pairing. Restore verification: pending.""")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("template", help="print a pending evidence worksheet")
    check = commands.add_parser("check", help="check local artifacts before printing the worksheet")
    for name in (
        "installed-extension", "candidate-extension", "installed-host-manifest",
        "installed-cli", "candidate-cli", "candidate-host",
    ):
        check.add_argument(f"--{name}", type=Path, required=True)
    versions = check.add_mutually_exclusive_group(required=True)
    versions.add_argument("--published-version", help="verified separately; this script does not fetch it")
    versions.add_argument("--offline-only", action="store_true", help="inspect local files without authorizing installation")
    args = parser.parse_args()
    if args.command == "check":
        try:
            report_preflight(args)
        except (OSError, KeyError, TypeError, ValueError) as exc:
            check.exit(1, f"Local preflight failed: {exc}\n")
    worksheet()


if __name__ == "__main__":
    main()
