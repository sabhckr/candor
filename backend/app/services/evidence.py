"""Encrypted stills: camera snapshots and identity photos.

Same scheme as recordings: each item has its own random 256-bit key, stored only wrapped
(AES-GCM) by the server's master key; the file is AES-GCM encrypted with the item's id as
associated data. Files live under the media directory, outside any public path, and are
served only through authorised, audited endpoints.
"""

from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import utcnow
from app.models import EvidenceItem, ExamSession, RetentionLog
from app.models.enums import ActorType
from app.services import audit
from app.services.recordings import NONCE, _unwrap, new_wrapped_key

MAX_IMAGE_BYTES = 1_500_000
# Magic numbers of the image types a browser canvas produces.
_SIGNATURES = {"image/jpeg": b"\xff\xd8\xff", "image/webp": b"RIFF", "image/png": b"\x89PNG"}


def _root() -> Path:
    return Path(get_settings().media_dir) / "evidence"


def sniff(data: bytes) -> str | None:
    """The image type the bytes really are, or None. The client's content type is ignored."""
    for mime, magic in _SIGNATURES.items():
        if data.startswith(magic) and (mime != "image/webp" or data[8:12] == b"WEBP"):
            return mime
    return None


def store(db: Session, es: ExamSession, kind: str, data: bytes) -> EvidenceItem:
    if not data or len(data) > MAX_IMAGE_BYTES:
        raise ValueError("image size out of range")
    mime = sniff(data)
    if mime is None:
        raise ValueError("not a JPEG, PNG or WebP image")
    item_id = uuid.uuid4()
    wrapped = new_wrapped_key(item_id)
    key = _unwrap(item_id, wrapped)
    nonce = os.urandom(NONCE)
    rel = Path(str(es.id)) / f"{item_id}.enc"
    path = _root() / rel
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_suffix(".part")
    tmp.write_bytes(nonce + AESGCM(key).encrypt(nonce, data, item_id.bytes))
    tmp.replace(path)
    item = EvidenceItem(
        id=item_id,
        org_id=es.org_id,
        session_id=es.id,
        kind=kind,
        mime_type=mime,
        size_bytes=len(data),
        wrapped_key=wrapped,
        storage_key=str(rel),
    )
    db.add(item)
    db.flush()
    return item


def read(item: EvidenceItem) -> bytes:
    raw = (_root() / item.storage_key).read_bytes()
    key = _unwrap(item.id, item.wrapped_key)
    return AESGCM(key).decrypt(raw[:NONCE], raw[NONCE:], item.id.bytes)


def purge_expired(db: Session, now: datetime | None = None) -> int:
    """Hard-delete snapshots and identity photos past the retention period: the file first,
    then the row, then one audit record per organisation saying how many went. If a file
    cannot be removed its row is kept, so the job tries again and nothing is orphaned."""
    now = now or utcnow()
    cutoff = now - timedelta(days=get_settings().evidence_retention_days)
    gone: dict[tuple[uuid.UUID, str], int] = {}
    for item in db.scalars(select(EvidenceItem).where(EvidenceItem.captured_at < cutoff)):
        path = _root() / item.storage_key
        try:
            path.unlink(missing_ok=True)
        except OSError:
            continue
        gone[(item.org_id, item.kind)] = gone.get((item.org_id, item.kind), 0) + 1
        db.delete(item)
    db.flush()
    for (org_id, kind), n in gone.items():
        db.add(RetentionLog(org_id=org_id, kind=kind, deleted=n, older_than=cutoff, ran_at=now))
        audit.record(
            db,
            org_id=org_id,
            actor_type=ActorType.SYSTEM,
            actor_id=None,
            action="evidence.purged",
            target_type="organization",
            target_id=org_id,
            details={"kind": kind, "deleted": n, "older_than": cutoff.isoformat()},
        )
    # Empty sitting folders are removed; a folder that still has files is left alone.
    root = _root()
    if root.is_dir():
        for d in root.iterdir():
            if d.is_dir() and not any(d.iterdir()):
                d.rmdir()
    return sum(gone.values())
