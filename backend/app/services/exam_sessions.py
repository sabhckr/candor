"""Exam sittings: the state machine, onboarding steps and HR actions.

`ExamSession.state` is the one server-side source of truth. Every change goes through
`transition`, which rejects illegal moves, writes an audit event and an activity-record
event, and tells live listeners once the change is committed.
"""

from __future__ import annotations

import secrets
import uuid
from typing import Any, cast

from fastapi import HTTPException, status
from sqlalchemy import event, select, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.db import as_utc, utcnow
from app.models import (
    ApprovalToken,
    Candidate,
    DeviceCheck,
    Exam,
    ExamException,
    ExamSession,
    Interview,
    Invitation,
    SessionEvent,
    User,
)
from app.models.enums import (
    ActorType,
    AssessmentKind,
    ConsentAction,
    ExamState,
    InterviewMode,
    InterviewStatus,
)
from app.realtime.exam_bus import publish_exam
from app.schemas.exams import Safeguards
from app.services import audit, jobs
from app.services.interviews import agreement_in_force, latest_consent
from app.services.notice import exam_scopes_for

S = ExamState

PRE_START = frozenset(
    {
        S.INVITED,
        S.OPENED,
        S.AWAITING_CONSENT,
        S.AWAITING_AUTHORIZATION,
        S.IDENTITY,
        S.DEVICE_CHECK,
        S.SCREEN_SHARE,
        S.READY,
        S.DECLINED,
    }
)
RUNNING = frozenset({S.ACTIVE, S.INTERRUPTED})
ENDED = frozenset({S.SUBMITTED, S.EXPIRED, S.COMPLETED, S.WITHDRAWN, S.REVOKED, S.TERMINATED})
# Steps after the agreement, in order. Steps an exam does not use are skipped.
ONBOARDING = (S.AWAITING_AUTHORIZATION, S.IDENTITY, S.DEVICE_CHECK, S.SCREEN_SHARE, S.READY)

_MID = frozenset({S.AWAITING_AUTHORIZATION, S.IDENTITY, S.DEVICE_CHECK, S.SCREEN_SHARE, S.READY})
ALLOWED: dict[ExamState, frozenset[ExamState]] = {
    S.INVITED: frozenset({S.OPENED, S.EXPIRED, S.REVOKED}),
    S.OPENED: frozenset({S.AWAITING_CONSENT, S.EXPIRED, S.REVOKED}),
    S.AWAITING_CONSENT: frozenset({*_MID, S.DECLINED, S.EXPIRED, S.REVOKED}),
    S.AWAITING_AUTHORIZATION: frozenset(
        {
            S.IDENTITY,
            S.DEVICE_CHECK,
            S.AWAITING_CONSENT,
            S.DECLINED,
            S.WITHDRAWN,
            S.EXPIRED,
            S.REVOKED,
        }
    ),
    S.IDENTITY: frozenset(
        {S.DEVICE_CHECK, S.AWAITING_CONSENT, S.DECLINED, S.WITHDRAWN, S.EXPIRED, S.REVOKED}
    ),
    S.DEVICE_CHECK: frozenset(
        {S.SCREEN_SHARE, S.READY, S.AWAITING_CONSENT, S.DECLINED, S.WITHDRAWN, S.EXPIRED, S.REVOKED}
    ),
    S.SCREEN_SHARE: frozenset(
        {S.READY, S.AWAITING_CONSENT, S.DECLINED, S.WITHDRAWN, S.EXPIRED, S.REVOKED}
    ),
    S.READY: frozenset(
        {
            S.ACTIVE,
            S.SCREEN_SHARE,
            S.AWAITING_CONSENT,
            S.DECLINED,
            S.WITHDRAWN,
            S.EXPIRED,
            S.REVOKED,
        }
    ),
    S.ACTIVE: frozenset(
        {S.INTERRUPTED, S.SUBMITTED, S.EXPIRED, S.WITHDRAWN, S.REVOKED, S.TERMINATED}
    ),
    S.INTERRUPTED: frozenset(
        {S.ACTIVE, S.SUBMITTED, S.EXPIRED, S.WITHDRAWN, S.REVOKED, S.TERMINATED}
    ),
    S.SUBMITTED: frozenset({S.COMPLETED}),
    S.EXPIRED: frozenset({S.COMPLETED}),
    S.DECLINED: frozenset({S.AWAITING_CONSENT, *_MID, S.EXPIRED, S.REVOKED}),
    S.WITHDRAWN: frozenset({S.AWAITING_CONSENT, *_MID, S.EXPIRED, S.REVOKED}),
    S.COMPLETED: frozenset(),
    S.REVOKED: frozenset(),
    # Ended by the 10-second return rule. Final: a new sitting is a separate sitting.
    S.TERMINATED: frozenset(),
}

_STATUS: dict[ExamState, InterviewStatus] = {
    S.DECLINED: InterviewStatus.CONSENT_DECLINED,
    S.WITHDRAWN: InterviewStatus.CONSENT_DECLINED,
    S.READY: InterviewStatus.READY,
    S.ACTIVE: InterviewStatus.IN_PROGRESS,
    S.INTERRUPTED: InterviewStatus.IN_PROGRESS,
    S.SUBMITTED: InterviewStatus.IN_PROGRESS,
    S.EXPIRED: InterviewStatus.COMPLETED,
    S.COMPLETED: InterviewStatus.COMPLETED,
    S.REVOKED: InterviewStatus.CANCELLED,
    S.TERMINATED: InterviewStatus.COMPLETED,
}


class IllegalTransition(Exception):
    pass


# ------------------------------------------------------------------ publish after commit


def _queue_publish(db: Session, es: ExamSession, ev: dict[str, Any]) -> None:
    db.info.setdefault("exam_publish", []).append((es.exam_id, es.interview_id, ev))


def notify(db: Session, es: ExamSession, kind: str = "exam_session_changed", **extra: Any) -> None:
    """Tell the board and the candidate's page, once the current transaction commits."""
    _queue_publish(
        db, es, {"type": kind, "session_id": str(es.id), "state": str(es.state), **extra}
    )


@event.listens_for(Session, "after_commit")
def _publish_committed(session: Session) -> None:
    for exam_id, interview_id, ev in session.info.pop("exam_publish", []):
        publish_exam(exam_id, interview_id, ev)


@event.listens_for(Session, "after_rollback")
def _drop_uncommitted(session: Session) -> None:
    session.info.pop("exam_publish", None)


# ------------------------------------------------------------------ lookups


def session_for(db: Session, interview_id: uuid.UUID) -> ExamSession | None:
    return db.scalar(select(ExamSession).where(ExamSession.interview_id == interview_id))


def require_session(db: Session, iv: Interview) -> ExamSession:
    es = session_for(db, iv.id) if iv.kind == AssessmentKind.EXAM else None
    if es is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "this invitation is not for an exam")
    return es


def safeguards_of(exam: Exam) -> Safeguards:
    return Safeguards.model_validate(exam.safeguards or {})


def exam_of(db: Session, es: ExamSession) -> Exam:
    exam = db.get(Exam, es.exam_id)
    if exam is None:  # the foreign key guarantees it; this is for type-checkers
        raise RuntimeError("exam session without an exam")
    return exam


# ------------------------------------------------------------------ activity record


def record_event(
    db: Session,
    es: ExamSession,
    type_: str,
    details: dict[str, Any] | None = None,
    *,
    client_event_id: str | None = None,
    client_at: Any = None,
) -> bool:
    """Append an event. With a `client_event_id` already stored for this sitting, nothing
    is written and False is returned, so a retried request never duplicates an event."""
    eid = client_event_id or f"srv-{uuid.uuid4().hex}"
    exists = db.scalar(
        select(SessionEvent.id).where(
            SessionEvent.session_id == es.id, SessionEvent.client_event_id == eid
        )
    )
    if exists is not None:
        return False
    try:
        with db.begin_nested():
            db.add(
                SessionEvent(
                    session_id=es.id,
                    type=type_,
                    at=utcnow(),
                    client_at=client_at,
                    details=details or {},
                    client_event_id=eid,
                )
            )
    except IntegrityError:
        return False  # a concurrent retry stored it first
    return True


# ------------------------------------------------------------------ transitions


def transition(
    db: Session,
    es: ExamSession,
    to: ExamState,
    *,
    actor_type: ActorType = ActorType.CANDIDATE,
    actor_id: uuid.UUID | str | None = None,
    **details: Any,
) -> None:
    before = es.state
    if to == before:
        return
    if to not in ALLOWED[before]:
        raise IllegalTransition(f"{before} -> {to}")
    es.state = to
    es.state_changed_at = utcnow()
    iv = db.get(Interview, es.interview_id)
    if iv is not None:
        iv.status = _STATUS.get(to, InterviewStatus.INVITED)
        if actor_type == ActorType.CANDIDATE and actor_id is None:
            actor_id = iv.candidate_id
    audit.record(
        db,
        org_id=es.org_id,
        actor_type=actor_type,
        actor_id=actor_id,
        action="exam.state_changed",
        target_type="exam_session",
        target_id=es.id,
        details={"from": str(before), "to": str(to), **details},
    )
    record_event(db, es, "state_changed", {"from": str(before), "to": str(to)})
    notify(db, es)


def _first_step(sg: Safeguards, after: ExamState | None, es: ExamSession) -> ExamState:
    """The next onboarding step this exam uses after `after` (None: after the agreement)."""
    uses = {
        S.AWAITING_AUTHORIZATION: sg.email_approval and es.approved_at is None,
        S.IDENTITY: sg.identity and "identity" not in (es.exceptions or {}),
        S.DEVICE_CHECK: True,
        S.SCREEN_SHARE: sg.screen_share and "screen_share" not in (es.exceptions or {}),
        S.READY: True,
    }
    start = 0 if after is None else ONBOARDING.index(after) + 1
    for step in ONBOARDING[start:]:
        if uses[step]:
            return step
    return S.READY


def advance(db: Session, es: ExamSession, **kw: Any) -> ExamState:
    """Move to the next onboarding step after the current one."""
    sg = safeguards_of(exam_of(db, es))
    after = es.state if es.state in ONBOARDING else None
    nxt = _first_step(sg, after, es)
    transition(db, es, nxt, **kw)
    if nxt == S.AWAITING_AUTHORIZATION:
        send_approval_email(db, es)
    return nxt


def send_approval_email(db: Session, es: ExamSession) -> None:
    from app.services.email import queue_email

    iv = db.get(Interview, es.interview_id)
    if iv is not None:
        queue_email(db, interview=iv, template="exam_approval")
        record_event(db, es, "approval_email_queued")


# ------------------------------------------------------------------ assignment


def _code() -> str:
    # Four digits and four letters, without look-alike characters: easy to read in a
    # watermark and to say aloud. It identifies a sitting on reports; it grants nothing.
    alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(8))


def assign(db: Session, exam: Exam, cand: Candidate, actor: User) -> tuple[ExamSession, bool]:
    """Give a candidate a sitting of an exam. One sitting per candidate and exam: a second
    call returns the existing one. Returns (sitting, created)."""
    existing = db.scalar(
        select(ExamSession)
        .join(Interview, Interview.id == ExamSession.interview_id)
        .where(ExamSession.exam_id == exam.id, Interview.candidate_id == cand.id)
    )
    if existing is not None:
        return existing, False
    es = _new_sitting(db, exam, cand, actor)
    audit.record(
        db,
        org_id=exam.org_id,
        actor_type=ActorType.USER,
        actor_id=actor.id,
        action="exam.assigned",
        target_type="exam_session",
        target_id=es.id,
        details={"exam_id": str(exam.id), "candidate_id": str(cand.id)},
    )
    notify(db, es)
    return es, True


def _new_sitting(db: Session, exam: Exam, cand: Candidate, actor: User) -> ExamSession:
    now = utcnow()
    iv = Interview(
        org_id=exam.org_id,
        job_id=exam.job_id,
        candidate_id=cand.id,
        scheduled_start=exam.opens_at or now,
        duration_minutes=exam.duration_minutes,
        mode=InterviewMode.MONITORED,
        status=InterviewStatus.SCHEDULED,
        created_by=actor.id,
        setup_checks=exam_scopes_for(exam.safeguards or {}),
        kind=AssessmentKind.EXAM,
        exam_id=exam.id,
    )
    db.add(iv)
    db.flush()
    es = ExamSession(interview_id=iv.id, exam_id=exam.id, org_id=exam.org_id, code=_code())
    db.add(es)
    db.flush()
    return es


def request_resit(db: Session, es: ExamSession, note: str) -> None:
    """The candidate asks for a new sitting after the return rule ended theirs. Asking
    decides nothing: HR sees the request on the board."""
    if es.state != S.TERMINATED:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "a new sitting can be asked for only after this exam ended"
        )
    if es.resit_session_id is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "the hiring team already gave a new sitting")
    if es.resit_requested_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "you have already asked for a new sitting")
    es.resit_requested_at = utcnow()
    es.resit_note = note.strip() or None
    record_event(db, es, "resit_requested")
    notify(db, es)


def grant_resit(db: Session, es: ExamSession, actor: User, reason: str) -> ExamSession:
    """HR gives a candidate whose sitting the return rule ended a new, separate sitting. The
    ended sitting and its record stay as they are. Audited with the reason."""
    if es.state != S.TERMINATED:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "a new sitting can be given only for a sitting ended by the 10-second return rule",
        )
    if es.resit_session_id is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "a new sitting was already given")
    exam = exam_of(db, es)
    if exam.archived_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is archived")
    if exam.closes_at is not None and as_utc(exam.closes_at) <= utcnow():
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam has closed")
    iv = db.get(Interview, es.interview_id)
    if iv is None or iv.candidate.erased_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this candidate's record was erased")
    new = _new_sitting(db, exam, iv.candidate, actor)
    new.resit_of_id = es.id
    db.flush()
    # Two examiners pressing at once give one new sitting: only one claim succeeds, and the
    # other request is rolled back with its sitting.
    claimed = cast(
        "CursorResult[Any]",
        db.execute(
            update(ExamSession)
            .where(ExamSession.id == es.id, ExamSession.resit_session_id.is_(None))
            .values(resit_session_id=new.id)
            .execution_options(synchronize_session=False)
        ),
    )
    db.refresh(es)
    if claimed.rowcount != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "a new sitting was already given")
    record_event(db, es, "resit_given")
    audit.record(
        db,
        org_id=es.org_id,
        actor_type=ActorType.USER,
        actor_id=actor.id,
        action="exam.resit_given",
        target_type="exam_session",
        target_id=es.id,
        details={"new_session_id": str(new.id), "reason": reason},
    )
    notify(db, es)
    notify(db, new)
    return new


def sync_safeguards(db: Session, exam: Exam) -> int:
    """After an exam's safeguards change: sittings that have not started get the new list
    of agreement categories. A candidate who already agreed is asked to agree again, because
    their agreement no longer covers the exam. Returns how many sittings changed."""
    scopes = exam_scopes_for(exam.safeguards or {})
    changed = 0
    for es in db.scalars(select(ExamSession).where(ExamSession.exam_id == exam.id)):
        if es.state not in PRE_START:
            continue
        iv = db.get(Interview, es.interview_id)
        if iv is None or list(iv.setup_checks or []) == scopes:
            continue
        iv.setup_checks = scopes
        changed += 1
        if es.state in _MID:
            transition(
                db, es, S.AWAITING_CONSENT, actor_type=ActorType.SYSTEM, reason="safeguards changed"
            )
    return changed


def exam_has_started_sittings(db: Session, exam_id: uuid.UUID) -> bool:
    return (
        db.scalar(
            select(ExamSession.id)
            .where(ExamSession.exam_id == exam_id, ExamSession.started_at.is_not(None))
            .limit(1)
        )
        is not None
    )


# ------------------------------------------------------------------ candidate onboarding


def on_opened(db: Session, iv: Interview) -> None:
    es = session_for(db, iv.id)
    if es is not None and es.state == S.INVITED:
        transition(db, es, S.OPENED)


def on_viewed(db: Session, es: ExamSession) -> None:
    if es.state == S.OPENED:
        transition(db, es, S.AWAITING_CONSENT)


def on_consent(db: Session, iv: Interview, action: ConsentAction) -> None:
    """Called after a consent record is written for an exam sitting."""
    es = session_for(db, iv.id)
    if es is None or es.state in (S.COMPLETED, S.REVOKED, S.SUBMITTED, S.EXPIRED, S.TERMINATED):
        return
    if action == ConsentAction.DECLINED:
        if es.state in PRE_START:
            transition(db, es, S.DECLINED)
        return
    if action == ConsentAction.WITHDRAWN:
        if es.state in RUNNING:
            # Withdrawing during the exam ends it. Everything stops; answers are kept as
            # they stand and nothing more is recorded.
            es.ended_at = utcnow()
            es.paused_at = None
            es.away_since = None
            es.away_reason = None
        if es.state != S.WITHDRAWN:
            transition(db, es, S.WITHDRAWN)
            notify(db, es, "exam_ended", reason="withdrawn")
        return
    # Agreed (first time, again, or to a changed list).
    if es.ended_at is not None or es.state in RUNNING:
        return
    if es.state == S.INVITED:
        transition(db, es, S.OPENED)
    if es.state == S.OPENED:
        transition(db, es, S.AWAITING_CONSENT)  # agreeing implies the conditions were opened
    if es.state in (S.AWAITING_CONSENT, S.DECLINED, S.WITHDRAWN):
        if es.state != S.AWAITING_CONSENT:
            transition(db, es, S.AWAITING_CONSENT)
        advance(db, es)


def require_agreement(db: Session, iv: Interview) -> None:
    if not agreement_in_force(latest_consent(db, iv.id), iv):
        raise HTTPException(
            status.HTTP_409_CONFLICT, "please read and agree to the current exam conditions first"
        )


def scope_on(iv: Interview, scope: str) -> bool:
    return scope in (iv.setup_checks or [])


class ApprovalError(Exception):
    """Why an approval link cannot be used. `reason` is safe to show the candidate."""

    def __init__(self, reason: str, *, can_resend: bool = True) -> None:
        super().__init__(reason)
        self.reason = reason
        self.can_resend = can_resend


def find_approval(db: Session, token: str) -> tuple[ApprovalToken, Interview, ExamSession]:
    from app.core.security import token_digest

    row = db.scalar(
        select(ApprovalToken)
        .where(ApprovalToken.token_hash == token_digest(token))
        .with_for_update()
    )
    if row is None:
        raise ApprovalError("This approval link is not valid.", can_resend=False)
    iv = db.get(Interview, row.interview_id)
    es = session_for(db, row.interview_id)
    if iv is None or es is None or iv.candidate_id != row.candidate_id:
        raise ApprovalError("This approval link is not valid.", can_resend=False)
    if row.used_at is not None:
        raise ApprovalError("This approval link has already been used.")
    if row.superseded_at is not None:
        raise ApprovalError("A newer approval link was sent. Please use the latest email.")
    if as_utc(row.expires_at) <= utcnow():
        raise ApprovalError("This approval link has expired.")
    if es.state != S.AWAITING_AUTHORIZATION:
        raise ApprovalError("This exam is not waiting for approval.", can_resend=False)
    return row, iv, es


def approve(db: Session, token: str) -> ExamSession:
    row, iv, es = find_approval(db, token)
    require_agreement(db, iv)
    now = utcnow()
    row.used_at = now
    es.approved_at = now
    record_event(db, es, "email_approved")
    advance(db, es)
    return es


def device_ready(sg: Safeguards, results: dict[str, Any]) -> tuple[bool, list[str]]:
    """Whether the candidate's device can take this exam, and what is missing. Only what
    the exam's safeguards need is required: no camera when nothing uses one, and a
    microphone only for the live exam room."""
    missing: list[str] = []
    browser = results.get("browser") or {}
    if (results.get("network") or {}).get("status") == "offline":
        missing.append("network")
    if not browser.get("secure_context", True):
        missing.append("secure_context")
    if sg.fullscreen and not browser.get("fullscreen"):
        missing.append("fullscreen")
    if sg.screen_share and not browser.get("display_capture"):
        missing.append("screen_share")
    needs_camera = sg.camera_evidence != "none" or sg.group_room
    if needs_camera and (results.get("camera") or {}).get("status") != "ok":
        missing.append("camera")
    if sg.group_room and (results.get("microphone") or {}).get("status") != "ok":
        missing.append("microphone")
    return (not missing, missing)


def submit_device_check(
    db: Session, es: ExamSession, iv: Interview, results: dict[str, Any]
) -> DeviceCheck:
    sg = safeguards_of(exam_of(db, es))
    ready, missing = device_ready(sg, results)
    check = DeviceCheck(interview_id=iv.id, results={**results, "missing": missing}, ready=ready)
    db.add(check)
    db.flush()
    record_event(db, es, "device_check", {"ready": ready, "missing": missing})
    if ready and es.state == S.DEVICE_CHECK:
        advance(db, es)
    else:
        notify(db, es)
    return check


# ------------------------------------------------------------------ HR actions

EXCEPTION_CHECKS = {
    "identity": S.IDENTITY,
    "device_check": S.DEVICE_CHECK,
    "screen_share": S.SCREEN_SHARE,
}


def allow_exception(
    db: Session, es: ExamSession, user: User, check: str, reason: str
) -> ExamException:
    """HR lets a sitting go on although a required check failed. The reason is mandatory
    and the action is audited. Email approval cannot be waived: it is the one step that
    ties the sitting to the candidate's registered inbox."""
    if check not in EXCEPTION_CHECKS:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown check")
    if es.state not in PRE_START:
        raise HTTPException(status.HTTP_409_CONFLICT, "this sitting has already started or ended")
    exc = ExamException(session_id=es.id, check=check, reason=reason, user_id=user.id)
    db.add(exc)
    db.flush()
    es.exceptions = {**(es.exceptions or {}), check: str(exc.id)}
    audit.record(
        db,
        org_id=es.org_id,
        actor_type=ActorType.USER,
        actor_id=user.id,
        action="exam.exception_allowed",
        target_type="exam_session",
        target_id=es.id,
        details={"check": check, "reason": reason, "exception_id": str(exc.id)},
    )
    record_event(db, es, "exception_allowed", {"check": check})
    if es.state == EXCEPTION_CHECKS[check]:
        advance(db, es, actor_type=ActorType.USER, actor_id=user.id)
    else:
        notify(db, es)
    return exc


def revoke(db: Session, es: ExamSession, user: User, reason: str) -> None:
    if es.state in (S.COMPLETED, S.REVOKED, S.TERMINATED):
        raise HTTPException(status.HTTP_409_CONFLICT, "this sitting is already closed")
    now = utcnow()
    for inv in db.scalars(
        select(Invitation).where(
            Invitation.interview_id == es.interview_id, Invitation.revoked_at.is_(None)
        )
    ):
        inv.revoked_at = now
    was_running = es.state in RUNNING
    if es.state in (S.SUBMITTED, S.EXPIRED):
        raise HTTPException(status.HTTP_409_CONFLICT, "this sitting is being marked")
    es.ended_at = es.ended_at or now
    es.paused_at = None
    es.away_since = None
    es.away_reason = None
    transition(db, es, S.REVOKED, actor_type=ActorType.USER, actor_id=user.id, reason=reason)
    if was_running:
        notify(db, es, "exam_ended", reason="revoked")
        from app.services import livekit

        livekit.remove_candidate(db, es.exam_id, es.id)


@jobs.periodic("exam.sweep", 5)
def _sweep(db: Session) -> None:
    from app.services import exam_runtime

    exam_runtime.sweep(db)


@jobs.periodic("evidence.purge", 24 * 3600)
def _purge(db: Session) -> None:
    from app.services import evidence

    evidence.purge_expired(db)
