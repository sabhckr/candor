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
    AssessmentKind,
    ConsentAction,
    InterviewStatus,
    RequestStatus,
)
from app.realtime.bus import notify_consent_changed
from app.schemas import (
    AccommodationIn,
    AccommodationOut,
    CandidatePortalOut,
    CandidateTokenIn,
    ConsentIn,
    ConsentRecordOut,
    CsrfOut,
    DataRequestIn,
    DataRequestOut,
    DeviceCheckIn,
    DeviceCheckOut,
    NoticeOut,
    PrivacyOut,
)
from app.services import audit, exam_sessions
from app.services.interviews import (
    TERMINAL,
    consent_state,
    device_ready,
    latest_consent,
    latest_device_check,
    refresh_status,
)
from app.services.live import announce_end, end_if_consent_lost, open_session_for
from app.services.notice import SCOPE_KEYS, ensure_current_notice, notice_out, required_scopes_for
from app.services.recording_jobs import finish_orphaned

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


def _notice_out(db: Session, iv: Interview) -> NoticeOut:
    return notice_out(
        db,
        org_name=iv.org.name,
        retention_days=iv.org.retention_days,
        setup_checks=iv.setup_checks,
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
    if inv.interview.kind == AssessmentKind.EXAM:
        exam_sessions.on_opened(db, inv.interview)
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
        setup_checks=list(iv.setup_checks or []),
        consent=consent_state(db, iv.id),
        latest_device_check=DeviceCheckOut.model_validate(check) if check else None,
        accommodations=[AccommodationOut.model_validate(a) for a in _accommodations(db, iv)],
        data_requests=[DataRequestOut.model_validate(d) for d in _data_requests(db, iv)],
        live_session_open=open_session_for(db, iv.id) is not None,
        kind=iv.kind,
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
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> NoticeOut:
    return _notice_out(db, sess.interview)


def _consent_record(
    db: Session, iv: Interview, request: Request, action: ConsentAction, agree: bool
) -> ConsentRecord:
    n = ensure_current_notice(db)
    shown = set(required_scopes_for(iv.setup_checks))
    rec = ConsentRecord(
        interview_id=iv.id,
        candidate_id=iv.candidate_id,
        notice_id=n.id,
        notice_sha256=n.sha256,
        action=action,
        # Only the categories this interview showed the candidate can be agreed to; setup
        # checks the hiring team did not enable stay False.
        decisions={k: agree and k in shown for k in SCOPE_KEYS},
        ip_hash=keyed_hash(client_ip(request)),
        user_agent=(request.headers.get("user-agent") or "")[:400],
    )
    db.add(rec)
    db.flush()
    refresh_status(db, iv)
    _audit(db, iv, f"consent.{action}", consent_id=str(rec.id), notice_version=n.version)
    if iv.kind == AssessmentKind.EXAM:
        exam_sessions.on_consent(db, iv, action)
    ended = end_if_consent_lost(db, iv)
    db.commit()
    notify_consent_changed(iv.id)
    if ended is not None:
        announce_end(ended)
        finish_orphaned(db, ended.id)
    return rec


@router.post("/consent", response_model=ConsentRecordOut, status_code=201)
def give_consent(
    body: ConsentIn,
    request: Request,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ConsentRecord:
    """Agree to the whole monitoring agreement, or ask for an alternative interview.

    Used for the first decision and for any later change of mind."""
    iv = sess.interview
    _open(iv)
    n = ensure_current_notice(db)
    if body.notice_version != n.version or body.notice_sha256 != n.sha256:
        # The candidate saw an outdated notice; make them re-read the current one.
        raise HTTPException(status.HTTP_409_CONFLICT, "the monitoring notice has changed")
    shown = body.required_scopes
    if body.agree and shown is not None and set(shown) != set(required_scopes_for(iv.setup_checks)):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "the agreement changed while you were reading it; read it again",
        )
    first = latest_consent(db, iv.id) is None
    if body.agree:
        action = ConsentAction.GRANTED if first else ConsentAction.UPDATED
    else:
        action = ConsentAction.DECLINED
    return _consent_record(db, iv, request, action, body.agree)


@router.post("/consent/withdraw", response_model=ConsentRecordOut, status_code=201)
def withdraw_consent(
    request: Request,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> ConsentRecord:
    """Always possible, whatever notice version was agreed to, and also mid-interview."""
    iv = sess.interview
    _open(iv)
    if latest_consent(db, iv.id) is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "no agreement to withdraw")
    return _consent_record(db, iv, request, ConsentAction.WITHDRAWN, False)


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
        notice=_notice_out(db, iv),
        consent_history=[ConsentRecordOut.model_validate(r) for r in history],
        accommodations=[AccommodationOut.model_validate(a) for a in _accommodations(db, iv)],
        data_requests=[DataRequestOut.model_validate(d) for d in _data_requests(db, iv)],
        retention_days=iv.org.retention_days,
    )
