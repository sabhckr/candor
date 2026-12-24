"""The live interview WebSocket: presence, WebRTC signalling, and measurement ingest.

One endpoint, `/api/ws/live/{session_id}?role=candidate|staff`.

Security:
* Origin must be an allowed origin (WebSockets are not covered by CORS).
* The cookie (candidate or staff) is resolved exactly as for HTTP, then the first message
  must carry the session's CSRF token.
* Candidates can connect only to their own interview's open room; staff only to
  interviews they may access.
* Every measurement and audio segment is checked against the agreement in force
  (`scope_allowed`) before it is stored or shown, and re-checked when consent changes.
* Inbound measurements are validated against strict schemas; sizes and rates are capped.

Media never passes through this server: browsers connect peer to peer (WebRTC) and this
socket only relays their offers, answers and ICE candidates.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
import struct
import time
import uuid
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.api.deps import CANDIDATE_COOKIE, STAFF_COOKIE, candidate_from_token, staff_from_token
from app.core.config import get_settings
from app.core.db import get_db, utcnow
from app.core.security import constant_time_equals
from app.models import (
    Interview,
    LiveSession,
    Observation,
    SignalSample,
    TranscriptSegment,
)
from app.models.enums import ActorType, LiveSessionStatus, Provenance, SignalKind
from app.realtime import describe, ice, transcribe
from app.realtime.bus import Subscription, bus
from app.realtime.rules import Draft, RulesEngine
from app.schemas.live import (
    EITHER_SCOPE,
    SERVER_ONLY,
    SIGNAL_MODELS,
    SIGNAL_SCOPE,
    ObservationOut,
    Overlay,
    TranscriptOut,
)
from app.services import audit
from app.services.access import can_access
from app.services.categories import ensure_categories
from app.services.live import effective_scopes, session_clock_ms

log = logging.getLogger("candor.live")
router = APIRouter()

Role = Literal["candidate", "staff"]

MAX_TEXT_BYTES = 64 * 1024
MAX_SPEECH_BYTES = transcribe.SAMPLE_RATE * 2 * transcribe.MAX_SECONDS + 4096
RATE_PER_SECOND = 60
# Landmark overlay frames (for drawing over the video) are relayed, never stored, and capped
# separately so they cannot crowd out measurements.
OVERLAY_PER_SECOND = 15
FUTURE_SLACK_MS = 10_000
SPEECH_QUEUE = 20
WINDOW_KEEP_MS = 10 * 60_000


# ------------------------------------------------------------------ database helpers


async def in_db[T](fn: Callable[[Session], T]) -> T:
    """Run blocking ORM work in a worker thread with its own session."""

    def run() -> T:
        gen = get_db()
        db = next(gen)
        try:
            return fn(db)
        finally:
            with contextlib.suppress(StopIteration):
                next(gen)

    return await asyncio.to_thread(run)


@dataclass
class Identity:
    role: Role
    name: str
    user_id: uuid.UUID | None
    csrf: str
    interview_id: uuid.UUID
    org_id: uuid.UUID


def _authenticate(
    db: Session, session_id: uuid.UUID, role: Role, cookies: dict[str, str]
) -> Identity | None:
    live = db.get(LiveSession, session_id)
    if live is None or live.status != LiveSessionStatus.OPEN:
        return None
    iv = db.get(Interview, live.interview_id)
    if iv is None:
        return None
    if role == "candidate":
        sess = candidate_from_token(db, cookies.get(CANDIDATE_COOKIE))
        if sess is None or sess.interview_id != iv.id:
            return None
        return Identity(
            "candidate", iv.candidate.full_name, None, sess.csrf_token, iv.id, iv.org_id
        )
    ctx = staff_from_token(db, cookies.get(STAFF_COOKIE))
    if ctx is None or not can_access(ctx.user, iv):
        return None
    return Identity(
        "staff", ctx.user.full_name, ctx.user.id, ctx.session.csrf_token, iv.id, iv.org_id
    )


# ------------------------------------------------------------------ per-session runtime


@dataclass
class Peer:
    id: str
    role: Role
    name: str

    def public(self) -> dict[str, str]:
        return {"id": self.id, "role": self.role, "name": self.name}


@dataclass
class Runtime:
    """State shared by all connections to one open room (rules, queues, summaries)."""

    session_id: uuid.UUID
    interview_id: uuid.UUID
    peers: dict[str, Peer] = field(default_factory=dict)
    rules: RulesEngine = field(default_factory=RulesEngine)
    speech: asyncio.Queue[tuple[int, int, bytes]] = field(
        default_factory=lambda: asyncio.Queue(maxsize=SPEECH_QUEUE)
    )
    recent: deque[tuple[int, str, dict[str, Any]]] = field(default_factory=deque)
    recent_text: deque[tuple[int, int, str]] = field(default_factory=deque)
    recent_obs: deque[tuple[int, str]] = field(default_factory=deque)
    tasks: list[asyncio.Task[None]] = field(default_factory=list)
    dropped_speech: int = 0

    def remember(self, t_ms: int, kind: str, data: dict[str, Any]) -> None:
        self.recent.append((t_ms, kind, data))
        while self.recent and t_ms - self.recent[0][0] > WINDOW_KEEP_MS:
            self.recent.popleft()


_runtimes: dict[uuid.UUID, Runtime] = {}
# One rules engine per open room, shared by browser connections and paired devices (which
# report over plain HTTP and may keep reporting while nobody is connected).
_session_rules: dict[uuid.UUID, RulesEngine] = {}


def rules_for(session_id: uuid.UUID) -> RulesEngine:
    return _session_rules.setdefault(session_id, RulesEngine())


def _runtime(session_id: uuid.UUID, interview_id: uuid.UUID) -> Runtime:
    rt = _runtimes.get(session_id)
    if rt is None:
        rt = Runtime(session_id, interview_id, rules=rules_for(session_id))
        _runtimes[session_id] = rt
        rt.tasks.append(asyncio.create_task(_transcription_worker(rt)))
        rt.tasks.append(asyncio.create_task(_summary_worker(rt)))
    return rt


def _drop_runtime(rt: Runtime) -> None:
    if _runtimes.get(rt.session_id) is rt:
        del _runtimes[rt.session_id]
    for t in rt.tasks:
        t.cancel()


def _publish(rt: Runtime, event: dict[str, Any]) -> None:
    bus.publish(rt.interview_id, {**event, "session_id": str(rt.session_id)})


# ------------------------------------------------------------------ storage


def _store_observations(
    session_id: uuid.UUID, drafts: list[Draft]
) -> Callable[[Session], list[dict[str, Any]]]:
    def run(db: Session) -> list[dict[str, Any]]:
        rows = [
            Observation(
                session_id=session_id,
                t_ms=d.t_ms,
                end_ms=d.end_ms,
                category_key=d.category_key,
                provenance=d.provenance,
                title=d.title,
                detail=d.detail,
                confidence=d.confidence,
                evidence=d.evidence,
                source=d.source,
            )
            for d in drafts
        ]
        db.add_all(rows)
        db.commit()
        return [ObservationOut.model_validate(r).model_dump(mode="json") for r in rows]

    return run


async def ingest_server_signal(
    session_id: uuid.UUID, interview_id: uuid.UUID, t_ms: int, kind: SignalKind, raw: dict[str, Any]
) -> None:
    """Store, publish and run the rules on a measurement the server itself created from a
    paired device's report (app check, phone companion). The caller has already checked the
    device, the open room and the agreement."""
    data = SIGNAL_MODELS[kind].model_validate(raw).model_dump(mode="json")

    def store(db: Session) -> None:
        db.add(SignalSample(session_id=session_id, kind=kind, t_ms=t_ms, data=data))
        db.commit()

    await in_db(store)
    event = {"type": "signal", "kind": str(kind), "t_ms": t_ms, "data": data, "audience": "staff"}
    bus.publish(interview_id, {**event, "session_id": str(session_id)})
    rt = _runtimes.get(session_id)
    if rt is not None:
        rt.remember(t_ms, str(kind), data)
    drafts = rules_for(session_id).feed(kind, t_ms, data)
    if drafts:
        for obs in await in_db(_store_observations(session_id, drafts)):
            if rt is not None:
                rt.recent_obs.append((obs["t_ms"], obs["title"]))
            bus.publish(
                interview_id,
                {
                    "type": "observation",
                    "observation": obs,
                    "audience": "staff",
                    "session_id": str(session_id),
                },
            )


async def _emit(rt: Runtime, drafts: list[Draft]) -> None:
    if not drafts:
        return
    for obs in await in_db(_store_observations(rt.session_id, drafts)):
        rt.recent_obs.append((obs["t_ms"], obs["title"]))
        _publish(rt, {"type": "observation", "observation": obs, "audience": "staff"})


# ------------------------------------------------------------------ workers


async def _transcription_worker(rt: Runtime) -> None:
    loop = asyncio.get_running_loop()
    engine = transcribe.get_transcriber()
    while True:
        start_ms, end_ms, pcm = await rt.speech.get()
        try:
            result = await loop.run_in_executor(transcribe.executor, engine.transcribe, pcm)
        except Exception:  # noqa: BLE001 (keep the room alive whatever the model does)
            log.exception("transcription failed")
            status, detail = engine.status()
            _publish(
                rt,
                {
                    "type": "capability",
                    "transcription": status,
                    "detail": detail,
                    "audience": "staff",
                },
            )
            continue
        if not result.text:
            continue

        def store(
            db: Session,
            text: str = result.text,
            conf: float | None = result.confidence,
            s: int = start_ms,
            e: int = end_ms,
        ) -> dict[str, Any]:
            seg = TranscriptSegment(
                session_id=rt.session_id,
                speaker="candidate",
                start_ms=s,
                end_ms=e,
                text=text,
                confidence=conf,
                engine=engine.engine,
            )
            db.add(seg)
            db.commit()
            return TranscriptOut.model_validate(seg).model_dump(mode="json")

        seg = await in_db(store)
        rt.recent_text.append((start_ms, end_ms, result.text))
        while rt.recent_text and end_ms - rt.recent_text[0][1] > WINDOW_KEEP_MS:
            rt.recent_text.popleft()
        _publish(rt, {"type": "transcript", "segment": seg, "audience": "staff"})


def summarise_window(rt: Runtime, start: int, end: int) -> dict[str, Any] | None:
    """Aggregate numbers for one window: the only measurement input the AI ever sees."""
    visual = [d for t, k, d in rt.recent if k == "visual" and start <= t < end]
    audio = [d for t, k, d in rt.recent if k == "audio" and start <= t < end]
    text = [x for s, e, x in rt.recent_text if s < end and e > start]
    if not visual and not audio and not text:
        return None

    def mean(xs: list[float]) -> float | None:
        return round(sum(xs) / len(xs), 2) if xs else None

    tracked = [v for v in visual if v["trackers"]["face"] == "ok"]
    gaze = [v["gaze"] for v in tracked if v.get("gaze")]
    heads = [v["head"] for v in tracked if v.get("head")]
    hands = [h for v in visual for h in (v.get("left_hand"), v.get("right_hand")) if h]
    return {
        "window_seconds": round((end - start) / 1000),
        "transcript": " ".join(text)[:4000],
        "speech_seconds": round(sum(a["speech"] for a in audio)),
        "audio_seconds_measured": len(audio),
        "face_tracking_available_seconds": len(tracked),
        "face_in_view_share": mean([v["face_visible"] for v in tracked]),
        "upper_body_in_view_share": mean(
            [v["body_visible"] for v in visual if v["trackers"]["pose"] == "ok"]
        ),
        "approx_gaze_on_screen_share": mean([g["on_screen"] for g in gaze]),
        "approx_gaze_tracking_quality": mean([g["confidence"] for g in gaze]),
        "approx_mean_abs_head_turn_degrees": mean([abs(h["yaw"]) for h in heads]),
        "hand_gesture_count": sum(h["gestures"] for h in hands),
        "detected_events": [title for t, title in rt.recent_obs if start <= t < end][:10],
    }


async def _summary_worker(rt: Runtime) -> None:
    interval = get_settings().ai_summary_interval_seconds * 1000
    describer = describe.get_describer()
    next_start: int | None = None
    while True:
        await asyncio.sleep(interval / 1000)
        if describer.status()[0] != "available" or not any(
            p.role == "candidate" for p in rt.peers.values()
        ):
            continue

        def check(db: Session) -> tuple[bool, int]:
            live = db.get(LiveSession, rt.session_id)
            if live is None:
                return False, 0
            iv = db.get(Interview, rt.interview_id)
            ok = iv is not None and effective_scopes(db, iv).get("ai_descriptions", False)
            return ok, session_clock_ms(live)

        allowed, now = await in_db(check)
        start = next_start if next_start is not None else max(0, now - interval)
        next_start = now
        if not allowed:
            continue
        window = summarise_window(rt, start, now)
        if window is None:
            continue
        text = await describer.describe(window)
        if text is None:
            continue
        await _emit(
            rt,
            [
                Draft(
                    t_ms=start,
                    end_ms=now,
                    category_key="summary",
                    provenance=Provenance.AI_DESCRIPTION,
                    title="AI summary of this minute",
                    detail=text,
                    confidence=None,
                    evidence={"inputs": {k: v for k, v in window.items() if k != "transcript"}},
                    source=f"ai:{describer.model}",
                )
            ],
        )


# ------------------------------------------------------------------ connection


class RateGate:
    def __init__(self, per_second: int) -> None:
        self.capacity = float(per_second)
        self.tokens = float(per_second)
        self.rate = float(per_second)
        self.last = time.monotonic()
        self.dropped = 0

    def allow(self) -> bool:
        now = time.monotonic()
        self.tokens = min(self.capacity, self.tokens + (now - self.last) * self.rate)
        self.last = now
        if self.tokens >= 1:
            self.tokens -= 1
            return True
        self.dropped += 1
        return False


class Connection:
    def __init__(self, ws: WebSocket, ident: Identity, live_id: uuid.UUID) -> None:
        self.ws = ws
        self.ident = ident
        self.live_id = live_id
        self.peer = Peer(secrets.token_urlsafe(9), ident.role, ident.name)
        self.scopes: dict[str, bool] = {}
        self.clock_base_ms = 0
        self.gate = RateGate(RATE_PER_SECOND)
        self.overlay_gate = RateGate(OVERLAY_PER_SECOND)
        self.rt: Runtime | None = None
        self.closed = False
        self.notified_scope: set[str] = set()

    async def send(self, msg: dict[str, Any]) -> None:
        if not self.closed:
            try:
                await self.ws.send_json(msg)
            except (WebSocketDisconnect, RuntimeError):
                self.closed = True

    async def refresh_scopes(self) -> None:
        def run(db: Session) -> dict[str, bool]:
            iv = db.get(Interview, self.ident.interview_id)
            return effective_scopes(db, iv) if iv else {}

        self.scopes = await in_db(run)

    # -------------------------------------------------------------- outbound (bus)

    async def forward(self, sub: Subscription) -> None:
        while not self.closed:
            event = await sub.queue.get()
            sid = event.get("session_id")
            if sid is not None and sid != str(self.live_id):
                continue
            to = event.get("to")
            if to is not None and to != self.peer.id:
                continue
            if event.get("from") == self.peer.id:
                continue
            audience = event.get("audience", "all")
            if audience not in ("all", self.peer.role):
                continue
            kind = event.get("type")
            if kind == "consent_changed":
                await self.refresh_scopes()
                await self.send({"type": "scopes", "scopes": self.scopes})
                continue
            if kind == "session_ended":
                await self.send({"type": "session_ended", "reason": event.get("reason")})
                self.closed = True
                with contextlib.suppress(Exception):
                    await self.ws.close(code=1000)
                return
            out = {k: v for k, v in event.items() if k not in ("audience", "to", "session_id")}
            await self.send(out)

    # -------------------------------------------------------------- inbound

    def clamp_t(self, t: object) -> int | None:
        if not isinstance(t, int | float):
            return None
        now = self.clock_base_ms + int((time.monotonic() - self._joined) * 1000)
        t = int(t)
        if t < 0 or t > now + FUTURE_SLACK_MS:
            return None
        return t

    async def handle_text(self, raw: str) -> None:
        if len(raw) > MAX_TEXT_BYTES:
            await self.send({"type": "error", "error": "message too large"})
            return
        try:
            msg = json.loads(raw)
        except ValueError:
            return
        if not isinstance(msg, dict):
            return
        kind = msg.get("type")
        rt = self.rt
        if rt is None:
            return
        if kind == "ping":
            await self.send(
                {
                    "type": "pong",
                    "t": msg.get("t"),
                    "clock_ms": self.clock_base_ms + int((time.monotonic() - self._joined) * 1000),
                }
            )
        elif kind == "rtc":
            target = msg.get("to")
            if isinstance(target, str) and target in rt.peers and self.media_allowed():
                _publish(
                    rt, {"type": "rtc", "from": self.peer.id, "to": target, "data": msg.get("data")}
                )
        elif kind == "signal" and self.peer.role == "candidate":
            await self.handle_signal(rt, msg)
        elif kind == "signal" and msg.get("kind") == SignalKind.TURN.value:
            # Interviewers send only their own speech start/stop, for answer timing.
            await self.handle_signal(rt, msg)
        elif kind == "overlay" and self.peer.role == "candidate":
            await self.handle_overlay(rt, msg)

    def media_allowed(self) -> bool:
        if self.peer.role == "staff":
            return True
        return bool(self.scopes.get("live_video") or self.scopes.get("live_audio"))

    async def refuse(self, scope: str) -> None:
        if scope not in self.notified_scope:
            self.notified_scope.add(scope)
            await self.send(
                {
                    "type": "rejected",
                    "scope": scope,
                    "reason": "not covered by the agreement in force",
                }
            )

    async def handle_signal(self, rt: Runtime, msg: dict[str, Any]) -> None:
        try:
            kind = SignalKind(str(msg.get("kind")))
        except ValueError:
            return
        if kind in SERVER_ONLY:
            return  # only the server writes these, from a paired device's reports
        scope = SIGNAL_SCOPE[kind]
        # Status reports (e.g. "microphone switched off") belong to whichever observation
        # category they describe; either one being agreed is enough.
        allowed = self.scopes.get(scope) or (
            kind in EITHER_SCOPE and self.scopes.get("audio_observation")
        )
        if not allowed:
            if self.peer.role == "candidate":
                await self.refuse(scope)
            return
        t = self.clamp_t(msg.get("t_ms"))
        if t is None:
            return
        raw = msg.get("data")
        if kind == SignalKind.TURN:
            # The speaker is whoever is connected, never what the client claims.
            if not isinstance(raw, dict):
                return
            raw = {**raw, "speaker": self.peer.role}
        try:
            data = SIGNAL_MODELS[kind].model_validate(raw).model_dump(mode="json")
        except ValidationError:
            await self.send({"type": "error", "error": f"invalid {kind} sample"})
            return

        def store(db: Session) -> None:
            db.add(SignalSample(session_id=rt.session_id, kind=kind, t_ms=t, data=data))
            db.commit()

        await in_db(store)
        rt.remember(t, str(kind), data)
        _publish(
            rt, {"type": "signal", "kind": str(kind), "t_ms": t, "data": data, "audience": "staff"}
        )
        await _emit(rt, rt.rules.feed(kind, t, data))

    async def handle_overlay(self, rt: Runtime, msg: dict[str, Any]) -> None:
        """Eye, hand and body landmark positions for drawing over the interviewer's video.

        Validated like a measurement, relayed to staff, and not stored anywhere."""
        if not self.scopes.get("visual_observation"):
            await self.refuse("visual_observation")
            return
        if not self.overlay_gate.allow():
            return
        t = self.clamp_t(msg.get("t_ms"))
        if t is None:
            return
        try:
            data = Overlay.model_validate(msg.get("data")).model_dump(mode="json")
        except ValidationError:
            return
        _publish(rt, {"type": "overlay", "t_ms": t, "data": data, "audience": "staff"})

    async def handle_bytes(self, raw: bytes) -> None:
        """Speech segment: <uint32 header length><JSON header><16 kHz mono int16 PCM>."""
        rt = self.rt
        if rt is None or self.peer.role != "candidate":
            return
        if not self.scopes.get("transcription"):
            await self.refuse("transcription")
            return
        if len(raw) < 4 or len(raw) > MAX_SPEECH_BYTES:
            return
        (hlen,) = struct.unpack_from("<I", raw)
        if hlen > 512 or 4 + hlen > len(raw):
            return
        try:
            header = json.loads(raw[4 : 4 + hlen])
        except ValueError:
            return
        start, end = self.clamp_t(header.get("t_ms")), self.clamp_t(header.get("end_ms"))
        pcm = raw[4 + hlen :]
        if start is None or end is None or end <= start or len(pcm) % 2:
            return
        try:
            rt.speech.put_nowait((start, end, pcm))
        except asyncio.QueueFull:
            rt.dropped_speech += 1

    # -------------------------------------------------------------- lifecycle

    _joined = 0.0

    async def run(self) -> None:
        live_id = self.live_id

        def join(db: Session) -> tuple[int, list[dict[str, Any]]]:
            live = db.get(LiveSession, live_id)
            if live is None:
                raise RuntimeError("session vanished")
            if self.peer.role == "candidate" and live.candidate_joined_at is None:
                live.candidate_joined_at = utcnow()
            iv = db.get(Interview, self.ident.interview_id)
            if iv is None:
                raise RuntimeError("interview vanished")
            audit.record(
                db,
                org_id=iv.org_id,
                actor_type=ActorType.CANDIDATE if self.ident.user_id is None else ActorType.USER,
                actor_id=self.ident.user_id or iv.candidate_id,
                action=f"live.{self.peer.role}_joined",
                target_type="interview",
                target_id=iv.id,
                details={"session_id": str(live_id)},
            )
            cats = [
                {"key": c.key, "label": c.label, "built_in": c.built_in, "quick_tag": c.quick_tag}
                for c in ensure_categories(db, iv.org_id)
                if c.enabled
            ]
            db.commit()
            return session_clock_ms(live), cats

        clock, categories = await in_db(join)
        await self.refresh_scopes()
        self.clock_base_ms, self._joined = clock, time.monotonic()
        rt = _runtime(live_id, self.ident.interview_id)
        self.rt = rt
        if self.peer.role == "candidate" and self.scopes.get("transcription"):
            engine = transcribe.get_transcriber()
            warm = getattr(engine, "warm_up", None)
            if warm is not None:
                asyncio.get_running_loop().run_in_executor(transcribe.executor, warm)

        ice_servers = await ice.ice_servers_for(live_id.hex)
        async with bus.subscribe(self.ident.interview_id) as sub:
            welcome: dict[str, Any] = {
                "type": "welcome",
                "peer": self.peer.public(),
                "peers": [p.public() for p in rt.peers.values()],
                "clock_ms": clock,
                "scopes": self.scopes,
                "ice_servers": ice_servers,
            }
            if self.peer.role == "staff":
                t_status, t_detail = transcribe.get_transcriber().status()
                a_status, a_detail = describe.get_describer().status()
                welcome["capabilities"] = {
                    "transcription": t_status,
                    "transcription_detail": t_detail,
                    "ai_descriptions": a_status,
                    "ai_detail": a_detail,
                }
                welcome["categories"] = categories
            await self.send(welcome)
            rt.peers[self.peer.id] = self.peer
            _publish(rt, {"type": "peer_joined", "peer": self.peer.public(), "from": self.peer.id})
            forwarder = asyncio.create_task(self.forward(sub))
            try:
                while not self.closed:
                    message = await self.ws.receive()
                    if message["type"] == "websocket.disconnect":
                        break
                    if not self.gate.allow():
                        if self.gate.dropped > RATE_PER_SECOND * 10:
                            await self.ws.close(code=1008)
                            break
                        continue
                    if message.get("text") is not None:
                        await self.handle_text(message["text"])
                    elif message.get("bytes") is not None:
                        await self.handle_bytes(message["bytes"])
            except WebSocketDisconnect:
                pass
            finally:
                self.closed = True
                forwarder.cancel()
                rt.peers.pop(self.peer.id, None)
                _publish(
                    rt, {"type": "peer_left", "peer": self.peer.public(), "from": self.peer.id}
                )
                if not rt.peers:
                    _drop_runtime(rt)


@router.websocket("/api/ws/live/{session_id}")
async def live_socket(ws: WebSocket, session_id: uuid.UUID, role: Role = "staff") -> None:
    origin = ws.headers.get("origin")
    if origin is None or origin.rstrip("/") not in get_settings().allowed_origins:
        await ws.close(code=1008)
        return
    cookies = dict(ws.cookies)
    ident = await in_db(lambda db: _authenticate(db, session_id, role, cookies))
    if ident is None:
        await ws.close(code=1008)
        return
    await ws.accept()
    try:
        hello = await asyncio.wait_for(ws.receive_json(), timeout=10)
    except (TimeoutError, WebSocketDisconnect, ValueError, KeyError):
        with contextlib.suppress(Exception):
            await ws.close(code=1008)
        return
    supplied = hello.get("csrf") if isinstance(hello, dict) else None
    if not isinstance(supplied, str) or not constant_time_equals(supplied, ident.csrf):
        await ws.close(code=1008)
        return
    await Connection(ws, ident, session_id).run()


def active_peers(session_id: uuid.UUID) -> list[dict[str, str]]:
    rt = _runtimes.get(session_id)
    return [p.public() for p in rt.peers.values()] if rt else []
