"""Question bank and exam rules: versioning, CSV import, exam assembly and totals."""

from __future__ import annotations

import csv
import io
import uuid
from collections import Counter
from dataclasses import dataclass

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import delete as sql_delete
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.core.db import utcnow
from app.models import (
    Exam,
    ExamQuestion,
    ExamSession,
    Job,
    Question,
    QuestionVersion,
    User,
)
from app.models.enums import QuestionKind, QuestionSelection
from app.schemas.exams import (
    MAX_IMPORT_ROWS,
    MAX_OPTIONS,
    ExamIn,
    ExamOut,
    ExamQuestionOut,
    ExamSummaryOut,
    ImportRowOut,
    QuestionIn,
    QuestionOut,
    Safeguards,
)

# ------------------------------------------------------------------ questions


def versions_in_use(db: Session, org_id: uuid.UUID, version_ids: set[uuid.UUID]) -> set[uuid.UUID]:
    """Which of these question versions something still points at: pinned to an exam, or
    served to a candidate in a sitting. A version in use can never be deleted."""
    if not version_ids:
        return set()
    used = set(
        db.scalars(
            select(ExamQuestion.question_version_id).where(
                ExamQuestion.question_version_id.in_(version_ids)
            )
        )
    )
    # `served` is a JSON list of what each sitting was actually asked, which is the only
    # record for an exam that draws its questions by topic rather than pinning them. There
    # is no portable way to look inside it in SQL, so the lists are read and compared here.
    # Only this org's sittings: another org's can hold none of its questions, and reading
    # every sitting ever taken would be a full scan of the table on every delete.
    wanted = {str(v) for v in version_ids}
    sittings = db.scalars(
        select(ExamSession.served)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .where(Exam.org_id == org_id)
    )
    for served in sittings:
        for item in served or []:
            got = item.get("version_id")
            if got in wanted:
                used.add(uuid.UUID(got))
    return used


@dataclass(frozen=True)
class DeletedQuestion:
    """A question that is gone. Its row no longer exists, so what the audit log needs is
    read off it while it still does."""

    id: uuid.UUID
    topic: str


def delete_questions(
    db: Session, org_id: uuid.UUID, question_ids: list[uuid.UUID]
) -> tuple[list[DeletedQuestion], list[Question]]:
    """Take questions out of the bank, and say which were deleted and which were archived.

    A question nobody has sat is deleted outright, versions and all: nothing points at it,
    so nothing is lost. One that an exam pins or a candidate was served is archived
    instead, because a past exam and its report must keep what was actually asked. Ids
    that are not this org's, or not questions at all, are ignored.
    """
    if not question_ids:
        return [], []
    questions = list(
        db.scalars(select(Question).where(Question.org_id == org_id, Question.id.in_(question_ids)))
    )
    if not questions:
        return [], []
    mine = {q.id for q in questions}

    # Archive every one of them first, and commit that, before deciding what can be deleted
    # outright. An exam that draws its questions by topic only ever draws un-archived ones
    # (`exam_runtime._draw`), so once this is committed no sitting that has not already
    # started can be served any of these questions. Without it, a sitting starting at the
    # same moment as this delete could write a `served` list pointing at a version that the
    # check below had already decided nothing pointed at, and every later read of that
    # sitting -- the candidate's paper, the board, its report -- would fail on a version
    # that is no longer there.
    now = utcnow()
    for q in questions:
        if q.archived_at is None:
            q.archived_at = now
            q.updated_at = now
    db.commit()

    versions = list(
        db.scalars(select(QuestionVersion).where(QuestionVersion.question_id.in_(mine)))
    )
    used_versions = versions_in_use(db, org_id, {v.id for v in versions})
    used_questions = {v.question_id for v in versions if v.id in used_versions}

    # Read off what the audit log needs before the rows go, and hand back plain values:
    # after the delete there is nothing left for the ORM to read these from.
    deleted = [
        DeletedQuestion(id=q.id, topic=q.topic) for q in questions if q.id not in used_questions
    ]
    archived = [q for q in questions if q.id in used_questions]

    if deleted:
        gone = {q.id for q in deleted}
        if db.bind is not None and db.bind.dialect.name == "postgresql":
            # The append-only guard on question_versions lets a delete through only while
            # this is set, and only for this transaction. Nothing above it has changed: the
            # versions being removed were just checked to have nothing pointing at them.
            db.execute(text("SET LOCAL candor.delete_unused_questions = 'on'"))
        db.execute(sql_delete(QuestionVersion).where(QuestionVersion.question_id.in_(gone)))
        db.execute(sql_delete(Question).where(Question.id.in_(gone)))
    return deleted, archived


def current_version(q: Question) -> QuestionVersion:
    for v in q.versions:
        if v.version == q.version:
            return v
    raise RuntimeError(f"question {q.id} has no version {q.version}")


def question_out(q: Question) -> QuestionOut:
    v = current_version(q)
    return QuestionOut(
        id=q.id,
        version_id=v.id,
        version=v.version,
        topic=v.topic,
        kind=v.kind,
        difficulty=v.difficulty,
        stem=v.stem,
        options=list(v.options),
        correct_index=v.correct_index,
        guidance=v.guidance,
        max_words=v.max_words,
        time_limit_seconds=v.time_limit_seconds,
        marks=v.marks,
        archived=q.archived_at is not None,
        created_at=q.created_at,
        updated_at=q.updated_at,
    )


def _version(q: Question, number: int, body: QuestionIn, user: User) -> QuestionVersion:
    return QuestionVersion(
        question_id=q.id,
        version=number,
        topic=body.topic,
        kind=body.kind,
        difficulty=body.difficulty,
        stem=body.stem,
        options=list(body.options),
        correct_index=body.correct_index,
        guidance=body.guidance,
        max_words=body.max_words,
        time_limit_seconds=body.time_limit_seconds,
        marks=body.marks,
        created_by=user.id,
    )


def create_question(db: Session, user: User, body: QuestionIn) -> Question:
    q = Question(
        org_id=user.org_id,
        topic=body.topic,
        kind=body.kind,
        difficulty=body.difficulty,
        version=1,
        created_by=user.id,
    )
    db.add(q)
    db.flush()
    db.add(_version(q, 1, body, user))
    db.flush()
    db.refresh(q)
    return q


def revise_question(db: Session, user: User, q: Question, body: QuestionIn) -> bool:
    """Add a new version if anything changed. Earlier versions are never edited, so exams
    and sessions that pinned them keep the wording they used. Returns whether it changed."""
    v = current_version(q)
    same = (
        v.topic == body.topic
        and v.kind == body.kind
        and v.difficulty == body.difficulty
        and v.stem == body.stem
        and list(v.options) == list(body.options)
        and v.correct_index == body.correct_index
        and v.guidance == body.guidance
        and v.max_words == body.max_words
        and v.time_limit_seconds == body.time_limit_seconds
        and v.marks == body.marks
    )
    if same:
        return False
    q.version += 1
    q.topic = body.topic
    q.kind = body.kind
    q.difficulty = body.difficulty
    q.updated_at = utcnow()
    db.add(_version(q, q.version, body, user))
    db.flush()
    db.refresh(q)
    return True


# ------------------------------------------------------------------ CSV import

CSV_COLUMNS = (
    "topic",
    "kind",
    "difficulty",
    "marks",
    "stem",
    *(f"option_{i}" for i in range(1, MAX_OPTIONS + 1)),
    "correct",
    "guidance",
    "max_words",
    "time_limit_seconds",
)
# Always needed. A file without a `kind` column holds choice questions only, so it still
# needs the option and correct columns and gets the same message as before.
REQUIRED_COLUMNS = ("topic", "stem")
CHOICE_COLUMNS = ("option_1", "option_2", "correct")


def _row_errors(exc: ValidationError) -> list[str]:
    out: list[str] = []
    for e in exc.errors():
        field = ".".join(str(p) for p in e["loc"])
        msg = e["msg"].removeprefix("Value error, ")
        out.append(f"{field}: {msg}" if field else msg)
    return out


def _key(topic: str, stem: str) -> tuple[str, str]:
    return (topic.strip().casefold(), " ".join(stem.split()).casefold())


def parse_questions_csv(db: Session, org_id: uuid.UUID, content: str) -> list[ImportRowOut]:
    """Check every row of a question CSV. Nothing is written.

    Columns: topic, kind (choice / written, optional, default choice), difficulty (easy /
    medium / hard, optional), marks (optional, default 1), stem.

    Choice questions: option_1 … option_6 (at least two) and correct, the number of the
    correct option. Written questions: no options and no correct answer; guidance (the mark
    scheme, optional) and max_words (an optional word limit) instead.
    """
    reader = csv.DictReader(io.StringIO(content.lstrip("﻿")))
    header = [h.strip().lower() for h in (reader.fieldnames or [])]
    required = REQUIRED_COLUMNS if "kind" in header else (*REQUIRED_COLUMNS, *CHOICE_COLUMNS)
    missing = [c for c in required if c not in header]
    if missing:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"the file is missing these columns: {', '.join(missing)}",
        )
    existing = {
        _key(topic, stem)
        for topic, stem in db.execute(
            select(QuestionVersion.topic, QuestionVersion.stem)
            .join(Question, Question.id == QuestionVersion.question_id)
            .where(
                Question.org_id == org_id,
                Question.archived_at.is_(None),
                QuestionVersion.version == Question.version,
            )
        )
    }
    seen: dict[tuple[str, str], int] = {}
    rows: list[ImportRowOut] = []
    for line, raw in enumerate(reader, start=2):
        if len(rows) >= MAX_IMPORT_ROWS:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                f"a file can hold at most {MAX_IMPORT_ROWS} questions",
            )
        cell = {
            (k or "").strip().lower(): (v or "").strip()
            for k, v in raw.items()
            if isinstance(v, str)
        }
        if not any(cell.values()):
            continue  # blank line
        errors: list[str] = []
        kind_text = (cell.get("kind") or "choice").lower()
        if kind_text not in {k.value for k in QuestionKind}:
            errors.append("kind: write either choice or written")
        written = kind_text == QuestionKind.WRITTEN
        options = [cell.get(f"option_{i}", "") for i in range(1, MAX_OPTIONS + 1)]
        while options and not options[-1]:
            options.pop()
        if any(not o for o in options):
            errors.append("options: fill the options in order, without gaps")
        correct: int | None = None
        if written:
            # A written question has no correct answer; `correct` is left out, not zero.
            if cell.get("correct"):
                errors.append("correct: a written question has no correct option")
        else:
            try:
                correct = int(cell.get("correct", ""))
            except ValueError:
                errors.append("correct: give the number of the correct option, for example 2")
        max_words: int | None = None
        if cell.get("max_words"):
            try:
                max_words = int(cell["max_words"])
            except ValueError:
                errors.append("max_words: must be a whole number")
        seconds: int | None = None
        if cell.get("time_limit_seconds"):
            try:
                seconds = int(cell["time_limit_seconds"])
            except ValueError:
                errors.append("time_limit_seconds: must be a whole number of seconds")
        marks = 1
        if cell.get("marks"):
            try:
                marks = int(cell["marks"])
            except ValueError:
                errors.append("marks: must be a whole number")
        question: QuestionIn | None = None
        if not errors and (written or correct is not None):
            try:
                question = QuestionIn.model_validate(
                    {
                        "topic": cell.get("topic", ""),
                        "kind": kind_text,
                        "difficulty": (cell.get("difficulty") or "medium").lower(),
                        "stem": cell.get("stem", ""),
                        "options": [] if written else options,
                        "correct_index": None if correct is None else correct - 1,
                        "guidance": cell.get("guidance", "") if written else "",
                        "max_words": max_words,
                        "time_limit_seconds": seconds,
                        "marks": marks,
                    }
                )
            except ValidationError as exc:
                errors.extend(_row_errors(exc))
        if question is not None:
            key = _key(question.topic, question.stem)
            if key in seen:
                errors.append(f"the same question is on line {seen[key]}")
            elif key in existing:
                errors.append("this question is already in the question bank")
            else:
                seen[key] = line
        rows.append(
            ImportRowOut(
                row=line, ok=not errors, errors=errors, question=None if errors else question
            )
        )
    if not rows:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "the file has no questions")
    return rows


# ------------------------------------------------------------------ exams


def topic_counts(db: Session, org_id: uuid.UUID) -> dict[str, int]:
    """Active questions per topic."""
    return {
        topic: int(n)
        for topic, n in db.execute(
            select(Question.topic, func.count())
            .where(Question.org_id == org_id, Question.archived_at.is_(None))
            .group_by(Question.topic)
            .order_by(Question.topic)
        )
    }


def apply_exam(db: Session, user: User, exam: Exam, body: ExamIn) -> None:
    """Validate `body` against the caller's organisation and write it onto `exam`."""
    job = db.get(Job, body.job_id)
    if job is None or job.org_id != user.org_id:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown role")
    pinned: list[QuestionVersion] = []
    if body.selection == QuestionSelection.FIXED:
        found = {
            q.id: q
            for q in db.scalars(
                select(Question).where(
                    Question.org_id == user.org_id, Question.id.in_(body.question_ids)
                )
            )
        }
        # Same message for "missing" and "another organisation's", so ids cannot be probed.
        if len(found) != len(body.question_ids):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown question")
        keep = {eq.version.question_id: eq.version for eq in exam.questions}
        for qid in body.question_ids:
            q = found[qid]
            if qid in keep:
                # Already in this exam: keep the version it pinned until HR re-adds it.
                pinned.append(keep[qid])
                continue
            if q.archived_at is not None:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_CONTENT, "an archived question cannot be added"
                )
            pinned.append(current_version(q))
    else:
        available = topic_counts(db, user.org_id)
        for topic, wanted in body.per_topic.items():
            have = available.get(topic, 0)
            if have < wanted:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_CONTENT,
                    f"topic {topic!r} has {have} questions, fewer than the {wanted} asked for",
                )
    exam.job_id = job.id
    exam.title = body.title
    exam.duration_minutes = body.duration_minutes
    exam.opens_at = body.opens_at
    exam.closes_at = body.closes_at
    exam.pass_mark_percent = body.pass_mark_percent
    exam.marks_per_question = body.marks_per_question
    exam.negative_marks = body.negative_marks
    exam.selection = body.selection
    exam.per_topic = dict(body.per_topic)
    exam.shuffle_questions = body.shuffle_questions
    exam.shuffle_options = body.shuffle_options
    exam.safeguards = body.safeguards.model_dump(mode="json")
    exam.updated_at = utcnow()
    exam.questions = [
        ExamQuestion(question_version_id=v.id, position=i) for i, v in enumerate(pinned)
    ]


def locked_fields(exam: Exam) -> dict[str, object]:
    """What may not change once a candidate has started the exam."""
    return {
        "duration": exam.duration_minutes,
        "marks_per_question": exam.marks_per_question,
        "negative_marks": exam.negative_marks,
        "selection": str(exam.selection),
        "per_topic": dict(exam.per_topic or {}),
        "shuffle": (exam.shuffle_questions, exam.shuffle_options),
        "safeguards": dict(exam.safeguards or {}),
        "questions": [str(q.question_version_id) for q in exam.questions],
    }


def refresh_pins(db: Session, exam: Exam) -> int:
    """Move a fixed-list exam to the latest version of each question. Returns how many moved."""
    moved = 0
    for eq in list(exam.questions):
        q = eq.version.question
        latest = current_version(q)
        if latest.id != eq.question_version_id:
            exam.questions.remove(eq)
            exam.questions.append(ExamQuestion(question_version_id=latest.id, position=eq.position))
            moved += 1
    if moved:
        exam.updated_at = utcnow()
    return moved


def _totals(db: Session, exam: Exam) -> tuple[int, int | None]:
    """(question count, total marks or None when sessions can differ)."""
    if exam.selection == QuestionSelection.FIXED:
        n = len(exam.questions)
        if exam.marks_per_question is not None:
            return n, n * exam.marks_per_question
        return n, sum(eq.version.marks for eq in exam.questions)
    n = sum(exam.per_topic.values())
    if exam.marks_per_question is not None:
        return n, n * exam.marks_per_question
    # Each question carries its own marks: the total is fixed only if, within every topic
    # drawn from, all active questions are worth the same.
    marks_by_topic: dict[str, Counter[int]] = {}
    for topic, marks in db.execute(
        select(QuestionVersion.topic, QuestionVersion.marks)
        .join(Question, Question.id == QuestionVersion.question_id)
        .where(
            Question.org_id == exam.org_id,
            Question.archived_at.is_(None),
            QuestionVersion.version == Question.version,
            Question.topic.in_(list(exam.per_topic)),
        )
    ):
        marks_by_topic.setdefault(topic, Counter())[int(marks)] += 1
    total = 0
    for topic, wanted in exam.per_topic.items():
        kinds = marks_by_topic.get(topic, Counter())
        if len(kinds) != 1:
            return n, None
        total += wanted * next(iter(kinds))
    return n, total


def exam_summary(db: Session, exam: Exam) -> ExamSummaryOut:
    job = db.get(Job, exam.job_id)
    count, total = _totals(db, exam)
    return ExamSummaryOut(
        id=exam.id,
        title=exam.title,
        job_id=exam.job_id,
        job_title=job.title if job else "",
        duration_minutes=exam.duration_minutes,
        opens_at=exam.opens_at,
        closes_at=exam.closes_at,
        pass_mark_percent=exam.pass_mark_percent,
        marks_per_question=exam.marks_per_question,
        negative_marks=exam.negative_marks,
        selection=exam.selection,
        per_topic=dict(exam.per_topic or {}),
        shuffle_questions=exam.shuffle_questions,
        shuffle_options=exam.shuffle_options,
        safeguards=Safeguards.model_validate(exam.safeguards or {}),
        question_count=count,
        total_marks=total,
        archived=exam.archived_at is not None,
        created_at=exam.created_at,
        updated_at=exam.updated_at,
    )


def exam_out(db: Session, exam: Exam) -> ExamOut:
    questions = []
    for eq in exam.questions:
        v = eq.version
        q = v.question
        questions.append(
            ExamQuestionOut(
                question_id=q.id,
                version_id=v.id,
                version=v.version,
                position=eq.position,
                topic=v.topic,
                difficulty=v.difficulty,
                stem=v.stem,
                marks=exam.marks_per_question or v.marks,
                is_latest=v.version == q.version,
                archived=q.archived_at is not None,
            )
        )
    return ExamOut(**exam_summary(db, exam).model_dump(), questions=questions)
