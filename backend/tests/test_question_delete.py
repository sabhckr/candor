"""Taking questions out of the bank in bulk.

A question nobody has sat goes for good. One that an exam pins, or that a candidate was
actually served, is archived instead: a past exam and its report must keep the question it
asked, so nothing an examiner has already read can be made unreadable from here.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from sqlalchemy import select, text

from app.models import Question, QuestionVersion
from app.models.enums import Role
from tests.conftest import IS_PG, Staff, make_org, make_user
from tests.exam_helpers import Sitter, add_candidate, invite, make_exam


@pytest.fixture
def hr(app_client, org_setup) -> Staff:
    return Staff(app_client, "hr@acme.example")


def _ask(hr: Staff, stem: str, topic: str = "PHP") -> str:
    r = hr.post(
        "/api/questions",
        {
            "topic": topic,
            "stem": stem,
            "options": ["right", "wrong one", "wrong two"],
            "correct_index": 0,
            "marks": 1,
        },
    )
    assert r.status_code == 201, r.text
    return str(r.json()["id"])


def _delete(hr: Staff, ids: list[str]) -> Any:
    return hr.post("/api/questions/delete", {"ids": ids})


def _bank(hr: Staff, include_archived: bool = False) -> list[dict[str, Any]]:
    url = "/api/questions" + ("?include_archived=true" if include_archived else "")
    return list(hr.get(url).json())


def test_an_unused_question_is_deleted_outright(hr, db):
    one, two = _ask(hr, "Delete me?"), _ask(hr, "Keep me?")
    r = _delete(hr, [one])
    assert r.status_code == 200, r.text
    body = r.json()
    assert body == {"deleted": 1, "archived": 0, "archived_questions": []}
    # Gone from the bank, archived or not, and gone from the database with its versions.
    assert [q["id"] for q in _bank(hr, include_archived=True)] == [two]
    assert db.get(Question, uuid.UUID(one)) is None
    left = db.scalars(select(QuestionVersion).where(QuestionVersion.question_id == uuid.UUID(one)))
    assert list(left) == []


def test_select_all_deletes_the_whole_bank_in_one_go(hr):
    ids = [_ask(hr, f"Question {i}?") for i in range(12)]
    r = _delete(hr, ids)
    assert r.status_code == 200
    assert r.json()["deleted"] == 12
    assert _bank(hr, include_archived=True) == []


def test_a_question_an_exam_pins_is_archived_not_deleted(hr, db):
    """The exam still has its four questions afterwards, and the report can still be read."""
    exam = make_exam(hr, n=4)
    ids = [q["question_id"] for q in hr.get(f"/api/exams/{exam['id']}").json()["questions"]]
    assert len(ids) == 4

    r = _delete(hr, ids)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["deleted"] == 0 and body["archived"] == 4
    assert {q["id"] for q in body["archived_questions"]} == set(ids)
    # Out of the bank, but still there, and the exam is untouched.
    assert _bank(hr) == []
    assert len(_bank(hr, include_archived=True)) == 4
    assert all(db.get(Question, uuid.UUID(i)) is not None for i in ids)
    assert len(hr.get(f"/api/exams/{exam['id']}").json()["questions"]) == 4


def test_a_question_a_candidate_was_served_is_archived_even_when_no_exam_pins_it(
    hr, app_client, db
):
    """An exam that draws its questions by topic pins nothing: the only record of what was
    asked is the sitting's own. That still has to survive a bulk delete."""
    job = hr.post("/api/jobs", {"title": "Backend Developer"}).json()["id"]
    served_q = _ask(hr, "Drawn for the candidate?", topic="PHP")
    spare = _ask(hr, "Never drawn?", topic="Databases")
    exam = hr.post(
        "/api/exams",
        {
            "title": "Drawn test",
            "job_id": job,
            "duration_minutes": 30,
            "selection": "per_topic",
            "per_topic": {"PHP": 1},
            "safeguards": {
                "fullscreen": False,
                "copy_block": False,
                "watermark": False,
                "email_approval": False,
            },
        },
    )
    assert exam.status_code == 201, exam.text
    invite(hr, exam.json(), [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.to_ready()
    s.start()
    assert len(s.get("/api/candidate/exam/paper").json()["questions"]) == 1

    r = _delete(hr, [served_q, spare])
    assert r.status_code == 200, r.text
    # The drawn one is kept and archived; the one nobody saw is gone.
    assert r.json()["deleted"] == 1 and r.json()["archived"] == 1
    assert [q["id"] for q in r.json()["archived_questions"]] == [served_q]
    assert db.get(Question, uuid.UUID(served_q)) is not None
    assert db.get(Question, uuid.UUID(spare)) is None


def test_a_mixed_selection_says_what_happened_to_each(hr):
    exam = make_exam(hr, n=2)
    pinned = [q["question_id"] for q in hr.get(f"/api/exams/{exam['id']}").json()["questions"]]
    loose = [_ask(hr, "Nobody has seen me?"), _ask(hr, "Nor me?")]
    r = _delete(hr, [*pinned, *loose])
    assert r.status_code == 200
    assert r.json()["deleted"] == 2 and r.json()["archived"] == 2
    assert {q["id"] for q in _bank(hr, include_archived=True)} == set(pinned)


def test_deleting_twice_and_unknown_ids_change_nothing(hr):
    one = _ask(hr, "Delete me?")
    assert _delete(hr, [one]).json()["deleted"] == 1
    again = _delete(hr, [one, str(uuid.uuid4())])
    assert again.status_code == 200
    assert again.json() == {"deleted": 0, "archived": 0, "archived_questions": []}


def test_another_organisation_cannot_delete_this_bank(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    mine = _ask(hr, "Mine?")

    other = make_org(db, "globex")
    make_user(db, other, "hr@globex.example", Role.HR_MANAGER)
    app_client.cookies.clear()
    rival = Staff(app_client, "hr@globex.example")

    r = _delete(rival, [mine])
    # Not their question, so nothing happens to it. Not a 404: that would say it exists.
    assert r.status_code == 200 and r.json() == {
        "deleted": 0,
        "archived": 0,
        "archived_questions": [],
    }
    app_client.cookies.clear()
    hr = Staff(app_client, "hr@acme.example")
    assert [q["id"] for q in _bank(hr)] == [mine]


def test_deleting_needs_a_signed_in_hiring_account(app_client, hr):
    mine = _ask(hr, "Mine?")
    r = app_client.post("/api/questions/delete", json={"ids": [mine]})
    assert r.status_code in (401, 403)


@pytest.mark.skipif(not IS_PG, reason="append-only triggers are PostgreSQL-only")
def test_a_version_still_cannot_be_deleted_by_hand(hr, db):
    """The guard that lets `delete_questions` through is not a hole in the append-only
    rule: a plain DELETE, with the flag unset, is refused exactly as before."""
    _ask(hr, "Mine?")
    with pytest.raises(Exception, match="append-only"):
        db.execute(text("DELETE FROM question_versions"))
    db.rollback()
    with pytest.raises(Exception, match="append-only"):
        db.execute(text("UPDATE question_versions SET stem = 'changed'"))
    db.rollback()


@pytest.mark.skipif(not IS_PG, reason="append-only triggers are PostgreSQL-only")
def test_the_flag_does_not_outlive_the_delete(hr, db):
    """`SET LOCAL` ends with the transaction, so the next one cannot delete versions."""
    one = _ask(hr, "Delete me?")
    assert _delete(hr, [one]).json()["deleted"] == 1
    _ask(hr, "And me?")
    with pytest.raises(Exception, match="append-only"):
        db.execute(text("DELETE FROM question_versions"))
    db.rollback()


def test_the_delete_is_written_to_the_audit_record(hr, db):
    from app.models import AuditEvent

    one = _ask(hr, "Delete me?")
    assert _delete(hr, [one]).json()["deleted"] == 1
    kinds = [e.action for e in db.scalars(select(AuditEvent).order_by(AuditEvent.id))]
    assert "question.deleted" in kinds


# ------------------------------------------- found in review: a sitting starting at once


def test_a_question_is_archived_before_anything_is_deleted(hr, db):
    """Archiving comes first and is committed before the delete is decided.

    An exam that draws by topic only ever draws un-archived questions, so once the archive
    is committed no sitting that has not already started can be served any of these. Without
    that order, a sitting starting at the same moment could write a `served` list pointing
    at a version this call had just decided nothing pointed at, and every later read of that
    sitting -- the paper, the board, its report -- would fail on a version that is gone.
    """
    kept = _ask(hr, "Stays in the bank")
    going = _ask(hr, "On its way out")

    from app.services import exams as svc

    org_id = db.scalars(select(Question.org_id).where(Question.id == uuid.UUID(going))).one()
    seen: list[set[str]] = []
    real = svc.versions_in_use

    def spy(db_: Any, org: uuid.UUID, ids: set[uuid.UUID]) -> set[uuid.UUID]:
        # What a sitting starting right now would be able to draw, read in its own
        # transaction, at the moment the delete decides what is safe to remove.
        drawable = {
            str(q_id)
            for q_id in db.scalars(
                select(Question.id).where(Question.org_id == org, Question.archived_at.is_(None))
            )
        }
        seen.append(drawable)
        return real(db_, org, ids)

    svc.versions_in_use = spy  # type: ignore[assignment]
    try:
        assert _delete(hr, [going]).status_code == 200
    finally:
        svc.versions_in_use = real  # type: ignore[assignment]

    assert seen, "the check ran"
    assert going not in seen[0], "it could no longer be drawn when the check ran"
    assert kept in seen[0], "and the rest of the bank was untouched"
    assert [q["stem"] for q in _bank(hr)] == ["Stays in the bank"]
    assert org_id is not None
