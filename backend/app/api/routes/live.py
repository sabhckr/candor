"""Live interview REST routes: rooms, replay, observations, categories and recordings."""

from __future__ import annotations

import re
import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import (
    ALL_STAFF,
    HR_ROLES,
    StaffContext,
    get_candidate_session,
    require_roles,
)
from app.api.routes.companion import CompanionsOut, companions_for
from app.core.config import get_settings
from app.core.db import get_db, utcnow
from app.models import (
    CandidateSession,
    Interview,
    LiveSession,
    Observation,
    ObservationCategory,
    Recording,
    SignalSample,
    TranscriptSegment,
)
from app.models.enums import (
    ActorType,
    LiveSessionStatus,
    Provenance,
    RecordingStatus,
    ReviewStatus,
)
from app.realtime import describe, transcribe
from app.realtime.bus import bus
from app.schemas.live import (
    CandidateLiveOut,
    CapabilitiesOut,
    CategoryIn,
    CategoryOut,
    CategoryUpdateIn,
    EndSessionIn,
    HumanObservationIn,
    LiveSessionOut,
    ObservationOut,
    RecordingOut,
    RecordingStartIn,
    ReviewIn,
    SessionReplayOut,
    SignalOut,
    TranscriptOut,
)
from app.services import audit, recordings
from app.services.access import can_access
from app.services.categories import check_wording, ensure_categories, slugify
from app.services.live import (
    announce_end,
    effective_scopes,
    end_session,
    open_session,
    open_session_for,
    session_clock_ms,
    sessions_for,
)
from app.services.recording_jobs import finalise_later, finish_orphaned

router = APIRouter(prefix="/api", tags=["live"])
HR = Depends(require_roles(*HR_ROLES))
ANY_STAFF = Depends(require_roles(*ALL_STAFF))


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "not found")


def _staff_audit(db: Session, ctx: StaffContext, iv: Interview, action: str, **d: Any) -> None:
    audit.record(
        db,
        org_id=iv.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action=action,
        target_type="interview",
        target_id=iv.id,
        details=d,
    )


def _interview(db: Session, ctx: StaffContext, interview_id: uuid.UUID) -> Interview:
    iv = db.get(Interview, interview_id)
    if iv is None or not can_access(ctx.user, iv):
        raise _not_found()
    return iv


def _live(db: Session, ctx: StaffContext, session_id: uuid.UUID) -> LiveSession:
    live = db.get(LiveSession, session_id)
    if live is None or not can_access(ctx.user, live.interview):
        raise _not_found()
    return live


# ------------------------------------------------------------------ capabilities


@router.get("/live/capabilities", response_model=CapabilitiesOut)
def capabilities(_: StaffContext = ANY_STAFF) -> CapabilitiesOut:
    t_status, t_detail = transcribe.get_transcriber().status()
    a_status, a_detail = describe.get_describer().status()
    has_ffmpeg = recordings.ffmpeg_available()
    return CapabilitiesOut(
        transcription=t_status,
        transcription_detail=t_detail,
        ai_descriptions=a_status,
        ai_detail=a_detail,
        recording="available",
        recording_detail="Encrypted at rest."
        + ("" if has_ffmpeg else " ffmpeg is missing, so recordings may not be seekable."),
    )


# ------------------------------------------------------------------ rooms


@router.post("/interviews/{interview_id}/live", response_model=LiveSessionOut, status_code=201)
def open_room(
    interview_id: uuid.UUID, ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)
) -> LiveSession:
    iv = _interview(db, ctx, interview_id)
    live = open_session(db, iv, ctx.user)
    ensure_categories(db, iv.org_id)
    db.commit()
    return live


@router.get("/interviews/{interview_id}/live", response_model=list[LiveSessionOut])
def list_rooms(
    interview_id: uuid.UUID, ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)
) -> list[LiveSession]:
    return sessions_for(db, _interview(db, ctx, interview_id).id)


@router.post("/live/{session_id}/end", response_model=LiveSessionOut)
def end_room(
    session_id: uuid.UUID,
    body: EndSessionIn,
    ctx: StaffContext = ANY_STAFF,
    db: Session = Depends(get_db),
) -> LiveSession:
    live = _live(db, ctx, session_id)
    if live.status == LiveSessionStatus.ENDED:
        return live
    end_session(db, live, body.reason, ctx.user)
    db.commit()
    announce_end(live)
    finish_orphaned(db, live.id)
    return live


@router.get("/live/{session_id}/companions", response_model=CompanionsOut)
def staff_companions(
    session_id: uuid.UUID, ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)
) -> CompanionsOut:
    """Current state of the candidate's paired devices (app check, phone companion)."""
    live = _live(db, ctx, session_id)
    return companions_for(db, live.id)


@router.get("/live/{session_id}/replay", response_model=SessionReplayOut)
def replay(
    session_id: uuid.UUID, ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)
) -> SessionReplayOut:
    live = _live(db, ctx, session_id)
    iv = live.interview
    signals = db.scalars(
        select(SignalSample)
        .where(SignalSample.session_id == live.id)
        .order_by(SignalSample.t_ms, SignalSample.id)
    )
    transcript = db.scalars(
        select(TranscriptSegment)
        .where(TranscriptSegment.session_id == live.id)
        .order_by(TranscriptSegment.start_ms)
    )
    observations = db.scalars(
        select(Observation).where(Observation.session_id == live.id).order_by(Observation.t_ms)
    )
    recs = db.scalars(
        select(Recording)
        .where(Recording.session_id == live.id, Recording.status != RecordingStatus.DELETED)
        .order_by(Recording.offset_ms)
    )
    out = SessionReplayOut(
        session=LiveSessionOut.model_validate(live),
        candidate_name=iv.candidate.full_name,
        mode=str(iv.mode),
        scopes=effective_scopes(db, iv),
        signals=[SignalOut.model_validate(s) for s in signals],
        transcript=[TranscriptOut.model_validate(t) for t in transcript],
        observations=[ObservationOut.model_validate(o) for o in observations],
        recordings=[RecordingOut.model_validate(r) for r in recs],
        categories=[CategoryOut.model_validate(c) for c in ensure_categories(db, iv.org_id)],
    )
    _staff_audit(db, ctx, iv, "live.observations_viewed", session_id=str(live.id))
    db.commit()
    return out


# ------------------------------------------------------------------ observations


@router.post("/live/{session_id}/observations", response_model=ObservationOut, status_code=201)
def add_observation(
    session_id: uuid.UUID,
    body: HumanObservationIn,
    ctx: StaffContext = ANY_STAFF,
    db: Session = Depends(get_db),
) -> Observation:
    live = _live(db, ctx, session_id)
    cats = {c.key: c for c in ensure_categories(db, live.org_id)}
    cat = cats.get(body.category_key)
    if cat is None or not cat.enabled:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown category")
    # Notes sit beside the measurements and are read as part of the record, so they follow
    # the same rule: what happened, not what it is taken to mean about the person.
    check_wording(body.title, body.detail, what="notes")
    t_ms = min(body.t_ms, session_clock_ms(live)) if live.ended_at is None else body.t_ms
    obs = Observation(
        session_id=live.id,
        t_ms=t_ms,
        category_key=cat.key,
        provenance=Provenance.HUMAN,
        title=body.title,
        detail=body.detail,
        source=f"user:{ctx.user.id}",
        author_id=ctx.user.id,
        review_status=ReviewStatus.NOTED,
        evidence={"author": ctx.user.full_name},
    )
    db.add(obs)
    db.flush()
    _staff_audit(db, ctx, live.interview, "observation.added", observation_id=str(obs.id))
    db.commit()
    bus.publish(
        live.interview_id,
        {
            "type": "observation",
            "observation": ObservationOut.model_validate(obs).model_dump(mode="json"),
            "audience": "staff",
            "session_id": str(live.id),
        },
    )
    return obs


@router.post("/observations/{observation_id}/review", response_model=ObservationOut)
def review_observation(
    observation_id: uuid.UUID,
    body: ReviewIn,
    ctx: StaffContext = ANY_STAFF,
    db: Session = Depends(get_db),
) -> Observation:
    obs = db.get(Observation, observation_id)
    if obs is None:
        raise _not_found()
    live = _live(db, ctx, obs.session_id)
    if obs.provenance == Provenance.HUMAN:
        raise HTTPException(status.HTTP_409_CONFLICT, "notes are not reviewed")
    obs.review_status = body.status
    obs.review_note = body.note
    obs.reviewed_by = ctx.user.id
    obs.reviewed_at = utcnow()
    _staff_audit(
        db,
        ctx,
        live.interview,
        "observation.reviewed",
        observation_id=str(obs.id),
        status=str(body.status),
    )
    db.commit()
    bus.publish(
        live.interview_id,
        {
            "type": "observation_updated",
            "observation": ObservationOut.model_validate(obs).model_dump(mode="json"),
            "audience": "staff",
            "session_id": str(live.id),
        },
    )
    return obs


# ------------------------------------------------------------------ categories


@router.get("/observation-categories", response_model=list[CategoryOut])
def list_categories(
    ctx: StaffContext = ANY_STAFF, db: Session = Depends(get_db)
) -> list[ObservationCategory]:
    cats = ensure_categories(db, ctx.user.org_id)
    db.commit()
    return cats


@router.post("/observation-categories", response_model=CategoryOut, status_code=201)
def create_category(
    body: CategoryIn, ctx: StaffContext = HR, db: Session = Depends(get_db)
) -> ObservationCategory:
    check_wording(body.label, body.description)
    existing = {c.key for c in ensure_categories(db, ctx.user.org_id)}
    base = slugify(body.label)
    key, n = base, 2
    while key in existing:
        key, n = f"{base}_{n}", n + 1
    cat = ObservationCategory(
        org_id=ctx.user.org_id,
        key=key,
        label=body.label.strip(),
        description=body.description.strip(),
        quick_tag=body.quick_tag,
        sort_order=200 + len(existing),
    )
    db.add(cat)
    db.flush()
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="category.created",
        target_type="observation_category",
        target_id=cat.id,
        details={"key": key},
    )
    db.commit()
    return cat


@router.patch("/observation-categories/{category_id}", response_model=CategoryOut)
def update_category(
    category_id: uuid.UUID,
    body: CategoryUpdateIn,
    ctx: StaffContext = HR,
    db: Session = Depends(get_db),
) -> ObservationCategory:
    cat = db.get(ObservationCategory, category_id)
    if cat is None or cat.org_id != ctx.user.org_id:
        raise _not_found()
    if cat.built_in and (body.label is not None or body.description is not None):
        raise HTTPException(
            status.HTTP_409_CONFLICT, "built-in categories can be hidden but not renamed"
        )
    check_wording(body.label or "", body.description or "")
    for name in ("label", "description", "enabled", "quick_tag", "sort_order"):
        value = getattr(body, name)
        if value is not None:
            setattr(cat, name, value.strip() if isinstance(value, str) else value)
    if cat.built_in:
        cat.quick_tag = False
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="category.updated",
        target_type="observation_category",
        target_id=cat.id,
        details=body.model_dump(exclude_none=True),
    )
    db.commit()
    return cat


# ------------------------------------------------------------------ candidate side


@router.get("/candidate/live", response_model=CandidateLiveOut)
def candidate_live(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> CandidateLiveOut:
    iv = sess.interview
    live = open_session_for(db, iv.id)
    return CandidateLiveOut(
        session_id=live.id if live else None,
        open=live is not None,
        scopes=effective_scopes(db, iv),
        # Static servers only: TURN credentials go out solely in the room socket's welcome.
        ice_servers=get_settings().ice_servers,
    )


def _candidate_live(db: Session, sess: CandidateSession) -> LiveSession:
    live = open_session_for(db, sess.interview_id)
    if live is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "the interview room is not open")
    return live


def _require_scope(db: Session, iv: Interview, scope: str) -> None:
    if not effective_scopes(db, iv).get(scope):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "not covered by the agreement in force")


@router.post("/candidate/live/recordings", response_model=RecordingOut, status_code=201)
def start_recording(
    body: RecordingStartIn,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> Recording:
    live = _candidate_live(db, sess)
    _require_scope(db, sess.interview, "session_recording")
    count = db.scalar(
        select(func.count()).select_from(Recording).where(Recording.session_id == live.id)
    )
    if (count or 0) >= 20:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too many recordings")
    rid = uuid.uuid4()
    rec = Recording(
        id=rid,
        session_id=live.id,
        mime_type=body.mime_type,
        offset_ms=min(body.offset_ms, session_clock_ms(live)),
        wrapped_key=recordings.new_wrapped_key(rid),
    )
    db.add(rec)
    db.commit()
    return rec


def _candidate_recording(db: Session, sess: CandidateSession, rid: uuid.UUID) -> Recording:
    rec = db.get(Recording, rid)
    live = open_session_for(db, sess.interview_id)
    if rec is None or live is None or rec.session_id != live.id:
        raise _not_found()
    if rec.status != RecordingStatus.RECORDING:
        raise HTTPException(status.HTTP_409_CONFLICT, "recording already finished")
    return rec


def _ref(rec: Recording) -> recordings.RecordingRef:
    return recordings.RecordingRef(rec.id, rec.session_id, rec.wrapped_key)


@router.put("/candidate/live/recordings/{recording_id}/chunks/{seq}", status_code=204)
async def upload_chunk(
    recording_id: uuid.UUID,
    seq: int,
    request: Request,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> None:
    if not 0 <= seq < 100_000:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "bad sequence number")
    rec = _candidate_recording(db, sess, recording_id)
    _require_scope(db, sess.interview, "session_recording")
    body = await request.body()
    if not body or len(body) > recordings.MAX_CHUNK_BYTES:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "chunk too large")
    recordings.store_chunk(_ref(rec), seq, body)
    rec.chunk_count = max(rec.chunk_count, seq + 1)
    rec.size_bytes += len(body)
    db.commit()


@router.post("/candidate/live/recordings/{recording_id}/finish", response_model=RecordingOut)
def finish_recording(
    recording_id: uuid.UUID,
    sess: CandidateSession = Depends(get_candidate_session),
    db: Session = Depends(get_db),
) -> Recording:
    rec = _candidate_recording(db, sess, recording_id)
    rec.status = RecordingStatus.FINALISING
    db.commit()
    finalise_later(rec.id)
    return rec


# ------------------------------------------------------------------ playback

_RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")
MAX_RANGE = 4 << 20


@router.get("/recordings/{recording_id}/media")
def recording_media(
    recording_id: uuid.UUID,
    request: Request,
    ctx: StaffContext = ANY_STAFF,
    db: Session = Depends(get_db),
) -> Response:
    rec = db.get(Recording, recording_id)
    if rec is None:
        raise _not_found()
    live = _live(db, ctx, rec.session_id)
    if rec.status != RecordingStatus.READY or rec.storage_key is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "recording is not ready")
    size = recordings.plaintext_size(rec.storage_key)
    start, end = 0, min(size, MAX_RANGE) - 1
    header = request.headers.get("range")
    partial = False
    if header:
        m = _RANGE.match(header.strip())
        if m is None or (not m.group(1) and not m.group(2)):
            raise HTTPException(status.HTTP_416_RANGE_NOT_SATISFIABLE, "bad range")
        if m.group(1):
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else size - 1
        else:  # suffix range: last N bytes
            start, end = max(0, size - int(m.group(2))), size - 1
        if start >= size:
            raise HTTPException(status.HTTP_416_RANGE_NOT_SATISFIABLE, "bad range")
        end = min(end, size - 1, start + MAX_RANGE - 1)
        partial = True
    if start == 0:
        # One audit entry per playback start, not per range request.
        _staff_audit(db, ctx, live.interview, "recording.viewed", recording_id=str(rec.id))
        db.commit()
    data = recordings.read_range(_ref(rec), rec.storage_key, start, end)
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(len(data)),
        "Cache-Control": "private, no-store",
    }
    if partial or len(data) < size:
        headers["Content-Range"] = f"bytes {start}-{start + len(data) - 1}/{size}"
    return Response(
        content=data,
        status_code=206 if (partial or len(data) < size) else 200,
        media_type=rec.mime_type.split(";")[0],
        headers=headers,
    )
