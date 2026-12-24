"""Read models for staff: the live-board row, the timeline and the candidate report."""

from __future__ import annotations

import csv
import io
import uuid
from datetime import datetime
from typing import Any

from email_validator import EmailNotValidError, validate_email
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import utcnow
from app.models import (
    Candidate,
    EvidenceItem,
    Exam,
    ExamAnswer,
    ExamException,
    ExamRecording,
    ExamResult,
    ExamReview,
    ExamSession,
    Interview,
    Job,
    Organization,
    SessionEvent,
)
from app.models.enums import ConsentAction, QuestionKind
from app.schemas.exams import (
    MAX_IMPORT_ROWS,
    CandidateRowOut,
    EventOut,
    EvidenceOut,
    ExamRecordingOut,
    PeriodOut,
    ReportOut,
    ReportQuestionOut,
    SittingRowOut,
)
from app.services import exam_labels, exam_marking, exam_periods, exam_recordings, exam_runtime
from app.services import exam_sessions as sessions
from app.services.email import latest_email
from app.services.exam_runtime import WORTH_A_LOOK
from app.services.exam_sessions import ENDED, S
from app.services.interviews import agreement_in_force, latest_consent

DECISION_LABELS = {
    None: "Waiting for HR",
    "advance": "Advance",
    "hold": "On hold",
    "not_advance": "Do not advance",
}
# What the examiners are alerted to: a warning the candidate was shown, or leaving.
STRICT = ("warning_strict", "left_exam", "screen_share_stopped", "connection_lost", "others_seen")
WARNINGS = (*STRICT, "warning_focus")
FOCUS_EVENTS = ("page_hidden", "focus_lost", "fullscreen_left")
BLOCK_EVENTS = (
    "copy_blocked",
    "cut_blocked",
    "paste_blocked",
    "context_menu_blocked",
    "drop_blocked",
    "shortcut_blocked",
)


def event_out(ev: SessionEvent) -> EventOut:
    return EventOut(
        id=ev.id,
        type=ev.type,
        label=exam_labels.label(ev),
        at=ev.at,
        client_at=ev.client_at,
        details=dict(ev.details or {}),
        notable=ev.type in WORTH_A_LOOK,
    )


def events_of(db: Session, session_id: uuid.UUID) -> list[SessionEvent]:
    """In the order of record: server time, then insertion."""
    return list(
        db.scalars(
            select(SessionEvent)
            .where(SessionEvent.session_id == session_id)
            .order_by(SessionEvent.at, SessionEvent.id)
        )
    )


def review_of(db: Session, session_id: uuid.UUID) -> ExamReview | None:
    return db.scalar(select(ExamReview).where(ExamReview.session_id == session_id))


def row(db: Session, es: ExamSession, now: datetime | None = None) -> SittingRowOut:
    now = now or utcnow()
    iv = db.get(Interview, es.interview_id)
    exam = db.get(Exam, es.exam_id)
    if iv is None or exam is None:
        raise RuntimeError("exam session without its assessment")
    cand = iv.candidate
    sg = sessions.safeguards_of(exam)
    events = events_of(db, es.id)
    last = events[-1] if events else None
    notable = [e for e in events if e.type in WORTH_A_LOOK]
    chip = exam_labels.chip(es, notable[-1].at if notable else None, now)

    rec = latest_consent(db, iv.id)
    if rec is None:
        consent = "pending"
    elif rec.action == ConsentAction.DECLINED:
        consent = "declined"
    elif rec.action == ConsentAction.WITHDRAWN:
        consent = "withdrawn"
    else:
        consent = "agreed" if agreement_in_force(rec, iv) else "pending"

    waived = es.exceptions or {}
    has_photo = (
        db.scalar(
            select(EvidenceItem.id)
            .where(EvidenceItem.session_id == es.id, EvidenceItem.kind == "id_photo")
            .limit(1)
        )
        is not None
    )
    took_photo = any(e.type == "identity_photo" for e in events)
    if not sg.identity:
        identity = "not_used"
    elif "identity" in waived:
        identity = "waived"
    else:
        identity = "taken" if has_photo or took_photo else "pending"

    share_events = [e.type for e in events if e.type.startswith("screen_share_")]
    if not sg.screen_share:
        screen = "not_used"
    elif "screen_share" in waived:
        screen = "waived"
    elif es.state in ENDED:
        screen = "ended" if share_events else "pending"
    elif not share_events or share_events[-1] == "screen_share_refused":
        screen = "pending"
    elif share_events[-1] == "screen_share_stopped":
        screen = "stopped"
    else:
        screen = "sharing"

    fs = [e.type for e in events if e.type in ("fullscreen_left", "fullscreen_entered")]
    if not sg.fullscreen:
        fullscreen = "not_used"
    elif es.state not in (S.ACTIVE, S.INTERRUPTED):
        fullscreen = "unknown"
    else:
        fullscreen = "out" if fs and fs[-1] == "fullscreen_left" else "in"

    if es.state in (S.ACTIVE, S.INTERRUPTED):
        connection = "lost" if es.connection_lost else "ok"
    else:
        connection = "none"

    result = db.scalar(select(ExamResult).where(ExamResult.session_id == es.id))
    review = review_of(db, es.id)
    invitation = latest_email(db, iv.id, "exam_invitation")
    clock = exam_runtime.clock(es, now)
    return SittingRowOut(
        session_id=es.id,
        interview_id=iv.id,
        code=es.code,
        candidate_id=cand.id,
        candidate_name=cand.full_name,
        candidate_email=cand.email,
        state=str(es.state),
        chip=chip,
        chip_label=exam_labels.CHIPS[chip],
        consent=consent,
        email_approval=(
            "not_used" if not sg.email_approval else "approved" if es.approved_at else "pending"
        ),
        identity=identity,
        identity_result=review.identity_result if review else None,
        screen_share=screen,
        fullscreen=fullscreen,
        connection=connection,
        focus_changes=sum(1 for e in events if e.type in FOCUS_EVENTS),
        blocked_attempts=sum(
            int((e.details or {}).get("count", 1)) for e in events if e.type in BLOCK_EVENTS
        ),
        needs_examiner=bool(clock["needs_examiner"]),
        away_reason=clock["away_reason"] if es.state in (S.ACTIVE, S.INTERRUPTED) else None,
        away_until=clock["away_until"] if es.state in (S.ACTIVE, S.INTERRUPTED) else None,
        termination=es.termination if es.state == S.TERMINATED else None,
        resit_requested_at=es.resit_requested_at,
        resit_note=es.resit_note,
        resit_session_id=es.resit_session_id,
        resit_of_id=es.resit_of_id,
        last_event=event_out(last) if last else None,
        strict_warnings=sum(1 for e in events if e.type in STRICT),
        alerts=[event_out(e) for e in events if e.type in WARNINGS][-5:],
        invitation_email=str(invitation.status) if invitation else None,
        started_at=es.started_at,
        deadline_at=clock["deadline_at"]
        if es.state in (S.ACTIVE, S.INTERRUPTED)
        else es.deadline_at,
        ended_at=es.ended_at,
        percent=result.percent if result else None,
        above_pass_mark=result.above_pass_mark if result else None,
        awaiting_marking=result.awaiting_marking if result else 0,
        decision=review.decision if review else None,
    )


def rows(db: Session, exam_id: uuid.UUID) -> list[SittingRowOut]:
    now = utcnow()
    out = [
        row(db, es, now)
        for es in db.scalars(
            select(ExamSession)
            .where(ExamSession.exam_id == exam_id)
            .order_by(ExamSession.created_at)
        )
    ]
    return out


def report(db: Session, es: ExamSession) -> ReportOut:
    exam = sessions.exam_of(db, es)
    job = db.get(Job, exam.job_id)
    org = db.get(Organization, es.org_id)
    result = db.scalar(select(ExamResult).where(ExamResult.session_id == es.id))
    review = review_of(db, es.id)
    answers = {
        a.position: a for a in db.scalars(select(ExamAnswer).where(ExamAnswer.session_id == es.id))
    }
    # Marks a person awarded for written answers, with who awarded them.
    answer_marks = {m.position: m for m in exam_marking.marking(db, es).marks}
    questions: list[ReportQuestionOut] = []
    served = es.served or []
    open_ms = (result.timing or {}).get("open_ms", []) if result else []
    if served:
        for i, (q, v) in enumerate(zip(served, exam_runtime._versions(db, es), strict=True)):
            order: list[int] = q["options"]
            a = answers.get(i)
            chosen = None
            if a is not None and a.option_index is not None:
                chosen = order.index(a.option_index)
            written = v.kind is QuestionKind.WRITTEN
            # A choice question always stores its correct option; a written one never does.
            correct = None if v.correct_index is None else order.index(v.correct_index)
            m = answer_marks.get(i)
            questions.append(
                ReportQuestionOut(
                    position=i,
                    topic=v.topic,
                    kind=v.kind,
                    stem=v.stem,
                    options=[] if written else [v.options[j] for j in order],
                    chosen=chosen,
                    # A written question has no correct option to point at.
                    correct=correct,
                    marks=exam.marks_per_question or v.marks,
                    open_ms=int(open_ms[i]) if i < len(open_ms) else 0,
                    changes=a.changes if a else 0,
                    written_answer=a.text if written and a is not None else None,
                    guidance=v.guidance if written else "",
                    awarded_marks=m.awarded_marks if m else None,
                    mark_note=m.note if m else "",
                    marked_by=m.marked_by if m else "",
                    marked_at=m.marked_at if m else None,
                )
            )
    result_out: dict[str, Any] | None = None
    if result is not None:
        result_out = {
            "correct": result.correct,
            "wrong": result.wrong,
            "unanswered": result.unanswered,
            "marks": result.marks,
            "minus_marks": result.minus_marks,
            "total_marks": result.total_marks,
            "percent": result.percent,
            "above_pass_mark": result.above_pass_mark,
            "awaiting_marking": result.awaiting_marking,
            "written_total_marks": result.written_total_marks,
            # While written answers are unmarked the paper is only part marked, so there is
            # no pass label to give yet.
            "pass_label": (
                "Awaiting marking"
                if result.awaiting_marking
                else "Above pass mark"
                if result.above_pass_mark
                else "Below pass mark"
            ),
            "per_topic": result.per_topic,
            "timing": result.timing,
            "marked_at": result.marked_at.isoformat(),
        }
    evidence = [
        EvidenceOut(id=e.id, kind=e.kind, captured_at=e.captured_at, size_bytes=e.size_bytes)
        for e in db.scalars(
            select(EvidenceItem)
            .where(EvidenceItem.session_id == es.id)
            .order_by(EvidenceItem.captured_at)
        )
    ]
    exceptions = [
        {"check": x.check, "reason": x.reason, "at": x.created_at.isoformat()}
        for x in db.scalars(
            select(ExamException)
            .where(ExamException.session_id == es.id)
            .order_by(ExamException.created_at)
        )
    ]
    decision = review.decision if review else None
    events = events_of(db, es.id)
    recs = db.scalars(
        select(ExamRecording)
        .where(ExamRecording.session_id == es.id)
        .order_by(ExamRecording.started_at)
    )
    return ReportOut(
        row=row(db, es),
        exam_id=exam.id,
        exam_title=exam.title,
        job_title=job.title if job else "",
        org_name=org.name if org else "",
        duration_minutes=exam.duration_minutes,
        pass_mark_percent=exam.pass_mark_percent,
        negative_marks=exam.negative_marks,
        question_count=len(served) or exam_question_count(exam),
        result=result_out,
        questions=questions,
        events=[event_out(e) for e in events],
        recordings=[ExamRecordingOut.model_validate(r) for r in recs],
        recording_retention_days=exam_recordings.KEEP_DAYS,
        periods=[
            PeriodOut.model_validate(
                {
                    "group": p.group,
                    "label": p.label,
                    "start": p.start,
                    "end": p.end,
                    "strong": p.strong,
                }
            )
            for p in exam_periods.periods(events, es.started_at, es.ended_at or utcnow())
        ],
        evidence=evidence,
        evidence_retention_days=get_settings().evidence_retention_days,
        exceptions=exceptions,
        notes=review.notes if review else "",
        decision=decision,
        decision_label=DECISION_LABELS[decision],
        identity_note=review.identity_note if review else "",
    )


def exam_question_count(exam: Exam) -> int:
    if exam.questions:
        return len(exam.questions)
    return sum((exam.per_topic or {}).values())


# ------------------------------------------------------------------ candidate CSV


def parse_candidates_csv(db: Session, org_id: uuid.UUID, content: str) -> list[CandidateRowOut]:
    """Check a candidate CSV (columns: name, email, position). Nothing is written.

    An address already in the organisation is reported as "existing" and left untouched; the
    same address twice in the file is an error on the second row."""
    reader = csv.DictReader(io.StringIO(content.lstrip("﻿")))
    header = [(h or "").strip().lower() for h in (reader.fieldnames or [])]
    name_col = next((c for c in ("name", "full_name") if c in header), None)
    if name_col is None or "email" not in header:
        raise ValueError("the file needs the columns: name, email (and optionally position)")
    pos_col = next((c for c in ("position", "applied_position") if c in header), None)
    existing = {
        email.lower(): cid
        for cid, email in db.execute(
            select(Candidate.id, Candidate.email).where(
                Candidate.org_id == org_id, Candidate.erased_at.is_(None)
            )
        )
    }
    seen: dict[str, int] = {}
    out: list[CandidateRowOut] = []
    for line, raw in enumerate(reader, start=2):
        cell = {
            (k or "").strip().lower(): (v or "").strip()
            for k, v in raw.items()
            if isinstance(v, str)
        }
        if not any(cell.values()):
            continue
        if len(out) >= MAX_IMPORT_ROWS:
            raise ValueError(f"a file can hold at most {MAX_IMPORT_ROWS} candidates")
        name, email = cell.get(name_col, ""), cell.get("email", "")
        position = cell.get(pos_col, "") if pos_col else ""
        errors: list[str] = []
        if not name:
            errors.append("name: missing")
        elif len(name) > 200:
            errors.append("name: longer than 200 characters")
        if len(position) > 200:
            errors.append("position: longer than 200 characters")
        normalised = ""
        try:
            normalised = validate_email(email, check_deliverability=False).normalized.lower()
        except EmailNotValidError:
            errors.append("email: not a valid address")
        if normalised:
            if normalised in seen:
                errors.append(f"email: the same address is on line {seen[normalised]}")
            else:
                seen[normalised] = line
        status = "error" if errors else "existing" if normalised in existing else "new"
        out.append(
            CandidateRowOut(
                row=line,
                status=status,
                errors=errors,
                full_name=name[:200],
                email=normalised or email[:320],
                applied_position=position[:200],
                candidate_id=existing.get(normalised) if status == "existing" else None,
            )
        )
    if not out:
        raise ValueError("the file has no candidates")
    return out
