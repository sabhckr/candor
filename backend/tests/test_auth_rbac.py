from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import select

from app.models import StaffSession
from app.models.enums import Role
from app.services.notice import BASE_SCOPES
from tests.conftest import ORIGIN, PASSWORD, Staff, make_org, make_user, schedule


def test_login_sets_httponly_cookie_and_me_works(app_client, org_setup):
    r = app_client.post("/api/auth/login", json={"email": "HR@acme.example", "password": PASSWORD})
    assert r.status_code == 200
    cookie = r.headers["set-cookie"]
    assert "candor_staff=" in cookie and "HttpOnly" in cookie and "SameSite=lax" in cookie
    me = app_client.get("/api/auth/me")
    assert me.status_code == 200
    assert me.json()["user"]["role"] == "hr_manager"
    assert me.json()["org"]["slug"] == "acme"


def test_session_token_is_stored_hashed(app_client, org_setup, db):
    app_client.post("/api/auth/login", json={"email": "hr@acme.example", "password": PASSWORD})
    raw = app_client.cookies.get("candor_staff")
    stored = db.scalars(select(StaffSession.token_hash)).all()
    assert raw and raw not in stored and len(stored) == 1


def test_wrong_password_and_unknown_user_look_identical(app_client, org_setup):
    a = app_client.post("/api/auth/login", json={"email": "hr@acme.example", "password": "nope"})
    b = app_client.post("/api/auth/login", json={"email": "who@acme.example", "password": "nope"})
    assert a.status_code == b.status_code == 401
    assert a.json() == b.json()


def test_login_is_rate_limited(app_client, org_setup, monkeypatch):
    from app.core import ratelimit

    calls = {"n": 0}
    real = ratelimit.RateLimiter.hit

    def limited(self, key, limit, window_seconds=60):  # type: ignore[no-untyped-def]
        calls["n"] += 1
        return real(self, key, 3, window_seconds)

    monkeypatch.setattr(ratelimit.RateLimiter, "hit", limited)
    codes = [
        app_client.post(
            "/api/auth/login", json={"email": "x@acme.example", "password": "p"}
        ).status_code
        for _ in range(5)
    ]
    assert codes[:3] == [401, 401, 401] and codes[3:] == [429, 429]


def test_unsafe_requests_require_csrf_and_allowed_origin(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    body = {"full_name": "A", "email": "a@example.org"}
    assert app_client.post("/api/candidates", json=body).status_code == 403
    bad_origin = {"x-csrf-token": hr.csrf, "origin": "https://evil.example"}
    assert app_client.post("/api/candidates", json=body, headers=bad_origin).status_code == 403
    ok = {"x-csrf-token": hr.csrf, "origin": ORIGIN}
    assert app_client.post("/api/candidates", json=body, headers=ok).status_code == 201


def test_logout_revokes_session(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    cookie = app_client.cookies.get("candor_staff")
    assert hr.post("/api/auth/logout").status_code == 204
    app_client.cookies.set("candor_staff", cookie)
    assert app_client.get("/api/auth/me").status_code == 401


def test_interviewer_cannot_manage_hiring(app_client, org_setup):
    iv = Staff(app_client, "ivan@acme.example")
    assert iv.post("/api/jobs", {"title": "X"}).status_code == 403
    assert iv.post("/api/candidates", {"full_name": "A", "email": "a@b.org"}).status_code == 403
    assert iv.get("/api/candidates").status_code == 403


def test_only_admin_creates_staff(app_client, org_setup):
    body = {
        "email": "new@acme.example",
        "full_name": "New",
        "role": "interviewer",
        "password": "a-long-enough-password",
    }
    hr = Staff(app_client, "hr@acme.example")
    assert hr.post("/api/staff", body).status_code == 403
    admin = Staff(TestClient(app_client.app), "admin@acme.example")
    assert admin.post("/api/staff", body).status_code == 201
    assert admin.post("/api/staff", {**body, "password": "short"}).status_code == 422


def test_interviewers_see_only_assigned_interviews(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    iv = schedule(hr, [str(org_setup["interviewer"].id)])
    mine = Staff(TestClient(app_client.app), "ivan@acme.example")
    other = Staff(TestClient(app_client.app), "ines@acme.example")
    assert [i["id"] for i in mine.get("/api/interviews").json()] == [iv["id"]]
    assert other.get("/api/interviews").json() == []
    assert other.get(f"/api/interviews/{iv['id']}").status_code == 404
    assert mine.get(f"/api/interviews/{iv['id']}").status_code == 200


def test_organisations_are_isolated(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    iv = schedule(hr, [])
    globex = make_org(db, "globex")
    make_user(db, globex, "hr@globex.example", Role.HR_MANAGER)
    outsider = Staff(TestClient(app_client.app), "hr@globex.example")
    assert outsider.get(f"/api/interviews/{iv['id']}").status_code == 404
    assert outsider.post(f"/api/interviews/{iv['id']}/invitations").status_code == 404
    assert outsider.get("/api/interviews").json() == []
    assert outsider.get("/api/candidates").json() == []
    # Cannot schedule using another org's job/candidate ids.
    r = outsider.post(
        "/api/interviews",
        {
            "job_id": iv["job"]["id"],
            "candidate_id": iv["candidate"]["id"],
            "scheduled_start": iv["scheduled_start"],
        },
    )
    assert r.status_code == 422


def test_interview_rejects_foreign_interviewer_and_past_start(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    iv = schedule(hr, [])
    globex = make_org(db, "globex")
    foreign = make_user(db, globex, "x@globex.example", Role.INTERVIEWER)
    base = {"job_id": iv["job"]["id"], "candidate_id": iv["candidate"]["id"]}
    r = hr.post(
        "/api/interviews",
        {**base, "scheduled_start": iv["scheduled_start"], "interviewer_ids": [str(foreign.id)]},
    )
    assert r.status_code == 422
    r = hr.post("/api/interviews", {**base, "scheduled_start": "2020-01-01T10:00:00Z"})
    assert r.status_code == 422


def test_staff_can_read_current_notice(app_client, org_setup):
    iv = Staff(app_client, "ivan@acme.example")
    n = iv.get("/api/notice/current").json()
    assert n["required_scopes"] == list(BASE_SCOPES)
    assert n["org_name"] == "Acme Ltd"
    assert TestClient(app_client.app).get("/api/notice/current").status_code == 401


def test_login_accepts_reserved_tld_addresses(app_client, db):
    org = make_org(db, "sample")
    make_user(db, org, "hr@sample.candor.test", Role.HR_MANAGER)
    r = app_client.post(
        "/api/auth/login", json={"email": "hr@sample.candor.test", "password": PASSWORD}
    )
    assert r.status_code == 200
