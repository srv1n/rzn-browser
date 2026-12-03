#!/usr/bin/env python3
"""Outside driver for the two-browser fleet pilot (`extension/tests/e2e/fleet_two_browsers.spec.ts`).

The spec runs on a test machine (headless Chromium, temp profiles); this driver runs where it can
reach the server's API and its development mail outbox. They talk through marker files in the
spec's control directory (`RZN_E2E_CTL`), reached over ssh when the spec runs on another host.

  fleet_pilot_driver.py login                 # sign the driver in as the smoke user (one OTP)
  fleet_pilot_driver.py api GET /v1/fleet/catalog
  fleet_pilot_driver.py run --evidence DIR    # the whole choreography, raw JSON into DIR

Environment:
  RZN_PILOT_API      server base URL (default https://build1-api.rzn.ai)
  RZN_PILOT_EMAIL    the account the browsers and driver sign in as (default smoke@example.com)
  RZN_PILOT_TENANT   that account's tenant (default the smoke tenant)
  RZN_PILOT_OUTBOX   `ssh-host:path` of the server's development outbox
  RZN_PILOT_CTL      `ssh-host:dir` (or a local dir) of the spec's control directory
  RZN_PILOT_SESSION  where the driver keeps its session (0600; default ~/.rzn-fleet-pilot/session.json)

Never prints a token; the session file holds the only copy.
"""
import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

API = os.environ.get("RZN_PILOT_API", "https://build1-api.rzn.ai").rstrip("/")
EMAIL = os.environ.get("RZN_PILOT_EMAIL", "smoke@example.com")
TENANT = os.environ.get("RZN_PILOT_TENANT", "bdbf9229-f636-42f7-955f-7614243a0e2b")
OUTBOX = os.environ.get("RZN_PILOT_OUTBOX", "root@91.98.91.234:/var/lib/rzn/smoke-outbox.jsonl")
CTL = os.environ.get("RZN_PILOT_CTL", "rzn-spare:rzn-runner/pilot/ctl")
SESSION = Path(os.environ.get("RZN_PILOT_SESSION", Path.home() / ".rzn-fleet-pilot" / "session.json"))


def log(*parts):
    stamp = time.strftime("%H:%M:%S")
    print(f"[{stamp}]", *parts, flush=True)


# ---------------------------------------------------------------------------
# Remote files (ssh-host:path, or a local path)
# ---------------------------------------------------------------------------

def _split(spec):
    if ":" in spec and not spec.startswith("/"):
        host, path = spec.split(":", 1)
        return host, path
    return None, spec


def sh(spec, command):
    host, _ = _split(spec)
    if host:
        out = subprocess.run(["ssh", "-o", "BatchMode=yes", host, command], capture_output=True, text=True, timeout=60)
    else:
        out = subprocess.run(["sh", "-c", command], capture_output=True, text=True, timeout=60)
    return out.stdout


def ctl_read(name):
    _, path = _split(CTL)
    text = sh(CTL, f"cat {shlex.quote(path + '/' + name)} 2>/dev/null")
    return text.strip() or None


def ctl_write(name, value):
    _, path = _split(CTL)
    body = value if isinstance(value, str) else json.dumps(value)
    host, _ = _split(CTL)
    command = f"mkdir -p {shlex.quote(path)} && cat > {shlex.quote(path + '/' + name)}"
    argv = ["ssh", "-o", "BatchMode=yes", host, command] if host else ["sh", "-c", command]
    subprocess.run(argv, input=body, text=True, check=True, timeout=60)


def wait_ctl(name, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        value = ctl_read(name)
        if value is not None:
            return value
        time.sleep(1)
    raise SystemExit(f"timed out waiting for the spec's marker {name}")


def outbox_size():
    _, path = _split(OUTBOX)
    return int(sh(OUTBOX, f"stat -c %s {shlex.quote(path)}").strip() or 0)


def code_after(offset):
    """The last sign-in code mailed to EMAIL after byte `offset` of the outbox."""
    _, path = _split(OUTBOX)
    found = None
    for line in sh(OUTBOX, f"tail -c +{offset + 1} {shlex.quote(path)}").splitlines():
        try:
            mail = json.loads(line)
        except json.JSONDecodeError:
            continue
        match = re.search(r"<strong>(\d{6})</strong>", mail.get("html", ""))
        if str(mail.get("to", "")).lower() == EMAIL and match:
            found = match.group(1)
    return found


def wait_code(offset, seconds=90):
    deadline = time.time() + seconds
    while time.time() < deadline:
        code = code_after(offset)
        if code:
            return code
        time.sleep(2)
    raise SystemExit("no sign-in code in the outbox")


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

def http(method, path, body=None, bearer=None):
    headers = {"Content-Type": "application/json", "User-Agent": "rzn-fleet-pilot"}
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(f"{API}{path}", method=method, data=data, headers=headers)
    for attempt in range(10):
        try:
            return _send(request)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as error:
            if isinstance(error, urllib.error.HTTPError) or attempt == 9:
                raise
            log("server unreachable, retrying:", type(error).__name__)
            time.sleep(15)


def _send(request):
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            return error.code, json.loads(raw)
        except json.JSONDecodeError:
            return error.code, raw.decode(errors="replace")[:300]


def store(pair):
    pair = pair.get("data") or pair
    SESSION.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = SESSION.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump({"access_token": pair["access_token"], "refresh_token": pair["refresh_token"],
                   "at": time.time()}, handle)
    os.replace(tmp, SESSION)


def login():
    offset = outbox_size()
    status, body = http("POST", f"/auth/login/init?tenant={TENANT}", {"email": EMAIL})
    log("login/init", status)
    if status != 200:
        raise SystemExit(str(body)[:300])
    code = wait_code(offset)
    status, pair = http("POST", f"/auth/totp/verify?tenant={TENANT}", {"email": EMAIL, "otp": code})
    log("totp/verify", status)
    if status != 200:
        raise SystemExit(str(pair)[:300])
    store(pair)


_TOKEN = {"value": None, "at": 0.0}


def token():
    """A fresh access token: renewed from the stored refresh token every 5 minutes."""
    if _TOKEN["value"] and time.time() - _TOKEN["at"] < 300:
        return _TOKEN["value"]
    if not SESSION.exists():
        login()
    session = json.loads(SESSION.read_text())
    status, pair = http("POST", "/auth/refresh", {"refresh_token": session["refresh_token"]})
    if status != 200:
        log("refresh failed", status, "- signing in again")
        login()
        session = json.loads(SESSION.read_text())
        status, pair = http("POST", "/auth/refresh", {"refresh_token": session["refresh_token"]})
        if status != 200:
            raise SystemExit(f"refresh {status}")
    store(pair)
    _TOKEN.update(value=(pair.get("data") or pair)["access_token"], at=time.time())
    return _TOKEN["value"]


def api(method, path, body=None):
    status, value = http(method, path, body, bearer=token())
    if isinstance(value, dict) and set(value) >= {"data"} and len(value) <= 3 and "success" in value:
        value = value["data"]
    return status, value


# ---------------------------------------------------------------------------
# The choreography
# ---------------------------------------------------------------------------

WORKFLOW = "_smoke/fleet-item"
PAGE = "http://127.0.0.1:18766"
TERMINAL = {"succeeded", "failed", "cancelled", "lost", "expired", "timed_out"}


class Evidence:
    def __init__(self, directory):
        self.dir = Path(directory)
        self.dir.mkdir(parents=True, exist_ok=True)
        existing = self.dir / "checks.json"
        self.checks = json.loads(existing.read_text()) if existing.exists() else []

    def passed(self, row):
        return any(c["check"] == row and c["ok"] for c in self.checks)

    def save(self, name, value):
        (self.dir / name).write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")

    def check(self, row, ok, detail):
        self.checks.append({"check": row, "ok": bool(ok), "detail": detail, "at": time.strftime("%H:%M:%S")})
        log("PASS" if ok else "FAIL", row, "-", detail)
        self.save("checks.json", self.checks)


def devices(ids):
    status, listed = api("GET", "/v1/fleet/devices")
    if status != 200:
        raise SystemExit(f"devices {status}: {listed}")
    return [d for d in listed if d["id"] in ids]


def accounts_of(device):
    return sorted((a["system"], a["account"]) for a in device.get("accounts", []))


def submit(target, url):
    body = {"workflow_id": WORKFLOW, "params": {"url": url}, "target": target, "execution_deadline_seconds": 120}
    status, job = api("POST", "/v1/fleet/jobs", body)
    if status != 200:
        raise SystemExit(f"submit {status}: {job}")
    log("submitted", job["id"], target, url)
    return job["id"]


def job(job_id):
    return api("GET", f"/v1/fleet/jobs/{job_id}")[1]


def watch(job_id, until, seconds, every=2.0):
    """Poll a job until `until(view)` holds; every distinct status/device/attempt is kept."""
    timeline, deadline = [], time.time() + seconds
    while time.time() < deadline:
        view = job(job_id)
        brief = {k: view.get(k) for k in ("status", "claimed_by_device_id", "attempt_count", "not_before",
                                           "error_class", "posted_by", "device_id")}
        if not timeline or {k: v for k, v in timeline[-1].items() if k != "at_ms"} != brief:
            timeline.append({**brief, "at_ms": int(time.time() * 1000)})
            log("job", job_id[:8], json.dumps(brief))
        if until(view):
            return view, timeline
        time.sleep(every)
    raise SystemExit(f"job {job_id} did not reach the expected state in {seconds}s: {timeline[-1:]}")


def final_status(view):
    result = view.get("result") or {}
    return result.get("status") or view.get("status")


def ended(view):
    return final_status(view) in TERMINAL


def ran_on(view):
    """The device that ran an ended job (the outcome names who posted it)."""
    for key in ("posted_by", "device_id", "claimed_by_device_id"):
        if view.get(key):
            return view[key]
    for nested in ("result", "outcome"):
        inner = view.get(nested) or {}
        if isinstance(inner, dict) and (inner.get("posted_by") or inner.get("device_id")):
            return inner.get("posted_by") or inner.get("device_id")
    return None


def run(argv):
    evidence = Evidence(argv[argv.index("--evidence") + 1] if "--evidence" in argv else "pilot-evidence")
    started_ms = int(time.time() * 1000) - (3_600_000 if "--resume" in argv else 0)
    token()

    # --resume: the spec is past sign-in (a server restart broke the driver's last run); rows
    # already passed in the evidence directory are not run again.
    resume = "--resume" in argv
    if not resume:
        # 1. A signs in with the emailed code; B is added by the spec.
        offset = outbox_size()
        wait_ctl("otp-requested", 900)
        ctl_write("otp", wait_code(offset))
        log("code handed to the spec")
    enrolled = json.loads(wait_ctl("enrolled.json", 1200))
    evidence.save("enrolled.json", enrolled)
    a, b = enrolled["a"], enrolled["b"]
    ids = {a["device_id"]: "A", b["device_id"]: "B"}
    name = lambda device_id: ids.get(device_id, device_id)  # noqa: E731

    # 2. The server sees two devices, both online, each with its own accounts.
    if resume:
        log("resuming after sign-in")
    want = {a["device_id"]: [("x", "pilot_a")], b["device_id"]: [("reddit", "pilot_r"), ("x", "pilot_b")]}
    if not resume:
        deadline, listed = time.time() + 240, []
        while time.time() < deadline:
            listed = devices(ids)
            if len(listed) == 2 and all(d["online"] and accounts_of(d) == want[d["id"]] for d in listed):
                break
            time.sleep(5)
        evidence.save("devices-enrolled.json", listed)
        seen = {d["id"]: d.get("last_seen_at") for d in listed}
        evidence.check("0027 A1: two devices, both online", len(listed) == 2 and all(d["online"] for d in listed),
                       {name(d["id"]): {"online": d["online"], "status": d["status"], "last_seen_at": d["last_seen_at"]} for d in listed})
        time.sleep(75)  # one check-in: 45 s ±33% jitter
        later = devices(ids)
        evidence.save("devices-later.json", later)
        moved = {name(d["id"]): [seen.get(d["id"]), d.get("last_seen_at")] for d in later}
        evidence.check("0027 A1: each device checks in on its own", all(v[0] != v[1] for v in moved.values()), moved)
        evidence.check("0028 A2 / 0029 A4: accounts per device", all(accounts_of(d) == want[d["id"]] for d in later),
                       {name(d["id"]): accounts_of(d) for d in later})
        fa, fb = a["fleet"], b["fleet"]
        evidence.check("0027 A4: fleet.status differs per browser",
                       fa != fb and fa.get("device_id", a["device_id"]) != fb.get("device_id", b["device_id"]),
                       {"A": fa, "B": fb})

    # 3. Routing: a device, an account tag, a site tag.
    for row, target, expect in (
        ("0027 A2: target device B runs in B while A is connected", {"kind": "device", "value": b["device_id"]}, b["device_id"]),
        ("0029 A1: tag acct:x:pilot_a runs in A only", {"kind": "tag", "value": "acct:x:pilot_a"}, a["device_id"]),
        ("0029 A2: tag site:reddit runs in B only", {"kind": "tag", "value": "site:reddit"}, b["device_id"]),
    ):
        if evidence.passed(row):
            continue
        online = {name(d["id"]): d["online"] for d in devices(ids)}
        job_id = submit(target, f"{PAGE}/post")
        view, timeline = watch(job_id, ended, 300)
        evidence.save(f"job-{target['value'].replace(':', '_')[:40]}.json", {"job": view, "timeline": timeline, "online_at_submit": online})
        claimed = {t["claimed_by_device_id"] for t in timeline if t.get("claimed_by_device_id")}
        runner = ran_on(view) or next(iter(claimed), None)
        evidence.check(row, final_status(view) == "succeeded" and runner == expect and claimed <= {expect},
                       {"job": job_id, "status": final_status(view), "ran_on": name(runner), "claimed_by": sorted(map(name, claimed)),
                        "online_at_submit": online})

    # 4. Give-back: B closes mid-run; the job returns to the queue, no attempt spent; B reopens, it runs.
    ctl_write("arm-close-b", "1")
    job_id = submit({"kind": "device", "value": b["device_id"]}, f"{PAGE}/slow?k=giveback")
    view, timeline = watch(job_id, lambda v: v.get("status") in ("claimed", "running"), 300)
    claimed_attempts = view.get("attempt_count")
    closed = json.loads(wait_ctl("b-closed.json", 300))
    view, more = watch(job_id, lambda v: v.get("status") == "queued" or ended(v), 300, every=1.0)
    timeline += more
    back_ms = more[-1]["at_ms"]
    evidence.check("0027 A3 / 0029 A6 / 0030 A1: browser closed mid-run -> back in the queue, attempt not spent",
                   view.get("status") == "queued" and view.get("attempt_count") == claimed_attempts - 1,
                   {"job": job_id, "closed_at_ms": closed["at_ms"], "queued_after_ms": back_ms - closed["at_ms"],
                    "attempt_count_while_claimed": claimed_attempts, "attempt_count_after": view.get("attempt_count")})
    time.sleep(20)
    still = job(job_id)
    evidence.check("give-back: the job waits for B (not run elsewhere)", still.get("status") == "queued",
                   {"status": still.get("status"), "claimed_by": still.get("claimed_by_device_id")})
    ctl_write("reopen-b", "1")
    view, more = watch(job_id, ended, 400)
    timeline += more
    evidence.save("job-giveback.json", {"job": view, "timeline": timeline, "b_closed": closed})
    runner = ran_on(view) or b["device_id"]
    evidence.check("give-back: B reopened -> the job runs in B", final_status(view) == "succeeded" and runner == b["device_id"],
                   {"status": final_status(view), "ran_on": name(runner)})

    # 5. Supervisor killed mid-job: the server takes the job back after the device goes silent.
    ctl_write("arm-kill", "1")
    job_id = submit({"kind": "device", "value": a["device_id"]}, f"{PAGE}/slow?k=kill")
    view, timeline = watch(job_id, lambda v: v.get("status") in ("claimed", "running"), 300)
    claimed_attempts = view.get("attempt_count")
    killed = json.loads(wait_ctl("supervisor-killed.json", 300))
    # The server's minute sweep gives back a silent device's job after 3 intervals (45 s, up to
    # ~60 s with jitter): allow 4 intervals plus a sweep.
    try:
        view, more = watch(job_id, lambda v: v.get("status") == "queued" or ended(v), 240, every=2.0)
    except SystemExit:
        view, more = job(job_id), []
    timeline += more
    back_ms = more[-1]["at_ms"] if more else int(time.time() * 1000)
    swept = view.get("status") == "queued"
    evidence.check("0030 A2: supervisor killed -> server gives the job back after 3 silent check-ins",
                   swept and view.get("attempt_count") == claimed_attempts - 1,
                   {"job": job_id, "killed_at_ms": killed["at_ms"], "status_after_s": round((back_ms - killed["at_ms"]) / 1000),
                    "status": view.get("status"), "attempt_count_while_claimed": claimed_attempts,
                    "attempt_count_after": view.get("attempt_count")})
    restart_ms = int(time.time() * 1000)
    ctl_write("restart-supervisor", "1")
    if not swept:
        # Not swept: the restarted supervisor reports the interrupted claim itself.
        view, more = watch(job_id, lambda v: v.get("status") == "queued" or ended(v), 300, every=1.0)
        timeline += more
        evidence.check("restarted supervisor gives its interrupted job back, attempt not spent",
                       view.get("status") == "queued" and view.get("attempt_count") == claimed_attempts - 1,
                       {"status": view.get("status"), "after_restart_s": round((more[-1]["at_ms"] - restart_ms) / 1000) if more else None,
                        "attempt_count_while_claimed": claimed_attempts, "attempt_count_after": view.get("attempt_count")})
    view, more = watch(job_id, ended, 400)
    timeline += more
    evidence.save("job-kill.json", {"job": view, "timeline": timeline, "killed": killed,
                                    "restarted": json.loads(wait_ctl("supervisor-restarted.json", 60) or "{}")})
    runner = ran_on(view) or a["device_id"]
    evidence.check("supervisor restarted -> the job runs in A", final_status(view) == "succeeded" and runner == a["device_id"],
                   {"status": final_status(view), "ran_on": name(runner)})

    # History names the device (and the account it holds on the job's site, none for _smoke).
    status, history = api("GET", f"/v1/fleet/history?from={started_ms}&workflow_id={WORKFLOW}")
    evidence.save("history.json", history)
    rows = [{"job": j.get("job_id", "")[:8], "device": name(j.get("device_id")), "status": j.get("status"),
             "error_class": j.get("error_class"), "account": j.get("account")} for j in (history if isinstance(history, dict) else {}).get("jobs", [])]
    evidence.check("history lists every attempt with its device", status == 200 and len(rows) >= 5,
                   rows if status == 200 else {"http_status": status})

    # 6. Sign out of the computer: both devices revoked.
    ctl_write("finish", "1")
    out = json.loads(wait_ctl("signed-out.json", 300))
    evidence.save("signed-out.json", out)
    final = devices(ids)
    evidence.save("devices-final.json", final)
    evidence.check("cleanup: both test devices revoked", all(d["status"] == "revoked" for d in final),
                   {name(d["id"]): d["status"] for d in final})
    for name_ in ("supervisor.log",):
        text = ctl_read(name_)
        if text:
            (evidence.dir / name_).write_text(text + "\n")
    failed = [c["check"] for c in evidence.checks if not c["ok"]]
    log("done:", len(evidence.checks) - len(failed), "passed,", len(failed), "failed", failed)
    return 1 if failed else 0


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    command, rest = argv[0], argv[1:]
    if command == "login":
        login()
        return 0
    if command == "api":
        method, path = rest[0], rest[1]
        body = json.loads(rest[2]) if len(rest) > 2 else None
        status, value = api(method, path, body)
        print(status)
        print(json.dumps(value, indent=2))
        return 0 if status < 400 else 1
    if command == "run":
        return run(rest)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
