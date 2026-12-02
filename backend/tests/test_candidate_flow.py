"""The first vertical slice: invite -> consent -> device check -> waiting room."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.models import Invitation
from app.services.notice import SCOPE_KEYS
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

    def patch(self, url: str, json: Any = None) -> Any:
        return self.c.patch(url, json=json, headers=self._h())

    def consent(self, **decisions: bool) -> Any:
        n = self.get("/api/candidate/notice").json()
        return self.post(
            "/api/candidate/consent",
            {
                "notice_version": n["version"],
                "notice_sha256": n["sha256"],
                "decisions": decisions,
            },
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


def test_portal_shows_interview_context(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    me = cand.get("/api/candidate/me").json()
    assert me["candidate_name"] == "Sam Rivera"
    assert me["job_title"] == "Backend Engineer"
    assert me["org_name"] == "Acme Ltd"
    assert me["interviewer_names"] == ["Ivan"]
    assert me["consent"] is None and me["status"] == "invited"


def test_notice_lists_every_scope_with_required_flags(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    n = cand.get("/api/candidate/notice").json()
    keys = [s["key"] for s in n["body"]["scopes"]]
    assert tuple(keys) == SCOPE_KEYS
    assert n["required_scopes"] == ["live_video", "live_audio"]
    assert len(n["sha256"]) == 64


def test_full_happy_path_reaches_ready(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    r = cand.consent(live_video=True, live_audio=True, transcription=True)
    assert r.status_code == 201
    rec = r.json()
    assert rec["action"] == "granted"
    # Opt-in: everything not explicitly granted is recorded as False.
    assert rec["decisions"]["gaze_analytics"] is False
    assert rec["decisions"]["session_recording"] is False
    assert status_of(invited["hr"], invited["interview"]["id"]) == "invited"

    r = cand.post("/api/candidate/device-check", GOOD_CHECK)
    assert r.status_code == 201 and r.json()["ready"] is True
    assert cand.get("/api/candidate/me").json()["status"] == "ready"

    detail = invited["hr"].get(f"/api/interviews/{invited['interview']['id']}").json()
    assert detail["status"] == "ready"
    assert detail["consent"]["decisions"]["transcription"] is True
    assert len(detail["consent_history"]) == 1 and len(detail["device_checks"]) == 1


def test_failed_device_check_keeps_candidate_out_of_ready(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    cand.consent(live_video=True, live_audio=True)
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
            "decisions": {"live_video": True, "live_audio": True},
        },
    )
    assert r.status_code == 409


def test_unknown_scope_is_rejected(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    assert cand.consent(live_video=True, live_audio=True, keystrokes=True).status_code == 422


def test_declining_required_scope_routes_to_alternative(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    r = cand.consent(live_video=False, live_audio=True)
    assert r.json()["action"] == "declined"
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


def test_privacy_centre_update_and_withdraw(app_client, invited):
    cand = CandidateBrowser(app_client.app, invited["url"])
    cand.consent(live_video=True, live_audio=True, gaze_analytics=True)
    cand.post("/api/candidate/device-check", GOOD_CHECK)

    r = cand.patch("/api/candidate/consent", {"decisions": {"gaze_analytics": False}})
    assert r.status_code == 200 and r.json()["action"] == "updated"
    assert r.json()["decisions"]["live_video"] is True
    assert cand.get("/api/candidate/me").json()["status"] == "ready"

    r = cand.post("/api/candidate/consent/withdraw")
    assert r.status_code == 201 and r.json()["action"] == "withdrawn"
    assert not any(r.json()["decisions"].values())
    assert cand.get("/api/candidate/me").json()["status"] == "consent_declined"

    p = cand.get("/api/candidate/privacy").json()
    assert [h["action"] for h in p["consent_history"]] == ["granted", "updated", "withdrawn"]
    assert p["retention_days"] == 90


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
