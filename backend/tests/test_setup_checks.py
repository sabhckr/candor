"""Setup checks: full screen, screen sharing, the app check helper and the phone companion.

Each one is off unless HR enables it for the interview, appears in the monitoring agreement
only when enabled, and produces factual "setup" observations with ordinary explanations.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.routes import companion
from app.core.db import utcnow
from app.models import CompanionDevice, Observation, SignalSample
from app.models.enums import SignalKind
from app.realtime.rules import RulesEngine
from app.services.app_list import APPS
from app.services.guardrails import prohibited_terms
from app.services.notice import BASE_SCOPES
from tests.conftest import ORIGIN
from tests.test_candidate_flow import GOOD_CHECK
from tests.test_live import Room, until

ALL_CHECKS = ["fullscreen", "screen_share", "app_check", "phone_companion"]


@pytest.fixture
def client() -> Iterator[TestClient]:
    from app.main import create_app

    with TestClient(create_app(), base_url="http://testserver") as c:
        yield c


@pytest.fixture(autouse=True)
def _no_watchdog(monkeypatch: pytest.MonkeyPatch) -> None:
    # Tests call sweep_once() themselves instead of waiting on the background loop.
    monkeypatch.setattr(companion, "ensure_watchdog", lambda: None)


class Clock:
    """Controls the session clock the server stamps device reports with."""

    def __init__(self) -> None:
        self.ms = 0

    def __call__(self, _live: Any) -> int:
        return self.ms


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    c = Clock()
    monkeypatch.setattr(companion, "session_clock_ms", c)
    return c


def staff_put(room: Room, url: str, json: Any) -> Any:
    return room.c.put(url, json=json, headers={"x-csrf-token": room.staff_csrf, "origin": ORIGIN})


def checked_room(client: TestClient, checks: list[str], mode: str = "monitored") -> Room:
    room = Room(client, mode=mode, agree=False)
    r = staff_put(room, f"/api/interviews/{room.iv['id']}/setup-checks", {"setup_checks": checks})
    assert r.status_code == 200, r.text
    assert room.consent(True).status_code == 201
    room.cand_post("/api/candidate/device-check", GOOD_CHECK)
    return room


def observations(db: Session, sid: str) -> list[Observation]:
    db.expire_all()
    return list(
        db.scalars(
            select(Observation)
            .where(Observation.session_id == uuid.UUID(sid))
            .order_by(Observation.t_ms)
        )
    )


def titles(db: Session, sid: str) -> list[str]:
    return [o.title for o in observations(db, sid)]


# ------------------------------------------------------------------ HR and the agreement


def test_setup_checks_are_off_by_default_and_listed_only_when_enabled(client, org_setup):
    room = Room(client, agree=False)
    n = client.get("/api/candidate/notice").json()
    assert n["required_scopes"] == list(BASE_SCOPES)
    assert client.get("/api/candidate/me").json()["setup_checks"] == []

    r = staff_put(
        room,
        f"/api/interviews/{room.iv['id']}/setup-checks",
        {"setup_checks": ["phone_companion", "fullscreen"]},
    )
    assert r.status_code == 200, r.text
    # Stored in a fixed order whatever order HR sent.
    assert r.json()["setup_checks"] == ["fullscreen", "phone_companion"]
    n = client.get("/api/candidate/notice").json()
    assert n["required_scopes"] == [*BASE_SCOPES, "fullscreen", "phone_companion"]

    room.consent(True)
    decisions = client.get("/api/candidate/me").json()["consent"]["decisions"]
    assert decisions["fullscreen"] is True and decisions["phone_companion"] is True
    # Checks the candidate never saw are never marked as agreed.
    assert decisions["app_check"] is False and decisions["screen_share"] is False


def test_unknown_setup_checks_are_refused(client, org_setup):
    room = Room(client, agree=False)
    r = staff_put(
        room, f"/api/interviews/{room.iv['id']}/setup-checks", {"setup_checks": ["keylogger"]}
    )
    assert r.status_code == 422


def test_enabling_a_check_after_agreement_needs_a_new_agreement(client, org_setup):
    room = Room(client)  # agreed to the base agreement
    assert client.get("/api/candidate/me").json()["status"] != "invited"
    r = staff_put(
        room, f"/api/interviews/{room.iv['id']}/setup-checks", {"setup_checks": ["fullscreen"]}
    )
    assert r.status_code == 200
    me = client.get("/api/candidate/me").json()
    assert me["status"] == "invited"  # asked to agree again, not marked as declined
    assert client.get("/api/candidate/me").json()["consent"]["is_current"] is False
    # The room can't open on the old agreement.
    assert room.staff_post(f"/api/interviews/{room.iv['id']}/live").status_code == 409
    room.consent(True)
    assert client.get("/api/candidate/me").json()["consent"]["is_current"] is True
    room.open()


def test_setup_checks_cannot_change_while_the_room_is_open(client, org_setup):
    room = checked_room(client, ["fullscreen"])
    room.open()
    r = staff_put(room, f"/api/interviews/{room.iv['id']}/setup-checks", {"setup_checks": []})
    assert r.status_code == 409


def test_setup_checks_need_a_monitored_interview(client, org_setup):
    room = Room(client, mode="standard", agree=False)
    r = staff_put(
        room, f"/api/interviews/{room.iv['id']}/setup-checks", {"setup_checks": ["fullscreen"]}
    )
    assert r.status_code == 422


def test_setup_checks_change_is_audited(client, org_setup):
    room = Room(client, agree=False)
    staff_put(
        room, f"/api/interviews/{room.iv['id']}/setup-checks", {"setup_checks": ["app_check"]}
    )
    audit = client.get(f"/api/interviews/{room.iv['id']}/audit").json()
    events = [e["action"] for e in audit]
    assert "interview.setup_checks_changed" in events


# ------------------------------------------------------------------ full screen and screen share


def focus(fullscreen: bool | None, visible: bool, focused: bool, cause: str) -> dict[str, Any]:
    return {"fullscreen": fullscreen, "visible": visible, "focused": focused, "cause": cause}


def test_focus_and_screen_events_need_the_check_enabled(client, org_setup, db):
    room = Room(client)  # monitored, no setup checks
    sid = room.open()
    with room.ws(sid, "candidate") as cand:
        room.join(cand, "candidate")
        ev = focus(False, True, True, "fullscreen_exit")
        cand.send_json({"type": "signal", "kind": "focus", "t_ms": 0, "data": ev})
        assert until(cand, "rejected")["scope"] == "fullscreen"
        sc = {"state": "sharing", "surface": "monitor"}
        cand.send_json({"type": "signal", "kind": "screen", "t_ms": 0, "data": sc})
        assert until(cand, "rejected")["scope"] == "screen_share"
    assert db.scalar(select(SignalSample)) is None


def test_leaving_full_screen_is_reported_with_its_duration(client, org_setup, db):
    room = checked_room(client, ["fullscreen"])
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        cw = room.join(cand, "candidate")
        assert cw["scopes"]["fullscreen"] is True
        sends = [
            (0, focus(True, True, True, "fullscreen_enter")),
            (1000, focus(False, True, True, "fullscreen_exit")),
            (6000, focus(True, True, True, "fullscreen_enter")),
        ]
        for t, ev in sends:
            cand.send_json({"type": "signal", "kind": "focus", "t_ms": t, "data": ev})
        obs = until(staff, "observation")["observation"]
        assert obs["title"] == "Left full screen for 5 s"
        assert obs["provenance"] == "detected" and obs["category_key"] == "setup"
        assert obs["t_ms"] == 1000 and obs["end_ms"] == 6000


def test_screen_share_choice_is_reported(client, org_setup, db):
    room = checked_room(client, ["screen_share"])
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        sc = {"state": "sharing", "surface": "window", "displays": "several"}
        cand.send_json({"type": "signal", "kind": "screen", "t_ms": 500, "data": sc})
        first = until(staff, "observation")["observation"]["title"]
        second = until(staff, "observation")["observation"]["title"]
    assert first.startswith("Screen sharing started: a single window or tab")
    assert second == "More than one display is connected"


def test_candidate_cannot_send_device_reports_over_the_socket(client, org_setup, db):
    room = checked_room(client, ALL_CHECKS)
    sid = room.open()
    with room.ws(sid, "candidate") as cand:
        room.join(cand, "candidate")
        fake = {"state": "report", "started": ["anydesk"]}
        cand.send_json({"type": "signal", "kind": "apps", "t_ms": 0, "data": fake})
        cand.send_json({"type": "signal", "kind": "phone", "t_ms": 0, "data": {"state": "moved"}})
        cand.send_json({"type": "ping", "t": 1})
        until(cand, "pong")
    kinds = {s.kind for s in db.scalars(select(SignalSample))}
    assert SignalKind.APPS not in kinds and SignalKind.PHONE not in kinds


# ------------------------------------------------------------------ app check helper


def pair_helper(client: TestClient, room: Room) -> str:
    code = room.cand_post("/api/candidate/live/app-check/pair")
    assert code.status_code == 201, code.text
    r = client.post(
        "/api/companion/app-check/pair",
        json={"code": code.json()["code"], "os": "macOS", "helper_version": "0.1.0"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["report_every_s"] == companion.REPORT_EVERY_S
    return str(r.json()["token"])


def report(client: TestClient, token: str, running: list[str], final: bool = False) -> Any:
    return client.post(
        "/api/companion/app-check/report",
        json={"token": token, "running": running, "final": final},
    )


def test_app_list_is_published_without_auth(client):
    r = client.get("/api/companion/app-list")
    assert r.status_code == 200
    ids = {a["id"] for a in r.json()["apps"]}
    # Optional entries (system monitors) are chosen per exam and never part of the default.
    assert ids == {a["id"] for a in APPS if not a.get("optional")}
    assert "task_manager" not in ids and "anydesk" in ids


def test_app_check_pairs_and_reports_listed_apps(client, org_setup, db, clock):
    room = checked_room(client, ["app_check"])
    sid = room.open()
    clock.ms = 1000
    token = pair_helper(client, room)

    clock.ms = 2000
    assert report(client, token, ["anydesk"]).status_code == 204
    clock.ms = 3000
    assert report(client, token, ["anydesk"]).status_code == 204  # no change: nothing new
    clock.ms = 65_000
    assert report(client, token, []).status_code == 204

    assert titles(db, sid) == [
        "App check connected (macOS)",
        "Listed app running: AnyDesk (remote control)",
        "Listed app closed: AnyDesk (ran 63 s during the interview)",
    ]
    stored = [
        s.data["state"]
        for s in db.scalars(select(SignalSample).where(SignalSample.kind == SignalKind.APPS))
    ]
    assert stored == ["connected", "report", "report"]

    status = client.get("/api/candidate/live/companions").json()
    assert status["app_check"]["paired"] and status["app_check"]["connected"]
    assert status["app_check"]["platform"] == "macOS"


def test_staff_see_the_same_companion_status(client, org_setup, clock):
    room = checked_room(client, ["app_check"])
    sid = room.open()
    token = pair_helper(client, room)
    report(client, token, ["obs"])
    staff = client.get(f"/api/live/{sid}/companions").json()
    cand = client.get("/api/candidate/live/companions").json()
    assert staff == cand
    assert [m["id"] for m in staff["app_check"]["running"]] == ["obs"]


def test_helper_reports_only_listed_ids(client, org_setup, clock):
    room = checked_room(client, ["app_check"])
    room.open()
    token = pair_helper(client, room)
    assert report(client, token, ["Safari"]).status_code == 422
    assert report(client, token, ["anydesk", "my_secret_project"]).status_code == 422


def test_pairing_codes_are_single_use_and_expire(client, org_setup, db, clock):
    room = checked_room(client, ["app_check"])
    room.open()
    code = room.cand_post("/api/candidate/live/app-check/pair").json()["code"]
    body = {"code": code, "os": "Linux", "helper_version": "0.1.0"}
    assert client.post("/api/companion/app-check/pair", json=body).status_code == 200
    assert client.post("/api/companion/app-check/pair", json=body).status_code == 404

    code = room.cand_post("/api/candidate/live/app-check/pair").json()["code"]
    dev = db.scalar(select(CompanionDevice).where(CompanionDevice.code_digest.is_not(None)))
    assert dev is not None
    dev.code_expires_at = utcnow() - timedelta(seconds=1)
    db.commit()
    body["code"] = code
    assert client.post("/api/companion/app-check/pair", json=body).status_code == 404
    bad = {"code": "1234", "os": "Linux", "helper_version": "0.1.0"}
    assert client.post("/api/companion/app-check/pair", json=bad).status_code == 422


def test_new_pairing_unpairs_the_old_helper(client, org_setup, clock):
    room = checked_room(client, ["app_check"])
    room.open()
    old = pair_helper(client, room)
    pair_helper(client, room)
    assert report(client, old, []).status_code == 410


def test_pairing_needs_the_check_in_the_agreement(client, org_setup):
    room = Room(client)
    room.open()
    assert room.cand_post("/api/candidate/live/app-check/pair").status_code == 403
    assert room.cand_post("/api/candidate/live/phone/link").status_code == 403


def test_pairing_needs_an_open_room(client, org_setup):
    room = checked_room(client, ["app_check"])
    assert room.cand_post("/api/candidate/live/app-check/pair").status_code == 409


def test_closing_the_helper_stops_reporting(client, org_setup, db, clock):
    room = checked_room(client, ["app_check"])
    sid = room.open()
    token = pair_helper(client, room)
    clock.ms = 4000
    assert report(client, token, [], final=True).status_code == 204
    assert report(client, token, []).status_code == 410
    assert titles(db, sid)[-1] == "App check stopped by the candidate"


def test_helper_is_told_to_stop_when_the_room_ends(client, org_setup, clock):
    room = checked_room(client, ["app_check"])
    sid = room.open()
    token = pair_helper(client, room)
    room.staff_post(f"/api/live/{sid}/end", {"reason": "completed"})
    assert report(client, token, []).status_code == 410


def test_helper_is_told_to_stop_when_consent_is_withdrawn(client, org_setup, clock):
    room = checked_room(client, ["app_check"])
    room.open()
    token = pair_helper(client, room)
    assert room.cand_post("/api/candidate/consent/withdraw").status_code == 201
    assert report(client, token, []).status_code == 410


def test_quiet_helper_is_reported_lost_then_reconnects(client, org_setup, db, clock):
    room = checked_room(client, ["app_check"])
    sid = room.open()
    token = pair_helper(client, room)
    report(client, token, ["chatgpt"])
    dev = db.scalar(select(CompanionDevice).where(CompanionDevice.paired_at.is_not(None)))
    assert dev is not None
    dev.last_seen_at = utcnow() - timedelta(seconds=companion.APP_LOST_AFTER_S + 5)
    db.commit()
    clock.ms = 30_000
    assert client.portal.call(companion.sweep_once) == 1
    assert client.portal.call(companion.sweep_once) == 0  # reported once
    assert titles(db, sid)[-1].startswith("App check stopped reporting (")
    status = client.get("/api/candidate/live/companions").json()["app_check"]
    assert status["connected"] is False and status["running"] == []

    clock.ms = 40_000
    assert report(client, token, ["chatgpt"]).status_code == 204
    assert titles(db, sid)[-2:] == [
        "App check connected (macOS)",
        "Listed app running: ChatGPT desktop app (ai assistant)",
    ]


# ------------------------------------------------------------------ phone companion


def phone(client: TestClient, token: str, event: str, motion: float | None = None) -> Any:
    body: dict[str, Any] = {"token": token, "event": event}
    if motion is not None:
        body["motion"] = motion
    return client.post(
        "/api/companion/phone/event",
        json=body,
        headers={"user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)"},
    )


def phone_link(room: Room) -> str:
    r = room.cand_post("/api/candidate/live/phone/link")
    assert r.status_code == 201, r.text
    path = r.json()["path"]
    assert path.startswith("/companion#")
    return str(path.split("#", 1)[1])


def test_phone_companion_reports_page_left_and_moves(client, org_setup, db, clock):
    room = checked_room(client, ["phone_companion"])
    sid = room.open()
    token = phone_link(room)
    clock.ms = 1000
    r = phone(client, token, "open")
    assert r.status_code == 200 and r.json()["heartbeat_every_s"] == companion.HEARTBEAT_EVERY_S
    clock.ms = 2000
    phone(client, token, "heartbeat")  # nothing changed: nothing stored
    clock.ms = 10_000
    phone(client, token, "hidden")
    clock.ms = 22_000
    phone(client, token, "visible")
    clock.ms = 23_000
    phone(client, token, "moved", 3.4)
    phone(client, token, "moved", 5.0)  # within 5 s of the last stored move: dropped

    assert titles(db, sid) == [
        "Phone companion connected",
        "Phone companion page left for 12 s",
        "Phone moved",
    ]
    states = [
        s.data["state"]
        for s in db.scalars(select(SignalSample).where(SignalSample.kind == SignalKind.PHONE))
    ]
    assert states == ["connected", "hidden", "visible", "moved"]
    status = client.get("/api/candidate/live/companions").json()["phone"]
    assert status["paired"] and status["visible"] is True and status["platform"] == "iPhone"


def test_a_closed_phone_page_is_reported_as_closed_once(client, org_setup, db, clock):
    room = checked_room(client, ["phone_companion"])
    sid = room.open()
    token = phone_link(room)
    clock.ms = 1000
    phone(client, token, "open")
    clock.ms = 5000
    assert phone(client, token, "closed").status_code == 200
    phone(client, token, "closed")  # a second pagehide adds nothing

    status = client.get("/api/candidate/live/companions").json()["phone"]
    assert status["closed"] is True and status["connected"] is False
    # Already reported as gone: the watchdog has nothing to add later.
    dev = db.scalar(select(CompanionDevice).where(CompanionDevice.kind == "phone"))
    assert dev is not None
    dev.last_seen_at = utcnow() - timedelta(seconds=companion.PHONE_LOST_AFTER_S + 5)
    db.commit()
    clock.ms = 100_000
    assert client.portal.call(companion.sweep_once) == 0

    clock.ms = 120_000
    phone(client, token, "open")  # the candidate opened the page again
    status = client.get("/api/candidate/live/companions").json()["phone"]
    assert status["closed"] is False and status["connected"] is True
    assert titles(db, sid) == [
        "Phone companion connected",
        "Phone companion closed",
        "Phone companion connected",
    ]


def test_phone_link_expires_before_it_is_opened(client, org_setup, db, clock):
    room = checked_room(client, ["phone_companion"])
    room.open()
    token = phone_link(room)
    dev = db.scalar(select(CompanionDevice).where(CompanionDevice.kind == "phone"))
    assert dev is not None
    dev.code_expires_at = utcnow() - timedelta(seconds=1)
    db.commit()
    assert phone(client, token, "open").status_code == 410


def test_phone_is_told_to_stop_when_the_room_ends(client, org_setup, clock):
    room = checked_room(client, ["phone_companion"])
    sid = room.open()
    token = phone_link(room)
    assert phone(client, token, "open").status_code == 200
    room.staff_post(f"/api/live/{sid}/end", {"reason": "completed"})
    assert phone(client, token, "heartbeat").status_code == 410


def test_hidden_phone_gets_longer_before_it_counts_as_lost(client, org_setup, db, clock):
    room = checked_room(client, ["phone_companion"])
    room.open()
    token = phone_link(room)
    phone(client, token, "open")
    phone(client, token, "hidden")
    dev = db.scalar(select(CompanionDevice).where(CompanionDevice.kind == "phone"))
    assert dev is not None
    # Phones stop running pages in the background, so silence while hidden is expected.
    dev.last_seen_at = utcnow() - timedelta(seconds=companion.PHONE_LOST_AFTER_S + 5)
    db.commit()
    assert client.portal.call(companion.sweep_once) == 0
    dev.last_seen_at = utcnow() - timedelta(seconds=companion.PHONE_HIDDEN_LOST_AFTER_S + 5)
    db.commit()
    assert client.portal.call(companion.sweep_once) == 1


# ------------------------------------------------------------------ rules and wording


def test_every_setup_check_observation_passes_the_guardrail():
    e = RulesEngine()
    drafts = []
    feed = [
        (SignalKind.FOCUS, 0, focus(False, False, False, "hidden")),
        (SignalKind.FOCUS, 9000, focus(True, True, False, "visible")),
        (SignalKind.FOCUS, 15000, focus(True, True, True, "focus")),
        (SignalKind.SCREEN, 0, {"state": "sharing", "surface": "monitor", "displays": "several"}),
        (SignalKind.SCREEN, 1000, {"state": "stopped", "surface": None, "displays": "unknown"}),
        (SignalKind.SCREEN, 2000, {"state": "declined", "surface": None, "displays": "unknown"}),
        (SignalKind.SCREEN, 3000, {"state": "unsupported", "surface": None, "displays": "unknown"}),
        (SignalKind.APPS, 0, {"state": "connected", "os": "Windows"}),
        (SignalKind.APPS, 1000, {"state": "report", "started": [a["id"] for a in APPS]}),
        (SignalKind.APPS, 9000, {"state": "report", "closed": ["claude"]}),
        (SignalKind.APPS, 10000, {"state": "stopped"}),
        (SignalKind.APPS, 11000, {"state": "lost", "silent_s": 40}),
        (SignalKind.PHONE, 0, {"state": "connected"}),
        (SignalKind.PHONE, 1000, {"state": "hidden"}),
        (SignalKind.PHONE, 4000, {"state": "visible"}),
        (SignalKind.PHONE, 5000, {"state": "moved", "motion": 2.5}),
        (SignalKind.PHONE, 6000, {"state": "lost", "silent_s": 31}),
        (SignalKind.PHONE, 7000, {"state": "closed"}),
    ]
    for kind, t, data in feed:
        drafts += e.feed(kind, t, data)
    # 3 focus, 5 screen, 4 + every listed app + 1 closed for the helper, 5 phone.
    assert len(drafts) == 3 + 5 + (4 + len(APPS)) + 5
    for d in drafts:
        assert d.category_key == "setup"
        assert prohibited_terms(d.title) == [], d.title
        assert prohibited_terms(d.detail) == [], d.detail
    found = {d.title for d in drafts}
    assert "Interview tab hidden for 9 s" in found
    assert "Interview window not in focus for 6 s" in found
    assert "Left full screen for 9 s" in found


def test_short_focus_blips_are_not_reported():
    e = RulesEngine()
    out = e.feed(SignalKind.FOCUS, 0, focus(False, True, True, "fullscreen_exit"))
    out += e.feed(SignalKind.FOCUS, 400, focus(True, True, True, "fullscreen_enter"))
    assert out == []


def test_phone_moves_are_reported_at_most_every_30_s():
    e = RulesEngine()
    out = []
    for t in (0, 5000, 20000, 31000):
        out += e.feed(SignalKind.PHONE, t, {"state": "moved", "motion": 1.0})
    assert [d.t_ms for d in out] == [0, 31000]


def test_agreeing_is_refused_if_checks_changed_while_reading(
    client: TestClient, org_setup: Any
) -> None:
    """HR switches on screen sharing while the candidate is reading the agreement: their
    Agree (for the categories they were shown) is refused, nothing is recorded, and they
    can agree to the current list once they have read it."""
    room = Room(client, agree=False)
    shown = client.get("/api/candidate/notice").json()
    r = staff_put(
        room,
        f"/api/interviews/{room.iv['id']}/setup-checks",
        {"setup_checks": ["screen_share", "app_check"]},
    )
    assert r.status_code == 200, r.text
    decide = {"notice_version": shown["version"], "notice_sha256": shown["sha256"], "agree": True}
    r = room.cand_post(
        "/api/candidate/consent", {**decide, "required_scopes": shown["required_scopes"]}
    )
    assert r.status_code == 409
    me = client.get("/api/candidate/me").json()
    assert me["consent"] is None
    current = client.get("/api/candidate/notice").json()
    assert "screen_share" in current["required_scopes"]
    r = room.cand_post(
        "/api/candidate/consent", {**decide, "required_scopes": current["required_scopes"]}
    )
    assert r.status_code == 201
    assert r.json()["decisions"]["screen_share"] is True
    # Asking for an alternative is never refused for this reason.
    r = room.cand_post(
        "/api/candidate/consent",
        {**decide, "agree": False, "required_scopes": shown["required_scopes"]},
    )
    assert r.status_code == 201
