"""Question bank and exams. HR and admins only: these routes carry correct answers, so
interviewers and candidates never reach them. Every query is scoped to the caller's
organisation."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import HR_ROLES, StaffContext, rate_limit, require_roles
from app.core.db import as_utc, get_db, utcnow
from app.models import Exam, Question
from app.models.enums import ActorType
from app.schemas.exams import (
    ExamIn,
    ExamOut,
    ExamSummaryOut,
    QuestionDeleteIn,
    QuestionDeleteOut,
    QuestionImportIn,
    QuestionImportOut,
    QuestionIn,
    QuestionOut,
    TopicOut,
)
from app.services import audit
from app.services import exam_sessions as sessions
from app.services import exams as svc

router = APIRouter(prefix="/api", tags=["exams"])

HR = Depends(require_roles(*HR_ROLES))


def _not_found() -> HTTPException:
    # Same response for "missing" and "other organisation" so ids cannot be probed.
    return HTTPException(status.HTTP_404_NOT_FOUND, "not found")


def _audit(
    db: Session, ctx: StaffContext, action: str, target_type: str, target_id: Any, **d: Any
) -> None:
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action=action,
        target_type=target_type,
        target_id=target_id,
        details=dict(d),
    )


# ------------------------------------------------------------------ question bank


def _question(db: Session, ctx: StaffContext, question_id: uuid.UUID) -> Question:
    q = db.get(Question, question_id)
    if q is None or q.org_id != ctx.user.org_id:
        raise _not_found()
    return q


EXAM_CHANGED_ELSEWHERE = (
    "this exam was changed elsewhere (by someone else, or in another tab) after you opened "
    "it. Load the latest settings, then make your change again"
)


@router.get("/questions", response_model=list[QuestionOut])
def list_questions(
    topic: str | None = None,
    include_archived: bool = False,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> list[QuestionOut]:
    stmt = select(Question).where(Question.org_id == ctx.user.org_id)
    if topic:
        stmt = stmt.where(Question.topic == topic)
    if not include_archived:
        stmt = stmt.where(Question.archived_at.is_(None))
    stmt = stmt.order_by(Question.topic, Question.created_at, Question.id)
    return [svc.question_out(q) for q in db.scalars(stmt)]


@router.get("/questions/topics", response_model=list[TopicOut])
def list_topics(ctx: StaffContext = HR, db: Session = Depends(get_db)) -> list[TopicOut]:
    return [
        TopicOut(topic=t, questions=n) for t, n in svc.topic_counts(db, ctx.user.org_id).items()
    ]


@router.post("/questions", response_model=QuestionOut, status_code=201)
def create_question(
    body: QuestionIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> QuestionOut:
    q = svc.create_question(db, ctx.user, body)
    _audit(db, ctx, "question.created", "question", q.id, topic=q.topic)
    db.commit()
    return svc.question_out(q)


@router.post(
    "/questions/import",
    response_model=QuestionImportOut,
    dependencies=[Depends(rate_limit("question-import", 20))],
)
def import_questions(
    body: QuestionImportIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> QuestionImportOut:
    """Check a CSV of questions and show every row with its errors. With `confirm`, import
    it, but only when every row is valid, so a file is never half-imported."""
    rows = svc.parse_questions_csv(db, ctx.user.org_id, body.content)
    valid = sum(1 for r in rows if r.ok)
    invalid = len(rows) - valid
    imported = 0
    if body.confirm:
        if invalid:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "fix the rows with errors before importing"
            )
        for r in rows:
            if r.question is not None:
                svc.create_question(db, ctx.user, r.question)
                imported += 1
        _audit(db, ctx, "questions.imported", "organization", ctx.user.org_id, count=imported)
        db.commit()
    return QuestionImportOut(rows=rows, valid=valid, invalid=invalid, imported=imported)


@router.get("/questions/{question_id}", response_model=QuestionOut)
def get_question(
    question_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> QuestionOut:
    return svc.question_out(_question(db, ctx, question_id))


@router.put("/questions/{question_id}", response_model=QuestionOut)
def update_question(
    question_id: uuid.UUID,
    body: QuestionIn,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> QuestionOut:
    q = _question(db, ctx, question_id)
    if q.archived_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "restore the question before editing it")
    if svc.revise_question(db, ctx.user, q, body):
        _audit(db, ctx, "question.revised", "question", q.id, version=q.version)
        db.commit()
    return svc.question_out(q)


@router.post("/questions/delete", response_model=QuestionDeleteOut)
def delete_questions(
    body: QuestionDeleteIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> QuestionDeleteOut:
    """Take questions out of the bank in one go, selected or all of them.

    A question nobody has sat is deleted outright. One that an exam pins or a candidate was
    served is archived instead: a past exam and its report must keep the question it
    actually asked, so there is no way to make an old report unreadable from here. The
    reply says which happened to how many, and returns the ones that were archived.
    """
    deleted, archived = svc.delete_questions(db, ctx.user.org_id, body.ids)
    for gone in deleted:
        _audit(db, ctx, "question.deleted", "question", gone.id, topic=gone.topic)
    for q in archived:
        _audit(db, ctx, "question.archived", "question", q.id)
    if deleted or archived:
        db.commit()
    return QuestionDeleteOut(
        deleted=len(deleted),
        archived=len(archived),
        archived_questions=[svc.question_out(q) for q in archived],
    )


def _set_archived(
    db: Session, ctx: StaffContext, question_id: uuid.UUID, archived: bool
) -> QuestionOut:
    q = _question(db, ctx, question_id)
    if (q.archived_at is not None) != archived:
        q.archived_at = utcnow() if archived else None
        q.updated_at = utcnow()
        action = "question.archived" if archived else "question.restored"
        _audit(db, ctx, action, "question", q.id)
        db.commit()
    return svc.question_out(q)


@router.post("/questions/{question_id}/archive", response_model=QuestionOut)
def archive_question(
    question_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> QuestionOut:
    """Hide a question from new exams. Questions are never deleted: exams and sessions
    that used a version keep it."""
    return _set_archived(db, ctx, question_id, True)


@router.post("/questions/{question_id}/restore", response_model=QuestionOut)
def restore_question(
    question_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> QuestionOut:
    return _set_archived(db, ctx, question_id, False)


# ------------------------------------------------------------------ exams


def _exam(db: Session, ctx: StaffContext, exam_id: uuid.UUID) -> Exam:
    exam = db.get(Exam, exam_id)
    if exam is None or exam.org_id != ctx.user.org_id:
        raise _not_found()
    return exam


@router.get("/exams", response_model=list[ExamSummaryOut])
def list_exams(
    include_archived: bool = False, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> list[ExamSummaryOut]:
    stmt = select(Exam).where(Exam.org_id == ctx.user.org_id)
    if not include_archived:
        stmt = stmt.where(Exam.archived_at.is_(None))
    return [svc.exam_summary(db, e) for e in db.scalars(stmt.order_by(Exam.created_at.desc()))]


@router.post("/exams", response_model=ExamOut, status_code=201)
def create_exam(body: ExamIn, ctx: StaffContext = HR, db: Session = Depends(get_db)) -> ExamOut:
    exam = Exam(org_id=ctx.user.org_id, created_by=ctx.user.id)
    svc.apply_exam(db, ctx.user, exam, body)
    db.add(exam)
    db.flush()
    _audit(db, ctx, "exam.created", "exam", exam.id)
    db.commit()
    return svc.exam_out(db, exam)


@router.get("/exams/{exam_id}", response_model=ExamOut)
def get_exam(exam_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)) -> ExamOut:
    return svc.exam_out(db, _exam(db, ctx, exam_id))


@router.put("/exams/{exam_id}", response_model=ExamOut)
def update_exam(
    exam_id: uuid.UUID, body: ExamIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> ExamOut:
    exam = _exam(db, ctx, exam_id)
    if exam.archived_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is archived")
    if body.expected_updated_at is not None:
        # Lock the row (PostgreSQL) so two saves at the same moment are checked one after
        # the other: the second sees the first one's change and is refused.
        current = db.execute(
            select(Exam.updated_at).where(Exam.id == exam.id).with_for_update()
        ).scalar_one()
        if as_utc(current) != as_utc(body.expected_updated_at):
            raise HTTPException(status.HTTP_409_CONFLICT, EXAM_CHANGED_ELSEWHERE)
    before = svc.locked_fields(exam)
    svc.apply_exam(db, ctx.user, exam, body)
    db.flush()
    if svc.locked_fields(exam) != before and sessions.exam_has_started_sittings(db, exam.id):
        # Candidates must all sit the same exam under the same conditions.
        db.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "a candidate has already started this exam, so its questions, marking, time "
            "limit and safeguards can no longer change; the title, window and pass mark can",
        )
    resynced = sessions.sync_safeguards(db, exam)
    _audit(db, ctx, "exam.updated", "exam", exam.id, sittings_to_agree_again=resynced)
    db.commit()
    return svc.exam_out(db, exam)


@router.post("/exams/{exam_id}/use-latest-questions", response_model=ExamOut)
def use_latest_questions(
    exam_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> ExamOut:
    """Move the exam to the newest version of each of its questions. Editing a question
    never changes an exam by itself; this is the explicit step that does."""
    exam = _exam(db, ctx, exam_id)
    if exam.archived_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is archived")
    if sessions.exam_has_started_sittings(db, exam.id):
        raise HTTPException(status.HTTP_409_CONFLICT, "a candidate has already started this exam")
    moved = svc.refresh_pins(db, exam)
    if moved:
        db.flush()
        _audit(db, ctx, "exam.questions_updated", "exam", exam.id, moved=moved)
        db.commit()
        db.refresh(exam)
    return svc.exam_out(db, exam)


@router.post("/exams/{exam_id}/archive", response_model=ExamOut)
def archive_exam(
    exam_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> ExamOut:
    exam = _exam(db, ctx, exam_id)
    if exam.archived_at is None:
        exam.archived_at = utcnow()
        _audit(db, ctx, "exam.archived", "exam", exam.id)
        db.commit()
    return svc.exam_out(db, exam)
