"""Written-answer questions: asking them, answering them, and marking them by hand.

The point of these tests is that the server never marks a written answer and never claims
a result it does not have. A sitting waiting on one is incomplete, not failed.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from sqlalchemy import select

from app.models import ExamAnswer, ExamSession, Question, QuestionVersion, SessionEvent
from app.models.enums import Role
from tests.conftest import ORIGIN, Staff, make_org, make_user
from tests.exam_helpers import (
    Sitter,
    add_candidate,
    clear_outbox,
    invite,
    make_exam,
    put,
    written_question,
)


@pytest.fixture(autouse=True)
def _outbox():
    clear_outbox()
    yield
    clear_outbox()


@pytest.fixture
def hr(app_client, org_setup) -> Staff:
    return Staff(app_client, "hr@acme.example")


def sitting(db: Any) -> ExamSession:
    db.expire_all()
    es = db.scalar(select(ExamSession))
    assert es is not None
    return es


def ready(hr: Staff, app_client: Any, **over: Any) -> tuple[Sitter, dict[str, Any]]:
    exam = make_exam(hr, **over)
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.to_ready()
    return s, exam


def positions(paper: dict[str, Any]) -> tuple[int, int]:
    """(choice position, written position) in this sitting's shuffled paper."""
    by_kind = {q["kind"]: q["position"] for q in paper["questions"]}
    return by_kind["choice"], by_kind["written"]


# ------------------------------------------------------------------ the question bank


def test_a_written_question_has_no_options_and_no_correct_answer(hr):
    r = hr.post("/api/questions", written_question())
    assert r.status_code == 201, r.text
    q = r.json()
    assert q["kind"] == "written"
    assert q["options"] == [] and q["correct_index"] is None
    assert q["guidance"].startswith("Look for:")


@pytest.mark.parametrize(
    ("over", "message"),
    [
        ({"options": ["a", "b"]}, "no options"),
        ({"correct_index": 0}, "no correct answer"),
        ({"max_words": 1}, None),  # below the minimum limit
    ],
)
def test_a_written_question_refuses_what_belongs_to_a_choice_question(hr, over, message):
    r = hr.post("/api/questions", written_question(**over))
    assert r.status_code == 422, r.text
    if message:
        assert message in r.text


@pytest.mark.parametrize(
    ("over", "message"),
    [
        ({"guidance": "look for x"}, "written questions only"),
        ({"max_words": 100}, "written questions only"),
        ({"options": ["only one"]}, "at least 2 options"),
        ({"correct_index": None}, "which option is correct"),
    ],
)
def test_a_choice_question_keeps_its_own_rules(hr, over, message):
    body = {
        "topic": "PHP",
        "stem": "A choice question?",
        "options": ["a", "b", "c"],
        "correct_index": 1,
        **over,
    }
    r = hr.post("/api/questions", body)
    assert r.status_code == 422, r.text
    assert message in r.text


def test_editing_the_mark_scheme_adds_a_version_and_keeps_the_old_one(hr, db):
    q = hr.post("/api/questions", written_question()).json()
    r = put(hr, f"/api/questions/{q['id']}", written_question(guidance="Look for: parameters."))
    assert r.status_code == 200, r.text
    assert r.json()["version"] == 2
    versions = db.scalars(
        select(QuestionVersion)
        .where(QuestionVersion.question_id == uuid.UUID(q["id"]))
        .order_by(QuestionVersion.version)
    ).all()
    assert [v.version for v in versions] == [1, 2]
    assert versions[0].guidance.endswith("sent apart.")
    assert versions[1].guidance == "Look for: parameters."
    assert all(v.correct_index is None and v.options == [] for v in versions)


def test_a_written_question_cannot_quietly_become_a_choice_question_without_options(hr):
    q = hr.post("/api/questions", written_question()).json()
    # Its mark scheme belongs to a written question, so it has to go first.
    still_guided = put(hr, f"/api/questions/{q['id']}", {**written_question(), "kind": "choice"})
    assert still_guided.status_code == 422
    assert "guidance is for written questions only" in still_guided.text
    # And a choice question still needs options and a correct one.
    bare = put(
        hr,
        f"/api/questions/{q['id']}",
        {**written_question(), "kind": "choice", "guidance": ""},
    )
    assert bare.status_code == 422
    assert "at least 2 options" in bare.text


# ------------------------------------------------------------------ CSV import


def test_the_csv_imports_both_kinds_together(hr, db):
    content = "\n".join(
        [
            "topic,kind,stem,option_1,option_2,correct,guidance,max_words,marks",
            "PHP,choice,Which is a superglobal?,$_GET,$get,1,,,1",
            "PHP,written,Explain prepared statements.,,,,Look for: query and data apart,150,5",
        ]
    )
    preview = hr.post("/api/questions/import", {"content": content}).json()
    assert (preview["valid"], preview["invalid"]) == (2, 0), preview["rows"]
    done = hr.post("/api/questions/import", {"content": content, "confirm": True}).json()
    assert done["imported"] == 2
    kinds = {q.kind.value for q in db.scalars(select(Question))}
    assert kinds == {"choice", "written"}
    w = db.scalar(select(QuestionVersion).where(QuestionVersion.kind == "written"))
    assert w is not None and w.max_words == 150 and w.correct_index is None


def test_a_written_row_with_a_correct_option_is_refused(hr):
    content = (
        "topic,kind,stem,option_1,option_2,correct\nPHP,written,Explain prepared statements.,,,2"
    )
    r = hr.post("/api/questions/import", {"content": content}).json()
    assert r["invalid"] == 1
    assert "no correct option" in r["rows"][0]["errors"][0]


def test_an_unknown_kind_is_refused(hr):
    content = "topic,kind,stem,option_1,option_2,correct\nPHP,essay,Explain.,,,"
    r = hr.post("/api/questions/import", {"content": content}).json()
    assert r["invalid"] == 1
    assert "choice or written" in r["rows"][0]["errors"][0]


def test_a_file_without_a_kind_column_still_needs_the_choice_columns(hr):
    r = hr.post("/api/questions/import", {"content": "topic,stem\nPHP,Explain."})
    assert r.status_code == 422
    assert "option_1" in r.text and "correct" in r.text


# ------------------------------------------------------------------ the candidate's paper


def test_the_paper_describes_a_written_question_without_giving_anything_away(hr, app_client):
    s, _exam = ready(hr, app_client, n=1, written=1)
    paper = s.start()
    by_kind = {q["kind"]: q for q in paper["questions"]}
    assert by_kind["choice"]["options"]
    w = by_kind["written"]
    assert w["options"] == []
    assert w["marks"] == 5
    # Nothing that would help: no mark scheme, no correct answer, no version id.
    body = str(paper)
    assert "guidance" not in body and "correct" not in body and "Look for" not in body


def test_a_written_answer_is_saved_and_comes_back_after_a_refresh(hr, app_client, db):
    s, _exam = ready(hr, app_client, n=0, written=1)
    s.start()
    assert s.write(0, "The query and the data travel separately.").status_code == 204
    again = s.get("/api/candidate/exam/paper").json()
    assert again["written_answers"] == {"0": "The query and the data travel separately."}
    assert again["answers"] == {}


def test_an_empty_box_clears_a_written_answer(hr, app_client, db):
    s, _exam = ready(hr, app_client, n=0, written=1)
    s.start()
    s.write(0, "something")
    assert s.write(0, "   ").status_code == 204
    assert s.get("/api/candidate/exam/paper").json()["written_answers"] == {}
    a = db.scalar(select(ExamAnswer).where(ExamAnswer.position == 0))
    assert a is not None and a.text is None


def test_the_two_kinds_of_answer_cannot_be_sent_to_the_wrong_question(hr, app_client):
    s, _exam = ready(hr, app_client, n=1, written=1)
    choice_at, written_at = positions(s.start())
    assert "answered in writing" in s.answer(written_at, 0).text
    assert s.answer(written_at, 0).status_code == 422
    assert "choosing an option" in s.write(choice_at, "text").text
    assert s.write(choice_at, "text").status_code == 422
    both = s.post(
        "/api/candidate/exam/answers",
        {"position": written_at, "option": 0, "text": "x", "event_id": uuid.uuid4().hex},
    )
    assert both.status_code == 422


def test_a_question_without_a_word_limit_accepts_a_long_answer(hr, app_client):
    s, _exam = ready(hr, app_client, n=0, written=1)
    s.start()
    assert s.get("/api/candidate/exam/paper").json()["questions"][0]["max_words"] is None
    assert s.write(0, "word " * 500).status_code == 204


def test_a_question_with_a_word_limit_refuses_a_longer_answer(hr, app_client):
    q = hr.post("/api/questions", written_question(max_words=10)).json()
    exam = make_exam(hr, n=0, written=0, question_ids=[q["id"]])
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.to_ready()
    assert s.start()["questions"][0]["max_words"] == 10
    over = s.write(0, " ".join(f"word{i}" for i in range(13)))
    assert over.status_code == 422
    assert "3 words over the 10-word limit" in over.text
    assert s.write(0, " ".join(f"word{i}" for i in range(10))).status_code == 204


def test_the_activity_record_keeps_the_length_of_an_answer_and_never_its_words(hr, app_client, db):
    s, _exam = ready(hr, app_client, n=0, written=1)
    s.start()
    secret = "Prepared statements separate the query from its data."
    s.write(0, secret)
    events = db.scalars(select(SessionEvent).where(SessionEvent.type == "answer_written")).all()
    assert len(events) == 1
    assert events[0].details == {"position": 0, "length": len(secret)}
    assert all(secret not in str(e.details) for e in db.scalars(select(SessionEvent)))


def test_saving_the_same_written_answer_twice_changes_nothing(hr, app_client, db):
    s, _exam = ready(hr, app_client, n=0, written=1)
    s.start()
    once = uuid.uuid4().hex
    assert s.write(0, "first answer", event_id=once).status_code == 204
    assert s.write(0, "second answer", event_id=once).status_code == 204
    a = db.scalar(select(ExamAnswer).where(ExamAnswer.position == 0))
    assert a is not None and a.text == "first answer" and a.changes == 0


# ------------------------------------------------------------------ marking by a person


def finished(hr: Staff, app_client: Any, **over: Any) -> tuple[Sitter, dict[str, Any], str]:
    """A submitted sitting: the choice question answered correctly, the written one written."""
    s, exam = ready(hr, app_client, n=1, written=1, **over)
    paper = s.start()
    choice_at, written_at = positions(paper)
    s.answer(choice_at, paper["questions"][choice_at]["options"].index("right"))
    s.write(written_at, "The query and the data are sent to the database separately.")
    s.post("/api/candidate/exam/submit")
    session_id = str(sitting_id(hr, exam))
    return s, exam, session_id


def sitting_id(hr: Staff, exam: dict[str, Any]) -> str:
    rows = hr.get(f"/api/exams/{exam['id']}/sittings").json()
    return str(rows[0]["session_id"])


def written_at_of(rep: dict[str, Any]) -> int:
    return next(q["position"] for q in rep["questions"] if q["kind"] == "written")


def test_a_paper_with_a_written_answer_is_not_a_finished_result(hr, app_client):
    # The choice half alone would clear this pass mark; the paper still is not marked.
    _s, _exam, sid = finished(hr, app_client, pass_mark_percent=20)
    rep = hr.get(f"/api/exam-sittings/{sid}").json()
    res = rep["result"]
    assert res["awaiting_marking"] == 1
    assert res["written_total_marks"] == 5
    assert res["above_pass_mark"] is False
    assert res["pass_label"] == "Awaiting marking"
    # The marks it does report are the choice question's, not a guess at the written one.
    assert (res["marks"], res["total_marks"]) == (2, 7)


def test_the_report_shows_the_answer_and_its_mark_scheme_to_staff(hr, app_client):
    _s, _exam, sid = finished(hr, app_client)
    rep = hr.get(f"/api/exam-sittings/{sid}").json()
    w = rep["questions"][written_at_of(rep)]
    assert w["written_answer"].startswith("The query and the data")
    assert w["guidance"] == "Look for: the query and the data are sent apart."
    assert w["correct"] is None and w["options"] == []
    assert w["awarded_marks"] is None and w["marked_by"] == ""


def test_marking_an_answer_completes_the_result(hr, app_client, db):
    _s, _exam, sid = finished(hr, app_client)
    rep = hr.get(f"/api/exam-sittings/{sid}").json()
    at = written_at_of(rep)
    r = hr.post(
        f"/api/exam-sittings/{sid}/answer-mark",
        {"position": at, "awarded_marks": 4, "note": "Covered separation; no mention of types."},
    )
    assert r.status_code == 200, r.text
    res = r.json()["result"]
    assert res["awaiting_marking"] == 0
    assert (res["marks"], res["total_marks"]) == (6, 7)
    assert res["percent"] == pytest.approx(85.71, abs=0.01)
    assert res["above_pass_mark"] is True
    assert res["pass_label"] == "Above pass mark"
    marked = r.json()["questions"][at]
    assert marked["awarded_marks"] == 4
    assert marked["marked_by"] == hr.user["full_name"]
    assert marked["mark_note"].startswith("Covered separation")


def test_marking_again_replaces_the_marks_and_the_result(hr, app_client):
    _s, _exam, sid = finished(hr, app_client)
    at = written_at_of(hr.get(f"/api/exam-sittings/{sid}").json())
    hr.post(f"/api/exam-sittings/{sid}/answer-mark", {"position": at, "awarded_marks": 1})
    low = hr.get(f"/api/exam-sittings/{sid}").json()["result"]
    assert (low["marks"], low["above_pass_mark"]) == (3, False)
    hr.post(f"/api/exam-sittings/{sid}/answer-mark", {"position": at, "awarded_marks": 5})
    high = hr.get(f"/api/exam-sittings/{sid}").json()["result"]
    assert (high["marks"], high["percent"], high["above_pass_mark"]) == (7, 100.0, True)


def test_more_marks_than_the_question_is_worth_are_refused(hr, app_client):
    _s, _exam, sid = finished(hr, app_client)
    at = written_at_of(hr.get(f"/api/exam-sittings/{sid}").json())
    r = hr.post(f"/api/exam-sittings/{sid}/answer-mark", {"position": at, "awarded_marks": 6})
    assert r.status_code == 422
    assert "worth 5 marks" in r.text
    assert (
        hr.post(
            f"/api/exam-sittings/{sid}/answer-mark", {"position": at, "awarded_marks": -1}
        ).status_code
        == 422
    )


def test_a_choice_question_cannot_be_marked_by_hand(hr, app_client):
    _s, _exam, sid = finished(hr, app_client)
    rep = hr.get(f"/api/exam-sittings/{sid}").json()
    at = next(q["position"] for q in rep["questions"] if q["kind"] == "choice")
    r = hr.post(f"/api/exam-sittings/{sid}/answer-mark", {"position": at, "awarded_marks": 1})
    assert r.status_code == 422
    assert "marked by the server" in r.text
    assert (
        hr.post(
            f"/api/exam-sittings/{sid}/answer-mark", {"position": 99, "awarded_marks": 1}
        ).status_code
        == 422
    )


def test_an_unfinished_sitting_has_nothing_to_mark_yet(hr, app_client):
    s, exam = ready(hr, app_client, n=1, written=1)
    _choice_at, written_at = positions(s.start())
    s.write(written_at, "Half an answer")
    sid = sitting_id(hr, exam)
    r = hr.post(
        f"/api/exam-sittings/{sid}/answer-mark", {"position": written_at, "awarded_marks": 2}
    )
    assert r.status_code == 409
    assert "not finished" in r.text


def test_a_judgemental_marker_note_is_refused(hr, app_client):
    _s, _exam, sid = finished(hr, app_client)
    at = written_at_of(hr.get(f"/api/exam-sittings/{sid}").json())
    r = hr.post(
        f"/api/exam-sittings/{sid}/answer-mark",
        {"position": at, "awarded_marks": 3, "note": "Clearly dishonest and not very clever"},
    )
    assert r.status_code == 422
    assert "dishonest" in r.text and "clever" in r.text
    # The marks are not recorded when the note is refused.
    assert hr.get(f"/api/exam-sittings/{sid}").json()["result"]["awaiting_marking"] == 1


def test_marking_is_recorded_in_the_audit_log(hr, app_client, db):
    from app.models import AuditEvent

    _s, _exam, sid = finished(hr, app_client)
    at = written_at_of(hr.get(f"/api/exam-sittings/{sid}").json())
    hr.post(f"/api/exam-sittings/{sid}/answer-mark", {"position": at, "awarded_marks": 2})
    db.expire_all()
    actions = [a.action for a in db.scalars(select(AuditEvent))]
    assert "exam.answer_marked" in actions


def test_another_organisation_cannot_mark_a_sitting(app_client, hr, db):
    _s, _exam, sid = finished(hr, app_client)
    at = written_at_of(hr.get(f"/api/exam-sittings/{sid}").json())
    other = make_org(db, "globex")
    make_user(db, other, "hr@globex.example", Role.HR_MANAGER)
    app_client.cookies.clear()
    rival = Staff(app_client, "hr@globex.example")
    r = rival.post(f"/api/exam-sittings/{sid}/answer-mark", {"position": at, "awarded_marks": 5})
    assert r.status_code == 404


def test_marking_needs_hr_and_a_csrf_header(app_client, hr, db):
    _s, _exam, sid = finished(hr, app_client)
    at = written_at_of(hr.get(f"/api/exam-sittings/{sid}").json())
    bare = app_client.post(
        f"/api/exam-sittings/{sid}/answer-mark",
        json={"position": at, "awarded_marks": 5},
        headers={"origin": ORIGIN},
    )
    assert bare.status_code in (401, 403)
