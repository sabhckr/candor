"""The desktop app check helper (companion/app-check), run against the real API."""

from __future__ import annotations

import importlib.util
import sys
import uuid
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.models import Observation
from tests.test_live import Room
from tests.test_setup_checks import checked_room

HELPER = Path(__file__).resolve().parents[2] / "companion" / "app-check" / "candor_app_check.py"


def load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("candor_app_check", HELPER)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules["candor_app_check"] = mod
    spec.loader.exec_module(mod)
    return mod


h = load()


@pytest.fixture
def client() -> Any:
    from app.main import create_app

    with TestClient(create_app(), base_url="http://testserver") as c:
        yield c


@pytest.fixture(autouse=True)
def _no_watchdog(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.api.routes import companion

    monkeypatch.setattr(companion, "ensure_watchdog", lambda: None)


def via(client: TestClient) -> Any:
    def send(method: str, path: str, body: dict[str, Any] | None) -> tuple[int, Any]:
        r = client.request(method, path, json=body)
        return r.status_code, (r.json() if r.content else None)

    return send


# ------------------------------------------------------------------ parsing and matching


def test_names_are_compared_without_path_or_exe():
    assert h.normalise("/Applications/AnyDesk.app/Contents/MacOS/AnyDesk") == "anydesk"
    assert h.normalise(r"C:\Program Files\OBS\obs64.EXE") == "obs64"
    assert h.normalise("/Applications/Interview Coder.app/Contents/MacOS/Interview Coder") == (
        "interview coder"
    )


def test_process_lists_are_parsed():
    ps = "/sbin/launchd\n/Applications/Claude.app/Contents/MacOS/Claude\n\n"
    assert h.parse_ps(ps) == {"launchd", "claude"}
    tasklist = '"System Idle Process","0","Services","0","8 K"\n"AnyDesk.exe","4120","Console"\n'
    assert h.parse_tasklist(tasklist) == {"system idle process", "anydesk"}


def test_linux_names_read_argv0_past_the_15_character_limit(tmp_path: Path):
    p = tmp_path / "123"
    p.mkdir()
    (p / "comm").write_bytes(b"chrome-remote-d\n")
    (p / "cmdline").write_bytes(b"/opt/google/chrome-remote-desktop-host\0--flag\0")
    (tmp_path / "self").mkdir()
    assert h.linux_names(str(tmp_path)) == {"chrome-remote-d", "chrome-remote-desktop-host"}


def test_only_listed_ids_come_out_of_matching():
    apps = [
        {"id": "anydesk", "mac": ["AnyDesk"], "windows": ["AnyDesk"], "linux": ["anydesk"]},
        {"id": "obs", "mac": ["OBS"], "windows": ["obs64"], "linux": ["obs"]},
    ]
    names = {"anydesk", "obs64", "secret-project", "slack"}
    assert h.match(apps, names, "windows") == ["anydesk", "obs"]
    assert h.match(apps, names, "mac") == ["anydesk"]
    assert h.match(apps, names, None) == []  # unknown system: nothing matched or sent


def test_server_address_must_be_https_except_this_computer():
    assert h.check_server("https://candor.example.com/") == "https://candor.example.com"
    assert h.check_server("http://localhost:8100") == "http://localhost:8100"
    with pytest.raises(ValueError):
        h.check_server("http://candor.example.com")
    with pytest.raises(ValueError):
        h.check_server("candor.example.com")


# ------------------------------------------------------------------ against the API


def test_helper_pairs_reports_and_stops_when_the_room_ends(client, org_setup, db):
    room = checked_room(client, ["app_check"])
    sid = room.open()
    code = room.cand_post("/api/candidate/live/app-check/pair").json()["code"]

    running = [{"claude", "launchd", "anydesk"}, {"launchd"}]
    said: list[str] = []
    helper = h.Helper(via(client), "macOS", lambda: running[0], say=said.append)
    ticks = {"n": 0}

    def sleep(_s: float) -> None:
        ticks["n"] += 1
        if ticks["n"] == 1:
            running.pop(0)
        elif ticks["n"] == 2:
            room.staff_post(f"/api/live/{sid}/end", {"reason": "completed"})

    assert h.run(helper, code, sleep=sleep) == 0
    assert any('sending ["anydesk", "claude"]' in s for s in said)
    assert any("sending [] (no listed apps running)" in s for s in said)
    assert said[-1].startswith("Stopped: the interview room closed")

    db.expire_all()
    titles = [
        o.title
        for o in db.scalars(
            select(Observation)
            .where(Observation.session_id == uuid.UUID(sid))
            .order_by(Observation.t_ms, Observation.created_at)
        )
    ]
    assert "App check connected (macOS)" in titles
    assert "Listed app running: AnyDesk (remote control)" in titles
    assert "Listed app running: Claude desktop app (ai assistant)" in titles


def test_helper_reports_a_stop_on_ctrl_c(client, org_setup):
    room = checked_room(client, ["app_check"])
    room.open()
    code = room.cand_post("/api/candidate/live/app-check/pair").json()["code"]
    helper = h.Helper(via(client), "Linux", lambda: set(), say=lambda _s: None)

    def sleep(_s: float) -> None:
        raise KeyboardInterrupt

    assert h.run(helper, code, sleep=sleep) == 0
    status = client.get("/api/candidate/live/companions").json()
    assert status["app_check"] is None  # unpaired by the final report


def test_preview_sends_nothing(client, org_setup):
    Room(client)
    sent: list[str] = []

    def send(method: str, path: str, body: Any) -> Any:
        sent.append(f"{method} {path}")
        return via(client)(method, path, body)

    helper = h.Helper(send, "Windows", lambda: {"teamviewer"}, say=lambda _s: None)
    assert h.preview(helper) == 0
    assert sent == ["GET /api/companion/app-list"]


def test_bad_code_is_explained(client, org_setup):
    helper = h.Helper(via(client), "macOS", lambda: set(), say=lambda _s: None)
    helper.load_list()
    with pytest.raises(ValueError, match="unknown or has expired"):
        helper.pair("0000-0000")


def test_downloadable_copy_matches_the_helper():
    # The interview room offers web/public/downloads/candor_app_check.py; it must be this file.
    public = HELPER.parents[2] / "web" / "public" / "downloads" / "candor_app_check.py"
    assert public.read_bytes() == HELPER.read_bytes(), (
        "run: cp companion/app-check/*.py web/public/downloads/"
    )
