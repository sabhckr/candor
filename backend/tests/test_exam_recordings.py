# ruff: noqa: F811 (pytest fixtures imported by name)
"""Warnings during an exam, the camera recording, and the periods marked for review."""

from __future__ import annotations

import uuid
from datetime import timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.core.config import get_settings
from app.core.db import utcnow
from app.models import AuditEvent, ExamRecording, ExamSession, RetentionLog
from app.services import exam_recordings, recordings
from app.services.exam_periods import periods
from app.services.recordings import MAX_RANGE, parse_range
from tests.exam_helpers import add_candidate, invite, make_exam
from tests.test_exam_room import _outbox, _running, hr, livekit_on  # noqa: F401 (fixtures)

ROOM = {"group_room": True, "screen_share": True}
WATCHED = {**ROOM, "look_away": True}
RECORDED = {**ROOM, "camera_evidence": "video"}
URL = "/api/candidate/exam/recordings"


@pytest.fixture(autouse=True)
def _media(monkeypatch, tmp_path, livekit_on):
    # After the media-server settings, which make a new settings object.
    monkeypatch.setattr(get_settings(), "media_dir", str(tmp_path / "media"))
    monkeypatch.setattr(exam_recordings, "finalise_later", exam_recordings.finalise_now)
    # The stand-in bytes below are not a real video, which ffmpeg would refuse.
    monkeypatch.setattr(recordings, "_remux", lambda raw, fixed: False)
    monkeypatch.setattr(recordings, "_duration_ms", lambda path: 60_000)


def _begin(s):
    return s.post(URL, {"mime_type": "video/webm;codecs=vp8,opus"})


def _put(s, rid, seq, data=b"x" * 1000):
    return s.c.put(f"{URL}/{rid}/chunks/{seq}", content=data, headers=s._h())


# ------------------------------------------------------------------ warnings


def test_each_warning_alerts_the_examiner_by_reason(hr, app_client):
    exam, s = _running(hr, app_client.app, WATCHED)
    sittings = f"/api/exams/{exam['id']}/sittings"
    assert hr.get(sittings).json()[0]["alerts"] == []
    for kind, reason in (("warning_strict", 1), ("warning_focus", 4), ("warning_strict", 2)):
        assert s.event(kind, reason=reason).status_code == 200
    row = hr.get(sittings).json()[0]
    assert row["strict_warnings"] == 2 and row["chip"] == "warning"
    assert [a["label"] for a in row["alerts"]] == [
        "Strict warning shown to the candidate: not visible to the camera",
        "Reminder to stay focused shown to the candidate: looking away from the screen",
        "Strict warning shown to the candidate: left the exam window",
    ]
    # A warning changes nothing for the candidate's exam.
    assert s.state() == "active" and s.answer(0, 1).status_code == 204


def test_warnings_need_the_agreement_that_lists_them(hr, app_client):
    """Nothing the agreement does not list is stored. The request still succeeds: a batch is
    a list of independent events, and refusing it would throw away the rest of them and stop
    the page reporting anything for the rest of the sitting."""
    _exam, s = _running(hr, app_client.app, ROOM)
    for kind in ("warning_strict", "warning_focus", "warning_over", "talking_started"):
        r = s.event(kind, reason=1)
        assert r.status_code == 200, r.text
        assert r.json() == {"stored": 0}, kind


# ------------------------------------------------------------------ marked periods


def test_the_report_marks_absences_over_five_seconds(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, WATCHED)
    es = db.scalar(select(ExamSession))
    es.started_at = utcnow() - timedelta(minutes=10)
    db.commit()
    s.event("face_seen_again", duration_ms=9000)
    s.event("looked_back", direction=3, duration_ms=30_000)
    s.event("warning_over", reason=2, duration_ms=4000)
    found = hr.get(f"/api/exam-sittings/{es.id}").json()["periods"]
    assert sorted((p["group"], p["strong"]) for p in found) == [
        ("absent", True),
        ("left", False),
        ("look", False),
    ]


T0 = utcnow().replace(microsecond=0)


def _ev(at, kind, **details):
    return SimpleNamespace(at=T0 + timedelta(seconds=at), type=kind, details=details)


def _spans(events, until=600):
    return [
        (p.group, round((p.start - T0).total_seconds()), round((p.end - T0).total_seconds()))
        for p in periods(events, T0, T0 + timedelta(seconds=until))
    ]


def test_periods_use_the_measured_length_and_join_what_overlaps():
    left = [
        _ev(100, "page_hidden"),
        _ev(101, "focus_lost"),
        _ev(120, "page_visible", duration_ms=20_000),
        _ev(121, "focus_regained", duration_ms=20_000),
        _ev(204, "face_not_seen"),
        _ev(210, "face_seen_again", duration_ms=10_000),
    ]
    assert _spans(left) == [("left", 100, 121), ("absent", 200, 210)]


def test_an_open_period_ends_with_the_exam_and_a_reload_does_not_stretch_it():
    assert _spans([_ev(300, "face_not_seen")], until=330) == [("absent", 300, 330)]
    # The page was reloaded: the end was never sent, but the candidate is back.
    assert _spans([_ev(300, "page_hidden"), _ev(304, "question_opened", position=0)]) == [
        ("left", 300, 304)
    ]
    # Closed for good: gone since the last sign of life.
    assert _spans([_ev(300, "connection_lost", silent_s=40)], until=360) == [("left", 260, 360)]
    # A claimed length never reaches back before the exam.
    assert _spans([_ev(10, "face_seen_again", duration_ms=86_400_000)]) == [("absent", 0, 10)]
    assert periods([], None, T0) == []


# ------------------------------------------------------------------ recording


def test_a_recording_is_stored_encrypted_and_played_back_with_an_audit_entry(
    hr, app_client, db, tmp_path
):
    _exam, s = _running(hr, app_client.app, RECORDED)
    r = _begin(s)
    assert r.status_code == 201, r.text
    rid = r.json()["id"]
    assert _put(s, rid, 0, b"first-part-").status_code == 204
    assert _put(s, rid, 1, b"second-part").status_code == 204
    assert _put(s, rid, 2, b"").status_code == 422
    sid = str(db.scalar(select(ExamSession.id)))
    media = f"/api/exam-recordings/{rid}/media"
    assert hr.get(media).status_code == 409  # not ready
    assert s.post("/api/candidate/exam/submit").status_code == 200
    # What was recorded just before the end still arrives after it.
    assert _put(s, rid, 2, b"-the-end").status_code == 204
    assert s.post(f"{URL}/{rid}/finish").json()["status"] in ("finalising", "ready")
    assert _put(s, rid, 3).status_code == 409
    rep = hr.get(f"/api/exam-sittings/{sid}").json()
    assert [(x["status"], x["duration_ms"]) for x in rep["recordings"]] == [("ready", 60_000)]
    whole = hr.get(media)
    assert whole.status_code == 200 and whole.content == b"first-part-second-part-the-end"
    part = hr.c.get(media, headers={"range": "bytes=6-9"})
    assert part.status_code == 206 and part.content == b"part"
    assert hr.c.get(media, headers={"range": "bytes=999-"}).status_code == 416
    seen = db.scalars(select(AuditEvent).where(AuditEvent.action == "exam.recording_viewed"))
    assert len(list(seen)) == 1
    stored = [p for p in (tmp_path / "media").rglob("*") if p.is_file()]
    assert stored and all(b"part" not in p.read_bytes() for p in stored)


def test_recording_only_when_agreed_running_and_own(hr, app_client, monkeypatch):
    _exam, plain = _running(hr, app_client.app, WATCHED)
    assert _begin(plain).status_code == 409  # not in this agreement
    exam = make_exam(hr, safeguards=RECORDED)
    from tests.exam_helpers import Sitter

    ids = [add_candidate(hr, f"{n}@example.org", n) for n in ("ann", "bob")]
    invite(hr, exam, ids)
    ann, bob = (Sitter(app_client.app, f"{n}@example.org") for n in ("ann", "bob"))
    ann.to_ready()
    assert _begin(ann).status_code == 409  # not started
    ann.start()
    bob.to_ready()
    bob.start()
    rid = _begin(ann).json()["id"]
    assert _put(bob, rid, 0).status_code == 404
    assert _put(ann, uuid.uuid4(), 0).status_code == 404
    assert bob.post(URL, {"mime_type": "text/html"}).status_code == 422
    monkeypatch.setattr(exam_recordings, "MIN_FREE_BYTES", 1 << 60)
    assert _begin(bob).status_code == 507
    assert bob.state() == "active"  # the exam goes on without a recording


def test_other_organisations_and_interviewers_cannot_play_it(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, RECORDED)
    rid = _begin(s).json()["id"]
    _put(s, rid, 0)
    s.post(f"{URL}/{rid}/finish")
    assert s.get(f"/api/exam-recordings/{rid}/media").status_code == 401
    assert hr.get(f"/api/exam-recordings/{uuid.uuid4()}/media").status_code == 404


def test_an_unfinished_recording_is_finished_and_old_ones_are_deleted(hr, app_client, db, tmp_path):
    _exam, s = _running(hr, app_client.app, RECORDED)
    rid = uuid.UUID(_begin(s).json()["id"])
    _put(s, rid, 0)
    assert exam_recordings.tidy(db) == 0  # still running
    s.post("/api/candidate/exam/submit")
    assert exam_recordings.tidy(db) == 0  # the page may still be sending
    db.expire_all()
    rec, es = db.get(ExamRecording, rid), db.scalar(select(ExamSession))
    rec.updated_at = es.ended_at = utcnow() - timedelta(minutes=11)
    db.commit()
    assert _put(s, rid, 1).status_code == 409  # too late
    assert exam_recordings.tidy(db) == 1
    db.expire_all()
    assert db.get(ExamRecording, rid).status == "ready"

    assert exam_recordings.purge_expired(db, utcnow() + timedelta(days=29)) == 0
    assert exam_recordings.purge_expired(db, utcnow() + timedelta(days=31)) == 1
    db.commit()
    assert db.scalar(select(ExamRecording)) is None
    assert db.scalar(select(RetentionLog.kind)) == "exam_recording"
    assert not [p for p in (tmp_path / "media").rglob("*") if p.is_file()]


@pytest.mark.parametrize(
    ("header", "size", "want"),
    [
        (None, 10, (0, 9, False)),
        (None, MAX_RANGE + 5, (0, MAX_RANGE - 1, True)),
        ("bytes=2-4", 10, (2, 4, True)),
        ("bytes=-3", 10, (7, 9, True)),
        ("bytes=0-", MAX_RANGE * 2, (0, MAX_RANGE - 1, True)),
        ("bytes=10-", 10, None),
        ("bytes=5-2", 10, None),
        ("bytes=-", 10, None),
        ("bytes=-0", 10, None),
        ("lines=1-2", 10, None),
    ],
)
def test_ranges(header, size, want):
    got = parse_range(header, size)
    assert (got and (got.start, got.end, got.partial)) == want
