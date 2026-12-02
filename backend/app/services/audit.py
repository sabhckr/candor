"""Hash-chained audit log.

Each event commits (via HMAC keyed with CANDOR_SECRET_KEY) to the previous event's hash
within the same organisation, so deleting or editing a row breaks `verify_chain`.
Writers serialise on the organisation row (SELECT ... FOR NO KEY UPDATE on PostgreSQL).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import utcnow
from app.models import AuditEvent, Organization
from app.models.enums import ActorType

GENESIS = "0" * 64


def _digest(prev_hash: str, payload: dict[str, Any]) -> str:
    key = get_settings().secret_key.get_secret_value().encode()
    body = prev_hash + json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    return hmac.new(key, body.encode(), hashlib.sha256).hexdigest()


def _iso(dt: datetime) -> str:
    # Normalise to naive UTC so the digest survives drivers that drop tzinfo (SQLite).
    if dt.tzinfo is not None:
        dt = dt.astimezone(UTC).replace(tzinfo=None)
    return dt.isoformat(timespec="microseconds")


def _payload(ev: AuditEvent) -> dict[str, Any]:
    return {
        "org_id": str(ev.org_id),
        "seq": ev.seq,
        "actor_type": str(ev.actor_type),
        "actor_id": ev.actor_id,
        "action": ev.action,
        "target_type": ev.target_type,
        "target_id": ev.target_id,
        "details": ev.details,
        "created_at": _iso(ev.created_at),
    }


def record(
    db: Session,
    *,
    org_id: uuid.UUID,
    actor_type: ActorType,
    actor_id: uuid.UUID | str | None,
    action: str,
    target_type: str | None = None,
    target_id: uuid.UUID | str | None = None,
    details: dict[str, Any] | None = None,
) -> AuditEvent:
    """Append an event. The caller commits (so the event lands with the change it describes)."""
    # NO KEY UPDATE, not UPDATE: audit writers still queue one at a time, but the lock does
    # not conflict with the KEY SHARE locks that inserting rows referencing the organisation
    # takes. With plain FOR UPDATE, two requests that each inserted such a row and then
    # wrote an audit event waited on each other (a deadlock).
    db.execute(
        select(Organization.id).where(Organization.id == org_id).with_for_update(key_share=True)
    )
    last = db.execute(
        select(AuditEvent.seq, AuditEvent.hash)
        .where(AuditEvent.org_id == org_id)
        .order_by(AuditEvent.seq.desc())
        .limit(1)
    ).first()
    seq, prev = (last[0] + 1, last[1]) if last else (1, GENESIS)
    ev = AuditEvent(
        org_id=org_id,
        seq=seq,
        actor_type=actor_type,
        actor_id=str(actor_id) if actor_id else None,
        action=action,
        target_type=target_type,
        target_id=str(target_id) if target_id else None,
        details=details or {},
        created_at=utcnow(),
        prev_hash=prev,
        hash="",
    )
    ev.hash = _digest(prev, _payload(ev))
    db.add(ev)
    db.flush()
    return ev


def verify_chain(db: Session, org_id: uuid.UUID) -> tuple[bool, int | None]:
    """Return (ok, first_bad_seq)."""
    prev = GENESIS
    expected_seq = 1
    for ev in db.scalars(
        select(AuditEvent).where(AuditEvent.org_id == org_id).order_by(AuditEvent.seq)
    ):
        if ev.seq != expected_seq or ev.prev_hash != prev:
            return False, ev.seq
        if not hmac.compare_digest(ev.hash, _digest(prev, _payload(ev))):
            return False, ev.seq
        prev = ev.hash
        expected_seq += 1
    return True, None
