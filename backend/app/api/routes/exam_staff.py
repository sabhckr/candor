"""Running exams, for HR and admins: candidates, invitations, the live board, exceptions,
evidence, reports and exports. Organisation-scoped and role-checked on the server; every
sensitive action is written to the audit log."""

from __future__ import annotations

import asyncio
import contextlib
import functools
import logging
import secrets
import threading
import uuid
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    HR_ROLES,
    STAFF_COOKIE,
    StaffContext,
    rate_limit,
    require_roles,
    staff_from_token,
)
from app.core.config import get_settings
from app.core.db import as_utc, get_db, utcnow
from app.core.security import constant_time_equals
from app.models import (
    Candidate,
    EvidenceItem,
    Exam,
    ExamRecording,
    ExamReview,
    ExamSession,
    Interview,
    SessionEvent,
)
from app.models.enums import ActorType, RecordingStatus
from app.realtime.bus import bus
from app.realtime.exam_bus import publish_exam
from app.realtime.hub import in_db
from app.schemas.exams import (
    AddTimeIn,
    AnswerMarkIn,
    AssignIn,
    AssignOut,
    CandidateImportIn,
    CandidateImportOut,
    EventOut,
    ExceptionIn,
    FocusIn,
    IdentityReviewIn,
    LinkOut,
    ReasonIn,
    ReportOut,
    ResitIn,
    ReviewIn,
    RoomTokenOut,
    SittingRowOut,
)
from app.services import (
    audit,
    evidence,
    exam_board,
    exam_marking,
    exam_recordings,
    exam_reports,
    exam_runtime,
    livekit,
    recordings,
)
from app.services import exam_sessions as sessions
from app.services.categories import check_wording
from app.services.email import queue_email, refuse_if_just_sent
from app.services.exam_sessions import PRE_START, S
from app.services.interviews import issue_invitation

log = logging.getLogger("candor.exams")
router = APIRouter(prefix="/api", tags=["exam sittings"])
HR = Depends(require_roles(*HR_ROLES))

NOT_BUILT = (
    "This exam uses safeguards that are not in this build yet ({what}). Switch them off in "
    "the exam's settings before inviting candidates."
)


RECORDING_NEEDS_ROOM = (
    "The camera recording uses the live exam room's camera. Switch on the live exam room in "
    "the exam's settings before inviting candidates."
)

NO_ROOM_SERVER = (
    "This exam uses the live exam room, and no media server is set up for this Candor yet. "
    "Ask your administrator to set CANDOR_LIVEKIT_URL, CANDOR_LIVEKIT_API_KEY and "
    "CANDOR_LIVEKIT_API_SECRET, or switch the live room off in the exam's settings."
)


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "not found")


def _exam(db: Session, ctx: StaffContext, exam_id: uuid.UUID) -> Exam:
    exam = db.get(Exam, exam_id)
    if exam is None or exam.org_id != ctx.user.org_id:
        raise _not_found()
    return exam


def _sitting(db: Session, ctx: StaffContext, session_id: uuid.UUID) -> ExamSession:
    es = db.get(ExamSession, session_id)
    if es is None or es.org_id != ctx.user.org_id:
        raise _not_found()
    return es


def _audit(db: Session, ctx: StaffContext, es: ExamSession, action: str, **d: Any) -> None:
    audit.record(
        db,
        org_id=es.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action=action,
        target_type="exam_session",
        target_id=es.id,
        details=dict(d),
    )


# ------------------------------------------------------------------ candidates


@router.post(
    "/candidates/import",
    response_model=CandidateImportOut,
    dependencies=[Depends(rate_limit("candidate-import", 20))],
)
def import_candidates(
    body: CandidateImportIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> CandidateImportOut:
    """Check a CSV of candidates (name, email, position) and show every row. With `confirm`,
    create the new ones, but only when no row has an error."""
    try:
        rows = exam_board.parse_candidates_csv(db, ctx.user.org_id, body.content)
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from None
    invalid = sum(1 for r in rows if r.status == "error")
    imported = 0
    if body.confirm:
        if invalid:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "fix the rows with errors before importing"
            )
        for r in rows:
            if r.status != "new":
                continue
            cand = Candidate(
                org_id=ctx.user.org_id,
                full_name=r.full_name,
                email=r.email,
                applied_position=r.applied_position or None,
            )
            db.add(cand)
            db.flush()
            r.candidate_id = cand.id
            imported += 1
        audit.record(
            db,
            org_id=ctx.user.org_id,
            actor_type=ActorType.USER,
            actor_id=ctx.user.id,
            action="candidates.imported",
            target_type="organization",
            target_id=ctx.user.org_id,
            details={"count": imported},
        )
        db.commit()
    return CandidateImportOut(
        rows=rows,
        new=sum(1 for r in rows if r.status == "new"),
        existing=sum(1 for r in rows if r.status == "existing"),
        invalid=invalid,
        imported=imported,
        candidate_ids=[r.candidate_id for r in rows if r.candidate_id is not None],
    )


# ------------------------------------------------------------------ assigning and inviting


def _check_built(exam: Exam) -> None:
    sg = sessions.safeguards_of(exam)
    missing = []
    if sg.helper:
        missing.append("the desktop app-check helper")
    if missing:
        raise HTTPException(status.HTTP_409_CONFLICT, NOT_BUILT.format(what=" and ".join(missing)))
    if sg.camera_evidence == "video" and not sg.group_room:
        raise HTTPException(status.HTTP_409_CONFLICT, RECORDING_NEEDS_ROOM)
    if sg.group_room and not livekit.configured():
        raise HTTPException(status.HTTP_409_CONFLICT, NO_ROOM_SERVER)


@router.post("/exams/{exam_id}/assign", response_model=AssignOut)
def assign_exam(
    exam_id: uuid.UUID, body: AssignIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> AssignOut:
    """Give candidates a sitting of this exam and, unless told not to, email each one their
    private link. A candidate who already has a sitting is left as they are."""
    exam = _exam(db, ctx, exam_id)
    if exam.archived_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is archived")
    _check_built(exam)
    if exam.closes_at is not None and as_utc(exam.closes_at) <= utcnow():
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam has closed")
    ids = list(dict.fromkeys(body.candidate_ids))
    found = {
        c.id: c
        for c in db.scalars(
            select(Candidate).where(
                Candidate.org_id == ctx.user.org_id,
                Candidate.id.in_(ids),
                Candidate.erased_at.is_(None),
            )
        )
    }
    if len(found) != len(ids):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown candidate")
    assigned = already = queued = 0
    for cid in ids:
        es, created = sessions.assign(db, exam, found[cid], ctx.user)
        if not created:
            already += 1
            continue
        assigned += 1
        if body.send_invitations:
            iv = db.get(Interview, es.interview_id)
            if iv is not None:
                queue_email(db, interview=iv, template="exam_invitation", created_by=ctx.user.id)
                queued += 1
    db.commit()
    return AssignOut(assigned=assigned, already_assigned=already, emails_queued=queued)


@router.get("/exams/{exam_id}/sittings", response_model=list[SittingRowOut])
def list_sittings(
    exam_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> list[SittingRowOut]:
    """The live board's rows, and the results list. Any sort by score is a sorting aid, not
    a decision."""
    exam = _exam(db, ctx, exam_id)
    return exam_board.rows(db, exam.id)


@router.post("/exam-sittings/{session_id}/invite", response_model=SittingRowOut)
def send_invitation(
    session_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> SittingRowOut:
    """Email a fresh private link. Sending a new link stops the earlier one working."""
    es = _sitting(db, ctx, session_id)
    if es.state not in PRE_START:
        raise HTTPException(status.HTTP_409_CONFLICT, "this sitting has already started or ended")
    iv = db.get(Interview, es.interview_id)
    if iv is None:
        raise _not_found()
    refuse_if_just_sent(db, iv.id, "exam_invitation")
    queue_email(db, interview=iv, template="exam_invitation", created_by=ctx.user.id)
    db.commit()
    return exam_board.row(db, es)


@router.post("/exam-sittings/{session_id}/link", response_model=LinkOut, status_code=201)
def create_link(
    session_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> LinkOut:
    """A private link to hand over by another channel. Shown once; earlier links stop."""
    es = _sitting(db, ctx, session_id)
    if es.state not in PRE_START:
        raise HTTPException(status.HTTP_409_CONFLICT, "this sitting has already started or ended")
    iv = db.get(Interview, es.interview_id)
    if iv is None:
        raise _not_found()
    inv, token = issue_invitation(db, iv, ctx.user)
    db.commit()
    base = get_settings().public_web_url.rstrip("/")
    return LinkOut(url=f"{base}/join#{token}", expires_at=inv.expires_at)


# ------------------------------------------------------------------ the live exam room


@router.get("/exam-room/status")
def room_status(ctx: StaffContext = HR) -> dict[str, bool]:
    """Whether a media server is set up, so the exam settings can say so up front."""
    return {"available": livekit.configured()}


@router.post(
    "/exams/{exam_id}/room-token",
    response_model=RoomTokenOut,
    dependencies=[Depends(rate_limit("room-token", 30))],
)
def staff_room_token(
    exam_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> RoomTokenOut:
    """Join the live exam room to supervise. Receive-only and hidden from candidates. Every
    join is written to the audit log."""
    exam = _exam(db, ctx, exam_id)
    if exam.archived_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is archived")
    if not sessions.safeguards_of(exam).group_room:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam does not use the live room")
    if not livekit.configured():
        raise HTTPException(status.HTTP_409_CONFLICT, NO_ROOM_SERVER)
    token = livekit.examiner_token(exam.id, ctx.user.id)
    audit.record(
        db,
        org_id=exam.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="exam.room_joined",
        target_type="exam",
        target_id=exam.id,
    )
    db.commit()
    return RoomTokenOut(
        url=get_settings().livekit_url or "",
        token=token,
        candidate_prefix=livekit.CANDIDATE_PREFIX,
    )


@router.post(
    "/exams/{exam_id}/room/focus",
    status_code=204,
    dependencies=[Depends(rate_limit("room-focus", 120))],
)
def room_focus(
    exam_id: uuid.UUID, body: FocusIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> None:
    """An examiner opened one candidate in the live room, or switched on their sound in the
    grid. Audited, either way."""
    exam = _exam(db, ctx, exam_id)
    es = _sitting(db, ctx, body.session_id)
    if es.exam_id != exam.id:
        raise _not_found()
    _audit(
        db, ctx, es, "exam.room_candidate_heard" if body.listen else "exam.room_candidate_opened"
    )
    db.commit()


# ------------------------------------------------------------------ examiner actions


@router.post("/exam-sittings/{session_id}/resit", response_model=SittingRowOut)
def give_resit(
    session_id: uuid.UUID, body: ResitIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> SittingRowOut:
    """Give a new, separate sitting to a candidate whose sitting the 10-second return rule
    ended. The ended sitting and its record stay unchanged. Optionally emails the new link."""
    es = _sitting(db, ctx, session_id)
    check_wording(body.reason, what="the reason")
    # The same check as giving any sitting: nothing that cannot run is handed out.
    _check_built(sessions.exam_of(db, es))
    new = sessions.grant_resit(db, es, ctx.user, body.reason)
    if body.send_invitation:
        iv = db.get(Interview, new.interview_id)
        if iv is not None:
            queue_email(db, interview=iv, template="exam_invitation", created_by=ctx.user.id)
    db.commit()
    return exam_board.row(db, new)


@router.post("/exam-sittings/{session_id}/exception", response_model=SittingRowOut)
def allow_exception(
    session_id: uuid.UUID, body: ExceptionIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> SittingRowOut:
    es = _sitting(db, ctx, session_id)
    sessions.allow_exception(db, es, ctx.user, body.check, body.reason)
    db.commit()
    return exam_board.row(db, es)


@router.post("/exam-sittings/{session_id}/allow-continue", response_model=SittingRowOut)
def allow_continue(
    session_id: uuid.UUID, body: ReasonIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> SittingRowOut:
    """Let a paused exam continue after its pause allowance ran out. The candidate still has
    to share their screen again; this only removes the block."""
    es = _sitting(db, ctx, session_id)
    if es.state != S.INTERRUPTED:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not paused")
    es.continue_allowed = True
    sessions.record_event(db, es, "continue_allowed")
    _audit(db, ctx, es, "exam.continue_allowed", reason=body.reason)
    sessions.notify(db, es, "exam_clock_changed")
    db.commit()
    return exam_board.row(db, es)


@router.post("/exam-sittings/{session_id}/add-time", response_model=SittingRowOut)
def add_time(
    session_id: uuid.UUID, body: AddTimeIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> SittingRowOut:
    """Give time back after an honest technical problem. Audited with its reason."""
    es = _sitting(db, ctx, session_id)
    exam_runtime.add_time(db, es, body.minutes)
    _audit(db, ctx, es, "exam.time_added", minutes=body.minutes, reason=body.reason)
    db.commit()
    return exam_board.row(db, es)


@router.post("/exam-sittings/{session_id}/revoke", response_model=SittingRowOut)
def revoke(
    session_id: uuid.UUID, body: ReasonIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> SittingRowOut:
    es = _sitting(db, ctx, session_id)
    sessions.revoke(db, es, ctx.user, body.reason)
    db.commit()
    return exam_board.row(db, es)


def _review(db: Session, es: ExamSession) -> ExamReview:
    review = exam_board.review_of(db, es.id)
    if review is None:
        review = ExamReview(session_id=es.id)
        db.add(review)
        db.flush()
    return review


@router.post("/exam-sittings/{session_id}/identity-review", response_model=ReportOut)
def identity_review(
    session_id: uuid.UUID,
    body: IdentityReviewIn,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> ReportOut:
    """A person's comparison of the identity photo with the candidate. Never automatic."""
    es = _sitting(db, ctx, session_id)
    # Same rule as interview notes: describe what was seen, not the person.
    # Checked only when the note changes, so a note saved before this rule existed does not
    # block recording the result.
    earlier = exam_board.review_of(db, es.id)
    if body.note != (earlier.identity_note if earlier else ""):
        check_wording(body.note, what="notes")
    review = _review(db, es)
    review.identity_result = body.result
    review.identity_note = body.note
    review.identity_by = ctx.user.id
    review.identity_at = review.updated_at = utcnow()
    _audit(db, ctx, es, "exam.identity_reviewed", result=body.result)
    sessions.notify(db, es)
    db.commit()
    return exam_board.report(db, es)


@router.post("/exam-sittings/{session_id}/answer-mark", response_model=ReportOut)
def mark_written_answer(
    session_id: uuid.UUID,
    body: AnswerMarkIn,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> ReportOut:
    """Marks a person awards for one written answer. The server never awards these: it
    cannot judge a written answer, so until every one is marked the result stays
    incomplete. The note follows the same rule as other staff notes."""
    es = _sitting(db, ctx, session_id)
    earlier = exam_marking.marks_of(db, es).get(body.position)
    if body.note != (earlier.note if earlier else ""):
        check_wording(body.note, what="notes")
    exam_marking.award(db, ctx.user, es, body)
    _audit(
        db,
        ctx,
        es,
        "exam.answer_marked",
        position=body.position,
        awarded_marks=body.awarded_marks,
    )
    sessions.notify(db, es)
    db.commit()
    return exam_board.report(db, es)


@router.put("/exam-sittings/{session_id}/review", response_model=ReportOut)
def save_review(
    session_id: uuid.UUID, body: ReviewIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> ReportOut:
    """HR notes and the decision. The decision is only ever set here, by a person."""
    es = _sitting(db, ctx, session_id)
    # Checked only when the notes change: an older note that the rule would now refuse must
    # not stop HR from changing the decision. It is checked the next time it is edited.
    earlier = exam_board.review_of(db, es.id)
    if body.notes != (earlier.notes if earlier else ""):
        check_wording(body.notes, what="notes")
    review = _review(db, es)
    review.notes = body.notes
    if body.decision != review.decision:
        review.decision = body.decision
        review.decided_by = ctx.user.id if body.decision else None
        review.decided_at = utcnow() if body.decision else None
        _audit(db, ctx, es, "exam.decision_recorded", decision=body.decision)
    review.updated_at = utcnow()
    sessions.notify(db, es)
    db.commit()
    return exam_board.report(db, es)


# ------------------------------------------------------------------ timeline, report, evidence


@router.get("/exam-sittings/{session_id}/timeline", response_model=list[EventOut])
def timeline(
    session_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> list[EventOut]:
    es = _sitting(db, ctx, session_id)
    return [exam_board.event_out(e) for e in exam_board.events_of(db, es.id)]


@router.get("/exam-sittings/{session_id}", response_model=ReportOut)
def get_report(
    session_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> ReportOut:
    es = _sitting(db, ctx, session_id)
    _audit(db, ctx, es, "exam.report_viewed")
    db.commit()
    return exam_board.report(db, es)


@router.get("/exam-evidence/{evidence_id}")
def view_evidence(
    evidence_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> Response:
    """A snapshot or identity photo, decrypted for an authorised viewer. Every view is
    written to the audit log before the image is returned."""
    item = db.get(EvidenceItem, evidence_id)
    if item is None or item.org_id != ctx.user.org_id:
        raise _not_found()
    try:
        data = evidence.read(item)
    except (OSError, ValueError):
        raise HTTPException(status.HTTP_410_GONE, "this image is no longer available") from None
    audit.record(
        db,
        org_id=item.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="evidence.viewed",
        target_type="evidence",
        target_id=item.id,
        details={"kind": item.kind, "session_id": str(item.session_id)},
    )
    db.commit()
    return Response(
        data,
        media_type=item.mime_type,
        headers={"Cache-Control": "no-store", "Content-Disposition": "inline"},
    )


@router.get("/exam-recordings/{recording_id}/media")
def recording_media(
    recording_id: uuid.UUID,
    request: Request,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> Response:
    """The exam recording, decrypted a range at a time. Each time it is opened is written to
    the audit log before anything is returned."""
    rec = db.get(ExamRecording, recording_id)
    if rec is None or rec.org_id != ctx.user.org_id:
        raise _not_found()
    if rec.status != RecordingStatus.READY or rec.storage_key is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "recording is not ready")
    try:
        size = recordings.plaintext_size(rec.storage_key)
    except OSError:
        raise HTTPException(status.HTTP_410_GONE, "this recording is no longer available") from None
    part = recordings.parse_range(request.headers.get("range"), size)
    if part is None:
        raise HTTPException(status.HTTP_416_RANGE_NOT_SATISFIABLE, "bad range")
    if part.start == 0:
        es = _sitting(db, ctx, rec.session_id)
        _audit(db, ctx, es, "exam.recording_viewed", recording_id=str(rec.id))
        db.commit()
    data = recordings.read_range(exam_recordings.ref(rec), rec.storage_key, part.start, part.end)
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(len(data)),
        "Cache-Control": "private, no-store",
    }
    if part.partial:
        headers["Content-Range"] = f"bytes {part.start}-{part.start + len(data) - 1}/{size}"
    return Response(
        content=data,
        status_code=206 if part.partial else 200,
        media_type=rec.mime_type.split(";")[0],
        headers=headers,
    )


@router.get("/exam-sittings/{session_id}/export.{fmt}")
def export_report(
    session_id: uuid.UUID, fmt: str, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> Response:
    es = _sitting(db, ctx, session_id)
    rep = exam_board.report(db, es)
    try:
        data, media = exam_reports.render(rep, fmt)
    except exam_reports.Unavailable as exc:
        raise HTTPException(status.HTTP_501_NOT_IMPLEMENTED, str(exc)) from None
    except KeyError:
        raise _not_found() from None
    _audit(db, ctx, es, "exam.report_exported", format=fmt)
    db.commit()
    name = f"candor-exam-{es.code}.{fmt}"
    return Response(
        data,
        media_type=media,
        headers={
            "Cache-Control": "no-store",
            "Content-Disposition": f'attachment; filename="{name}"',
        },
    )


@router.get("/exams/{exam_id}/results.xlsx")
def export_results(
    exam_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> Response:
    exam = _exam(db, ctx, exam_id)
    try:
        data = exam_reports.results_xlsx(exam.title, exam_board.rows(db, exam.id))
    except exam_reports.Unavailable as exc:
        raise HTTPException(status.HTTP_501_NOT_IMPLEMENTED, str(exc)) from None
    audit.record(
        db,
        org_id=exam.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="exam.results_exported",
        target_type="exam",
        target_id=exam.id,
    )
    db.commit()
    return Response(
        data,
        media_type=exam_reports.XLSX,
        headers={
            "Cache-Control": "no-store",
            "Content-Disposition": 'attachment; filename="candor-exam-results.xlsx"',
        },
    )


# ------------------------------------------------------------------ live board socket


@router.websocket("/ws/exam-board/{exam_id}")
async def board_socket(ws: WebSocket, exam_id: uuid.UUID) -> None:
    """Pushes a sitting's row whenever it changes. Same handshake as the interview room:
    allowed Origin, staff cookie, then the CSRF token as the first message."""
    origin = ws.headers.get("origin")
    if origin is None or origin.rstrip("/") not in get_settings().allowed_origins:
        await ws.close(code=1008)
        return
    cookies = dict(ws.cookies)

    def auth(db: Session) -> tuple[str, uuid.UUID, uuid.UUID] | None:
        ctx = staff_from_token(db, cookies.get(STAFF_COOKIE))
        exam = db.get(Exam, exam_id)
        if ctx is None or exam is None or exam.org_id != ctx.user.org_id:
            return None
        if ctx.user.role not in HR_ROLES:
            return None
        return ctx.session.csrf_token, ctx.user.org_id, ctx.user.id

    ident = await in_db(auth)
    if ident is None:
        await ws.close(code=1008)
        return
    csrf, org_id, user_id = ident
    await ws.accept()
    try:
        hello = await asyncio.wait_for(ws.receive_json(), timeout=10)
    except (TimeoutError, WebSocketDisconnect, ValueError, KeyError):
        with contextlib.suppress(Exception):
            await ws.close(code=1008)
        return
    supplied = hello.get("csrf") if isinstance(hello, dict) else None
    if not isinstance(supplied, str) or not constant_time_equals(supplied, csrf):
        await ws.close(code=1008)
        return
    peer = "staff-" + secrets.token_urlsafe(6)

    def load(db: Session, session_id: str) -> dict[str, Any] | None:
        try:
            es = db.get(ExamSession, uuid.UUID(session_id))
        except ValueError:
            return None
        if es is None or es.org_id != org_id or es.exam_id != exam_id:
            return None
        return exam_board.row(db, es).model_dump(mode="json")

    def in_this_exam(db: Session, interview_id: str) -> uuid.UUID | None:
        try:
            iv_id = uuid.UUID(interview_id)
        except ValueError:
            return None
        es = sessions.session_for(db, iv_id)
        return iv_id if es is not None and es.exam_id == exam_id and es.org_id == org_id else None

    # Sittings this examiner is watching right now, with the ids the audit entries carry.
    # Every start and stop is written to the audit log: who watched which candidate's
    # screen, and when. A sitting is added only after its "started" entry was saved, so a
    # "stopped" entry always has a matching start.
    watching: dict[uuid.UUID, tuple[uuid.UUID, uuid.UUID]] = {}

    def _audit_watch(
        db: Session, session_id: uuid.UUID, candidate_id: uuid.UUID, action: str, how: str = ""
    ) -> None:
        audit.record(
            db,
            org_id=org_id,
            actor_type=ActorType.USER,
            actor_id=user_id,
            action=action,
            target_type="exam_session",
            target_id=session_id,
            details={"candidate_id": str(candidate_id), **({"how": how} if how else {})},
        )
        db.commit()

    def start_watch(db: Session, iv_id: uuid.UUID) -> tuple[uuid.UUID, uuid.UUID] | None:
        """Write the "started" entry, if there is a screen to watch: the exam is running and
        the candidate's last screen-share event says they are sharing. Otherwise nothing is
        logged and nothing is sent to the candidate, so the log never claims a screen was
        watched when none was shown."""
        es = sessions.session_for(db, iv_id)
        iv = db.get(Interview, iv_id)
        if es is None or iv is None or es.state != S.ACTIVE:
            return None
        last = db.scalar(
            select(SessionEvent.type)
            .where(SessionEvent.session_id == es.id, SessionEvent.type.like("screen_share_%"))
            .order_by(SessionEvent.id.desc())
            .limit(1)
        )
        if last not in ("screen_share_started", "screen_share_resumed", "screen_share_restarted"):
            return None
        _audit_watch(db, es.id, iv.candidate_id, "exam.screen_watch_started")
        return es.id, iv.candidate_id

    def stop_watch(iv_id: uuid.UUID, how: str) -> None:
        """Write the "stopped" entry and tell the candidate's page, so its "being watched"
        notice goes away even when the examiner's browser simply closed. Always called off
        the event loop (a worker thread): the audit write waits for a lock that other
        activity in the organisation also takes, and must never hold up other live
        interviews and exams while it waits."""
        ids = watching.pop(iv_id, None)
        if ids is None:
            return
        gen = get_db()
        db = next(gen)
        try:
            _audit_watch(db, ids[0], ids[1], "exam.screen_watch_stopped", how)
        except Exception:
            log.exception("could not record the end of a screen watch")
        finally:
            db.close()
        publish_exam(
            exam_id,
            iv_id,
            {"type": "rtc", "from": peer, "to": "candidate", "data": {"kind": "stop"}},
        )

    async with bus.subscribe(exam_id) as sub:
        await ws.send_json(
            {"type": "welcome", "peer": peer, "ice_servers": get_settings().ice_servers}
        )

        async def outbound() -> None:
            while True:
                ev = await sub.queue.get()
                if ev.get("type") == "rtc":
                    if ev.get("to") == peer:
                        await ws.send_json(ev)
                    continue
                sid = ev.get("session_id")
                if isinstance(sid, str):
                    row = await in_db(functools.partial(load, session_id=sid))
                    if row is not None:
                        await ws.send_json({"type": "row", "row": row, "event": ev.get("type")})

        task = asyncio.create_task(outbound())
        try:
            while True:
                msg = await ws.receive_json()
                # WebRTC signalling to one candidate, to watch their shared screen live.
                if isinstance(msg, dict) and msg.get("type") == "rtc":
                    target = msg.get("interview_id")
                    data = msg.get("data")
                    if not isinstance(target, str) or not isinstance(data, dict):
                        continue
                    if len(str(data)) > 20_000:
                        continue
                    iv_id = await in_db(functools.partial(in_this_exam, interview_id=target))
                    if iv_id is None:
                        continue
                    kind = data.get("kind")
                    if kind == "stop":
                        await asyncio.to_thread(stop_watch, iv_id, "examiner stopped")
                        continue
                    if kind == "watch" and iv_id not in watching:
                        # Audited before the request reaches the candidate's page. If the
                        # entry cannot be saved, or there is no screen to watch, the
                        # request goes no further.
                        try:
                            ids = await in_db(functools.partial(start_watch, iv_id=iv_id))
                        except Exception:  # noqa: BLE001 (refuse the watch; keep the board alive)
                            log.exception("could not record the start of a screen watch")
                            ids = None
                        if ids is None:
                            await ws.send_json(
                                {"type": "watch_refused", "interview_id": str(iv_id)}
                            )
                            continue
                        watching[iv_id] = ids
                    elif iv_id not in watching:
                        continue  # no signalling without an audited watch
                    publish_exam(
                        exam_id,
                        iv_id,
                        {"type": "rtc", "from": peer, "to": "candidate", "data": data},
                    )
        except (WebSocketDisconnect, ValueError, RuntimeError):
            pass
        finally:
            task.cancel()
            # The socket is being torn down, where an awaited call can be cancelled before
            # the entry is written. A plain thread is neither awaited nor on the event loop.
            for iv_id in list(watching):
                threading.Thread(
                    target=stop_watch, args=(iv_id, "examiner disconnected"), daemon=True
                ).start()
