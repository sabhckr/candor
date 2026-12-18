"""HR and interviewer routes. Every query is scoped to the caller's organisation."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import ALL_STAFF, HR_ROLES, StaffContext, require_roles
from app.core.config import get_settings
from app.core.db import as_utc, get_db, utcnow
from app.models import (
    AccommodationRequest,
    AuditEvent,
    Candidate,
    Competency,
    ConsentRecord,
    DataRequest,
    DeviceCheck,
    Interview,
    InterviewInterviewer,
    Invitation,
    Job,
    User,
)
from app.models.enums import (
    ActorType,
    AssessmentKind,
    EndReason,
    InterviewMode,
    InterviewStatus,
    RequestStatus,
    Role,
)
from app.realtime.bus import notify_consent_changed
from app.schemas import (
    AccommodationOut,
    AccommodationResolveIn,
    AuditEventOut,
    CandidateIn,
    CandidateOut,
    ConsentRecordOut,
    DataRequestOut,
    DeviceCheckOut,
    InterviewDetailOut,
    InterviewIn,
    InterviewSummaryOut,
    InvitationCreatedOut,
    InvitationOut,
    JobIn,
    JobOut,
    NoticeOut,
    SetupChecksIn,
)
from app.services import audit
from app.services.access import can_access
from app.services.interviews import (
    TERMINAL,
    consent_state,
    issue_invitation,
    open_request_count,
    refresh_status,
)
from app.services.live import announce_end, end_session, open_session_for
from app.services.notice import SETUP_CHECKS, notice_out
from app.services.recording_jobs import finish_orphaned

router = APIRouter(prefix="/api", tags=["hiring"])

HR = Depends(require_roles(*HR_ROLES))
ANY_STAFF = Depends(require_roles(*ALL_STAFF))


def _not_found() -> HTTPException:
    # Same response for "missing" and "other organisation" so IDs cannot be probed.
    return HTTPException(status.HTTP_404_NOT_FOUND, "not found")


# ------------------------------------------------------------------ notice


@router.get("/notice/current", response_model=NoticeOut)
def current_notice(ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)) -> NoticeOut:
    """The disclosure candidates see, so staff know exactly what was agreed to."""
    return notice_out(db, org_name=ctx.user.org.name, retention_days=ctx.user.org.retention_days)


@router.get("/public/privacy-notice", response_model=NoticeOut)
def public_privacy_notice(db: Session = Depends(get_db)) -> NoticeOut:
    """The complete privacy notice, readable without signing in (for example from an
    expired invitation, or before opening one)."""
    return notice_out(db)


# ------------------------------------------------------------------ jobs


@router.get("/jobs", response_model=list[JobOut])
def list_jobs(ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)) -> list[Job]:
    return list(
        db.scalars(select(Job).where(Job.org_id == ctx.user.org_id).order_by(Job.created_at.desc()))
    )


@router.post("/jobs", response_model=JobOut, status_code=201)
def create_job(body: JobIn, ctx: StaffContext = HR, db: Session = Depends(get_db)) -> Job:
    job = Job(
        org_id=ctx.user.org_id,
        title=body.title,
        department=body.department,
        description=body.description,
        requirements=body.requirements,
        created_by=ctx.user.id,
        competencies=[
            Competency(name=c.name, description=c.description, weight=c.weight, position=i)
            for i, c in enumerate(body.competencies)
        ],
    )
    db.add(job)
    db.flush()
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="job.created",
        target_type="job",
        target_id=job.id,
    )
    db.commit()
    return job


@router.get("/jobs/{job_id}", response_model=JobOut)
def get_job(job_id: uuid.UUID, ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)) -> Job:
    job = db.get(Job, job_id)
    if job is None or job.org_id != ctx.user.org_id:
        raise _not_found()
    return job


# ------------------------------------------------------------------ candidates


@router.get("/candidates", response_model=list[CandidateOut])
def list_candidates(ctx: StaffContext = HR, db: Session = Depends(get_db)) -> list[Candidate]:
    return list(
        db.scalars(
            select(Candidate)
            .where(Candidate.org_id == ctx.user.org_id)
            .order_by(Candidate.created_at.desc())
        )
    )


@router.post("/candidates", response_model=CandidateOut, status_code=201)
def create_candidate(
    body: CandidateIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> Candidate:
    cand = Candidate(org_id=ctx.user.org_id, full_name=body.full_name, email=body.email.lower())
    db.add(cand)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, "candidate with that email exists") from None
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="candidate.created",
        target_type="candidate",
        target_id=cand.id,
    )
    db.commit()
    return cand


# ------------------------------------------------------------------ interviews


def _visible_interview(db: Session, ctx: StaffContext, interview_id: uuid.UUID) -> Interview:
    iv = db.get(Interview, interview_id)
    # Exam sittings share the table but have their own routes (api/routes/exam_staff.py).
    if iv is None or iv.kind != AssessmentKind.INTERVIEW or not can_access(ctx.user, iv):
        raise _not_found()
    return iv


def _summary(db: Session, iv: Interview) -> InterviewSummaryOut:
    out = InterviewSummaryOut.model_validate(iv)
    out.consent = consent_state(db, iv.id)
    out.open_requests = open_request_count(db, iv.id)
    return out


@router.get("/interviews", response_model=list[InterviewSummaryOut])
def list_interviews(
    ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)
) -> list[InterviewSummaryOut]:
    q = select(Interview).where(
        Interview.org_id == ctx.user.org_id, Interview.kind == AssessmentKind.INTERVIEW
    )
    if ctx.user.role == Role.INTERVIEWER:
        q = q.join(InterviewInterviewer).where(InterviewInterviewer.user_id == ctx.user.id)
    q = q.order_by(Interview.scheduled_start.asc())
    return [_summary(db, iv) for iv in db.scalars(q)]


@router.post("/interviews", response_model=InterviewSummaryOut, status_code=201)
def create_interview(
    body: InterviewIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> InterviewSummaryOut:
    job = db.get(Job, body.job_id)
    cand = db.get(Candidate, body.candidate_id)
    if job is None or job.org_id != ctx.user.org_id:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown job")
    if cand is None or cand.org_id != ctx.user.org_id or cand.erased_at is not None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown candidate")
    interviewers: list[User] = []
    if body.interviewer_ids:
        interviewers = list(
            db.scalars(
                select(User).where(
                    User.id.in_(body.interviewer_ids),
                    User.org_id == ctx.user.org_id,
                    User.is_active.is_(True),
                )
            )
        )
        if len(interviewers) != len(set(body.interviewer_ids)):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown interviewer")
    if body.mode != InterviewMode.MONITORED and body.setup_checks:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "setup checks need a monitored interview"
        )
    if as_utc(body.scheduled_start) < utcnow():
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "start time is in the past")
    iv = Interview(
        org_id=ctx.user.org_id,
        job_id=job.id,
        candidate_id=cand.id,
        scheduled_start=body.scheduled_start,
        duration_minutes=body.duration_minutes,
        mode=body.mode,
        setup_checks=_ordered_checks(body.setup_checks),
        created_by=ctx.user.id,
        interviewers=interviewers,
    )
    db.add(iv)
    db.flush()
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="interview.created",
        target_type="interview",
        target_id=iv.id,
        details={"mode": str(body.mode), "setup_checks": iv.setup_checks},
    )
    db.commit()
    return _summary(db, iv)


def _ordered_checks(checks: Sequence[str]) -> list[str]:
    """Distinct checks, in the order the agreement lists them."""
    return [k for k in SETUP_CHECKS if k in set(checks)]


@router.put("/interviews/{interview_id}/setup-checks", response_model=InterviewSummaryOut)
def set_setup_checks(
    interview_id: uuid.UUID,
    body: SetupChecksIn,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> InterviewSummaryOut:
    """Choose the optional setup checks. Not while the room is open: the candidate would be
    measured under terms they have not seen. Adding a check means the existing agreement no
    longer covers the interview, so the candidate is asked to agree again."""
    iv = _visible_interview(db, ctx, interview_id)
    if iv.status in TERMINAL or open_session_for(db, iv.id) is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "setup checks can't change now")
    if iv.mode != InterviewMode.MONITORED and body.setup_checks:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "setup checks need a monitored interview"
        )
    before = list(iv.setup_checks or [])
    iv.setup_checks = _ordered_checks(body.setup_checks)
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="interview.setup_checks_changed",
        target_type="interview",
        target_id=iv.id,
        details={"before": before, "after": iv.setup_checks},
    )
    refresh_status(db, iv)
    db.commit()
    notify_consent_changed(iv.id)
    return _summary(db, iv)


@router.get("/interviews/{interview_id}", response_model=InterviewDetailOut)
def get_interview(
    interview_id: uuid.UUID, ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)
) -> InterviewDetailOut:
    iv = _visible_interview(db, ctx, interview_id)
    base = _summary(db, iv)

    def rows(model: Any) -> list[Any]:
        q = select(model).where(model.interview_id == iv.id).order_by(model.created_at)
        return list(db.scalars(q))

    return InterviewDetailOut(
        **base.model_dump(),
        consent_history=[ConsentRecordOut.model_validate(r) for r in rows(ConsentRecord)],
        device_checks=[DeviceCheckOut.model_validate(r) for r in rows(DeviceCheck)],
        accommodations=[AccommodationOut.model_validate(r) for r in rows(AccommodationRequest)],
        data_requests=[DataRequestOut.model_validate(r) for r in rows(DataRequest)],
        invitations=[InvitationOut.model_validate(r) for r in rows(Invitation)],
    )


@router.post(
    "/interviews/{interview_id}/invitations", response_model=InvitationCreatedOut, status_code=201
)
def create_invitation(
    interview_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> InvitationCreatedOut:
    iv = _visible_interview(db, ctx, interview_id)
    inv, token = issue_invitation(db, iv, ctx.user)
    db.commit()
    base = get_settings().public_web_url.rstrip("/")
    return InvitationCreatedOut(
        invitation=InvitationOut.model_validate(inv), url=f"{base}/join#{token}"
    )


@router.post("/interviews/{interview_id}/cancel", response_model=InterviewSummaryOut)
def cancel_interview(
    interview_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> InterviewSummaryOut:
    iv = _visible_interview(db, ctx, interview_id)
    if iv.status in TERMINAL:
        raise HTTPException(status.HTTP_409_CONFLICT, "interview is already closed")
    # An open room is ended first: the candidate's camera, microphone and measurements
    # stop, everyone in the room is told, and its recordings are finalised.
    live = open_session_for(db, iv.id)
    if live is not None:
        end_session(db, live, EndReason.ABANDONED, actor=ctx.user)
    iv.status = InterviewStatus.CANCELLED
    now = utcnow()
    for inv in db.scalars(
        select(Invitation).where(Invitation.interview_id == iv.id, Invitation.revoked_at.is_(None))
    ):
        inv.revoked_at = now
    audit.record(
        db,
        org_id=iv.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="interview.cancelled",
        target_type="interview",
        target_id=iv.id,
    )
    db.commit()
    if live is not None:
        announce_end(live)
        finish_orphaned(db, live.id)
    return _summary(db, iv)


@router.post("/accommodations/{request_id}/resolve", response_model=AccommodationOut)
def resolve_accommodation(
    request_id: uuid.UUID,
    body: AccommodationResolveIn,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> AccommodationRequest:
    req = db.get(AccommodationRequest, request_id)
    if req is None:
        raise _not_found()
    iv = _visible_interview(db, ctx, req.interview_id)
    req.status = body.status
    req.resolution_note = body.note or None
    if body.status == RequestStatus.RESOLVED:
        req.resolved_at = utcnow()
        req.resolved_by = ctx.user.id
    details: dict[str, str] = {"status": str(body.status)}
    if body.new_mode is not None and body.new_mode != iv.mode:
        if iv.status in TERMINAL or iv.status == InterviewStatus.IN_PROGRESS:
            raise HTTPException(status.HTTP_409_CONFLICT, "cannot change mode now")
        details["mode"] = f"{iv.mode}->{body.new_mode}"
        iv.mode = body.new_mode
        refresh_status(db, iv)
    audit.record(
        db,
        org_id=iv.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="accommodation.updated",
        target_type="accommodation",
        target_id=req.id,
        details=details,
    )
    db.commit()
    return req


@router.get("/interviews/{interview_id}/audit", response_model=list[AuditEventOut])
def interview_audit(
    interview_id: uuid.UUID, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> list[AuditEvent]:
    iv = _visible_interview(db, ctx, interview_id)
    return list(
        db.scalars(
            select(AuditEvent)
            .where(
                AuditEvent.org_id == iv.org_id,
                or_(
                    AuditEvent.target_id == str(iv.id),
                    AuditEvent.details["interview_id"].as_string() == str(iv.id),
                ),
            )
            .order_by(AuditEvent.seq)
        )
    )


@router.get("/audit/verify")
def verify_audit(
    ctx: StaffContext = Depends(require_roles(Role.ORG_ADMIN)), db: Session = Depends(get_db)
) -> dict[str, object]:
    ok, bad = audit.verify_chain(db, ctx.user.org_id)
    return {"ok": ok, "first_bad_seq": bad}
