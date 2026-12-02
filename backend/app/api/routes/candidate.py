"""Candidate-facing routes. Access comes from an invitation link exchanged for a session."""

from __future__ import annotations

from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import (
    CANDIDATE_COOKIE,
    client_ip,
    get_candidate_session,
    rate_limit,
)
from app.core.config import get_settings
from app.core.db import as_utc, get_db, utcnow
from app.core.security import keyed_hash, new_token, token_digest
from app.models import (
    AccommodationRequest,
    CandidateSession,
    ConsentRecord,
    DataRequest,
    DeviceCheck,
    Interview,
    Invitation,
)
from app.models.enums import (
    ActorType,
    ConsentAction,
    InterviewStatus,
    RequestStatus,
)
from app.schemas import (
    AccommodationIn,
    AccommodationOut,
    CandidatePortalOut,
    CandidateTokenIn,
    ConsentIn,
    ConsentRecordOut,
    ConsentUpdateIn,
    CsrfOut,
    DataRequestIn,
    DataRequestOut,
    DeviceCheckIn,
    DeviceCheckOut,
    NoticeOut,
    PrivacyOut,
)
from app.services import audit
from app.services.interviews import (
    TERMINAL,
    consent_action_for,
    consent_state,
    device_ready,
    latest_consent,
    latest_device_check,
    normalise_decisions,
    refresh_status,
    required_accepted,
)
from app.services.notice import REQUIRED_SCOPES, ensure_current_notice

router = APIRouter(prefix="/api/candidate", tags=["candidate"])


def _audit(db: Session, iv: Interview, action: str, **details: object) -> None:
    audit.record(
        db,
        org_id=iv.org_id,
        actor_type=ActorType.CANDIDATE,
        actor_id=iv.candidate_id,
        action=action,
        target_type="interview",
        target_id=iv.id,
        details=dict(details),
    )


def _notice_out(db: Session) -> NoticeOut:
    n = ensure_current_notice(db)
    return NoticeOut(
        version=n.version, sha256=n.sha256, body=n.body, required_scopes=list(REQUIRED_SCOPES)
    )


def _open(iv: Interview) -> None:
    if iv.status in TERMINAL:
        raise HTTPException(status.HTTP_409_CONFLICT, "this interview is closed")


@router.post(
    "/session",
    response_model=CsrfOut,
    dependencies=[
        Depends(rate_limit("cand-token", get_settings().candidate_token_rate_limit_per_minute))
    ],
)
def start_session(
    body: CandidateTokenIn, request: Request, response: Response, db: Session = Depends(get_db)
) -> CsrfOut:
    inv = db.scalar(select(Invitation).where(Invitation.token_hash == token_digest(body.token)))
    now = utcnow()
    if (
        inv is None
        or inv.revoked_at is not None
        or as_utc(inv.expires_at) <= now
        or inv.interview.status == InterviewStatus.CANCELLED
        or inv.interview.candidate.erased_at is not None
    ):
        # One message for every failure mode, so links cannot be probed.
        raise HTTPException(status.HTTP_404_NOT_FOUND, "this invitation link is not valid")
    settings = get_settings()
    token, csrf = new_token(), new_token()
    sess = CandidateSession(
        interview_id=inv.interview_id,
        invitation_id=inv.id,
        token_hash=token_digest(token),
        csrf_token=csrf,
        expires_at=now + timedelta(hours=settings.candidate_session_hours),
    )
    db.add(sess)
    first = inv.first_opened_at is None
    if first:
        inv.first_opened_at = now
    _audit(
        db,
        inv.interview,
        "candidate.session_started",
        first_open=first,
        ip_hash=keyed_hash(client_ip(request)),
    )
    db.commit()
    response.set_cookie(
        CANDIDATE_COOKIE,
        token,
        max_age=settings.candidate_session_hours * 3600,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )
    return CsrfOut(csrf_token=csrf)


@router.post("/logout", status_code=204)
def logout(
    response: Response,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> None:
    sess.revoked_at = utcnow()
    db.commit()
    response.delete_cookie(CANDIDATE_COOKIE, path="/")


@router.get("/me", response_model=CandidatePortalOut)
def me(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> CandidatePortalOut:
    iv = sess.interview
    check = latest_device_check(db, iv.id)
    return CandidatePortalOut(
        csrf_token=sess.csrf_token,
        candidate_name=iv.candidate.full_name,
        org_name=iv.org.name,
        job_title=iv.job.title,
        scheduled_start=iv.scheduled_start,
        duration_minutes=iv.duration_minutes,
        mode=iv.mode,
        status=iv.status,
        interviewer_names=[u.full_name for u in iv.interviewers],
        consent=consent_state(db, iv.id),
        latest_device_check=DeviceCheckOut.model_validate(check) if check else None,
        accommodations=[AccommodationOut.model_validate(a) for a in _accommodations(db, iv)],
        data_requests=[DataRequestOut.model_validate(d) for d in _data_requests(db, iv)],
    )


def _accommodations(db: Session, iv: Interview) -> list[AccommodationRequest]:
    return list(
        db.scalars(
            select(AccommodationRequest)
            .where(AccommodationRequest.interview_id == iv.id)
            .order_by(AccommodationRequest.created_at)
        )
    )


def _data_requests(db: Session, iv: Interview) -> list[DataRequest]:
    return list(
        db.scalars(
            select(DataRequest)
            .where(DataRequest.interview_id == iv.id)
            .order_by(DataRequest.created_at)
        )
    )


@router.get("/notice", response_model=NoticeOut)
def notice(
    _: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> NoticeOut:
    return _notice_out(db)


@router.post("/consent", response_model=ConsentRecordOut, status_code=201)
def give_consent(
    body: ConsentIn,
    request: Request,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ConsentRecord:
    iv = sess.interview
    _open(iv)
    n = ensure_current_notice(db)
    if body.notice_version != n.version or body.notice_sha256 != n.sha256:
        # The candidate saw an outdated notice; make them re-read the current one.
        raise HTTPException(status.HTTP_409_CONFLICT, "the monitoring notice has changed")
    decisions = normalise_decisions(body.decisions)
    first = latest_consent(db, iv.id) is None
    rec = ConsentRecord(
        interview_id=iv.id,
        candidate_id=iv.candidate_id,
        notice_id=n.id,
        notice_sha256=n.sha256,
        action=consent_action_for(decisions, first=first),
        decisions=decisions,
        ip_hash=keyed_hash(client_ip(request)),
        user_agent=(request.headers.get("user-agent") or "")[:400],
    )
    db.add(rec)
    db.flush()
    refresh_status(db, iv)
    _audit(db, iv, f"consent.{rec.action}", consent_id=str(rec.id), notice_version=n.version)
    db.commit()
    return rec


@router.patch("/consent", response_model=ConsentRecordOut)
def update_consent(
    body: ConsentUpdateIn,
    request: Request,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ConsentRecord:
    """Change choices after the initial decision (the privacy centre uses this)."""
    iv = sess.interview
    _open(iv)
    prev = latest_consent(db, iv.id)
    if prev is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "no consent decision recorded yet")
    n = ensure_current_notice(db)
    if prev.notice_sha256 != n.sha256:
        raise HTTPException(status.HTTP_409_CONFLICT, "the monitoring notice has changed")
    merged = normalise_decisions({**prev.decisions, **body.decisions})
    action = ConsentAction.UPDATED if required_accepted(merged) else ConsentAction.DECLINED
    if all(not v for v in merged.values()):
        action = ConsentAction.WITHDRAWN
    rec = ConsentRecord(
        interview_id=iv.id,
        candidate_id=iv.candidate_id,
        notice_id=n.id,
        notice_sha256=n.sha256,
        action=action,
        decisions=merged,
        ip_hash=keyed_hash(client_ip(request)),
        user_agent=(request.headers.get("user-agent") or "")[:400],
    )
    db.add(rec)
    db.flush()
    refresh_status(db, iv)
    _audit(db, iv, f"consent.{action}", consent_id=str(rec.id))
    db.commit()
    return rec


@router.post("/consent/withdraw", response_model=ConsentRecordOut, status_code=201)
def withdraw_consent(
    request: Request,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ConsentRecord:
    return update_consent(
        ConsentUpdateIn(decisions={k: False for k in normalise_decisions({})}), request, sess, db
    )


@router.post("/device-check", response_model=DeviceCheckOut, status_code=201)
def device_check(
    body: DeviceCheckIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> DeviceCheck:
    iv = sess.interview
    _open(iv)
    check = DeviceCheck(interview_id=iv.id, results=body.model_dump(), ready=device_ready(body))
    db.add(check)
    db.flush()
    refresh_status(db, iv)
    _audit(db, iv, "device_check.submitted", ready=check.ready)
    db.commit()
    return check


@router.post("/accommodations", response_model=AccommodationOut, status_code=201)
def request_accommodation(
    body: AccommodationIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> AccommodationRequest:
    iv = sess.interview
    _open(iv)
    open_count = sum(1 for a in _accommodations(db, iv) if a.status != RequestStatus.RESOLVED)
    if open_count >= 5:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too many open requests")
    req = AccommodationRequest(interview_id=iv.id, kind=body.kind, details=body.details)
    db.add(req)
    db.flush()
    # Details may contain health information: the audit log records only the kind.
    _audit(db, iv, "accommodation.requested", request_id=str(req.id), kind=str(body.kind))
    db.commit()
    return req


@router.post("/data-requests", response_model=DataRequestOut, status_code=201)
def data_request(
    body: DataRequestIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> DataRequest:
    iv = sess.interview
    existing = next(
        (
            d
            for d in _data_requests(db, iv)
            if d.kind == body.kind and d.status != RequestStatus.RESOLVED
        ),
        None,
    )
    if existing is not None:
        return existing
    req = DataRequest(candidate_id=iv.candidate_id, interview_id=iv.id, kind=body.kind)
    db.add(req)
    db.flush()
    _audit(db, iv, "data_request.created", request_id=str(req.id), kind=str(body.kind))
    db.commit()
    return req


@router.get("/privacy", response_model=PrivacyOut)
def privacy(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> PrivacyOut:
    iv = sess.interview
    history = db.scalars(
        select(ConsentRecord)
        .where(ConsentRecord.interview_id == iv.id)
        .order_by(ConsentRecord.created_at)
    )
    return PrivacyOut(
        notice=_notice_out(db),
        consent_history=[ConsentRecordOut.model_validate(r) for r in history],
        accommodations=[AccommodationOut.model_validate(a) for a in _accommodations(db, iv)],
        data_requests=[DataRequestOut.model_validate(d) for d in _data_requests(db, iv)],
        retention_days=iv.org.retention_days,
    )
