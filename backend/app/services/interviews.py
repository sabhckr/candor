"""Interview lifecycle rules: consent state, readiness and status transitions."""

from __future__ import annotations

from datetime import timedelta

from fastapi import HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import utcnow
from app.core.security import new_token, token_digest
from app.models import (
    AccommodationRequest,
    CandidateSession,
    ConsentRecord,
    DataRequest,
    DeviceCheck,
    Interview,
    Invitation,
    MonitoringNotice,
    User,
)
from app.models.enums import (
    ActorType,
    AssessmentKind,
    ConsentAction,
    InterviewMode,
    InterviewStatus,
    RequestStatus,
)
from app.schemas import ConsentStateOut, DeviceCheckIn
from app.services import audit
from app.services.notice import CURRENT_SHA256, required_scopes_for

TERMINAL = {InterviewStatus.COMPLETED, InterviewStatus.CANCELLED}


def latest_consent(db: Session, interview_id: object) -> ConsentRecord | None:
    return db.scalar(
        select(ConsentRecord)
        .where(ConsentRecord.interview_id == interview_id)
        .order_by(ConsentRecord.created_at.desc(), ConsentRecord.id.desc())
        .limit(1)
    )


def consent_state(db: Session, interview_id: object) -> ConsentStateOut | None:
    rec = latest_consent(db, interview_id)
    if rec is None:
        return None
    notice = db.get(MonitoringNotice, rec.notice_id)
    if notice is None:  # FK guarantees this; guard for type-checkers
        raise RuntimeError("consent record references a missing notice")
    return ConsentStateOut(
        action=rec.action,
        decisions=rec.decisions,
        notice_version=notice.version,
        recorded_at=rec.created_at,
        is_current=_covers(db, rec),
    )


def required_accepted(decisions: dict[str, bool], setup_checks: list[str] | None) -> bool:
    return all(decisions.get(k, False) for k in required_scopes_for(setup_checks))


def agreement_in_force(rec: ConsentRecord | None, interview: Interview) -> bool:
    """The candidate agreed to the *current* notice, covering every category this interview
    needs. Older agreements don't cover categories added since, and an agreement given before
    the hiring team enabled another setup check doesn't cover that check: both require
    re-agreement rather than counting as consent."""
    return (
        rec is not None
        and rec.notice_sha256 == CURRENT_SHA256
        and required_accepted(rec.decisions, interview.setup_checks)
    )


def _covers(db: Session, rec: ConsentRecord) -> bool:
    """Whether the latest decision still answers the agreement as it stands for the
    interview: same notice, and (for an agreement) every category now required."""
    if rec.notice_sha256 != CURRENT_SHA256:
        return False
    if rec.action in (ConsentAction.DECLINED, ConsentAction.WITHDRAWN):
        return True
    iv = db.get(Interview, rec.interview_id)
    return iv is not None and required_accepted(rec.decisions, iv.setup_checks)


def scope_allowed(db: Session, interview: Interview, scope: str) -> bool:
    """Server-side gate for every live media and monitoring data path."""
    if interview.mode == InterviewMode.ALTERNATIVE:
        return False
    rec = latest_consent(db, interview.id)
    if rec is None or not agreement_in_force(rec, interview):
        return False
    if interview.mode == InterviewMode.STANDARD:
        # Video-only interviews carry live media but no observation of any kind.
        return scope in ("live_video", "live_audio")
    if scope not in required_scopes_for(interview.setup_checks):
        return False  # a setup check the hiring team did not enable for this interview
    return bool(rec.decisions.get(scope))


def device_ready(check: DeviceCheckIn) -> bool:
    return (
        check.camera.status == "ok"
        and check.microphone.status == "ok"
        and check.browser.webrtc
        and check.browser.media_devices
        and check.network.status != "offline"
    )


def consent_satisfied(db: Session, interview: Interview) -> bool:
    if interview.mode == InterviewMode.ALTERNATIVE:
        return True
    return agreement_in_force(latest_consent(db, interview.id), interview)


def latest_device_check(db: Session, interview_id: object) -> DeviceCheck | None:
    return db.scalar(
        select(DeviceCheck)
        .where(DeviceCheck.interview_id == interview_id)
        .order_by(DeviceCheck.created_at.desc())
        .limit(1)
    )


def refresh_status(db: Session, interview: Interview) -> None:
    """Recompute pre-interview status from consent and device check. Never touches
    in-progress or terminal interviews."""
    if interview.status in TERMINAL or interview.status == InterviewStatus.IN_PROGRESS:
        return
    if interview.kind == AssessmentKind.EXAM:
        # An exam sitting's status follows its own state machine (services/exam_sessions).
        if interview.status == InterviewStatus.SCHEDULED:
            interview.status = InterviewStatus.INVITED
        return
    has_invite = db.scalar(
        select(func.count()).select_from(Invitation).where(Invitation.interview_id == interview.id)
    )
    rec = latest_consent(db, interview.id)
    if (
        interview.mode != InterviewMode.ALTERNATIVE
        and rec is not None
        and rec.notice_sha256 == CURRENT_SHA256
        and rec.action in (ConsentAction.DECLINED, ConsentAction.WITHDRAWN)
    ):
        interview.status = InterviewStatus.CONSENT_DECLINED
        return
    check = latest_device_check(db, interview.id)
    needs_device = interview.mode != InterviewMode.ALTERNATIVE
    if consent_satisfied(db, interview) and (not needs_device or (check and check.ready)):
        interview.status = InterviewStatus.READY
    elif has_invite:
        interview.status = InterviewStatus.INVITED
    else:
        interview.status = InterviewStatus.SCHEDULED


def open_request_count(db: Session, interview_id: object) -> int:
    a = db.scalar(
        select(func.count())
        .select_from(AccommodationRequest)
        .where(
            AccommodationRequest.interview_id == interview_id,
            AccommodationRequest.status != RequestStatus.RESOLVED,
        )
    )
    d = db.scalar(
        select(func.count())
        .select_from(DataRequest)
        .where(
            DataRequest.interview_id == interview_id,
            DataRequest.status != RequestStatus.RESOLVED,
        )
    )
    return int(a or 0) + int(d or 0)


def issue_invitation(db: Session, interview: Interview, actor: User) -> tuple[Invitation, str]:
    if interview.status in TERMINAL:
        raise HTTPException(status.HTTP_409_CONFLICT, "interview is closed")
    now = utcnow()
    # One live link at a time: issuing a new link revokes older ones, and signs out anyone
    # who already opened one of them (a link sent to the wrong person stops working for
    # them too, not only for whoever opens it next).
    revoked = []
    for old in db.scalars(
        select(Invitation).where(
            Invitation.interview_id == interview.id, Invitation.revoked_at.is_(None)
        )
    ):
        old.revoked_at = now
        revoked.append(old.id)
    if revoked:
        db.execute(
            update(CandidateSession)
            .where(
                CandidateSession.invitation_id.in_(revoked),
                CandidateSession.revoked_at.is_(None),
            )
            .values(revoked_at=now)
            .execution_options(synchronize_session=False)
        )
    token = new_token()
    inv = Invitation(
        interview_id=interview.id,
        token_hash=token_digest(token),
        created_by=actor.id,
        expires_at=now + timedelta(days=get_settings().invitation_valid_days),
    )
    db.add(inv)
    db.flush()
    refresh_status(db, interview)
    audit.record(
        db,
        org_id=interview.org_id,
        actor_type=ActorType.USER,
        actor_id=actor.id,
        action="invitation.issued",
        target_type="interview",
        target_id=interview.id,
        details={"invitation_id": str(inv.id), "expires_at": inv.expires_at.isoformat()},
    )
    return inv, token
