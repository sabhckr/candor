"""Paired devices for two optional setup checks: the desktop app-check helper and the phone
companion page.

Pairing is started by the candidate from the interview room, never by staff:

* App check: the room shows a short code; the candidate types it into the helper they run on
  their own computer. The helper then reports which apps from the published list are
  running. It never sends anything else.
* Phone: the room shows a link (and QR code) to a companion page; the phone reports when the
  page is hidden or shown, when the phone moves, and a heartbeat.

Devices authenticate with a random token, stored only as a digest. Every report is checked
against the open room and the agreement in force; when either is gone the device is told to
stop (410) and its token is revoked. Timestamps come from the server's session clock, so a
device can't place events on the timeline itself.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import secrets
import uuid
from datetime import datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_candidate_session, rate_limit
from app.core.db import as_utc, get_db, utcnow
from app.core.security import new_token, token_digest
from app.models import CandidateSession, CompanionDevice, Interview, LiveSession
from app.models.enums import LiveSessionStatus, SignalKind
from app.realtime.hub import in_db, ingest_server_signal
from app.services.app_list import APP_IDS, APP_LIST_VERSION, APPS, APPS_BY_ID
from app.services.live import effective_scopes, open_session_for, session_clock_ms

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["companion"])

CODE_TTL = timedelta(minutes=10)
PHONE_LINK_TTL = timedelta(minutes=30)  # to open the page; once open it stays paired
REPORT_EVERY_S = 5
HEARTBEAT_EVERY_S = 5
APP_LOST_AFTER_S = 20
PHONE_LOST_AFTER_S = 30
# A hidden phone page is suspended by the phone and can't send heartbeats; it is only
# reported as lost if it stays hidden this long.
PHONE_HIDDEN_LOST_AFTER_S = 600
MOVE_STORE_EVERY_S = 5

Kind = Literal["app_check", "phone"]
SCOPE: dict[str, str] = {"app_check": "app_check", "phone": "phone_companion"}


# ------------------------------------------------------------------ schemas


class AppPairOut(BaseModel):
    code: str  # shown as "1234-5678"
    expires_at: datetime


class PhoneLinkOut(BaseModel):
    # "/companion#<token>": the token is in the fragment, so it never reaches server logs.
    path: str
    expires_at: datetime


class AppMatchOut(BaseModel):
    id: str
    name: str
    category: str


class CompanionStatusOut(BaseModel):
    paired: bool
    # A report arrived recently enough that the device is considered connected.
    connected: bool
    seconds_since_report: int | None
    platform: str | None = None
    # App check: listed apps currently reported as running.
    running: list[AppMatchOut] = Field(default_factory=list)
    # Phone: whether the companion page is the one shown on the phone.
    visible: bool | None = None
    # Phone: the page said it was being closed (as opposed to going quiet).
    closed: bool | None = None


class CompanionsOut(BaseModel):
    app_check: CompanionStatusOut | None
    phone: CompanionStatusOut | None


class AppListOut(BaseModel):
    version: str
    apps: list[dict[str, Any]]


class HelperPairIn(BaseModel):
    code: str = Field(min_length=8, max_length=12)
    os: Literal["macOS", "Windows", "Linux", "other"]
    helper_version: str = Field(max_length=20, pattern=r"^[\w.\-]+$")


class HelperPairOut(BaseModel):
    token: str
    report_every_s: int
    app_list_version: str
    org_name: str


class HelperReportIn(BaseModel):
    token: str = Field(min_length=20, max_length=100)
    # Ids from the published list only. The helper never sends other program names.
    running: list[str] = Field(max_length=len(APPS))
    final: bool = False  # the helper is closing


class PhoneEventIn(BaseModel):
    token: str = Field(min_length=20, max_length=100)
    # "closed": the page is being closed or navigated away from (pagehide). Not sent when
    # the phone only suspends it; that arrives as "hidden".
    event: Literal["open", "heartbeat", "hidden", "visible", "moved", "closed"]
    motion: float | None = Field(default=None, ge=0, le=200)


class PhoneEventOut(BaseModel):
    org_name: str
    heartbeat_every_s: int


# ------------------------------------------------------------------ helpers


def _scope_ok(db: Session, iv: Interview, kind: str) -> bool:
    return bool(effective_scopes(db, iv).get(SCOPE[kind]))


def _require_room(db: Session, sess: CandidateSession, kind: Kind) -> LiveSession:
    live = open_session_for(db, sess.interview_id)
    if live is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "the interview room is not open")
    if not _scope_ok(db, sess.interview, kind):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "not covered by the agreement in force")
    return live


def _revoke_others(db: Session, session_id: uuid.UUID, kind: str) -> None:
    now = utcnow()
    for dev in db.scalars(
        select(CompanionDevice).where(
            CompanionDevice.session_id == session_id,
            CompanionDevice.kind == kind,
            CompanionDevice.revoked_at.is_(None),
        )
    ):
        dev.revoked_at = now


def _normalise_code(code: str) -> str:
    return re.sub(r"\D", "", code)


def _seconds_since(dt: datetime | None) -> int | None:
    return None if dt is None else max(0, int((utcnow() - as_utc(dt)).total_seconds()))


def _gone() -> HTTPException:
    return HTTPException(status.HTTP_410_GONE, "stop: the interview room or agreement ended")


class _Device:
    """A verified device and what it needs to report, read in one transaction."""

    def __init__(self, dev: CompanionDevice, live: LiveSession, iv: Interview) -> None:
        self.id = dev.id
        self.session_id = live.id
        self.interview_id = iv.id
        self.org_name = iv.org.name
        self.clock_ms = session_clock_ms(live)


def _verify(db: Session, token: str, kind: Kind) -> tuple[CompanionDevice, LiveSession, Interview]:
    dev = db.scalar(
        select(CompanionDevice)
        .where(CompanionDevice.token_digest == token_digest(token))
        # Reports from one device can arrive together (a reconnecting phone); the row lock
        # makes them apply one after the other so a state change is reported once.
        .with_for_update()
    )
    if dev is None or dev.kind != kind or dev.revoked_at is not None:
        raise _gone()
    live = db.get(LiveSession, dev.session_id)
    iv = db.get(Interview, live.interview_id) if live else None
    if live is None or iv is None or live.status != LiveSessionStatus.OPEN:
        dev.revoked_at = utcnow()
        db.commit()
        raise _gone()
    if not _scope_ok(db, iv, kind):
        dev.revoked_at = utcnow()
        db.commit()
        raise _gone()
    return dev, live, iv


def _matches(ids: list[str]) -> list[dict[str, str]]:
    return [
        {"id": i, "name": APPS_BY_ID[i]["name"], "category": APPS_BY_ID[i]["category"]}
        for i in sorted(ids)
    ]


# ------------------------------------------------------------------ candidate (room)


@router.post("/candidate/live/app-check/pair", response_model=AppPairOut, status_code=201)
def start_app_pairing(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> AppPairOut:
    """A fresh pairing code for the helper. Any earlier helper for this room is unpaired."""
    live = _require_room(db, sess, "app_check")
    _revoke_others(db, live.id, "app_check")
    code = f"{secrets.randbelow(10**8):08d}"
    expires = utcnow() + CODE_TTL
    db.add(
        CompanionDevice(
            session_id=live.id,
            kind="app_check",
            code_digest=token_digest(code),
            code_expires_at=expires,
        )
    )
    db.commit()
    return AppPairOut(code=f"{code[:4]}-{code[4:]}", expires_at=expires)


@router.post("/candidate/live/phone/link", response_model=PhoneLinkOut, status_code=201)
def start_phone_link(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> PhoneLinkOut:
    """A fresh companion link for the phone. Any earlier phone for this room is unpaired."""
    live = _require_room(db, sess, "phone")
    _revoke_others(db, live.id, "phone")
    token = new_token()
    expires = utcnow() + PHONE_LINK_TTL
    db.add(
        CompanionDevice(
            session_id=live.id,
            kind="phone",
            token_digest=token_digest(token),
            code_expires_at=expires,
        )
    )
    db.commit()
    return PhoneLinkOut(path=f"/companion#{token}", expires_at=expires)


def _status(dev: CompanionDevice | None, lost_after: int) -> CompanionStatusOut | None:
    if dev is None:
        return None
    since = _seconds_since(dev.last_seen_at)
    state = dev.state or {}
    connected = dev.paired_at is not None and since is not None and since <= lost_after
    if dev.kind == "phone" and state.get("visible") is False:
        connected = dev.paired_at is not None and not state.get("lost", False)
    if state.get("closed"):
        connected = False
    return CompanionStatusOut(
        paired=dev.paired_at is not None,
        connected=connected,
        seconds_since_report=since,
        platform=(dev.info or {}).get("os") or (dev.info or {}).get("platform"),
        running=[AppMatchOut(**m) for m in _matches(state.get("apps", []))],
        visible=state.get("visible") if dev.kind == "phone" else None,
        closed=bool(state.get("closed")) if dev.kind == "phone" else None,
    )


def companions_for(db: Session, session_id: uuid.UUID) -> CompanionsOut:
    def latest(kind: str) -> CompanionDevice | None:
        return db.scalar(
            select(CompanionDevice)
            .where(
                CompanionDevice.session_id == session_id,
                CompanionDevice.kind == kind,
                CompanionDevice.revoked_at.is_(None),
            )
            .order_by(CompanionDevice.created_at.desc())
            .limit(1)
        )

    return CompanionsOut(
        app_check=_status(latest("app_check"), APP_LOST_AFTER_S),
        phone=_status(latest("phone"), PHONE_LOST_AFTER_S),
    )


@router.get("/candidate/live/companions", response_model=CompanionsOut)
def candidate_companions(
    sess: CandidateSession = Depends(get_candidate_session), db: Session = Depends(get_db)
) -> CompanionsOut:
    """Exactly what the paired devices are reporting, so the candidate sees what staff see."""
    live = open_session_for(db, sess.interview_id)
    if live is None:
        return CompanionsOut(app_check=None, phone=None)
    return companions_for(db, live.id)


# ------------------------------------------------------------------ desktop helper


@router.get("/companion/app-list", response_model=AppListOut)
def app_list() -> AppListOut:
    """The published list the helper compares running program names against."""
    return AppListOut(
        version=APP_LIST_VERSION, apps=[dict(a) for a in APPS if not a.get("optional")]
    )


@router.post(
    "/companion/app-check/pair",
    response_model=HelperPairOut,
    dependencies=[Depends(rate_limit("companion-pair", 10))],
)
async def helper_pair(body: HelperPairIn) -> HelperPairOut:
    code = _normalise_code(body.code)
    if len(code) != 8:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "the code has 8 digits")
    token = new_token()

    def pair(db: Session) -> _Device:
        dev = db.scalar(
            select(CompanionDevice)
            .where(
                CompanionDevice.code_digest == token_digest(code),
                CompanionDevice.kind == "app_check",
                CompanionDevice.revoked_at.is_(None),
                CompanionDevice.paired_at.is_(None),
            )
            .with_for_update()
        )
        if dev is None or dev.code_expires_at is None or as_utc(dev.code_expires_at) < utcnow():
            raise HTTPException(status.HTTP_404_NOT_FOUND, "unknown or expired code")
        live = db.get(LiveSession, dev.session_id)
        iv = db.get(Interview, live.interview_id) if live else None
        if live is None or iv is None or live.status != LiveSessionStatus.OPEN:
            raise _gone()
        if not _scope_ok(db, iv, "app_check"):
            raise _gone()
        now = utcnow()
        dev.code_digest = None
        dev.token_digest = token_digest(token)
        dev.paired_at = dev.last_seen_at = now
        dev.info = {"os": body.os, "helper": body.helper_version}
        dev.state = {"apps": []}
        db.commit()
        return _Device(dev, live, iv)

    d = await in_db(pair)
    await ingest_server_signal(
        d.session_id,
        d.interview_id,
        d.clock_ms,
        SignalKind.APPS,
        {"state": "connected", "os": body.os},
    )
    ensure_watchdog()
    return HelperPairOut(
        token=token,
        report_every_s=REPORT_EVERY_S,
        app_list_version=APP_LIST_VERSION,
        org_name=d.org_name,
    )


@router.post("/companion/app-check/report", status_code=204)
async def helper_report(body: HelperReportIn) -> Response:
    unknown = [i for i in body.running if i not in APP_IDS]
    if unknown:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown app id")

    def record(db: Session) -> tuple[_Device, dict[str, Any] | None, dict[str, Any] | None]:
        dev, live, iv = _verify(db, body.token, "app_check")
        state = dict(dev.state or {})
        before = set(state.get("apps", []))
        now = set(body.running)
        reconnect: dict[str, Any] | None = None
        if state.get("lost"):
            # Reports resumed after a gap: everything running is reported afresh.
            reconnect = {"state": "connected", "os": (dev.info or {}).get("os")}
            before = set()
        started, closed = sorted(now - before), sorted(before - now)
        dev.last_seen_at = utcnow()
        dev.state = {"apps": sorted(now)}
        event: dict[str, Any] | None = None
        if started or closed or body.final:
            event = {
                "state": "stopped" if body.final else "report",
                "running": _matches(sorted(now)),
                "started": started,
                "closed": closed,
            }
        if body.final:
            dev.revoked_at = utcnow()
        db.commit()
        return _Device(dev, live, iv), reconnect, event

    d, reconnect, event = await in_db(record)
    for ev in (reconnect, event):
        if ev is not None:
            await ingest_server_signal(
                d.session_id, d.interview_id, d.clock_ms, SignalKind.APPS, ev
            )
    return Response(status_code=204)


# ------------------------------------------------------------------ phone companion


@router.post(
    "/companion/phone/event",
    response_model=PhoneEventOut,
    dependencies=[Depends(rate_limit("companion-phone", 120))],
)
async def phone_event(body: PhoneEventIn, request: Request) -> PhoneEventOut:
    platform = (request.headers.get("user-agent") or "")[:200]

    def record(db: Session) -> tuple[_Device, list[dict[str, Any]]]:
        dev = db.scalar(
            select(CompanionDevice)
            .where(CompanionDevice.token_digest == token_digest(body.token))
            .with_for_update()
        )
        # The link opens once, before it expires; after that the phone stays paired.
        if dev is not None and dev.paired_at is None:
            expires = dev.code_expires_at
            if expires is None or as_utc(expires) < utcnow():
                raise _gone()
        dev, live, iv = _verify(db, body.token, "phone")
        state = dict(dev.state or {})
        events: list[dict[str, Any]] = []
        now = utcnow()
        if body.event == "closed":
            # Once: a closed page that is already reported as gone adds nothing.
            if dev.paired_at is not None and not state.get("lost"):
                state.update(lost=True, closed=True)
                events.append({"state": "closed"})
        elif dev.paired_at is None:
            dev.paired_at = now
            dev.info = {"platform": _platform(platform)}
            state = {"visible": True}
            events.append({"state": "connected"})
        elif state.get("lost"):
            # Back after going quiet or being closed (e.g. the page was reloaded).
            state.pop("lost", None)
            state.pop("closed", None)
            state["visible"] = True
            events.append({"state": "connected"})
        if body.event == "closed":
            pass  # handled above
        elif body.event == "hidden" and state.get("visible", True):
            state["visible"] = False
            events.append({"state": "hidden"})
        elif body.event in ("visible", "open", "heartbeat") and state.get("visible") is False:
            state["visible"] = True
            events.append({"state": "visible"})
        elif body.event == "moved":
            last = state.get("moved_at")
            if last is None or (now.timestamp() - float(last)) >= MOVE_STORE_EVERY_S:
                state["moved_at"] = now.timestamp()
                events.append({"state": "moved", "motion": body.motion})
        dev.last_seen_at = now
        dev.state = state
        db.commit()
        return _Device(dev, live, iv), events

    d, events = await in_db(record)
    for ev in events:
        await ingest_server_signal(d.session_id, d.interview_id, d.clock_ms, SignalKind.PHONE, ev)
    ensure_watchdog()
    return PhoneEventOut(org_name=d.org_name, heartbeat_every_s=HEARTBEAT_EVERY_S)


def _platform(ua: str) -> str:
    for needle, name in (("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android")):
        if needle in ua:
            return name
    return "phone"


# ------------------------------------------------------------------ watchdog


async def sweep_once() -> int:
    """Report paired devices that went quiet. Returns how many were reported."""

    def find(db: Session) -> list[tuple[_Device, SignalKind, dict[str, Any]]]:
        out: list[tuple[_Device, SignalKind, dict[str, Any]]] = []
        for dev in db.scalars(
            select(CompanionDevice).where(
                CompanionDevice.paired_at.is_not(None), CompanionDevice.revoked_at.is_(None)
            )
        ):
            state = dict(dev.state or {})
            if state.get("lost"):
                continue
            since = _seconds_since(dev.last_seen_at) or 0
            if dev.kind == "app_check":
                limit, kind = APP_LOST_AFTER_S, SignalKind.APPS
            else:
                hidden = state.get("visible") is False
                limit = PHONE_HIDDEN_LOST_AFTER_S if hidden else PHONE_LOST_AFTER_S
                kind = SignalKind.PHONE
            if since <= limit:
                continue
            live = db.get(LiveSession, dev.session_id)
            iv = db.get(Interview, live.interview_id) if live else None
            if live is None or iv is None or live.status != LiveSessionStatus.OPEN:
                dev.revoked_at = utcnow()
                continue
            state["lost"] = True
            if dev.kind == "app_check":
                state["apps"] = []
            dev.state = state
            out.append((_Device(dev, live, iv), kind, {"state": "lost", "silent_s": since}))
        db.commit()
        return out

    found = await in_db(find)
    for d, kind, ev in found:
        await ingest_server_signal(d.session_id, d.interview_id, d.clock_ms, kind, ev)
    return len(found)


_watchdog: asyncio.Task[None] | None = None


async def _watch() -> None:
    while True:
        await asyncio.sleep(5)
        try:
            await sweep_once()
        except Exception:  # keep watching; one bad sweep must not stop reporting
            log.exception("companion watchdog sweep failed")


def ensure_watchdog() -> None:
    global _watchdog
    if _watchdog is None or _watchdog.done():
        with contextlib.suppress(RuntimeError):
            _watchdog = asyncio.get_running_loop().create_task(_watch())
