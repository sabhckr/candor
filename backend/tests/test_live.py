"""Live interview: room lifecycle, WebSocket security, consent-gated ingest, observations,
transcription, categories and encrypted recordings."""

from __future__ import annotations

import json
import shutil
import struct
import subprocess
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from starlette.websockets import WebSocketDisconnect

from app.core.config import get_settings
from app.models import Observation, Recording, SignalSample, TranscriptSegment
from app.models.enums import RecordingStatus
from app.realtime import describe, transcribe
from app.services import recording_jobs
from tests.conftest import ORIGIN, PASSWORD, schedule
from tests.test_candidate_flow import GOOD_CHECK


def visual(**over: Any) -> dict[str, Any]:
    sample: dict[str, Any] = {
        "fps": 15,
        "trackers": {"face": "ok", "hands": "ok", "pose": "ok"},
        "face_visible": 1.0,
        "faces": 1,
        "face_quality": 0.9,
        "head": {"yaw": 2.0, "pitch": -3.0, "roll": 1.0},
        "gaze": {
            "region": "center",
            "x": 0.0,
            "y": 0.0,
            "confidence": 0.8,
            "on_screen": 1.0,
            "transitions": 0,
            "blinks": 0,
        },
        "body_visible": 1.0,
        "posture": {"shoulders_visible": 1.0, "shoulder_tilt": 1.0, "center_x": 0.0, "scale": 0.4},
        "left_hand": None,
        "right_hand": {
            "visible": 0.5,
            "activity": 0.2,
            "gestures": 1,
            "path": [[0.6, 0.7], [0.62, 0.68]],
            "region": "torso",
        },
    }
    sample.update(over)
    return sample


def audio(**over: Any) -> dict[str, Any]:
    sample = {
        "level_db": -30.0,
        "peak_db": -12.0,
        "noise_floor_db": -60.0,
        "speech": 0.8,
        "clipping": False,
        "silence_ms": 0,
    }
    sample.update(over)
    return sample


class FakeTranscriber:
    engine = "fake-stt"

    def __init__(self) -> None:
        self.calls: list[int] = []

    def status(self) -> tuple[str, str]:
        return "available", "fake"

    def transcribe(self, pcm16: bytes) -> transcribe.Transcript:
        self.calls.append(len(pcm16))
        return transcribe.Transcript(text="I worked on the payments service.", confidence=0.91)


@pytest.fixture(autouse=True)
def _fakes(tmp_path: Path) -> Iterator[FakeTranscriber]:
    fake = FakeTranscriber()
    transcribe.set_transcriber(fake)
    describe.set_describer(describe.UnavailableDescriber())
    settings = get_settings()
    old = settings.media_dir
    settings.media_dir = str(tmp_path / "media")
    yield fake
    settings.media_dir = old
    transcribe.set_transcriber(None)
    describe.set_describer(None)


class Room:
    """One TestClient holding both the staff and the candidate cookie, so WebSockets share
    an event loop (as they do in the real server)."""

    def __init__(
        self,
        client: TestClient,
        mode: str = "monitored",
        agree: bool = True,
        interviewer_ids: list[str] | None = None,
    ) -> None:
        self.c = client
        r = client.post(
            "/api/auth/login",
            json={"email": "hr@acme.example", "password": PASSWORD},
            headers={"origin": ORIGIN},
        )
        self.staff_csrf = r.json()["csrf_token"]
        self.iv = schedule(self.staff_like(), interviewer_ids or [], mode=mode)
        link = self.staff_post(f"/api/interviews/{self.iv['id']}/invitations").json()["url"]
        r = client.post("/api/candidate/session", json={"token": link.split("#", 1)[1]})
        self.cand_csrf = r.json()["csrf_token"]
        if agree:
            self.consent(True)
            self.cand_post("/api/candidate/device-check", GOOD_CHECK)

    # The schedule() helper expects a Staff-like object.
    def staff_like(self) -> Any:
        room = self

        class _S:
            def post(self, url: str, json: Any = None) -> Any:
                return room.staff_post(url, json)

        return _S()

    def staff_post(self, url: str, json: Any = None) -> Any:
        return self.c.post(
            url, json=json, headers={"x-csrf-token": self.staff_csrf, "origin": ORIGIN}
        )

    def cand_post(self, url: str, json: Any = None) -> Any:
        return self.c.post(
            url, json=json, headers={"x-csrf-token": self.cand_csrf, "origin": ORIGIN}
        )

    def consent(self, agree: bool) -> Any:
        n = self.c.get("/api/candidate/notice").json()
        return self.cand_post(
            "/api/candidate/consent",
            {"notice_version": n["version"], "notice_sha256": n["sha256"], "agree": agree},
        )

    def open(self) -> str:
        r = self.staff_post(f"/api/interviews/{self.iv['id']}/live")
        assert r.status_code == 201, r.text
        return str(r.json()["id"])

    def ws(self, sid: str, role: str, origin: str = ORIGIN) -> Any:
        return self.c.websocket_connect(
            f"/api/ws/live/{sid}?role={role}", headers={"origin": origin}
        )

    def join(self, ws: Any, role: str) -> dict[str, Any]:
        ws.send_json({"csrf": self.staff_csrf if role == "staff" else self.cand_csrf})
        msg = ws.receive_json()
        assert msg["type"] == "welcome", msg
        return dict(msg)


@pytest.fixture
def client() -> Iterator[TestClient]:
    from app.main import create_app

    with TestClient(create_app(), base_url="http://testserver") as c:
        yield c


def until(ws: Any, kind: str, limit: int = 50) -> dict[str, Any]:
    for _ in range(limit):
        msg = ws.receive_json()
        if msg["type"] == kind:
            return dict(msg)
    raise AssertionError(f"no {kind} message")


# ------------------------------------------------------------------ room lifecycle


def test_room_needs_the_current_agreement(client, org_setup):
    room = Room(client, agree=False)
    r = room.staff_post(f"/api/interviews/{room.iv['id']}/live")
    assert r.status_code == 409
    room.consent(True)
    sid = room.open()
    # Opening again returns the same room: one open room per interview.
    assert room.staff_post(f"/api/interviews/{room.iv['id']}/live").json()["id"] == sid
    me = client.get("/api/candidate/me").json()
    assert me["status"] == "in_progress" and me["live_session_open"] is True
    live = client.get("/api/candidate/live").json()
    assert live["open"] and live["session_id"] == sid and all(live["scopes"].values())


def test_alternative_interviews_have_no_room(client, org_setup):
    room = Room(client, mode="alternative", agree=False)
    assert room.staff_post(f"/api/interviews/{room.iv['id']}/live").status_code == 409


def test_ending_completes_the_interview(client, org_setup):
    room = Room(client)
    sid = room.open()
    r = room.staff_post(f"/api/live/{sid}/end", {"reason": "completed"})
    assert r.status_code == 200 and r.json()["status"] == "ended"
    assert client.get("/api/candidate/me").status_code == 200
    detail = client.get(f"/api/interviews/{room.iv['id']}").json()
    assert detail["status"] == "completed"


# ------------------------------------------------------------------ socket security


def test_socket_rejects_foreign_origin(client, org_setup):
    room = Room(client)
    sid = room.open()
    with (
        pytest.raises(WebSocketDisconnect),
        room.ws(sid, "staff", origin="https://evil.example") as ws,
    ):
        ws.receive_json()


def test_socket_requires_csrf_in_first_message(client, org_setup):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "candidate") as ws:
        ws.send_json({"csrf": "wrong"})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_socket_rejects_unassigned_interviewer(client, org_setup):
    room = Room(client)
    sid = room.open()
    other = TestClient(client.app, base_url="http://testserver")
    r = other.post(
        "/api/auth/login",
        json={"email": "ines@acme.example", "password": PASSWORD},
        headers={"origin": ORIGIN},
    )
    assert r.status_code == 200
    with (
        pytest.raises(WebSocketDisconnect),
        other.websocket_connect(f"/api/ws/live/{sid}?role=staff", headers={"origin": ORIGIN}) as ws,
    ):
        ws.receive_json()


def test_socket_rejects_unknown_or_closed_room(client, org_setup):
    room = Room(client)
    with pytest.raises(WebSocketDisconnect), room.ws(str(uuid.uuid4()), "candidate") as ws:
        ws.receive_json()


# ------------------------------------------------------------------ ingest and observations


def test_measurements_reach_staff_and_rules_fire(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        w = room.join(staff, "staff")
        assert w["capabilities"]["transcription"] == "available"
        assert w["capabilities"]["ai_descriptions"] == "disabled"
        assert any(c["key"] == "gaze" for c in w["categories"])
        cw = room.join(cand, "candidate")
        assert cw["scopes"]["visual_observation"] is True
        assert "capabilities" not in cw  # the candidate isn't sent staff-only data
        assert until(staff, "peer_joined")["peer"]["role"] == "candidate"

        for i in range(8):
            face = 0.0 if 1 <= i <= 6 else 1.0
            cand.send_json(
                {
                    "type": "signal",
                    "kind": "visual",
                    "t_ms": 1000 * i,
                    "data": visual(face_visible=face),
                }
            )
        cand.send_json({"type": "signal", "kind": "audio", "t_ms": 8000, "data": audio()})
        sig = until(staff, "signal")
        assert sig["kind"] == "visual" and sig["data"]["face_visible"] == 1.0
        obs = until(staff, "observation")["observation"]
        assert obs["provenance"] == "detected"
        assert obs["title"] == "Face not in view for 6 s"
        assert obs["t_ms"] == 1000 and obs["end_ms"] == 7000
    assert db.scalar(select(SignalSample).where(SignalSample.kind == "audio")) is not None


def test_invalid_or_extra_measurement_fields_are_refused(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "candidate") as cand:
        room.join(cand, "candidate")
        cand.send_json(
            {
                "type": "signal",
                "kind": "visual",
                "t_ms": 0,
                "data": visual(screenshot="data:image/png;base64,AAAA"),
            }
        )
        assert until(cand, "error")["error"] == "invalid visual sample"
        cand.send_json(
            {"type": "signal", "kind": "visual", "t_ms": 99_999_999, "data": visual()}
        )  # far future: dropped silently
        cand.send_json({"type": "ping", "t": 1})
        until(cand, "pong")
    assert db.scalar(select(SignalSample)) is None


def test_video_only_interview_stores_no_observation_data(client, org_setup, db):
    room = Room(client, mode="standard")
    sid = room.open()
    with room.ws(sid, "candidate") as cand:
        w = room.join(cand, "candidate")
        assert w["scopes"]["live_video"] is True and w["scopes"]["visual_observation"] is False
        cand.send_json({"type": "signal", "kind": "visual", "t_ms": 0, "data": visual()})
        rejected = until(cand, "rejected")
        assert rejected["scope"] == "visual_observation"
    assert db.scalar(select(SignalSample)) is None


def test_withdrawal_mid_interview_stops_everything(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        r = room.cand_post("/api/candidate/consent/withdraw")
        assert r.status_code == 201
        scopes = until(cand, "scopes")["scopes"]
        assert not any(scopes.values())
        assert until(staff, "session_ended")["reason"] == "consent_withdrawn"
    me = client.get("/api/candidate/me").json()
    assert me["status"] == "consent_declined" and me["live_session_open"] is False
    # The room is closed: nobody can reconnect to it.
    with pytest.raises(WebSocketDisconnect), room.ws(sid, "candidate") as ws:
        ws.receive_json()


def test_speech_is_transcribed_on_the_server(client, org_setup, db, _fakes):
    room = Room(client)
    sid = room.open()
    pcm = b"\x00\x01" * 16000  # one second of 16 kHz audio
    header = json.dumps({"t_ms": 500, "end_ms": 1500}).encode()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        cand.send_bytes(struct.pack("<I", len(header)) + header + pcm)
        seg = until(staff, "transcript")["segment"]
    assert seg["text"] == "I worked on the payments service."
    assert seg["start_ms"] == 500 and seg["engine"] == "fake-stt"
    assert _fakes.calls == [len(pcm)]
    assert db.scalar(select(TranscriptSegment)) is not None


def test_human_notes_and_reviews(client, org_setup):
    room = Room(client)
    sid = room.open()
    r = room.staff_post(
        f"/api/live/{sid}/observations",
        {"t_ms": 0, "category_key": "note", "title": "Asked about on-call"},
    )
    assert r.status_code == 201 and r.json()["provenance"] == "human"
    assert (
        room.staff_post(
            f"/api/live/{sid}/observations", {"t_ms": 0, "category_key": "nope", "title": "x"}
        ).status_code
        == 422
    )
    # Notes describe behaviour; judgments about the person are refused.
    judged = room.staff_post(
        f"/api/live/{sid}/observations",
        {"t_ms": 0, "category_key": "note", "title": "Seemed nervous and evasive"},
    )
    assert judged.status_code == 422 and "nervous" in judged.json()["detail"]
    assert (
        room.staff_post(
            f"/api/observations/{r.json()['id']}/review", {"status": "dismissed"}
        ).status_code
        == 409
    )
    replay = client.get(f"/api/live/{sid}/replay").json()
    assert [o["title"] for o in replay["observations"]] == ["Asked about on-call"]
    assert {c["key"] for c in replay["categories"]} >= {"gaze", "visibility", "note"}
    events = client.get(f"/api/interviews/{room.iv['id']}/audit").json()
    assert "live.observations_viewed" in {e["action"] for e in events}


def test_detected_observations_can_be_reviewed(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    from app.models.enums import Provenance

    obs = Observation(
        session_id=uuid.UUID(sid),
        t_ms=0,
        category_key="gaze",
        provenance=Provenance.NEEDS_VERIFICATION,
        title="t",
        source="rule:x",
    )
    db.add(obs)
    db.commit()
    r = room.staff_post(
        f"/api/observations/{obs.id}/review",
        {"status": "dismissed", "note": "Second monitor with the brief"},
    )
    assert r.status_code == 200
    assert r.json()["review_status"] == "dismissed"
    assert r.json()["review_note"] == "Second monitor with the brief"


# ------------------------------------------------------------------ categories


def test_custom_categories_and_guardrail(client, org_setup):
    room = Room(client, agree=False)
    r = room.staff_post(
        "/api/observation-categories",
        {"label": "Technical depth", "description": "Depth of examples"},
    )
    assert r.status_code == 201 and r.json()["key"] == "technical_depth"
    assert r.json()["quick_tag"] is True
    for label in ("Nervousness", "Possible cheating", "Seems dishonest", "Confidence level"):
        bad = room.staff_post("/api/observation-categories", {"label": label})
        assert bad.status_code == 422, label
    cats = client.get("/api/observation-categories").json()
    gaze = next(c for c in cats if c["key"] == "gaze")
    r = client.patch(
        f"/api/observation-categories/{gaze['id']}",
        json={"label": "Eyes"},
        headers={"x-csrf-token": room.staff_csrf, "origin": ORIGIN},
    )
    assert r.status_code == 409
    r = client.patch(
        f"/api/observation-categories/{gaze['id']}",
        json={"enabled": False},
        headers={"x-csrf-token": room.staff_csrf, "origin": ORIGIN},
    )
    assert r.status_code == 200 and r.json()["enabled"] is False


def test_interviewers_cannot_manage_categories(client, org_setup):
    c = TestClient(client.app, base_url="http://testserver")
    r = c.post(
        "/api/auth/login",
        json={"email": "ivan@acme.example", "password": PASSWORD},
        headers={"origin": ORIGIN},
    )
    h = {"x-csrf-token": r.json()["csrf_token"], "origin": ORIGIN}
    assert (
        c.post("/api/observation-categories", json={"label": "Depth"}, headers=h).status_code == 403
    )
    assert c.get("/api/observation-categories").status_code == 200


# ------------------------------------------------------------------ recordings


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_recording_is_encrypted_at_rest_and_seekable(client, org_setup, db, tmp_path):
    src = tmp_path / "clip.webm"
    subprocess.run(  # noqa: S603
        [  # noqa: S607
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=160x120:rate=10",
            "-t",
            "2",
            "-c:v",
            "libvpx",
            "-b:v",
            "200k",
            str(src),
        ],
        check=True,
    )
    data = src.read_bytes()
    room = Room(client)
    room.open()
    r = room.cand_post(
        "/api/candidate/live/recordings",
        {"mime_type": "video/webm;codecs=vp8,opus", "offset_ms": 1200},
    )
    assert r.status_code == 201, r.text
    rid = r.json()["id"]
    half = len(data) // 2
    for seq, part in enumerate((data[:half], data[half:])):
        r = client.put(
            f"/api/candidate/live/recordings/{rid}/chunks/{seq}",
            content=part,
            headers={"x-csrf-token": room.cand_csrf, "origin": ORIGIN},
        )
        assert r.status_code == 204, r.text

    # Nothing on disk contains the plaintext.
    media = Path(get_settings().media_dir)
    for f in media.rglob("*.enc"):
        assert data[:64] not in f.read_bytes()

    recording_jobs.finalise_now(uuid.UUID(rid))
    db.expire_all()
    rec = db.get(Recording, uuid.UUID(rid))
    assert rec is not None and rec.status == RecordingStatus.READY
    assert rec.duration_ms is not None and 1500 <= rec.duration_ms <= 2500
    assert not list(media.rglob("chunk-*.enc"))

    full = client.get(f"/api/recordings/{rid}/media")
    assert full.status_code == 200 and full.content[:4] == b"\x1a\x45\xdf\xa3"  # EBML
    part = client.get(f"/api/recordings/{rid}/media", headers={"range": "bytes=100-199"})
    assert part.status_code == 206 and part.content == full.content[100:200]
    assert part.headers["content-range"].startswith("bytes 100-199/")
    events = client.get(f"/api/interviews/{room.iv['id']}/audit").json()
    assert sum(e["action"] == "recording.viewed" for e in events) == 1


def test_recording_refused_without_agreement(client, org_setup):
    room = Room(client, mode="standard")
    room.open()
    r = room.cand_post(
        "/api/candidate/live/recordings", {"mime_type": "video/webm", "offset_ms": 0}
    )
    assert r.status_code == 403
