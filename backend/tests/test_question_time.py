"""A question can carry its own time to answer.

The clock starts when the candidate first opens the question, runs on the server, and is
not refreshed by opening the question again or by reloading the page.
"""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

import pytest
from sqlalchemy import select

from app.core.db import utcnow
from app.models import ExamSession, SessionEvent
from app.services import exam_labels, exam_runtime
from tests.conftest import Staff
from tests.exam_helpers import Sitter, add_candidate, invite, make_exam, put

TIMED = 30


@pytest.fixture
def hr(app_client, org_setup) -> Staff:
    return Staff(app_client, "hr@acme.example")


def _sitting(db: Any) -> ExamSession:
    es = db.scalars(select(ExamSession)).all()[-1]
    db.refresh(es)
    return es


def _running(hr: Staff, app: Any, **over: Any) -> tuple[dict[str, Any], Sitter]:
    exam = make_exam(hr, **over)
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app, "sam@example.org")
    s.to_ready()
    s.start()
    return exam, s


def _open(s: Sitter, position: int) -> Any:
    return s.event("question_opened", position=position)


def _opened_seconds_ago(db: Any, position: int, seconds: int) -> None:
    """Record the candidate opening that question, as of `seconds` ago.

    Added rather than back-dated: `session_events` is append-only on PostgreSQL, so a row
    that is already there cannot be edited. Call this before the candidate opens the
    question themselves, so this is the first open for it and therefore the one that
    starts its clock.
    """
    es = _sitting(db)
    db.add(
        SessionEvent(
            session_id=es.id,
            type="question_opened",
            at=utcnow() - timedelta(seconds=seconds),
            details={"position": position},
            client_event_id=uuid.uuid4().hex,
        )
    )
    db.commit()


def test_a_question_with_no_time_of_its_own_is_limited_only_by_the_exam(hr, app_client, db):
    _exam, s = _running(hr, app_client.app)
    _opened_seconds_ago(db, 0, 10_000)
    assert _open(s, 0).status_code in (200, 202, 204)
    paper = s.get("/api/candidate/exam/paper").json()
    assert all(q["time_limit_seconds"] is None for q in paper["questions"])
    assert paper["question_time_left_ms"] == {}
    assert s.answer(0, 1).status_code == 204, "the exam's own clock is the only limit"


def test_the_clock_starts_when_the_question_is_first_opened(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, seconds=TIMED)
    paper = s.get("/api/candidate/exam/paper").json()
    assert all(q["time_limit_seconds"] == TIMED for q in paper["questions"])
    # Not opened yet: no clock running, so no time is lost before they see it.
    assert paper["question_time_left_ms"] == {}

    assert _open(s, 0).status_code in (200, 202, 204)
    left = s.get("/api/candidate/exam/paper").json()["question_time_left_ms"]
    assert set(left) == {"0"}
    assert 0 < left["0"] <= TIMED * 1000


def test_an_answer_after_the_questions_own_time_is_refused(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, seconds=TIMED)
    # Question 0 was opened long enough ago that its time has gone; question 1 is opened
    # now. One sitting, so the exam's own clock is the same for both.
    _opened_seconds_ago(db, 0, TIMED + 60)
    assert _open(s, 0).status_code in (200, 202, 204)
    assert _open(s, 1).status_code in (200, 202, 204)

    r = s.answer(0, 2)
    assert r.status_code == 409
    assert "time for this question has run out" in r.json()["detail"]
    assert s.get("/api/candidate/exam/paper").json()["question_time_left_ms"]["0"] == 0
    # The exam itself carries on: the question they are on is still answerable.
    assert s.answer(1, 1).status_code == 204


def test_opening_a_question_again_does_not_give_more_time(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, seconds=TIMED)
    _opened_seconds_ago(db, 0, TIMED + 60)
    # Going back to it, as the candidate can, must not restart its clock.
    assert _open(s, 0).status_code in (200, 202, 204)
    assert _open(s, 0).status_code in (200, 202, 204)
    assert s.answer(0, 1).status_code == 409


def test_an_answer_already_saved_is_kept_when_the_time_runs_out(hr, app_client, db):
    _exam, s = _running(hr, app_client.app, seconds=TIMED)
    assert s.answer(0, 1).status_code == 204
    _opened_seconds_ago(db, 0, TIMED + 60)
    assert s.answer(0, 3).status_code == 409, "it cannot be changed afterwards"
    assert s.get("/api/candidate/exam/paper").json()["answers"] == {"0": 1}


def test_the_limit_is_part_of_the_question_and_its_versions(hr):
    r = hr.post(
        "/api/questions",
        {
            "topic": "PHP",
            "stem": "Timed?",
            "options": ["right", "wrong"],
            "correct_index": 0,
            "time_limit_seconds": 45,
        },
    )
    assert r.status_code == 201, r.text
    q = r.json()
    assert q["time_limit_seconds"] == 45 and q["version"] == 1

    body = {
        **{k: q[k] for k in ("topic", "stem", "options", "correct_index")},
        "time_limit_seconds": 90,
    }
    up = put(hr, f"/api/questions/{q['id']}", body)
    assert up.status_code == 200, up.text
    assert up.json()["time_limit_seconds"] == 90
    assert up.json()["version"] == 2, "changing the time is a new version, like any edit"


def test_an_impossible_limit_is_refused(hr):
    base = {"topic": "PHP", "stem": "Timed?", "options": ["a", "b"], "correct_index": 0}
    assert hr.post("/api/questions", {**base, "time_limit_seconds": 0}).status_code == 422
    assert hr.post("/api/questions", {**base, "time_limit_seconds": 99_999}).status_code == 422


def test_the_server_decides_the_limit_not_the_page(hr, app_client, db):
    """A page that lies about the clock changes nothing: the server reads the open from its
    own activity record and times it on its own clock."""
    _exam, s = _running(hr, app_client.app, seconds=TIMED)
    _opened_seconds_ago(db, 0, TIMED + 60)
    assert _open(s, 0).status_code in (200, 202, 204)
    es = _sitting(db)
    assert exam_runtime.question_time_up(db, es, 0) is True
    assert exam_runtime.question_time_up(db, es, 1) is False


# ------------------------------------------------- found in review: pauses and the clock


def _paused_for(db: Any, seconds: int, ago: int = 0) -> None:
    """Pretend the sitting was paused for `seconds` and started again `ago` seconds back.

    A real pause and resume go through `exam_runtime`, but nothing here can wait for real
    time to pass, so the pair of events the clock reads is written directly, carrying the
    same `clock_stopped_ms` that `resume` credits to the sitting's own deadline.
    """
    es = _sitting(db)
    ms = seconds * 1000
    db.add(
        SessionEvent(
            session_id=es.id,
            type="screen_share_resumed",
            at=utcnow() - timedelta(seconds=ago),
            details={"paused_ms": ms, "clock_stopped_ms": ms},
            client_event_id=uuid.uuid4().hex,
        )
    )
    db.commit()


def test_a_pause_gives_back_the_time_it_took_from_the_question(hr, app_client, db):
    """A pause nobody chose must not eat the open question's time.

    Stopping a shared screen pauses the sitting from the candidate's own browser, and
    `resume` credits that time back to the sitting's deadline. The question's own clock has
    to move by the same amount, or a pause of any length silently finishes whichever
    question was open.
    """
    _exam, s = _running(hr, app_client.app, seconds=TIMED)
    # Opened 200 seconds ago, of which only the first 10 were spent on it: the sitting was
    # then paused for 190 and has only just started again. On wall-clock time alone its
    # 30 seconds would be long gone; on the exam's own clock only 10 of them were used.
    _opened_seconds_ago(db, 0, 200)
    es = _sitting(db)
    assert exam_runtime.question_time_up(db, es, 0) is True, "without the pause, it is over"

    _paused_for(db, 190)
    db.refresh(es)
    assert exam_runtime.question_time_up(db, es, 0) is False
    left = s.get("/api/candidate/exam/paper").json()["question_time_left_ms"]["0"]
    assert 0 < left <= TIMED * 1000, "the paper says the unused part is still there"
    assert s.answer(0, 1).status_code == 204, "and the answer is taken"


def test_a_pause_before_a_question_was_opened_gives_it_nothing(hr, app_client, db):
    """Only a pause that ended after the question was opened counts. An earlier pause took
    none of this question's time, so it must not hand any back."""
    _exam, s = _running(hr, app_client.app, seconds=TIMED)
    _paused_for(db, 600, ago=300)
    _opened_seconds_ago(db, 0, TIMED + 60)
    es = _sitting(db)
    assert exam_runtime.question_time_up(db, es, 0) is True
    r = s.answer(0, 1)
    assert r.status_code == 409
    assert "time for this question has run out" in r.json()["detail"]


# ------------------- found in review: one unrecorded event must not kill the record


def test_an_event_this_exam_does_not_record_leaves_the_rest_of_the_batch_alone(hr, app_client, db):
    """A batch is a list of independent events, so one the exam does not record is skipped.

    Refusing the whole request would throw away every other event in it, and the page reads
    a refusal as "the exam has stopped taking events" and stops reporting for good -- which
    would leave the rest of the sitting with no activity record at all. A written answer's
    paste block holds whatever the exam records, so this batch is exactly what a sitting
    with written questions and no copy-blocking sends.
    """
    _exam, s = _running(hr, app_client.app)
    r = s.post(
        "/api/candidate/exam/events",
        {
            "events": [
                {"type": "paste_blocked", "event_id": uuid.uuid4().hex, "details": {"count": 1}},
                {
                    "type": "question_opened",
                    "event_id": uuid.uuid4().hex,
                    "details": {"position": 1},
                },
            ]
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["stored"] == 1, "the one it does not record is skipped, the other is kept"
    es = _sitting(db)
    kinds = [
        e.type for e in db.scalars(select(SessionEvent).where(SessionEvent.session_id == es.id))
    ]
    assert "question_opened" in kinds
    assert "paste_blocked" not in kinds, "and nothing undisclosed is stored"
    # The sitting still takes events afterwards.
    assert s.event("question_opened", position=2).status_code == 200


def test_an_event_no_build_knows_leaves_the_rest_of_the_batch_alone(hr, app_client, db):
    """Same reason: a page older or newer than the API must not blind the sitting."""
    _exam, s = _running(hr, app_client.app)
    r = s.post(
        "/api/candidate/exam/events",
        {
            "events": [
                {"type": "something_later", "event_id": uuid.uuid4().hex, "details": {}},
                {
                    "type": "question_opened",
                    "event_id": uuid.uuid4().hex,
                    "details": {"position": 1},
                },
            ]
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["stored"] == 1


def test_a_question_running_out_of_time_reaches_the_record(hr, app_client, db):
    """The page reports this the moment it closes a question and moves on. While the API did
    not know it, the first question to run out took the whole activity record with it."""
    _exam, s = _running(hr, app_client.app, seconds=30)
    assert _open(s, 0).json() == {"stored": 1}
    assert s.event("question_time_up", position=0).json() == {"stored": 1}
    es = _sitting(db)
    labels = [
        exam_labels.label(e)
        for e in db.scalars(
            select(SessionEvent).where(
                SessionEvent.session_id == es.id, SessionEvent.type == "question_time_up"
            )
        )
    ]
    assert labels == ["Time ran out on question 1"]
    # A position this paper does not have is not stored, and does not cost the batch.
    assert s.event("question_time_up", position=99).json() == {"stored": 0}
    assert s.event("question_opened", position=1).json() == {"stored": 1}
