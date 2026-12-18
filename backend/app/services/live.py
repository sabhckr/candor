"""Live interview lifecycle: opening and ending the room, the shared clock, and the
server-side permission gate for every live data path."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.db import as_utc, utcnow
from app.models import Interview, LiveSession, User
from app.models.enums import (
    ActorType,
    AssessmentKind,
    EndReason,
    InterviewMode,
    InterviewStatus,
    LiveSessionStatus,
)
from app.realtime.bus import bus
from app.services import audit
from app.services.interviews import TERMINAL, consent_satisfied, refresh_status, scope_allowed
from app.services.notice import SCOPE_KEYS


def session_clock_ms(live: LiveSession) -> int:
    """Milliseconds since the room opened: the shared timeline for everything recorded."""
    return max(0, int((utcnow() - as_utc(live.started_at)).total_seconds() * 1000))


def effective_scopes(db: Session, iv: Interview) -> dict[str, bool]:
    return {k: scope_allowed(db, iv, k) for k in SCOPE_KEYS}


def open_session_for(db: Session, interview_id: uuid.UUID) -> LiveSession | None:
    return db.scalar(
        select(LiveSession).where(
            LiveSession.interview_id == interview_id,
            LiveSession.status == LiveSessionStatus.OPEN,
        )
    )


def sessions_for(db: Session, interview_id: uuid.UUID) -> list[LiveSession]:
    return list(
        db.scalars(
            select(LiveSession)
            .where(LiveSession.interview_id == interview_id)
            .order_by(LiveSession.started_at)
        )
    )


def _audit(
    db: Session,
    iv: Interview,
    action: str,
    actor: User | None,
    **details: Any,
) -> None:
    audit.record(
        db,
        org_id=iv.org_id,
        actor_type=ActorType.USER if actor else ActorType.CANDIDATE,
        actor_id=actor.id if actor else iv.candidate_id,
        action=action,
        target_type="interview",
        target_id=iv.id,
        details=details,
    )


def open_session(db: Session, iv: Interview, user: User) -> LiveSession:
    if iv.status in TERMINAL:
        raise HTTPException(status.HTTP_409_CONFLICT, "this interview is closed")
    if iv.kind != AssessmentKind.INTERVIEW:
        raise HTTPException(status.HTTP_409_CONFLICT, "an exam sitting has no interview room")
    if iv.mode == InterviewMode.ALTERNATIVE:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "this interview uses an alternative arrangement, so there is no Candor room",
        )
    if not consent_satisfied(db, iv):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "the candidate has not agreed to the current monitoring agreement",
        )
    existing = open_session_for(db, iv.id)
    if existing is not None:
        return existing
    live = LiveSession(interview_id=iv.id, org_id=iv.org_id, opened_by=user.id)
    db.add(live)
    iv.status = InterviewStatus.IN_PROGRESS
    db.flush()
    _audit(db, iv, "live.opened", user, session_id=str(live.id))
    return live


def end_session(
    db: Session, live: LiveSession, reason: EndReason, actor: User | None
) -> LiveSession:
    if live.status == LiveSessionStatus.ENDED:
        return live
    iv = live.interview
    live.status = LiveSessionStatus.ENDED
    live.ended_at = utcnow()
    live.end_reason = reason
    if iv.status == InterviewStatus.CANCELLED:
        # A cancelled interview stays cancelled whatever the room's ending.
        pass
    elif reason == EndReason.COMPLETED:
        iv.status = InterviewStatus.COMPLETED
    else:
        # Back to the pre-interview state that consent and the device check imply.
        iv.status = InterviewStatus.SCHEDULED
        refresh_status(db, iv)
    db.flush()
    _audit(db, iv, "live.ended", actor, session_id=str(live.id), reason=str(reason))
    return live


def announce_end(live: LiveSession) -> None:
    """Call after commit so connections never see an end that was rolled back."""
    bus.publish(
        live.interview_id,
        {"type": "session_ended", "reason": str(live.end_reason) if live.end_reason else None},
    )


def end_if_consent_lost(db: Session, iv: Interview) -> LiveSession | None:
    """Withdrawal during the interview ends the room: every category stops at once."""
    live = open_session_for(db, iv.id)
    if live is None or consent_satisfied(db, iv):
        return None
    return end_session(db, live, EndReason.CONSENT_WITHDRAWN, actor=None)
