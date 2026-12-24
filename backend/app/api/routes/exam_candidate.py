"""The candidate's side of a written exam.

Order of the steps: open the link, read the conditions, agree or decline, approve by email,
identity photo, device check, full screen and screen share, the exam, submit, monitoring
ends. Two gates protect "nothing before consent":

1. Until the candidate has agreed (and approved by email where the exam uses it), no route
   here accepts a photo, a device result, an event, a heartbeat or a snapshot.
2. Between approval and Start, only the one-off steps the agreement lists are accepted,
   each sent by the candidate's own click. Continuous recording (events, heartbeat,
   snapshots) is accepted only while the exam is running.
"""

from __future__ import annotations

import asyncio
import contextlib
import uuid
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Request,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    CANDIDATE_COOKIE,
    candidate_from_token,
    get_candidate_session,
    rate_limit,
)
from app.core.config import get_settings
from app.core.db import as_utc, get_db
from app.core.ratelimit import get_limiter
from app.core.security import constant_time_equals
from app.models import (
    CandidateSession,
    DeviceCheck,
    EvidenceItem,
    ExamRecording,
    ExamSession,
    Interview,
)
from app.models.enums import AssessmentKind, RecordingStatus
from app.realtime.bus import bus
from app.realtime.exam_bus import publish_exam
from app.realtime.hub import in_db
from app.schemas.exams import (
    AnswerIn,
    ApprovalInfoOut,
    ApprovalResultOut,
    AwayIn,
    BackIn,
    ClientEventsIn,
    ExamDeviceCheckIn,
    ExamPortalOut,
    ExamRecordingOut,
    PaperOut,
    RecordingStart,
    ResitRequestIn,
    RoomTokenOut,
    ScreenIn,
    TokenIn,
)
from app.services import evidence, exam_recordings, exam_runtime, livekit, recordings
from app.services import exam_sessions as sessions
from app.services.email import latest_email, refuse_if_just_sent
from app.services.exam_sessions import ENDED, RUNNING, ApprovalError, S
from app.services.interviews import latest_device_check
from app.services.notice import NOTICE_BODY, required_scopes_for

router = APIRouter(prefix="/api", tags=["candidate exam"])


def _sitting(sess: CandidateSession, db: Session) -> tuple[Interview, ExamSession]:
    iv = sess.interview
    if iv.kind != AssessmentKind.EXAM:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "this invitation is not for an exam")
    return iv, sessions.require_session(db, iv)


def _limit(scope: str, key: uuid.UUID, limit: int, window: int = 60) -> None:
    if not get_limiter().hit(f"{scope}:{key}", limit, window):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS, "too many requests; please wait a moment"
        )


def _portal(db: Session, iv: Interview, es: ExamSession) -> ExamPortalOut:
    s = get_settings()
    exam = sessions.exam_of(db, es)
    sg = sessions.safeguards_of(exam)
    steps = ["conditions"]
    if sg.email_approval:
        steps.append("email_approval")
    if sg.identity:
        steps.append("identity")
    steps.append("device_check")
    if sg.fullscreen or sg.screen_share:
        steps.append("screen")
    steps += ["exam", "received"]
    check = latest_device_check(db, iv.id)
    approval = latest_email(db, iv.id, "exam_approval")
    started = es.started_at is not None
    reason = None
    if es.state in ENDED:
        reason = {
            S.COMPLETED: "time_up" if es.submitted_at is None else "submitted",
            S.SUBMITTED: "submitted",
            S.EXPIRED: "time_up" if started else "not_started",
            S.WITHDRAWN: "withdrawn",
            S.REVOKED: "revoked",
            S.TERMINATED: "left_exam",
        }[es.state]
    return ExamPortalOut(
        state=str(es.state),
        exam_title=exam.title,
        org_name=iv.org.name,
        candidate_name=iv.candidate.full_name,
        duration_minutes=exam.duration_minutes,
        question_count=len(es.served or []) or _count(exam),
        opens_at=exam.opens_at,
        closes_at=exam.closes_at,
        safeguards=sg,
        steps=steps,
        # The watermark code appears only once the exam is about to run.
        code=es.code if es.state in (S.READY, *RUNNING) else None,
        approval_email=str(approval.status) if approval else None,
        device_missing=list((check.results or {}).get("missing", [])) if check else [],
        waived=sorted((es.exceptions or {}).keys()),
        clock=_jsonable(exam_runtime.clock(es)) if es.state in RUNNING else None,
        heartbeat_seconds=s.exam_heartbeat_seconds,
        pause_allowance_seconds=s.exam_pause_allowance_seconds,
        received=started and es.state in (S.SUBMITTED, S.EXPIRED, S.COMPLETED),
        ended_reason=reason,
        ice_servers=s.ice_servers if sg.screen_share and es.state in RUNNING else [],
        exit_grace_seconds=exam_runtime.EXIT_GRACE_SECONDS,
        termination=es.termination if es.state == S.TERMINATED else None,
        resit_requested_at=es.resit_requested_at,
        resit_given=es.resit_session_id is not None,
    )


def _count(exam: Any) -> int:
    return len(exam.questions) or sum((exam.per_topic or {}).values())


def _jsonable(clock: dict[str, Any]) -> dict[str, Any]:
    return {k: (as_utc(v).isoformat() if hasattr(v, "isoformat") else v) for k, v in clock.items()}


# ------------------------------------------------------------------ portal


@router.get("/candidate/exam", response_model=ExamPortalOut)
def portal(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> ExamPortalOut:
    iv, es = _sitting(sess, db)
    sessions.on_viewed(db, es)
    exam_runtime.enforce(db, es)
    db.commit()
    return _portal(db, iv, es)


# ------------------------------------------------------------------ email approval


@router.post("/candidate/exam/approval/send", response_model=ExamPortalOut)
def send_approval(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> ExamPortalOut:
    """Send a new approval link. Earlier links stop working. Rate-limited per sitting."""
    iv, es = _sitting(sess, db)
    if es.state != S.AWAITING_AUTHORIZATION:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not waiting for approval")
    sessions.require_agreement(db, iv)
    refuse_if_just_sent(db, iv.id, "exam_approval")
    _limit("approval-send", es.id, get_settings().approval_resend_per_hour, 3600)
    sessions.send_approval_email(db, es)
    db.commit()
    return _portal(db, iv, es)


def _conditions(iv: Interview) -> list[dict[str, str]]:
    needed = required_scopes_for(iv.setup_checks)
    return [
        {"title": c["title"], "what": c["what"]}
        for c in NOTICE_BODY["categories"]
        if c["key"] in needed
    ]


def _approval_error(exc: ApprovalError) -> HTTPException:
    return HTTPException(
        status.HTTP_410_GONE, {"message": exc.reason, "can_resend": exc.can_resend}
    )


def _same_candidate(request: Request, db: Session, iv: Interview) -> None:
    """An approval link belongs to one candidate and one sitting. Opened in a browser that
    is signed in to a different candidate's invitation, it is refused."""
    other = candidate_from_token(db, request.cookies.get(CANDIDATE_COOKIE))
    if other is not None and other.interview_id != iv.id:
        raise HTTPException(
            status.HTTP_403_FORBIDDEN, "this approval link belongs to a different invitation"
        )


def _origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if origin is not None and origin not in get_settings().allowed_origins:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "origin not allowed")


@router.post(
    "/public/exam-approval/check",
    response_model=ApprovalInfoOut,
    dependencies=[Depends(rate_limit("approval-check", 30))],
)
def approval_check(
    body: TokenIn, request: Request, db: Session = Depends(get_db)
) -> ApprovalInfoOut:
    """Show what is about to be approved. Does not use the link up."""
    _origin(request)
    try:
        _row, iv, es = sessions.find_approval(db, body.token)
    except ApprovalError as exc:
        db.rollback()
        raise _approval_error(exc) from None
    _same_candidate(request, db, iv)
    exam = sessions.exam_of(db, es)
    db.rollback()
    return ApprovalInfoOut(
        exam_title=exam.title,
        org_name=iv.org.name,
        candidate_name=iv.candidate.full_name,
        conditions=_conditions(iv),
    )


@router.post(
    "/public/exam-approval/approve",
    response_model=ApprovalResultOut,
    dependencies=[Depends(rate_limit("approval-approve", 30))],
)
def approval_approve(
    body: TokenIn, request: Request, db: Session = Depends(get_db)
) -> ApprovalResultOut:
    """Use the one-time link: the sitting moves on, and the link never works again."""
    _origin(request)
    try:
        _row, iv, _es = sessions.find_approval(db, body.token)
        _same_candidate(request, db, iv)
        es = sessions.approve(db, body.token)
    except ApprovalError as exc:
        db.rollback()
        raise _approval_error(exc) from None
    db.commit()
    return ApprovalResultOut(approved=True, next_step=str(es.state))


# ------------------------------------------------------------------ identity, device, screen


async def _image(request: Request) -> bytes:
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > evidence.MAX_IMAGE_BYTES:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "the image is too large")
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > evidence.MAX_IMAGE_BYTES:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "the image is too large")
    if evidence.sniff(bytes(data)) is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "send a JPEG, PNG or WebP image")
    return bytes(data)


@router.post("/candidate/exam/identity", response_model=ExamPortalOut)
async def identity_photo(
    request: Request, sess: CandidateSession = Depends(get_candidate_session)
) -> ExamPortalOut:
    """One still of the candidate holding photo ID, sent by their own click. A new photo
    replaces the earlier one. A person compares it later; nothing is matched automatically."""
    data = await _image(request)
    interview_id = sess.interview_id

    def work(db: Session) -> ExamPortalOut:
        iv = db.get(Interview, interview_id)
        if iv is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "not found")
        es = sessions.require_session(db, iv)
        if es.state != S.IDENTITY or not sessions.scope_on(iv, "exam_identity"):
            raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not at the identity step")
        sessions.require_agreement(db, iv)
        _limit("identity", es.id, 10, 3600)
        for old in db.scalars(
            select(EvidenceItem).where(
                EvidenceItem.session_id == es.id, EvidenceItem.kind == "id_photo"
            )
        ):
            with contextlib.suppress(OSError):
                (evidence._root() / old.storage_key).unlink(missing_ok=True)
            db.delete(old)
        evidence.store(db, es, "id_photo", data)
        sessions.record_event(db, es, "identity_photo")
        sessions.advance(db, es)
        db.commit()
        return _portal(db, iv, es)

    return await in_db(work)


@router.post("/candidate/exam/device-check", response_model=ExamPortalOut)
def device_check(
    body: ExamDeviceCheckIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ExamPortalOut:
    iv, es = _sitting(sess, db)
    if es.state != S.DEVICE_CHECK:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not at the device check")
    sessions.require_agreement(db, iv)
    _limit("device-check", es.id, 30, 3600)
    sessions.submit_device_check(db, es, iv, body.model_dump())
    db.commit()
    return _portal(db, iv, es)


@router.post("/candidate/exam/screen", response_model=ExamPortalOut)
def screen_shared(
    body: ScreenIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ExamPortalOut:
    """The candidate's browser reports that sharing started, and which surface it reports.
    A window or a tab is refused with an explanation; where the browser does not say which
    surface was chosen ("unknown"), that is recorded as such."""
    iv, es = _sitting(sess, db)
    if not sessions.scope_on(iv, "exam_screen_share"):
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam does not use screen sharing")
    sessions.require_agreement(db, iv)
    exam_runtime.enforce(db, es)
    # Under the 10-second return rule a stopped share does not pause the exam: the candidate
    # shares again while the countdown runs.
    restarting = (
        es.state == S.ACTIVE
        and exam_runtime.exit_rule_on(iv)
        and exam_runtime.screen_stopped_now(db, es)
    )
    if es.state not in (S.SCREEN_SHARE, S.INTERRUPTED) and not restarting:
        db.commit()
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not waiting for a screen")
    if body.surface in ("window", "browser"):
        sessions.record_event(db, es, "screen_share_refused", {"surface": body.surface})
        db.commit()
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "This exam needs your entire screen. You shared a window or a tab. Press Share "
            'again and choose "Entire screen".',
        )
    if es.state == S.SCREEN_SHARE:
        sessions.record_event(db, es, "screen_share_started", {"surface": body.surface})
        sessions.advance(db, es)
    elif restarting:
        sessions.record_event(db, es, "screen_share_restarted", {"surface": body.surface})
        sessions.notify(db, es)
    else:
        exam_runtime.resume(db, es, surface=body.surface)
    db.commit()
    return _portal(db, iv, es)


@router.post("/candidate/exam/screen/stopped", response_model=ExamPortalOut)
def screen_stopped(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> ExamPortalOut:
    iv, es = _sitting(sess, db)
    exam_runtime.enforce(db, es)
    if es.state == S.ACTIVE and exam_runtime.exit_rule_on(iv):
        if not exam_runtime.screen_stopped_now(db, es):
            sessions.record_event(db, es, "screen_share_stopped", {"paused": False})
        exam_runtime.mark_away(db, es, "screen_share")
    elif es.state == S.ACTIVE:
        exam_runtime.pause(db, es, "screen_share")
    elif es.state == S.READY and sessions.scope_on(iv, "exam_screen_share"):
        sessions.record_event(db, es, "screen_share_stopped")
        sessions.transition(db, es, S.SCREEN_SHARE)
    db.commit()
    return _portal(db, iv, es)


# ------------------------------------------------------------------ the exam


def _paper(db: Session, es: ExamSession) -> PaperOut:
    return PaperOut(
        questions=exam_runtime.paper_for_candidate(db, es),
        answers=exam_runtime.answers_for_candidate(db, es),
        written_answers=exam_runtime.written_answers_for_candidate(db, es),
        question_time_left_ms=exam_runtime.question_time_left(db, es),
        clock=_jsonable(exam_runtime.clock(es)),
    )


@router.post("/candidate/exam/start", response_model=PaperOut)
def start(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> PaperOut:
    """Start. The server sets the start time and the deadline; from here the activity
    record, the heartbeat and (if the exam uses them) snapshots begin."""
    iv, es = _sitting(sess, db)
    exam_runtime.start(db, es, iv)
    db.commit()
    return _paper(db, es)


@router.get("/candidate/exam/paper", response_model=PaperOut)
def paper(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> PaperOut:
    """The questions and this candidate's saved answers: what a refresh restores. While the
    exam is paused the questions are withheld."""
    _iv, es = _sitting(sess, db)
    exam_runtime.require_running(db, es)
    if es.state == S.INTERRUPTED or es.away_since is not None:
        return PaperOut(questions=[], answers={}, clock=_jsonable(exam_runtime.clock(es)))
    return _paper(db, es)


@router.post("/candidate/exam/answers", status_code=204)
def save_answer(
    body: AnswerIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> None:
    _iv, es = _sitting(sess, db)
    _limit("answers", es.id, get_settings().answer_saves_per_minute)
    exam_runtime.require_running(db, es)
    exam_runtime.save_answer(
        db, es, body.position, body.option, body.event_id, body.client_at, text=body.text
    )
    db.commit()


@router.post("/candidate/exam/events")
def ingest_events(
    body: ClientEventsIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> dict[str, int]:
    iv, es = _sitting(sess, db)
    _limit("events", es.id, get_settings().event_ingest_per_minute)
    exam_runtime.require_running(db, es)
    stored = 0
    for ev in body.events:
        if exam_runtime.ingest_event(
            db, es, iv, ev.type, dict(ev.details), ev.event_id, ev.client_at
        ):
            stored += 1
    db.commit()
    return {"stored": stored}


# ------------------------------------------------------------------ the 10-second return rule


def _require_rule(iv: Interview) -> None:
    if not exam_runtime.exit_rule_on(iv):
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam does not use the return rule")


def _clock_reply(es: ExamSession) -> dict[str, Any]:
    if es.state not in RUNNING:
        return {"state": str(es.state), "clock": None}
    return {"state": str(es.state), "clock": _jsonable(exam_runtime.clock(es))}


@router.post("/candidate/exam/away")
def left_exam(
    body: AwayIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """The candidate's page reports, at once, that the exam is no longer in front: full
    screen left, page hidden, focus lost, or a shared screen, camera or microphone stopped.
    The questions are hidden and the server's countdown starts."""
    iv, es = _sitting(sess, db)
    _require_rule(iv)
    _limit("away", es.id, 120)
    exam_runtime.require_running(db, es)
    exam_runtime.mark_away(
        db, es, body.reason, client_event_id=body.event_id, client_at=body.client_at
    )
    db.commit()
    return _clock_reply(es)


@router.post("/candidate/exam/back")
def returned(
    body: BackIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    """The candidate is back in the exam. In time, the questions return; too late, the
    sitting has already ended and the reply says so. After an absence that only warns, the
    questions return only once the candidate has confirmed the warning."""
    iv, es = _sitting(sess, db)
    _require_rule(iv)
    _limit("back", es.id, 120)
    exam_runtime.enforce(db, es)
    if es.state in RUNNING:
        exam_runtime.mark_back(
            db, es, client_event_id=body.event_id, acknowledged=body.acknowledged
        )
    db.commit()
    return _clock_reply(es)


@router.post("/candidate/exam/resit-request", response_model=ExamPortalOut)
def resit_request(
    body: ResitRequestIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ExamPortalOut:
    """Ask the hiring team for a new sitting after the return rule ended this one."""
    iv, es = _sitting(sess, db)
    _limit("resit-request", es.id, 5, 3600)
    sessions.request_resit(db, es, body.note)
    db.commit()
    return _portal(db, iv, es)


# ------------------------------------------------------------------ the live exam room


@router.post("/candidate/exam/room-token", response_model=RoomTokenOut)
def room_token(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> RoomTokenOut:
    """A short-lived token to send camera, microphone and screen to the live exam room. The
    token allows publishing only: the candidate receives nothing from the room."""
    iv, es = _sitting(sess, db)
    if not sessions.scope_on(iv, "exam_group_room"):
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam does not use the live room")
    sessions.require_agreement(db, iv)
    _limit("room-token", es.id, 30)
    exam_runtime.require_running(db, es)
    if not livekit.configured():
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "the live exam room is not available right now"
        )
    url = get_settings().livekit_url or ""
    return RoomTokenOut(url=url, token=livekit.candidate_token(es.exam_id, es.id))


@router.post("/candidate/exam/heartbeat")
def heartbeat(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> dict[str, Any]:
    """HTTP fallback for the socket's heartbeat. Answers with the server's clock, which is
    the only clock that counts."""
    _iv, es = _sitting(sess, db)
    exam_runtime.require_running(db, es)
    exam_runtime.heartbeat(db, es)
    db.commit()
    return {"state": str(es.state), "clock": _jsonable(exam_runtime.clock(es))}


@router.post("/candidate/exam/snapshots", status_code=204)
async def snapshot(
    request: Request, sess: CandidateSession = Depends(get_candidate_session)
) -> None:
    data = await _image(request)
    interview_id = sess.interview_id

    def work(db: Session) -> None:
        iv = db.get(Interview, interview_id)
        if iv is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "not found")
        es = sessions.require_session(db, iv)
        exam_runtime.require_running(db, es)
        if es.state != S.ACTIVE or not sessions.scope_on(iv, "exam_snapshots"):
            raise HTTPException(status.HTTP_409_CONFLICT, "snapshots are not being taken now")
        sessions.require_agreement(db, iv)
        interval = sessions.safeguards_of(sessions.exam_of(db, es)).snapshot_interval_s
        # At most one per interval (with slack for timer drift): the page cannot send more
        # photos than the agreement says.
        _limit("snapshots", es.id, 1, max(10, interval - 15))
        evidence.store(db, es, "snapshot", data)
        sessions.record_event(db, es, "snapshot")
        db.commit()

    await in_db(work)


@router.post("/candidate/exam/recordings", response_model=ExamRecordingOut, status_code=201)
def start_recording(
    body: RecordingStart,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ExamRecording:
    iv, es = _sitting(sess, db)
    if not sessions.scope_on(iv, "exam_video"):
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam does not record the camera")
    sessions.require_agreement(db, iv)
    _limit("recording-start", es.id, 6)
    exam_runtime.require_running(db, es)
    rec = exam_recordings.start(db, es, body.mime_type)
    db.commit()
    return rec


@router.put("/candidate/exam/recordings/{recording_id}/chunks/{seq}", status_code=204)
async def recording_chunk(
    recording_id: uuid.UUID,
    seq: int,
    request: Request,
    sess: CandidateSession = Depends(get_candidate_session),
) -> None:
    if not 0 <= seq < 100_000:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "bad sequence number")
    data = bytearray()
    async for part in request.stream():
        data += part
        if len(data) > recordings.MAX_CHUNK_BYTES:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "chunk too large")
    if not data:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "empty chunk")
    interview_id = sess.interview_id

    def work(db: Session) -> None:
        iv = db.get(Interview, interview_id)
        if iv is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "not found")
        es = sessions.require_session(db, iv)
        sessions.require_agreement(db, iv)
        # One every 4 seconds normally; more when a page catches up after losing its
        # connection.
        _limit("recording-chunk", es.id, 300)
        exam_recordings.store(
            db, exam_recordings.open_recording(db, es, recording_id), seq, bytes(data)
        )
        db.commit()

    await in_db(work)


@router.post("/candidate/exam/recordings/{recording_id}/finish", response_model=ExamRecordingOut)
def finish_recording(
    recording_id: uuid.UUID,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ExamRecording:
    _iv, es = _sitting(sess, db)
    rec = exam_recordings.open_recording(db, es, recording_id)
    rec.status = RecordingStatus.FINALISING
    db.commit()
    exam_recordings.finalise_later(rec.id)
    return rec


@router.post("/candidate/exam/submit", response_model=ExamPortalOut)
def submit(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> ExamPortalOut:
    iv, es = _sitting(sess, db)
    if not exam_runtime.enforce(db, es):
        if es.state not in RUNNING:
            db.commit()
            raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not running")
        if exam_runtime.away_expired(es):
            # The 10 seconds are over: the network slack is for a late return to arrive,
            # not a way to hand in instead.
            exam_runtime.terminate(db, es, exam_runtime.away_end(es))
        else:
            exam_runtime.finish(db, es, S.SUBMITTED)
    db.commit()
    return _portal(db, iv, es)


@router.get("/candidate/exam/device-check", response_model=dict[str, Any])
def last_device_check(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> dict[str, Any]:
    iv, _es = _sitting(sess, db)
    check: DeviceCheck | None = latest_device_check(db, iv.id)
    return {"ready": bool(check and check.ready), "results": check.results if check else None}


# ------------------------------------------------------------------ socket


@router.websocket("/ws/exam")
async def exam_socket(ws: WebSocket) -> None:
    """Heartbeat and pushes for a running exam: the end of the exam, clock changes, and the
    signalling an examiner needs to watch the shared screen. Cookie, Origin and CSRF hello,
    as for the interview room."""
    origin = ws.headers.get("origin")
    if origin is None or origin.rstrip("/") not in get_settings().allowed_origins:
        await ws.close(code=1008)
        return
    cookies = dict(ws.cookies)

    def auth(db: Session) -> tuple[str, uuid.UUID, uuid.UUID, uuid.UUID] | None:
        sess = candidate_from_token(db, cookies.get(CANDIDATE_COOKIE))
        if sess is None or sess.interview.kind != AssessmentKind.EXAM:
            return None
        es = sessions.session_for(db, sess.interview_id)
        if es is None or es.state not in RUNNING:
            return None
        return sess.csrf_token, sess.interview_id, es.id, es.exam_id

    ident = await in_db(auth)
    if ident is None:
        await ws.close(code=1008)
        return
    csrf, interview_id, session_id, exam_id = ident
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

    def beat(db: Session) -> dict[str, Any]:
        es = db.get(ExamSession, session_id)
        if es is None:
            return {"type": "exam_ended", "reason": "closed"}
        exam_runtime.enforce(db, es)
        if es.state in RUNNING:
            exam_runtime.heartbeat(db, es)
        db.commit()
        if es.state not in RUNNING:
            return {"type": "exam_ended", "state": str(es.state)}
        return {"type": "clock", "state": str(es.state), "clock": _jsonable(exam_runtime.clock(es))}

    async with bus.subscribe(interview_id) as sub:
        await ws.send_json(await in_db(beat))

        async def outbound() -> None:
            while True:
                ev = await sub.queue.get()
                kind = ev.get("type")
                if kind == "rtc":
                    if ev.get("to") == "candidate":
                        await ws.send_json(ev)
                elif isinstance(kind, str) and kind.startswith("exam_"):
                    await ws.send_json({k: v for k, v in ev.items() if k != "interview_id"})

        task = asyncio.create_task(outbound())
        try:
            while True:
                msg = await ws.receive_json()
                if not isinstance(msg, dict):
                    continue
                if msg.get("type") == "hb":
                    reply = await in_db(beat)
                    await ws.send_json(reply)
                    if reply["type"] == "exam_ended":
                        break
                elif msg.get("type") == "rtc":
                    to, data = msg.get("to"), msg.get("data")
                    if isinstance(to, str) and isinstance(data, dict) and len(str(data)) < 20_000:
                        publish_exam(
                            exam_id,
                            interview_id,
                            {"type": "rtc", "from": "candidate", "to": to, "data": data},
                            to_candidate=False,
                        )
        except (WebSocketDisconnect, ValueError, RuntimeError):
            pass
        finally:
            task.cancel()
            with contextlib.suppress(Exception):
                await ws.close()
