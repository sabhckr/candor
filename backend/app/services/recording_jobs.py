"""Background finalisation of recordings (decrypt, remux, re-encrypt) off the request path."""

from __future__ import annotations

import logging
import threading
import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.db import get_db, utcnow
from app.models import Recording
from app.models.enums import RecordingStatus
from app.services import recordings

log = logging.getLogger("candor.recordings")


def _ref(rec: Recording) -> recordings.RecordingRef:
    return recordings.RecordingRef(rec.id, rec.session_id, rec.wrapped_key)


def finalise_now(recording_id: uuid.UUID) -> None:
    gen = get_db()
    db = next(gen)
    try:
        rec = db.get(Recording, recording_id)
        if rec is None:
            return
        try:
            done = recordings.finalise(_ref(rec))
        except Exception:  # noqa: BLE001 (record the failure; the room is unaffected)
            log.exception("recording %s failed to finalise", recording_id)
            rec.status = RecordingStatus.FAILED
        else:
            rec.status = RecordingStatus.READY
            rec.storage_key = done.storage_key
            rec.size_bytes = done.size_bytes
            rec.duration_ms = done.duration_ms
            rec.finalised_at = utcnow()
        db.commit()
    finally:
        db.close()


def finalise_later(recording_id: uuid.UUID) -> None:
    threading.Thread(target=finalise_now, args=(recording_id,), daemon=True).start()


def finish_orphaned(db: Session, session_id: uuid.UUID) -> None:
    """Finalise recordings left open when a room ends (e.g. the candidate's tab closed)."""
    ids = list(
        db.scalars(
            select(Recording.id).where(
                Recording.session_id == session_id,
                Recording.status == RecordingStatus.RECORDING,
            )
        )
    )
    for rid in ids:
        rec = db.get(Recording, rid)
        if rec is not None:
            rec.status = RecordingStatus.FINALISING
    db.commit()
    for rid in ids:
        finalise_later(rid)
