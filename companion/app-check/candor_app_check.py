#!/usr/bin/env python3
"""Candor app check: an optional helper a candidate runs during an interview that asks for it.

What it does
  1. Downloads the published list of apps the interview checks for (remote control, virtual
     camera, screen streaming, AI assistant apps). The same list is in the agreement the
     candidate accepted.
  2. Every few seconds, reads the names of running programs on this computer and compares
     them with that list. This happens on this computer.
  3. Sends only the ids of list entries that matched, for example ["anydesk"]. Names of other
     programs, window titles, files, keystrokes, the screen and browsing are never read or
     sent.
  4. Prints exactly what it sends, every time it changes.

It stops by itself when the interview room closes or the agreement is withdrawn. Press
Ctrl+C to stop it at any time; interviewers then see "App check stopped by the candidate".

Uses only the Python standard library (Python 3.10 or newer). No installation needed:

    python3 candor_app_check.py --server https://candor.example.com

Then type the 8-digit code shown in the interview room.
"""

from __future__ import annotations

import argparse
import contextlib
import csv
import io
import json
import os
import platform
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable

    # (status code, parsed JSON body or None)
    Response = tuple[int, dict[str, Any] | None]
    Transport = Callable[[str, str, dict[str, Any] | None], Response]

VERSION = "0.1.0"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


class Stop(Exception):
    """The server said to stop (room closed or agreement withdrawn)."""


# ------------------------------------------------------------------ the operating system


def os_name() -> str:
    """The value the server expects: macOS, Windows, Linux or other."""
    system = platform.system()
    return {"Darwin": "macOS", "Windows": "Windows", "Linux": "Linux"}.get(system, "other")


def list_key(os_label: str) -> str | None:
    """Which column of the app list applies to this operating system."""
    return {"macOS": "mac", "Windows": "windows", "Linux": "linux"}.get(os_label)


def normalise(name: str) -> str:
    """Program name without path or .exe, lower-cased: how list entries are compared."""
    name = name.strip().replace("\\", "/").rsplit("/", 1)[-1]
    if name.lower().endswith(".exe"):
        name = name[:-4]
    return name.lower()


def parse_ps(text: str) -> set[str]:
    """`ps -axo comm=` output: one program path per line (macOS keeps spaces in paths)."""
    return {normalise(line) for line in text.splitlines() if line.strip()}


def parse_tasklist(text: str) -> set[str]:
    """`tasklist /fo csv /nh` output: the first column is the image name."""
    names = set()
    for row in csv.reader(io.StringIO(text)):
        if row and row[0].strip():
            names.add(normalise(row[0]))
    return names


def linux_names(proc: str = "/proc") -> set[str]:
    """Program names from /proc. `ps` cuts names at 15 characters, so argv[0] is read too."""
    names: set[str] = set()
    try:
        pids = [p for p in os.listdir(proc) if p.isdigit()]
    except OSError:
        return names
    for pid in pids:
        for part in ("comm", "cmdline"):
            try:
                with open(os.path.join(proc, pid, part), "rb") as f:
                    raw = f.read(4096)
            except OSError:
                continue
            first = raw.split(b"\0", 1)[0].decode("utf-8", "replace").strip()
            if first:
                names.add(normalise(first))
    return names


def running_program_names(os_label: str) -> set[str]:
    """Names of running programs, normalised. They stay on this computer."""
    if os_label == "Windows":
        out = subprocess.run(
            ["tasklist", "/fo", "csv", "/nh"], capture_output=True, text=True, check=True
        ).stdout
        return parse_tasklist(out)
    if os_label == "Linux" and os.path.isdir("/proc"):
        return linux_names()
    out = subprocess.run(["ps", "-axo", "comm="], capture_output=True, text=True, check=True).stdout
    return parse_ps(out)


def match(apps: Iterable[dict[str, Any]], names: set[str], key: str | None) -> list[str]:
    """Ids of list entries whose program name is running. Nothing else leaves this function."""
    if key is None:
        return []
    found = []
    for app in apps:
        wanted = {normalise(n) for n in app.get(key, [])}
        if wanted & names:
            found.append(str(app["id"]))
    return sorted(found)


# ------------------------------------------------------------------ the server


def check_server(url: str) -> str:
    """The server's base URL. HTTPS is required except for this computer (development)."""
    parsed = urllib.parse.urlparse(url.strip().rstrip("/"))
    if parsed.scheme not in ("https", "http") or not parsed.hostname:
        raise ValueError("the server address should look like https://candor.example.com")
    if parsed.scheme == "http" and parsed.hostname not in LOCAL_HOSTS:
        raise ValueError("the server address must start with https://")
    return f"{parsed.scheme}://{parsed.netloc}"


def http_transport(base: str, timeout: float = 10.0) -> Transport:
    def send(method: str, path: str, body: dict[str, Any] | None) -> Response:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(  # noqa: S310 (scheme checked in check_server)
            base + path,
            data=data,
            method=method,
            headers={
                "content-type": "application/json",
                "user-agent": f"candor-app-check/{VERSION}",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 (checked above)
                raw = r.read()
                return r.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return e.code, (json.loads(raw) if raw else None)
            except ValueError:
                return e.code, None

    return send


class Helper:
    def __init__(
        self,
        send: Transport,
        os_label: str,
        names: Callable[[], set[str]],
        say: Callable[[str], None] | None = None,
    ) -> None:
        self.send = send
        self.os = os_label
        self.key = list_key(os_label)
        self.names = names
        # Flushed per line, so what is sent shows up at once even when output is piped.
        self.say = say or (lambda s: print(s, flush=True))
        self.apps: list[dict[str, Any]] = []
        self.by_id: dict[str, str] = {}
        self.token: str | None = None
        self.every = 5
        self.last: list[str] | None = None

    def load_list(self) -> None:
        status, body = self.send("GET", "/api/companion/app-list", None)
        if status != 200 or body is None:
            raise RuntimeError(f"could not download the app list (HTTP {status})")
        self.apps = list(body["apps"])
        self.by_id = {str(a["id"]): str(a["name"]) for a in self.apps}

    def pair(self, code: str) -> str:
        status, body = self.send(
            "POST",
            "/api/companion/app-check/pair",
            {"code": code, "os": self.os, "helper_version": VERSION},
        )
        if status == 404:
            raise ValueError("that code is unknown or has expired; get a new one in the room")
        if status == 410:
            raise Stop("the interview room is not open")
        if status != 200 or body is None:
            detail = (body or {}).get("detail", "")
            raise RuntimeError(f"pairing failed (HTTP {status}) {detail}".strip())
        self.token = str(body["token"])
        self.every = int(body.get("report_every_s", 5))
        return str(body.get("org_name", ""))

    def check(self) -> list[str]:
        return match(self.apps, self.names(), self.key)

    def describe(self, ids: list[str]) -> str:
        if not ids:
            return "[] (no listed apps running)"
        return json.dumps(ids) + "  = " + ", ".join(self.by_id.get(i, i) for i in ids)

    def report(self, final: bool = False) -> list[str]:
        ids = [] if final else self.check()
        status, _ = self.send(
            "POST",
            "/api/companion/app-check/report",
            {"token": self.token, "running": ids, "final": final},
        )
        if status == 410:
            raise Stop("the interview room closed or the agreement ended")
        if status != 204:
            raise RuntimeError(f"report not accepted (HTTP {status})")
        if not final and ids != self.last:
            self.say(f"{time.strftime('%H:%M:%S')}  sending {self.describe(ids)}")
            self.last = ids
        return ids


# ------------------------------------------------------------------ command line


def preview(helper: Helper) -> int:
    helper.load_list()
    ids = helper.check()
    helper.say(f"System: {helper.os}. {len(helper.apps)} apps on the published list.")
    helper.say(f"Right now the helper would send: {helper.describe(ids)}")
    helper.say("Nothing was sent: this was a preview.")
    return 0


def run(helper: Helper, code: str, sleep: Callable[[float], None] = time.sleep) -> int:
    helper.load_list()
    org = helper.pair(code)
    helper.say(f"Connected to {org or 'the interview'}. Checking every {helper.every} s.")
    helper.say("Only ids of matched list entries are sent. Press Ctrl+C to stop.")
    failures = 0
    try:
        while True:
            try:
                helper.report()
                failures = 0
            except (urllib.error.URLError, OSError, RuntimeError) as e:
                failures += 1
                helper.say(f"Could not reach the server ({e}); trying again.")
            sleep(min(helper.every * (2 ** min(failures, 3)), 60))
    except Stop as e:
        helper.say(f"Stopped: {e}.")
        return 0
    except KeyboardInterrupt:
        with contextlib.suppress(Exception):  # stopping anyway
            helper.report(final=True)
        helper.say("\nStopped. Interviewers see that the app check was stopped.")
        return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Candor app check helper (optional).")
    p.add_argument("--server", default=os.environ.get("CANDOR_SERVER"), help="Candor address")
    p.add_argument("--code", help="the 8-digit code shown in the interview room")
    p.add_argument(
        "--preview", action="store_true", help="show what would be sent, without connecting"
    )
    p.add_argument("--version", action="version", version=VERSION)
    args = p.parse_args(argv)

    server = args.server or input("Candor address (for example https://candor.example.com): ")
    try:
        base = check_server(server)
    except ValueError as e:
        print(f"Error: {e}", file=sys.stderr)
        return 2
    label = os_name()
    helper = Helper(http_transport(base), label, lambda: running_program_names(label))
    try:
        if args.preview:
            return preview(helper)
        code = args.code or input("Code from the interview room: ")
        return run(helper, code)
    except (ValueError, Stop, RuntimeError, urllib.error.URLError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
