"""The live exam room and the 10-second return rule: room tokens and what they allow, the
countdown on the server's clock, ending a sitting, and re-sits given by people."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import uuid
from datetime import timedelta
from typing import Any

import pytest
from sqlalchemy import select

from app.core.config import get_settings
from app.core.db import utcnow
from app.models import AuditEvent, ExamAnswer, ExamResult, ExamSession, SessionEvent
from app.models.enums import ExamState, Role
from app.schemas.exams import Safeguards
from app.services import exam_runtime, jobs
from app.services.notice import exam_scopes_for
from tests.conftest import IS_PG, Staff, make_org, make_user
from tests.exam_helpers import (
    GOOD_DEVICE,
    Sitter,
    add_candidate,
    clear_outbox,
    invite,
    make_exam,
    outbox,
)

SECRET = "test-livekit-secret-0123456789abcdef-xyz"
ROOM = {"fullscreen": True, "screen_share": True, "group_room": True, "exit_rule": True}
RULE = {"fullscreen": True, "exit_rule": True}


@pytest.fixture(autouse=True)
def _outbox():
    clear_outbox()
    yield
    clear_outbox()


@pytest.fixture
def livekit_on(monkeypatch):
    monkeypatch.setenv("CANDOR_LIVEKIT_URL", "wss://media.example.org")
    monkeypatch.setenv("CANDOR_LIVEKIT_API_KEY", "APItestkey")
    monkeypatch.setenv("CANDOR_LIVEKIT_API_SECRET", SECRET)
    get_settings.cache_clear()
    yield
    for k in ("CANDOR_LIVEKIT_URL", "CANDOR_LIVEKIT_API_KEY", "CANDOR_LIVEKIT_API_SECRET"):
        monkeypatch.delenv(k, raising=False)
    get_settings.cache_clear()


@pytest.fixture
def hr(app_client, org_setup) -> Staff:
    return Staff(app_client, "hr@acme.example")


def _jwt(token: str) -> dict[str, Any]:
    """Check the signature with the API secret, as the media server does, and decode."""
    header, body, sig = token.split(".")
    expected = hmac.new(SECRET.encode(), f"{header}.{body}".encode(), hashlib.sha256).digest()
    pad = "=" * (-len(sig) % 4)
    assert hmac.compare_digest(base64.urlsafe_b64decode(sig + pad), expected)
    assert json.loads(base64.urlsafe_b64decode(header + "=" * (-len(header) % 4))) == {
        "alg": "HS256",
        "typ": "JWT",
    }
    return dict(json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))))


def _sitting(db: Any, email: str = "sam@example.org") -> ExamSession:
    from app.models import Candidate, Interview

    db.expire_all()
    es = db.scalar(
        select(ExamSession)
        .join(Interview, Interview.id == ExamSession.interview_id)
        .join(Candidate, Candidate.id == Interview.candidate_id)
        .where(Candidate.email == email)
        .order_by(ExamSession.created_at)
    )
    assert es is not None
    return es


def _running(hr: Staff, app: Any, safeguards: dict[str, Any]) -> tuple[dict[str, Any], Sitter]:
    exam = make_exam(hr, safeguards=safeguards)
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app, "sam@example.org")
    s.to_ready()
    s.start()
    return exam, s


def _away(s: Sitter, reason: str = "fullscreen") -> Any:
    return s.post("/api/candidate/exam/away", {"reason": reason, "event_id": uuid.uuid4().hex})


def _back(s: Sitter, acknowledged: bool = True) -> Any:
    return s.post(
        "/api/candidate/exam/back",
        {"event_id": uuid.uuid4().hex, "acknowledged": acknowledged},
    )


def _age_away(db: Any, seconds: int) -> None:
    es = _sitting(db)
    assert es.away_since is not None
    es.away_since = utcnow() - timedelta(seconds=seconds)
    db.commit()


# ------------------------------------------------------------------ settings and safeguards


def test_livekit_settings_all_or_nothing_and_secure():
    from app.core.config import Settings

    with pytest.raises(ValueError, match="or none of them"):
        Settings(livekit_url="wss://m.example")
    with pytest.raises(ValueError, match="wss://"):
        Settings(livekit_url="https://m.example", livekit_api_key="k", livekit_api_secret=SECRET)
    with pytest.raises(ValueError, match="32 characters"):
        Settings(livekit_url="wss://m.example", livekit_api_key="k", livekit_api_secret="short")
    ok = Settings(livekit_url="wss://m.example", livekit_api_key="k", livekit_api_secret=SECRET)
    # The secret never appears when settings are printed or logged.
    assert SECRET not in repr(ok) and SECRET not in str(ok.model_dump())


def test_room_and_rule_need_their_parts(hr):
    job = hr.post("/api/jobs", {"title": "Dev"}).json()["id"]
    base = {"title": "T", "job_id": job, "duration_minutes": 30, "selection": "per_topic"}
    r = hr.post(
        "/api/exams",
        {**base, "per_topic": {"PHP": 1}, "safeguards": {"group_room": True}},
    )
    assert r.status_code == 422 and "screen sharing" in r.text
    r = hr.post(
        "/api/exams",
        {
            **base,
            "per_topic": {"PHP": 1},
            "safeguards": {"exit_rule": True, "fullscreen": False},
        },
    )
    assert r.status_code == 422 and "full screen" in r.text


def test_agreement_lists_the_room_and_the_rule_only_when_on():
    assert "exam_group_room" not in exam_scopes_for({"screen_share": True})
    scopes = exam_scopes_for(ROOM)
    assert "exam_group_room" in scopes and "exam_exit_rule" in scopes


def test_looking_away_notes_need_the_room_and_their_own_agreement(hr):
    assert "exam_look_away" not in exam_scopes_for(ROOM)
    assert "exam_look_away" in exam_scopes_for({**ROOM, "look_away": True})
    exam = make_exam(hr)
    body = {**exam["safeguards"], "look_away": True, "group_room": False}
    with pytest.raises(ValueError, match="live exam room"):
        Safeguards.model_validate(body)


@pytest.mark.parametrize("on", [True, False])
def test_a_long_look_away_warns_examiners_and_changes_nothing_else(hr, app_client, livekit_on, on):
    exam = make_exam(hr, safeguards={**ROOM, "exit_rule": False, "look_away": on})
    row = invite(hr, exam, [add_candidate(hr)])[0]
    s = Sitter(app_client.app, "sam@example.org")
    s.to_ready()
    s.start()
    r = s.event("looked_away", direction=3, yaw=40)
    if not on:
        # Not recorded by this exam, so nothing is stored -- but the request is not refused,
        # which would stop the page reporting anything else for the rest of the sitting.
        assert r.status_code == 200
        assert r.json() == {"stored": 0}
        return
    assert r.status_code < 300
    assert s.event("looked_back", direction=3, duration_ms=9000).status_code < 300
    assert s.state() == "active"  # never ends or pauses the exam
    board = hr.get(f"/api/exams/{exam['id']}/sittings").json()
    mine = next(x for x in board if x["session_id"] == row["session_id"])
    assert mine["chip"] == "warning"
    report = hr.get(f"/api/exam-sittings/{row['session_id']}").text
    assert "Looked down for several seconds" in report
    assert "Looked back at the screen; looked down for 9 s" in report
    assert "yaw" not in report  # only the direction and the time are kept


def test_assigning_a_room_exam_needs_a_media_server(hr):
    exam = make_exam(hr, safeguards=ROOM)
    r = hr.post(f"/api/exams/{exam['id']}/assign", {"candidate_ids": [add_candidate(hr)]})
    assert r.status_code == 409 and "CANDOR_LIVEKIT_URL" in r.text
    assert hr.get("/api/exam-room/status").json() == {"available": False}


def test_device_check_needs_camera_and_microphone_for_the_room(hr, app_client, livekit_on):
    exam = make_exam(hr, safeguards=ROOM)
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.portal()
    assert s.consent().status_code == 201
    assert s.state() == "device_check"
    r = s.post("/api/candidate/exam/device-check", dict(GOOD_DEVICE))
    assert r.status_code == 200
    assert set(r.json()["device_missing"]) >= {"camera", "microphone"}
    d = {**GOOD_DEVICE, "camera": {"status": "ok"}, "microphone": {"status": "ok"}}
    r = s.post("/api/candidate/exam/device-check", d)
    assert r.status_code == 200 and r.json()["device_missing"] == []


# ------------------------------------------------------------------ room tokens


def test_candidate_token_publishes_only_and_carries_no_name(hr, app_client, livekit_on, db):
    exam, s = _running(hr, app_client.app, ROOM)
    r = s.post("/api/candidate/exam/room-token")
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["url"] == "wss://media.example.org"
    claims = _jwt(out["token"])
    es = _sitting(db)
    assert claims["iss"] == "APItestkey"
    assert claims["sub"] == f"c-{es.id}"
    assert "Sam" not in out["token"] and "name" not in claims
    v = claims["video"]
    assert v["room"] == f"candor-exam-{exam['id']}"
    assert v["roomJoin"] is True and v["canPublish"] is True
    assert v["canSubscribe"] is False and v["canPublishData"] is False
    assert v["canPublishSources"] == ["camera", "microphone", "screen_share"]
    assert claims["exp"] - claims["nbf"] <= get_settings().livekit_token_minutes * 60 + 10


def test_candidate_token_refused_outside_the_running_exam(hr, app_client, livekit_on):
    exam = make_exam(hr, safeguards=ROOM)
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.portal()
    # Before agreeing: nothing.
    assert s.post("/api/candidate/exam/room-token").status_code == 409
    s.to_ready()
    assert s.post("/api/candidate/exam/room-token").status_code == 409  # not started
    s.start()
    assert s.post("/api/candidate/exam/room-token").status_code == 200
    s.post("/api/candidate/exam/submit")
    assert s.post("/api/candidate/exam/room-token").status_code == 409  # ended


def test_no_room_token_for_an_exam_without_the_room(hr, app_client, livekit_on):
    _exam, s = _running(hr, app_client.app, {"fullscreen": True, "screen_share": True})
    assert s.post("/api/candidate/exam/room-token").status_code == 409


def test_examiner_token_receives_only_hidden_and_audited(hr, app_client, livekit_on, db):
    exam, _s = _running(hr, app_client.app, ROOM)
    r = hr.post(f"/api/exams/{exam['id']}/room-token")
    assert r.status_code == 200, r.text
    v = _jwt(r.json()["token"])["video"]
    assert v["canPublish"] is False and v["canSubscribe"] is True
    assert v["hidden"] is True and v["canPublishData"] is False
    assert r.json()["candidate_prefix"] == "c-"
    assert db.scalar(select(AuditEvent).where(AuditEvent.action == "exam.room_joined"))
    # Opening one candidate with sound is audited too.
    es = _sitting(db)
    r = hr.post(f"/api/exams/{exam['id']}/room/focus", {"session_id": str(es.id)})
    assert r.status_code == 204
    db.rollback()  # end this test's read snapshot to see the request's write
    assert db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "exam.room_candidate_opened", AuditEvent.target_id == str(es.id)
        )
    )


def test_examiner_token_is_hr_only_and_org_scoped(hr, app_client, livekit_on, db, org_setup):
    exam, _s = _running(hr, app_client.app, ROOM)
    interviewer = Staff(app_client, "ivan@acme.example")
    assert interviewer.post(f"/api/exams/{exam['id']}/room-token").status_code == 403
    other = make_org(db, "other")
    make_user(db, other, "hr@other.example", Role.HR_MANAGER)
    outsider = Staff(app_client, "hr@other.example")
    assert outsider.post(f"/api/exams/{exam['id']}/room-token").status_code == 404
    es = _sitting(db)
    r = outsider.post(f"/api/exams/{exam['id']}/room/focus", {"session_id": str(es.id)})
    assert r.status_code == 404


# ------------------------------------------------------------------ the 10-second return rule


def test_leaving_hides_the_questions_and_coming_back_in_time_restores_them(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    assert s.answer(0, 1).status_code == 204
    r = _away(s, "hidden")
    assert r.status_code == 200
    clock = r.json()["clock"]
    assert clock["away_reason"] == "hidden" and 0 < clock["away_remaining_ms"] <= 10_000
    assert s.get("/api/candidate/exam/paper").json()["questions"] == []
    assert s.answer(1, 1).status_code == 409
    # A second report while away does not restart the countdown.
    first = _sitting(db).away_since
    assert _away(s, "focus").status_code == 200
    assert _sitting(db).away_since == first
    assert _back(s).json()["clock"]["away_reason"] is None
    paper = s.get("/api/candidate/exam/paper").json()
    assert len(paper["questions"]) == 4 and paper["answers"] == {"0": 1}
    assert s.answer(1, 1).status_code == 204
    types = [e.type for e in db.scalars(select(SessionEvent).order_by(SessionEvent.id))]
    assert types.count("left_exam") == 1 and "returned_to_exam" in types


def test_leaving_full_screen_warns_and_never_ends_it(hr, app_client, db):
    """Leaving full screen is a red flag and a strict warning, not the end of the exam. The
    candidate confirms the warning and carries on, however long they were out."""
    _exam, s = _running(hr, app_client.app, RULE)
    assert s.answer(0, 1).status_code == 204
    r = _away(s, "fullscreen")
    assert r.status_code == 200
    clock = r.json()["clock"]
    # A warning to confirm, not a countdown that can run out.
    assert clock["away_reason"] == "fullscreen"
    assert clock["away_warning_only"] is True
    assert clock["away_until"] is None and clock["away_remaining_ms"] is None
    # The questions are still withheld until the warning is confirmed.
    assert s.get("/api/candidate/exam/paper").json()["questions"] == []
    assert s.answer(1, 1).status_code == 409

    # Long enough to have ended the sitting under the return rule. It does not.
    _age_away(db, 600)
    assert exam_runtime.sweep(db) is not None
    db.commit()
    assert _sitting(db).state == ExamState.ACTIVE

    # The warning cannot be skipped: returning without confirming it is refused.
    assert _back(s, acknowledged=False).status_code == 409
    assert _sitting(db).away_since is not None

    # Confirmed: the questions and the saved answer come back.
    assert _back(s).json()["clock"]["away_reason"] is None
    paper = s.get("/api/candidate/exam/paper").json()
    assert len(paper["questions"]) == 4 and paper["answers"] == {"0": 1}
    assert s.answer(1, 1).status_code == 204

    types = [e.type for e in db.scalars(select(SessionEvent).order_by(SessionEvent.id))]
    assert types.count("warning_strict") == 1, "the examiner is alerted the moment it happens"
    assert types.count("warning_over") == 1, "and told when the candidate confirmed it"
    assert "returned_to_exam" in types


def test_leaving_full_screen_again_warns_again(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    for _ in range(3):
        assert _away(s, "fullscreen").status_code == 200
        assert _back(s).status_code == 200
    types = [e.type for e in db.scalars(select(SessionEvent))]
    assert types.count("warning_strict") == 3, "every exit is flagged, not just the first"
    assert _sitting(db).state == ExamState.ACTIVE


def test_not_coming_back_ends_the_sitting_with_answers_kept(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    assert s.answer(0, 0).status_code == 204
    assert _away(s, "hidden").status_code == 200
    _age_away(db, 30)
    # Coming back too late: the sitting has already ended.
    r = _back(s)
    assert r.status_code == 200 and r.json()["state"] == "terminated"
    es = _sitting(db)
    assert es.state == ExamState.TERMINATED and es.ended_at is not None
    assert es.termination is not None and es.termination["reason"] == "hidden"
    assert es.away_since is None
    result = db.scalar(select(ExamResult).where(ExamResult.session_id == es.id))
    assert result is not None and result.correct + result.wrong == 1
    assert db.scalar(select(ExamAnswer).where(ExamAnswer.session_id == es.id))
    p = s.portal()
    assert p["state"] == "terminated" and p["ended_reason"] == "left_exam"
    assert p["termination"]["reason"] == "hidden" and p["received"] is False
    # Nothing more is accepted.
    assert s.answer(1, 0).status_code == 409
    assert s.post("/api/candidate/exam/heartbeat").status_code == 409
    assert _away(s).status_code == 409
    row = hr.get(f"/api/exams/{_exam['id']}/sittings").json()[0]
    assert row["chip"] == "left_exam" and row["termination"]["reason"] == "hidden"


def test_the_sweep_ends_a_sitting_whose_candidate_never_returns(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    _away(s, "focus")
    exam_runtime.sweep(db)
    db.commit()
    assert _sitting(db).state == ExamState.ACTIVE  # still inside the 10 seconds
    _age_away(db, 14)
    exam_runtime.sweep(db)
    db.commit()
    assert _sitting(db).state == ExamState.TERMINATED


def test_the_exam_deadline_wins_when_it_came_first(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    _away(s)
    es = _sitting(db)
    es.away_since = utcnow() - timedelta(seconds=30)
    es.deadline_at = utcnow() - timedelta(seconds=25)  # before the 10 seconds ran out
    db.commit()
    exam_runtime.sweep(db)
    db.commit()
    es = _sitting(db)
    assert es.state == ExamState.COMPLETED and es.termination is None


def test_screen_share_stopping_starts_the_countdown_not_a_pause(hr, app_client, db):
    rule_screen = {**RULE, "screen_share": True}
    _exam, s = _running(hr, app_client.app, rule_screen)
    r = s.post("/api/candidate/exam/screen/stopped")
    assert r.status_code == 200 and r.json()["state"] == "active"
    es = _sitting(db)
    assert es.away_reason == "screen_share" and es.paused_at is None
    # Coming back without sharing again is refused.
    assert _back(s).status_code == 409
    # A window is still refused; the entire screen is accepted, then the return works.
    assert s.post("/api/candidate/exam/screen", {"surface": "window"}).status_code == 422
    assert s.post("/api/candidate/exam/screen", {"surface": "monitor"}).status_code == 200
    assert _back(s).json()["clock"]["away_reason"] is None
    assert _sitting(db).state == ExamState.ACTIVE


def test_without_the_rule_nothing_changes(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, {"fullscreen": True, "screen_share": True})
    assert _away(s).status_code == 409
    assert _back(s).status_code == 409
    # A stopped share still pauses the exam, as before.
    r = s.post("/api/candidate/exam/screen/stopped")
    assert r.json()["state"] == "interrupted"


def test_unknown_away_reason_is_refused(hr, app_client):
    _exam, s = _running(hr, app_client.app, RULE)
    r = s.post("/api/candidate/exam/away", {"reason": "elsewhere", "event_id": "abcdefgh"})
    assert r.status_code == 422


# ------------------------------------------------------------------ re-sits


def _terminated(hr: Staff, app: Any, db: Any) -> tuple[dict[str, Any], Sitter]:
    exam, s = _running(hr, app, RULE)
    # Hiding the page still runs the return rule. Leaving full screen only warns, so it
    # can no longer end a sitting (see test_leaving_full_screen_warns_and_never_ends_it).
    _away(s, "hidden")
    _age_away(db, 30)
    exam_runtime.sweep(db)
    db.commit()
    assert _sitting(db).state == ExamState.TERMINATED
    return exam, s


def test_candidate_asks_and_hr_gives_a_new_sitting(hr, app_client, db):
    exam, s = _terminated(hr, app_client.app, db)
    r = s.post("/api/candidate/exam/resit-request", {"note": "My laptop went to sleep."})
    assert r.status_code == 200 and r.json()["resit_requested_at"]
    assert s.post("/api/candidate/exam/resit-request", {"note": ""}).status_code == 409
    old = _sitting(db)
    row = next(x for x in hr.get(f"/api/exams/{exam['id']}/sittings").json())
    assert row["resit_note"] == "My laptop went to sleep."
    clear_outbox()
    r = hr.post(f"/api/exam-sittings/{old.id}/resit", {"reason": "Laptop slept; asked us."})
    assert r.status_code == 200, r.text
    new = r.json()
    assert new["resit_of_id"] == str(old.id) and new["state"] == "invited"
    jobs.run_due()
    assert any("/join#" in m["text"] for m in outbox("sam@example.org"))
    db.expire_all()
    assert str(db.get(ExamSession, old.id).resit_session_id) == new["session_id"]
    assert db.scalar(select(AuditEvent).where(AuditEvent.action == "exam.resit_given"))
    # Once only.
    r = hr.post(f"/api/exam-sittings/{old.id}/resit", {"reason": "Pressed again by mistake"})
    assert r.status_code == 409
    assert s.portal()["resit_given"] is True
    # The new sitting is a whole new sitting: the candidate starts from the beginning.
    s2 = Sitter(app_client.app, "sam@example.org")
    assert s2.portal()["state"] in ("opened", "awaiting_consent")


def test_resits_only_for_sittings_the_rule_ended(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    es = _sitting(db)
    assert (
        hr.post(f"/api/exam-sittings/{es.id}/resit", {"reason": "Just because"}).status_code == 409
    )
    assert s.post("/api/candidate/exam/resit-request", {"note": ""}).status_code == 409


def test_resit_reason_follows_the_wording_rule(hr, app_client, db):
    _exam, _s = _terminated(hr, app_client.app, db)
    es = _sitting(db)
    r = hr.post(f"/api/exam-sittings/{es.id}/resit", {"reason": "Seemed honest enough"})
    assert r.status_code == 422


def test_closed_sitting_actions_do_not_crash_after_termination(hr, app_client, db):
    _exam, s = _terminated(hr, app_client.app, db)
    es = _sitting(db)
    r = hr.post(f"/api/exam-sittings/{es.id}/revoke", {"reason": "Closing everything"})
    assert r.status_code == 409
    n = s.get("/api/candidate/notice").json()
    r = s.post(
        "/api/candidate/consent",
        {"notice_version": n["version"], "notice_sha256": n["sha256"], "agree": False},
    )
    assert r.status_code < 500
    assert _sitting(db).state == ExamState.TERMINATED


def test_resit_is_org_scoped(hr, app_client, db):
    _exam, _s = _terminated(hr, app_client.app, db)
    other = make_org(db, "other")
    make_user(db, other, "hr@other.example", Role.HR_MANAGER)
    outsider = Staff(app_client, "hr@other.example")
    es = _sitting(db)
    assert (
        outsider.post(f"/api/exam-sittings/{es.id}/resit", {"reason": "Not mine"}).status_code
        == 404
    )


# ------------------------------------------------------------------ truly simultaneous requests


@pytest.mark.skipif(not IS_PG, reason="row locks need PostgreSQL")
def test_two_examiners_giving_a_resit_at_once_give_one(hr, app_client, db):
    from tests.test_exam_sittings import _together

    _exam, _s = _terminated(hr, app_client.app, db)
    old = _sitting(db)
    from app.models import User
    from app.services import exam_sessions as sessions

    user = db.scalar(select(User).where(User.email == "hr@acme.example"))
    out = _together(
        (old.id, lambda d, es: sessions.grant_resit(d, es, d.get(User, user.id), "Two clicks")),
        (old.id, lambda d, es: sessions.grant_resit(d, es, d.get(User, user.id), "Two clicks")),
    )
    made = [o for o in out if isinstance(o, ExamSession)]
    assert len(made) == 1, out
    db.expire_all()
    assert len(list(db.scalars(select(ExamSession).where(ExamSession.resit_of_id == old.id)))) == 1


@pytest.mark.skipif(not IS_PG, reason="row locks need PostgreSQL")
def test_a_return_racing_the_sweep_ends_one_way_only(hr, app_client, db):
    from tests.test_exam_sittings import _together

    _exam, s = _running(hr, app_client.app, RULE)
    # Hiding the page, not leaving full screen: only an absence that can still end the
    # sitting has a sweep for a return to race.
    _away(s, "hidden")
    _age_away(db, 11)  # past the 10 seconds, still inside the network slack
    es = _sitting(db)
    out = _together(
        (es.id, lambda d, x: exam_runtime.mark_back(d, x)),
        (es.id, lambda d, x: exam_runtime.terminate(d, x, utcnow())),
    )
    assert not any(isinstance(o, Exception) for o in out), out
    es = _sitting(db)
    events = [
        e.type for e in db.scalars(select(SessionEvent).where(SessionEvent.session_id == es.id))
    ]
    if es.state == ExamState.TERMINATED:
        assert "returned_to_exam" not in events
    else:
        assert es.state == ExamState.ACTIVE and es.away_since is None
        assert "returned_to_exam" in events


# ------------------------------------------------------------------ found in review (18 Dec)


def test_a_reused_event_id_cannot_hide_a_leave_or_a_return(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    for _ in range(3):
        assert (
            s.post(
                "/api/candidate/exam/away", {"reason": "focus", "event_id": "same-id-1"}
            ).status_code
            == 200
        )
        assert s.post("/api/candidate/exam/back", {"event_id": "same-id-1"}).status_code == 200
    es = _sitting(db)
    types = list(db.scalars(select(SessionEvent.type).where(SessionEvent.session_id == es.id)))
    assert types.count("left_exam") == 3 and types.count("returned_to_exam") == 3


def test_submitting_after_the_ten_seconds_ends_by_the_rule(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    _away(s)
    _age_away(db, 11)  # past the 10 seconds, inside the network slack
    r = s.post("/api/candidate/exam/submit")
    assert r.status_code == 200 and r.json()["state"] == "terminated"
    assert _sitting(db).termination is not None


def test_submitting_inside_the_ten_seconds_hands_in(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RULE)
    _away(s)
    _age_away(db, 4)
    r = s.post("/api/candidate/exam/submit")
    assert r.status_code == 200
    es = _sitting(db)
    assert es.state == ExamState.COMPLETED and es.termination is None and es.away_since is None


def test_a_deadline_inside_the_network_slack_ends_by_time_whenever_the_sweep_runs(
    hr, app_client, db
):
    _exam, s = _running(hr, app_client.app, RULE)
    _away(s)
    es = _sitting(db)
    es.away_since = utcnow() - timedelta(seconds=40)
    # The 10 seconds ran out 30 s ago, the slack 27 s ago; the deadline fell 1 s into the
    # slack. The outcome must not depend on how late the sweep happens to run.
    es.deadline_at = es.away_since + timedelta(seconds=12)
    db.commit()
    exam_runtime.sweep(db)
    db.commit()
    es = _sitting(db)
    assert es.state == ExamState.COMPLETED and es.termination is None


@pytest.fixture(autouse=True)
def removed(monkeypatch):
    """No test reaches a real media server: removals are recorded here instead."""
    from app.services import livekit

    calls: list[tuple[str, str]] = []
    monkeypatch.setattr(livekit, "_spawn", lambda room, ident: calls.append((room, ident)))
    return calls


def test_an_ended_sitting_is_removed_from_the_media_room(hr, app_client, livekit_on, db, removed):
    exam, s = _running(hr, app_client.app, ROOM)
    es = _sitting(db)
    assert removed == []
    _away(s, "hidden")
    _age_away(db, 30)
    exam_runtime.sweep(db)
    db.commit()
    assert removed == [(f"candor-exam-{exam['id']}", f"c-{es.id}")]


def test_submitting_and_revoking_remove_from_the_media_room(
    hr, app_client, livekit_on, db, removed
):
    exam, s = _running(hr, app_client.app, ROOM)
    es = _sitting(db)
    assert s.post("/api/candidate/exam/submit").status_code == 200
    assert removed == [(f"candor-exam-{exam['id']}", f"c-{es.id}")]


def test_revoking_a_running_sitting_removes_it_from_the_media_room(
    hr, app_client, livekit_on, db, removed
):
    exam, _s = _running(hr, app_client.app, ROOM)
    es = _sitting(db)
    r = hr.post(f"/api/exam-sittings/{es.id}/revoke", {"reason": "Wrong candidate invited"})
    assert r.status_code < 300
    assert removed == [(f"candor-exam-{exam['id']}", f"c-{es.id}")]


def test_removal_is_not_sent_when_the_change_rolls_back(hr, app_client, livekit_on, db, removed):
    from app.services import livekit

    exam, _s = _running(hr, app_client.app, ROOM)
    es = _sitting(db)
    livekit.remove_candidate(db, es.exam_id, es.id)
    db.rollback()
    assert removed == []


def test_switching_on_sound_in_the_grid_is_audited(hr, app_client, livekit_on, db):
    exam, _s = _running(hr, app_client.app, ROOM)
    es = _sitting(db)
    r = hr.post(f"/api/exams/{exam['id']}/room/focus", {"session_id": str(es.id), "listen": True})
    assert r.status_code == 204
    db.rollback()
    assert db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "exam.room_candidate_heard", AuditEvent.target_id == str(es.id)
        )
    )


def test_the_grace_period_is_the_ten_seconds_the_agreement_states():
    from app.services.notice import NOTICE_BODY

    assert exam_runtime.EXIT_GRACE_SECONDS == 10
    assert "10 seconds" in json.dumps(NOTICE_BODY)


def test_someone_else_in_view_is_stored_and_worth_a_look(hr, app_client, db, livekit_on):
    """Covering the screen has to reach the record, or the sitting goes blind.

    The page reports these two the moment it covers the questions. While the API did not
    know them it refused the whole batch they arrived in, and the page reads a refusal as
    "stop reporting" -- so the first time anyone else came into view, every event after it
    was lost for the rest of the sitting: no looks away, no absences, nothing.
    """
    exam = make_exam(hr, safeguards={**ROOM, "look_away": True})
    row = invite(hr, exam, [add_candidate(hr)])[0]
    s = Sitter(app_client.app, "sam@example.org")
    s.to_ready()
    s.start()
    assert s.event("others_seen", people=1, objects=0).json() == {"stored": 1}
    assert s.event("others_gone", duration_ms=4000).json() == {"stored": 1}
    es = db.scalar(select(ExamSession))
    rows = {
        e.type: e.details
        for e in db.scalars(select(SessionEvent).where(SessionEvent.session_id == es.id))
    }
    assert rows["others_seen"] == {"people": 1, "objects": 0}
    assert rows["others_gone"] == {"duration_ms": 4000}
    # The examiner is told, and it counts as a strict warning on the board.
    assert "others_seen" in exam_runtime.WORTH_A_LOOK
    board = hr.get(f"/api/exams/{exam['id']}/sittings").json()
    mine = next(x for x in board if x["session_id"] == row["session_id"])
    assert mine["chip"] == "warning"
    assert mine["strict_warnings"] >= 1
    report = hr.get(f"/api/exam-sittings/{row['session_id']}").text
    assert "Someone or something else came into view of the camera" in report
    # And the sitting keeps recording afterwards.
    assert s.event("question_opened", position=1).json() == {"stored": 1}
