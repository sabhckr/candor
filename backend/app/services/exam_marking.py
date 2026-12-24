"""Marking written exam answers.

The server cannot mark a written answer: there is nothing to compare it against. Every
written answer is marked by a person, and until all of them are, the sitting's result is
explicitly incomplete rather than a lower score. Nothing here ever awards marks on its own.
"""

from __future__ import annotations

import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.db import utcnow
from app.models import ExamAnswerMark, ExamSession, QuestionVersion, User
from app.models.enums import QuestionKind
from app.schemas.exams import AnswerMarkIn, AnswerMarkOut, MarkingOut
from app.services import exam_runtime
from app.services import exam_sessions as sessions


def _served_versions(db: Session, es: ExamSession) -> list[QuestionVersion]:
    return exam_runtime._versions(db, es)


def written_positions(db: Session, es: ExamSession) -> list[int]:
    """Positions in this sitting's paper that are answered in writing."""
    return [i for i, v in enumerate(_served_versions(db, es)) if v.kind is QuestionKind.WRITTEN]


def marks_of(db: Session, es: ExamSession) -> dict[int, ExamAnswerMark]:
    return {
        m.position: m
        for m in db.scalars(select(ExamAnswerMark).where(ExamAnswerMark.session_id == es.id))
    }


def _marker_names(db: Session, marks: dict[int, ExamAnswerMark]) -> dict[uuid.UUID, str]:
    ids = {m.marked_by for m in marks.values()}
    if not ids:
        return {}
    return {u.id: u.full_name for u in db.scalars(select(User).where(User.id.in_(ids)))}


def marking(db: Session, es: ExamSession) -> MarkingOut:
    positions = written_positions(db, es)
    marks = marks_of(db, es)
    names = _marker_names(db, marks)
    done = [p for p in positions if p in marks]
    return MarkingOut(
        written_questions=len(positions),
        marked=len(done),
        awaiting_marking=len(positions) - len(done),
        marks=[
            AnswerMarkOut(
                position=p,
                awarded_marks=marks[p].awarded_marks,
                note=marks[p].note,
                marked_by=names.get(marks[p].marked_by, ""),
                marked_at=marks[p].marked_at,
                updated_at=marks[p].updated_at,
            )
            for p in done
        ],
    )


def max_marks_at(db: Session, es: ExamSession, position: int) -> int:
    """What the question at `position` is worth in this exam."""
    exam = sessions.exam_of(db, es)
    version = _served_versions(db, es)[position]
    return exam.marks_per_question or version.marks


def award(db: Session, user: User, es: ExamSession, body: AnswerMarkIn) -> ExamAnswerMark:
    """Record what a person awarded for one written answer, and bring the sitting's result
    up to date. Raises if the sitting has not ended or the question is not a written one."""
    if es.ended_at is None:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "this sitting has not finished, so there is nothing to mark"
        )
    served = es.served or []
    if not 0 <= body.position < len(served):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown question")
    if body.position not in written_positions(db, es):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "this question is marked by the server, so it cannot be marked by hand",
        )
    worth = max_marks_at(db, es, body.position)
    if body.awarded_marks > worth:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"this question is worth {worth} mark{'s' if worth != 1 else ''}, "
            f"so {body.awarded_marks:g} is more than it can score",
        )
    mark = db.scalar(
        select(ExamAnswerMark).where(
            ExamAnswerMark.session_id == es.id, ExamAnswerMark.position == body.position
        )
    )
    if mark is None:
        mark = ExamAnswerMark(
            session_id=es.id,
            position=body.position,
            awarded_marks=body.awarded_marks,
            note=body.note,
            marked_by=user.id,
        )
        db.add(mark)
    else:
        mark.awarded_marks = body.awarded_marks
        mark.note = body.note
        mark.marked_by = user.id
        mark.updated_at = utcnow()
    db.flush()
    # Re-marking folds the new marks into the stored result; it never marks a written
    # answer, so a sitting still waiting on one stays incomplete.
    exam_runtime.mark(db, es)
    return mark
