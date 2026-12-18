"""The first vertical slice: invite -> consent -> device check -> waiting room."""

from __future__ import annotations

import asyncio
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.models import ConsentRecord, Interview, Invitation, MonitoringNotice
from app.models.enums import ConsentAction, InterviewMode
from app.realtime.bus import bus, notify_consent_changed
from app.services.interviews import refresh_status, scope_allowed
from app.services.notice import BASE_SCOPES, CURRENT_SHA256, SCOPE_KEYS
from tests.conftest import ORIGIN, Staff, schedule

GOOD_CHECK: dict[str, Any] = {
    "camera": {
        "status": "ok",
        "width": 1280,
        "height": 720,
        "frame_rate": 30,
        "mean_luminance": 120,
        "lighting": "ok",
        "frozen": False,
    },
    "microphone": {"status": "ok", "peak_level": 0.4, "noise_floor_dbfs": -55},
    "network": {"status": "ok", "rtt_ms": 40, "downlink_mbps": 25},
    "browser": {
        "webrtc": True,
        "media_devices": True,
        "fullscreen": True,
        "secure_context": True,
        "family": "Firefox",
    },
}


class CandidateBrowser:
    def __init__(self, app: Any, invite_url: str) -> None:
        self.c = TestClient(app)
        token = invite_url.split("#", 1)[1]
        r = self.c.post("/api/candidate/session", json={"token": token})
        assert r.status_code == 200, r.text
        self.csrf = r.json()["csrf_token"]

    def _h(self) -> dict[str, str]:
        return {"x-csrf-token": self.csrf, "origin": ORIGIN}

    def get(self, url: str) -> Any:
        return self.c.get(url)

    def post(self, url: str, json: Any = None) -> Any:
        return self.c.post(url, json=json, headers=self._h())

    def consent(self, agree: bool = True) -> Any:
        n = self.get("/api/candidate/notice").json()
        return self.post(
            "/api/candidate/consent",
            {"notice_version": n["version"], "notice_sha256": n["sha256"], "agree": agree},
        )


@pytest.fixture
def invited(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    iv = schedule(hr, [str(org_setup["interviewer"].id)])
    r = hr.post(f"/api/interviews/{iv['id']}/invitations")
    assert r.status_code == 201
    return {"hr": hr, "interview": iv, "url": r.json()["url"]}


def status_of(hr: Staff, iid: str) -> str:
    return str(hr.get(f"/api/interviews/{iid}").json()["status"])


def test_invitation_link_uses_fragment_and_token_is_hashed(invited, db):
    url = invited["url"]
    assert url.startswith("http://localhost:3000/join#")
    token = url.split("#", 1)[1]
    stored = db.scalars(select(Invitation.token_hash)).all()
    assert token not in stored and len(stored) == 1
    assert status_of(invited["hr"], invited["interview"]["id"]) == "invited"


def test_invalid_and_revoked_links_are_rejected(app_client, invited):
    c = TestClient(app_client.app)
    assert c.post("/api/candidate/session", json={"token": "x" * 43}).status_code == 404
    # Reissuing revokes the first link.
    old = invited["url"].split("#", 1)[1]
    invited["hr"].post(f"/api/interviews/{invited['interview']['id']}/invitations")
    assert c.post("/api/candidate/session", json={"token": old}).status_code == 404


def test_a_new_link_signs_out_whoever_opened_the_old_one(app_client, invited):
    """A link sent to the wrong person: once HR issues a new one, the person who opened the
    old link can no longer act as the candidate, only the holder of the new link can."""
    wrong = CandidateBrowser(app_client.app, invited["url"])
    assert wrong.get("/api/candidate/me").status_code == 200
    r = invited["hr"].post(f"/api/interviews/{invited['interview']['id']}/invitations")
    assert r.status_code == 201
    assert wrong.get("/api/candidate/me").status_code == 401
    assert wrong.get("/api/candidate/notice").status_code == 401
    agree = {"notice_version": "x", "notice_sha256": "0" * 64, "agree": True}
    assert wrong.post("/api/candidate/consent", agree).status_code == 401
    assert wrong.post("/api/candidate/consent/withdraw").status_code == 401
    right = CandidateBrowser(app_client.app, r.json()["url"])
    assert right.get("/api/candidate/me").status_code == 200


def test_portal_shows_interview_context(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    me = cand.get("/api/candidate/me").json()
    assert me["candidate_name"] == "Sam Rivera"
    assert me["job_title"] == "Backend Engineer"
    assert me["org_name"] == "Acme Ltd"
    assert me["interviewer_names"] == ["Ivan"]
    assert me["consent"] is None and me["status"] == "invited"


def test_notice_is_one_agreement_covering_every_category(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    n = cand.get("/api/candidate/notice").json()
    body = n["body"]
    assert body["format"] == "consolidated"
    keys = [c["key"] for c in body["categories"]]
    assert tuple(keys) == SCOPE_KEYS
    assert n["required_scopes"] == list(BASE_SCOPES)
    # Every category says what is collected and why.
    assert all(c["what"] and c["purpose"] for c in body["categories"])
    for section in ("access", "retention", "rights", "alternative", "never", "privacy_notice"):
        assert body[section], section
    assert n["org_name"] == "Acme Ltd" and n["retention_days"] == 90
    assert len(n["sha256"]) == 64


def test_complete_privacy_notice_is_public(app_client):
    r = TestClient(app_client.app).get("/api/public/privacy-notice")
    assert r.status_code == 200
    n = r.json()
    assert n["sha256"] == CURRENT_SHA256 and n["org_name"] is None
    headings = [s["heading"] for s in n["body"]["privacy_notice"]]
    assert "Your rights and how to use them" in headings


def test_full_happy_path_reaches_ready(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    r = cand.consent()
    assert r.status_code == 201
    rec = r.json()
    assert rec["action"] == "granted"
    assert rec["decisions"] == {k: k in BASE_SCOPES for k in SCOPE_KEYS}
    assert status_of(invited["hr"], invited["interview"]["id"]) == "invited"

    r = cand.post("/api/candidate/device-check", GOOD_CHECK)
    assert r.status_code == 201 and r.json()["ready"] is True
    assert cand.get("/api/candidate/me").json()["status"] == "ready"

    detail = invited["hr"].get(f"/api/interviews/{invited['interview']['id']}").json()
    assert detail["status"] == "ready"
    assert detail["consent"]["is_current"] is True
    assert len(detail["consent_history"]) == 1 and len(detail["device_checks"]) == 1


def test_failed_device_check_keeps_candidate_out_of_ready(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    cand.consent()
    bad = {**GOOD_CHECK, "camera": {"status": "denied"}}
    r = cand.post("/api/candidate/device-check", bad)
    assert r.status_code == 201 and r.json()["ready"] is False
    assert cand.get("/api/candidate/me").json()["status"] == "invited"


def test_stale_notice_is_rejected(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    n = cand.get("/api/candidate/notice").json()
    r = cand.post(
        "/api/candidate/consent",
        {
            "notice_version": n["version"],
            "notice_sha256": "0" * 64,
            "agree": True,
        },
    )
    assert r.status_code == 409


def test_partial_consent_is_not_accepted(app_client, invited):
    """One agreement: there is no way to submit per-category choices."""
    cand = CandidateBrowser(app_client.app, invited["url"])
    n = cand.get("/api/candidate/notice").json()
    r = cand.post(
        "/api/candidate/consent",
        {
            "notice_version": n["version"],
            "notice_sha256": n["sha256"],
            "decisions": {"live_video": True, "live_audio": True},
        },
    )
    assert r.status_code == 422
    assert cand.c.patch("/api/candidate/consent", json={}, headers=cand._h()).status_code == 405


def test_declining_required_scope_routes_to_alternative(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    r = cand.consent(agree=False)
    assert r.json()["action"] == "declined"
    assert not any(r.json()["decisions"].values())
    assert cand.get("/api/candidate/me").json()["status"] == "consent_declined"

    req = cand.post(
        "/api/candidate/accommodations",
        {"kind": "decline_monitoring", "details": "Could we do a phone call?"},
    )
    assert req.status_code == 201
    hr = invited["hr"]
    detail = hr.get(f"/api/interviews/{invited['interview']['id']}").json()
    assert detail["open_requests"] == 1
    rid = detail["accommodations"][0]["id"]

    r = hr.post(
        f"/api/accommodations/{rid}/resolve",
        {"status": "resolved", "note": "Phone call agreed", "new_mode": "alternative"},
    )
    assert r.status_code == 200
    me = cand.get("/api/candidate/me").json()
    assert me["mode"] == "alternative" and me["status"] == "ready"
    assert me["accommodations"][0]["resolution_note"] == "Phone call agreed"


def test_accommodation_details_are_not_copied_into_audit(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    cand.post(
        "/api/candidate/accommodations",
        {"kind": "accessibility", "details": "I use a screen reader"},
    )
    events = invited["hr"].get(f"/api/interviews/{invited['interview']['id']}/audit").json()
    assert any(e["action"] == "accommodation.requested" for e in events)
    assert "screen reader" not in str(events)


def test_withdraw_and_agree_again(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    assert cand.post("/api/candidate/consent/withdraw").status_code == 409  # nothing to withdraw
    cand.consent()
    cand.post("/api/candidate/device-check", GOOD_CHECK)
    assert cand.get("/api/candidate/me").json()["status"] == "ready"

    r = cand.post("/api/candidate/consent/withdraw")
    assert r.status_code == 201 and r.json()["action"] == "withdrawn"
    assert not any(r.json()["decisions"].values())
    assert cand.get("/api/candidate/me").json()["status"] == "consent_declined"

    r = cand.consent()
    assert r.status_code == 201 and r.json()["action"] == "updated"
    assert cand.get("/api/candidate/me").json()["status"] == "ready"

    p = cand.get("/api/candidate/privacy").json()
    assert [h["action"] for h in p["consent_history"]] == ["granted", "withdrawn", "updated"]
    assert p["retention_days"] == 90


def test_agreement_to_an_older_notice_must_be_renewed(app_client, invited, db):
    cand = CandidateBrowser(app_client.app, invited["url"])
    cand.consent()
    cand.post("/api/candidate/device-check", GOOD_CHECK)
    iid = uuid.UUID(invited["interview"]["id"])
    old = MonitoringNotice(version="2000-01.1", body={"old": True}, sha256="a" * 64)
    db.add(old)
    db.flush()
    current = db.scalars(select(ConsentRecord).where(ConsentRecord.interview_id == iid)).one()
    db.add(
        ConsentRecord(
            interview_id=iid,
            candidate_id=current.candidate_id,
            notice_id=old.id,
            notice_sha256=old.sha256,
            action=ConsentAction.GRANTED,
            decisions=dict.fromkeys(SCOPE_KEYS, True),
        )
    )
    db.commit()
    iv = db.get(Interview, iid)
    assert iv is not None
    refresh_status(db, iv)
    db.commit()
    me = cand.get("/api/candidate/me").json()
    assert me["consent"]["is_current"] is False
    assert me["status"] == "invited"  # not ready, and not treated as a refusal either
    assert not scope_allowed(db, iv, "live_video")


def test_scope_gate_follows_mode_and_agreement(app_client, invited, db):
    iid = uuid.UUID(invited["interview"]["id"])
    iv = db.get(Interview, iid)
    assert iv is not None
    assert not scope_allowed(db, iv, "live_video")  # nothing agreed yet
    cand = CandidateBrowser(app_client.app, invited["url"])
    cand.consent()
    db.expire_all()
    assert all(scope_allowed(db, iv, k) for k in BASE_SCOPES)
    iv.mode = InterviewMode.STANDARD
    assert scope_allowed(db, iv, "live_audio")
    assert not scope_allowed(db, iv, "visual_observation")
    assert not scope_allowed(db, iv, "transcription")
    iv.mode = InterviewMode.ALTERNATIVE
    assert not scope_allowed(db, iv, "live_video")
    db.rollback()  # discard the mode experiments (and release SQLite's write lock)
    cand.post("/api/candidate/consent/withdraw")
    db.expire_all()
    assert not any(scope_allowed(db, iv, k) for k in SCOPE_KEYS)


def test_consent_change_is_pushed_to_live_connections():
    async def scenario() -> list[dict[str, object]]:
        iid = uuid.uuid4()
        async with bus.subscribe(iid) as sub:
            # Published from a worker thread, as an HTTP handler would.
            await asyncio.to_thread(notify_consent_changed, iid)
            return [await asyncio.wait_for(sub.queue.get(), 1)]

    assert asyncio.run(scenario()) == [{"type": "consent_changed"}]


def test_data_requests_are_idempotent(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    a = cand.post("/api/candidate/data-requests", {"kind": "deletion"}).json()
    b = cand.post("/api/candidate/data-requests", {"kind": "deletion"}).json()
    assert a["id"] == b["id"]


def test_candidate_endpoints_require_csrf(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    r = cand.c.post("/api/candidate/accommodations", json={"kind": "other"})
    assert r.status_code == 403


def test_cancelling_interview_ends_candidate_access(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    assert (
        invited["hr"].post(f"/api/interviews/{invited['interview']['id']}/cancel").status_code
        == 200
    )
    assert cand.get("/api/candidate/me").status_code == 401
    c = TestClient(app_client.app)
    token = invited["url"].split("#", 1)[1]
    assert c.post("/api/candidate/session", json={"token": token}).status_code == 404


def test_candidate_cookie_cannot_reach_staff_api(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    assert cand.get("/api/interviews").status_code == 401
    assert cand.get("/api/auth/me").status_code == 401


def test_two_requests_creating_the_new_notice_at_once(db):
    """The first requests after a version bump often arrive together; the one that loses the
    insert race uses the row the other stored instead of failing."""
    from app.core.db import get_db
    from app.services import notice as notice_mod

    for n in db.scalars(select(MonitoringNotice)):
        db.delete(n)
    db.commit()
    gen = get_db()
    other = next(gen)
    winner = notice_mod.ensure_current_notice(other)  # the other request got there first
    other.close()

    real = db.scalar
    calls = {"n": 0}

    def miss_once(stmt: Any, *a: Any, **k: Any) -> Any:
        calls["n"] += 1
        return None if calls["n"] == 1 else real(stmt, *a, **k)

    db.scalar = miss_once  # type: ignore[method-assign]
    got = notice_mod.ensure_current_notice(db)
    assert got.id == winner.id and got.sha256 == CURRENT_SHA256
