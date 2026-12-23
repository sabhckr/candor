"""The recording of a candidate's camera and microphone during a written exam.

Files are stored and encrypted by `recordings` (the same as interview recordings); this
module keeps the rows. A sitting can have several recordings: a reload or a camera that
was unplugged starts a new one. Recordings are deleted after `KEEP_DAYS`, as the agreement
says.
"""

from __future__ import annotations

import contextlib
import logging
import shutil
import threading
import uuid
from datetime import datetime, timedelta
from pathlib import Path

from fastapi import HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import as_utc, get_db, utcnow
from app.models import ExamRecording, ExamSession, RetentionLog
from app.models.enums import ActorType, RecordingStatus
from app.services import audit, jobs, recordings
from app.services.exam_sessions import RUNNING, record_event

log = logging.getLogger("candor.recordings")

# The agreement says 30 days, word for word, so this is not a setting.
KEEP_DAYS = 30
MAX_PER_SITTING = 40
# A page that lost its connection may still hand over what it recorded, for this long.
LATE_UPLOADS = timedelta(minutes=10)
# A full disk would stop the whole site, so no recording starts below this.
MIN_FREE_BYTES = 5 << 30


def ref(rec: ExamRecording) -> recordings.RecordingRef:
    return recordings.RecordingRef(rec.id, rec.session_id, rec.wrapped_key)


def has_space() -> bool:
    path = Path(get_settings().media_dir)
    path.mkdir(parents=True, exist_ok=True)
    return shutil.disk_usage(path).free >= MIN_FREE_BYTES


def start(db: Session, es: ExamSession, mime_type: str) -> ExamRecording:
    count = db.scalar(
        select(func.count()).select_from(ExamRecording).where(ExamRecording.session_id == es.id)
    )
    if (count or 0) >= MAX_PER_SITTING:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too many recordings")
    if not has_space():
        log.error("exam recording refused: less than 5 GB free for recordings")
        raise HTTPException(status.HTTP_507_INSUFFICIENT_STORAGE, "no space for recordings")
    rid = uuid.uuid4()
    now = utcnow()
    rec = ExamRecording(
        id=rid,
        org_id=es.org_id,
        session_id=es.id,
        mime_type=mime_type,
        started_at=now,
        updated_at=now,
        wrapped_key=recordings.new_wrapped_key(rid),
    )
    db.add(rec)
    record_event(db, es, "recording_started")
    return rec


def open_recording(db: Session, es: ExamSession, recording_id: uuid.UUID) -> ExamRecording:
    """The sitting's own recording, still taking uploads."""
    rec = db.get(ExamRecording, recording_id)
    if rec is None or rec.session_id != es.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "not found")
    late = es.ended_at is not None and utcnow() > as_utc(es.ended_at) + LATE_UPLOADS
    if rec.status != RecordingStatus.RECORDING or late:
        raise HTTPException(status.HTTP_409_CONFLICT, "recording already finished")
    return rec


def store(db: Session, rec: ExamRecording, seq: int, data: bytes) -> None:
    recordings.store_chunk(ref(rec), seq, data)
    rec.chunk_count = max(rec.chunk_count, seq + 1)
    rec.size_bytes += len(data)
    rec.updated_at = utcnow()


def finalise_now(recording_id: uuid.UUID) -> None:
    gen = get_db()
    db = next(gen)
    try:
        rec = db.get(ExamRecording, recording_id)
        if rec is None or rec.status != RecordingStatus.FINALISING:
            return
        try:
            done = recordings.finalise(ref(rec))
        except Exception:  # noqa: BLE001 (record the failure; the exam is unaffected)
            log.exception("exam recording %s failed to finalise", recording_id)
            rec.status = RecordingStatus.FAILED
        else:
            rec.status = RecordingStatus.READY
            rec.storage_key = done.storage_key
            rec.size_bytes = done.size_bytes
            rec.duration_ms = done.duration_ms
        rec.updated_at = utcnow()
        db.commit()
    finally:
        with contextlib.suppress(StopIteration):
            next(gen)


def finalise_later(recording_id: uuid.UUID) -> None:
    threading.Thread(target=finalise_now, args=(recording_id,), daemon=True).start()


@jobs.periodic("exam.recordings", 60)
def tidy(db: Session) -> int:
    """Finish recordings the page never finished (closed tab, power cut), once their exam
    has ended and late uploads are over, and those a restart interrupted."""
    now = utcnow()
    due: list[uuid.UUID] = []
    for rec, es in db.execute(
        select(ExamRecording, ExamSession)
        .join(ExamSession, ExamSession.id == ExamRecording.session_id)
        .where(ExamRecording.status.in_([RecordingStatus.RECORDING, RecordingStatus.FINALISING]))
    ):
        idle = now - as_utc(rec.updated_at)
        ended = es.state not in RUNNING and (
            es.ended_at is None or now > as_utc(es.ended_at) + LATE_UPLOADS
        )
        abandoned = rec.status == RecordingStatus.RECORDING and ended and idle > LATE_UPLOADS
        stuck = rec.status == RecordingStatus.FINALISING and idle > timedelta(minutes=30)
        if abandoned or stuck:
            rec.status = RecordingStatus.FINALISING
            rec.updated_at = now
            due.append(rec.id)
    db.commit()
    for rid in due:
        finalise_later(rid)
    return len(due)


@jobs.periodic("exam.recordings.purge", 24 * 3600)
def purge_expired(db: Session, now: datetime | None = None) -> int:
    """Delete recordings older than the agreement allows: the files first, then the row."""
    now = now or utcnow()
    cutoff = now - timedelta(days=KEEP_DAYS)
    gone: dict[uuid.UUID, int] = {}
    for rec in db.scalars(select(ExamRecording).where(ExamRecording.started_at < cutoff)):
        recordings.delete_files(rec.session_id, rec.id)
        if recordings.recording_dir(rec.session_id, rec.id).exists():
            continue  # could not be removed: the row stays and the job tries again
        gone[rec.org_id] = gone.get(rec.org_id, 0) + 1
        db.delete(rec)
    db.flush()
    for org_id, n in gone.items():
        db.add(
            RetentionLog(
                org_id=org_id, kind="exam_recording", deleted=n, older_than=cutoff, ran_at=now
            )
        )
        audit.record(
            db,
            org_id=org_id,
            actor_type=ActorType.SYSTEM,
            actor_id=None,
            action="evidence.purged",
            target_type="organization",
            target_id=org_id,
            details={"kind": "exam_recording", "deleted": n, "older_than": cutoff.isoformat()},
        )
    return sum(gone.values())
