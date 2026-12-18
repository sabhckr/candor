"""Access tokens for the live exam room on a LiveKit media server.

A token is a short-lived JWT (HS256) signed with the API secret. It says who joins which
room and what they may do there, and the media server enforces it:

* a candidate may publish only their camera, microphone and screen, and may not receive
  anything: they never see or hear other candidates or the examiners;
* an examiner may receive, publish nothing and is hidden from candidates.

Identities carry no personal data. Candidates are known in the room only by their sitting
id. The media server tells every participant who else is connected, so a candidate's
browser can learn how many others are in the room and their opaque sitting ids, but never
a name, an email or any of their media.

When a sitting ends, the server also removes the candidate from the room, so a page that
keeps running (or a modified one) cannot go on sending.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import threading
import time
import urllib.error
import urllib.request
import uuid
from typing import Any

from sqlalchemy import event
from sqlalchemy.orm import Session

from app.core.config import get_settings

log = logging.getLogger(__name__)

CANDIDATE_PREFIX = "c-"
EXAMINER_PREFIX = "x-"
CANDIDATE_SOURCES = ["camera", "microphone", "screen_share"]


def configured() -> bool:
    s = get_settings()
    return bool(s.livekit_url and s.livekit_api_key and s.livekit_api_secret)


def room_name(exam_id: uuid.UUID) -> str:
    return f"candor-exam-{exam_id}"


def candidate_identity(session_id: uuid.UUID) -> str:
    return f"{CANDIDATE_PREFIX}{session_id}"


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _sign(claims: dict[str, Any]) -> str:
    s = get_settings()
    if not configured() or s.livekit_api_secret is None:
        raise RuntimeError("the live exam room is not configured")
    header = _b64(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    body = _b64(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode())
    signing_input = f"{header}.{body}".encode()
    sig = hmac.new(
        s.livekit_api_secret.get_secret_value().encode(), signing_input, hashlib.sha256
    ).digest()
    return f"{header}.{body}.{_b64(sig)}"


def _claims(identity: str, video: dict[str, Any], now: int | None = None) -> dict[str, Any]:
    s = get_settings()
    now = int(time.time()) if now is None else now
    return {
        "iss": s.livekit_api_key,
        "sub": identity,
        "nbf": now - 10,
        "exp": now + s.livekit_token_minutes * 60,
        "jti": uuid.uuid4().hex,
        "video": video,
    }


def candidate_token(exam_id: uuid.UUID, session_id: uuid.UUID) -> str:
    """Publish camera, microphone and screen; receive nothing; no data messages."""
    return _sign(
        _claims(
            candidate_identity(session_id),
            {
                "room": room_name(exam_id),
                "roomJoin": True,
                "canPublish": True,
                "canSubscribe": False,
                "canPublishData": False,
                "canPublishSources": CANDIDATE_SOURCES,
                "canUpdateOwnMetadata": False,
            },
        )
    )


def examiner_token(exam_id: uuid.UUID, user_id: uuid.UUID) -> str:
    """Receive only, hidden from candidates. Each tab gets its own identity, so two tabs of
    one examiner do not push each other out of the room."""
    return _sign(
        _claims(
            f"{EXAMINER_PREFIX}{user_id}-{uuid.uuid4().hex[:8]}",
            {
                "room": room_name(exam_id),
                "roomJoin": True,
                "canPublish": False,
                "canSubscribe": True,
                "canPublishData": False,
                "canUpdateOwnMetadata": False,
                "hidden": True,
            },
        )
    )


# ------------------------------------------------------------------ removing a candidate


def remove_candidate(db: Session, exam_id: uuid.UUID, session_id: uuid.UUID) -> None:
    """Take a candidate out of the room once the current transaction commits (an ended,
    terminated or revoked sitting). Runs in the background and never blocks or fails the
    request: the candidate's own page also leaves, and a new room token is refused."""
    if not configured():
        return
    room, identity = room_name(exam_id), candidate_identity(session_id)

    def after_commit(_session: Session) -> None:
        _spawn(room, identity)

    event.listen(db, "after_commit", after_commit, once=True)


def _spawn(room: str, identity: str) -> None:
    threading.Thread(
        target=_remove, args=(room, identity), name="livekit-remove", daemon=True
    ).start()


def _api_base() -> str:
    url = (get_settings().livekit_url or "").rstrip("/")
    if url.startswith("wss://"):
        return "https://" + url[len("wss://") :]
    if url.startswith("ws://"):
        return "http://" + url[len("ws://") :]
    return url


def _remove(room: str, identity: str) -> None:
    token = _sign(_claims("candor-api", {"room": room, "roomAdmin": True}))
    req = urllib.request.Request(  # noqa: S310 - the operator's own media server
        f"{_api_base()}/twirp/livekit.RoomService/RemoveParticipant",
        data=json.dumps({"room": room, "identity": identity}).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5):  # noqa: S310
            pass
    except urllib.error.HTTPError as e:
        if e.code != 404:  # 404: already gone, or the room has closed
            log.warning("exam room: removing a participant failed (HTTP %s)", e.code)
    except OSError as e:
        log.warning("exam room: media server unreachable (%s)", type(e).__name__)
