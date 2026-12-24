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
from app.services.notice import BASE_SCOPES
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


def eyes(**over: Any) -> dict[str, Any]:
    eye = {
        "tracked": 1.0,
        "openness": 0.95,
        "aperture": 0.28,
        "iris_x": 0.05,
        "iris_y": -0.02,
        "iris_px": 11.5,
        "jitter": 0.04,
    }
    sample: dict[str, Any] = {
        "state": "ok",
        "loss_reason": None,
        "fps": 24,
        "resolution_ms": 42,
        "left": eye,
        "right": eye,
        "blinks": 1,
        "blink_ms": [167],
        "closed_ms": 0,
        "gaze_yaw": 3.5,
        "gaze_pitch": -2.0,
        "gaze_confidence": 0.7,
        "dwell_ms": 4200,
        "calibrated": False,
        "glare": 0.01,
        "eye_luma": 110.0,
    }
    sample.update(over)
    return sample


def direction(**over: Any) -> dict[str, Any]:
    sample: dict[str, Any] = {
        "state": "ok",
        "method": "srp-phat",
        "channels": 4,
        "sample_rate": 48000,
        "array": "ReSpeaker 4-mic (circular)",
        "bearing": 12.0,
        "spread": 20.0,
        "confidence": 0.6,
        "active": 0.5,
        "side": "center",
        "tdoa_us": 40.0,
        "level_diff_db": 0.5,
        "bins": [0.1] * 24,
        "field_deg": 360,
    }
    sample.update(over)
    return sample


def device(**over: Any) -> dict[str, Any]:
    sample: dict[str, Any] = {
        "camera_width": 640,
        "camera_height": 480,
        "camera_fps": 24,
        "mic_channels": 1,
        "mic_sample_rate": 48000,
        "mic_array": None,
        "gpu": "webgl2",
        "pipelines": [
            {"name": "face", "state": "ok", "runs_on": "gpu", "target_fps": 24},
            {"name": "direction", "state": "unavailable", "runs_on": "none", "target_fps": 0},
        ],
        "limits": ["The microphone delivers 1 channel, so sound direction cannot be measured."],
    }
    sample.update(over)
    return sample


def overlay(**over: Any) -> dict[str, Any]:
    eye = {
        "contour": [[0.4, 0.4], [0.42, 0.39], [0.44, 0.4]],
        "iris": [[0.42, 0.4], [0.415, 0.4], [0.425, 0.4], [0.42, 0.395], [0.42, 0.405]],
        "gaze": [0.1, -0.05],
        "open": True,
    }
    sample: dict[str, Any] = {
        "eyes_state": "ok",
        "left_eye": eye,
        "right_eye": eye,
        "face_box": [0.3, 0.2, 0.7, 0.7],
        "hands": [[[0.5, 0.8]] * 21],
        "pose": [[0.5, 0.3, 0.99]] * 13,
        "gaze_confidence": 0.7,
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
    assert live["open"] and live["session_id"] == sid
    assert all(live["scopes"][k] for k in BASE_SCOPES)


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
        # The audio was sent last: staff see it only after it is stored, so wait for that
        # rather than look in the database while it may still be on its way.
        while until(staff, "signal")["kind"] != "audio":
            pass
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


def test_cancelling_an_interview_ends_its_open_room(client, org_setup, db):
    """Cancelling while the room is open closes the room for everyone, and the interview
    stays cancelled however staff later try to end the room."""
    from app.models import LiveSession
    from app.models.enums import LiveSessionStatus

    room = Room(client)
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        r = room.staff_post(f"/api/interviews/{room.iv['id']}/cancel")
        assert r.status_code == 200 and r.json()["status"] == "cancelled"
        assert until(staff, "session_ended")["reason"] == "abandoned"
    db.expire_all()
    live = db.get(LiveSession, uuid.UUID(sid))
    assert live is not None and live.status == LiveSessionStatus.ENDED
    for reason in ("abandoned", "completed"):
        room.staff_post(f"/api/live/{sid}/end", {"reason": reason})
        assert client.get(f"/api/interviews/{room.iv['id']}").json()["status"] == "cancelled"
    # Nobody can reconnect to the room.
    with pytest.raises(WebSocketDisconnect), room.ws(sid, "staff") as ws:
        ws.receive_json()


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


# ------------------------------------------------------------------ eyes, sound direction, turns


def test_eye_and_direction_measurements_are_stored(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        cand.send_json({"type": "signal", "kind": "visual", "t_ms": 0, "data": visual(eyes=eyes())})
        sig = until(staff, "signal")
        assert sig["data"]["eyes"]["blink_ms"] == [167]
        cand.send_json(
            {"type": "signal", "kind": "audio", "t_ms": 0, "data": audio(direction=direction())}
        )
        assert until(staff, "signal")["data"]["direction"]["bearing"] == 12.0
        # Pupil diameter is deliberately not part of the schema.
        cand.send_json(
            {
                "type": "signal",
                "kind": "visual",
                "t_ms": 0,
                "data": visual(eyes=eyes(pupil_mm=3.1)),
            }
        )
        assert until(cand, "error")["error"] == "invalid visual sample"
        cand.send_json({"type": "signal", "kind": "device", "t_ms": 0, "data": device()})
        obs = until(staff, "observation")["observation"]
        assert obs["title"] == "Measurement setup: camera 640×480 at 24 fps, microphone 1 channel"
        assert "1 channel" in obs["detail"]
    kinds = {s.kind for s in db.scalars(select(SignalSample))}
    assert {"visual", "audio", "device"} <= kinds


def test_measured_processing_rates_are_stored(client, org_setup, db):
    """Per-second counted rates and per-pipeline measured rates travel with the samples."""
    room = Room(client)
    sid = room.open()
    rates = {
        "camera": 30,
        "face": 29,
        "hands": 15,
        "pose": 14,
        "face_ms": 9.5,
        "hands_ms": 11.2,
        "pose_ms": 8.1,
        "latency_ms": 12.0,
        "skipped": 1,
    }
    pipelines = [
        {
            "name": "camera",
            "state": "ok",
            "runs_on": "worker",
            "target_fps": 30,
            "measured_fps": 30.0,
            "ms_per_frame": None,
        },
        {
            "name": "face",
            "state": "ok",
            "runs_on": "gpu",
            "target_fps": 30,
            "measured_fps": 28.7,
            "ms_per_frame": 9.5,
        },
    ]
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        cand.send_json({"type": "signal", "kind": "visual", "t_ms": 0, "data": visual(rates=rates)})
        assert until(staff, "signal")["data"]["rates"]["face"] == 29
        cand.send_json(
            {"type": "signal", "kind": "device", "t_ms": 0, "data": device(pipelines=pipelines)}
        )
        until(staff, "observation")
        # A negative or absurd rate is refused, not stored.
        bad = {**rates, "face": -1}
        cand.send_json({"type": "signal", "kind": "visual", "t_ms": 0, "data": visual(rates=bad)})
        assert until(cand, "error")["error"] == "invalid visual sample"
    stored = [s.data for s in db.scalars(select(SignalSample)) if s.kind == "device"]
    assert stored[0]["pipelines"][1]["measured_fps"] == 28.7


def test_overlay_is_relayed_to_staff_and_never_stored(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        cand.send_json({"type": "overlay", "t_ms": 10, "data": overlay(image="AAAA")})  # dropped
        cand.send_json({"type": "overlay", "t_ms": 20, "data": overlay()})
        msg = until(staff, "overlay")
        assert msg["t_ms"] == 20 and len(msg["data"]["hands"][0]) == 21
        # Staff cannot inject overlays.
        staff.send_json({"type": "overlay", "t_ms": 30, "data": overlay()})
        staff.send_json({"type": "ping", "t": 1})
        until(staff, "pong")
    assert db.scalar(select(SignalSample)) is None


def test_gaze_direction_changes_are_stored_and_live_gaze_is_relayed(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    change = {
        "direction": "left",
        "previous": "center",
        "confidence": 0.72,
        "calibrated": False,
        "yaw": 21.5,
        "pitch": -3.0,
        # Eyes within the head and the head, measured separately.
        "eye_yaw": 16.0,
        "eye_pitch": -2.0,
        "head_yaw": 5.5,
        "head_pitch": -1.0,
    }
    live = {
        "direction": "left",
        "since_ms": 1800,
        "yaw": 21.5,
        "pitch": -3.0,
        "confidence": 0.72,
        "screen": None,
        "calibration_error": None,
        "available": True,
        "eye_yaw": 16.0,
        "eye_pitch": -2.0,
        "head_yaw": 5.5,
        "head_pitch": -1.0,
        "head_roll": 2.0,
        "eyes_used": "both",
        "disagreement": False,
    }
    blink = {
        **live,
        "available": False,
        "unavailable_reason": "eyes closed (blink)",
        "eye_yaw": None,
    }
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        cand.send_json({"type": "signal", "kind": "gaze", "t_ms": 5000, "data": change})
        assert until(staff, "signal")["data"]["direction"] == "left"
        cand.send_json({"type": "overlay", "t_ms": 5100, "data": overlay(gaze=live)})
        got = until(staff, "overlay")["data"]
        assert got["gaze"]["since_ms"] == 1800
        assert (got["gaze"]["eye_yaw"], got["gaze"]["head_yaw"]) == (16.0, 5.5)
        # During a blink no eye direction is given, and the display says why.
        cand.send_json({"type": "overlay", "t_ms": 5150, "data": overlay(gaze=blink)})
        got = until(staff, "overlay")["data"]["gaze"]
        assert got["available"] is False and got["eye_yaw"] is None
        # Only the six directions exist: a judgement is not a direction.
        bad = {**change, "direction": "distracted"}
        cand.send_json({"type": "signal", "kind": "gaze", "t_ms": 5200, "data": bad})
        assert until(cand, "error")["error"] == "invalid gaze sample"
    rows = [s for s in db.scalars(select(SignalSample)) if s.kind == "gaze"]
    assert [(r.t_ms, r.data["direction"]) for r in rows] == [(5000, "left")]
    assert (rows[0].data["eye_yaw"], rows[0].data["head_yaw"]) == (16.0, 5.5)
    # Changes of gaze direction never produce an observation.
    assert not db.scalars(select(Observation)).all()


def test_gaze_events_need_visual_observation_agreement(client, org_setup):
    room = Room(client, mode="standard")
    sid = room.open()
    with room.ws(sid, "candidate") as cand:
        room.join(cand, "candidate")
        event = {"direction": "center", "confidence": 0.5, "calibrated": False}
        cand.send_json({"type": "signal", "kind": "gaze", "t_ms": 0, "data": event})
        assert until(cand, "rejected")["scope"] == "visual_observation"


GAZE_CHECK = {
    "a": {"pass": True, "left": 17.2, "right": -15.8, "up": 8.1, "down": -9.4, "head_max": 1.2},
    "b": {
        "pass": True,
        "yaw_slope": -0.92,
        "yaw_r": -0.97,
        "head_yaw_range": 31.0,
        "pitch_slope": -0.71,
        "pitch_r": -0.88,
        "head_pitch_range": 18.0,
    },
    "c": {
        "pass": True,
        "c1_head_yaw": 12.0,
        "c1_eye_yaw": -21.0,
        "c2_head_yaw": -13.0,
        "c2_eye_yaw": 22.5,
    },
    "d": {"pass": True, "episodes": 3, "unavailable_share": 0.31, "frames": 180},
    "gain_yaw": 1.09,
    "gain_pitch": None,
    "samples": 1420,
}


def test_gaze_check_result_is_stored_and_never_an_observation(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        cand.send_json({"type": "signal", "kind": "gaze_check", "t_ms": 9000, "data": GAZE_CHECK})
        got = until(staff, "signal")
        assert got["kind"] == "gaze_check"
        assert got["data"]["a"]["pass"] is True and got["data"]["gain_yaw"] == 1.09
        # Numbers and pass flags only: free text or a judgement about the person is refused.
        bad = {**GAZE_CHECK, "verdict": "looked away a lot"}
        cand.send_json({"type": "signal", "kind": "gaze_check", "t_ms": 9100, "data": bad})
        assert until(cand, "error")["error"] == "invalid gaze_check sample"
        # A correction outside the bounds the device can apply is refused too.
        wild = {**GAZE_CHECK, "gain_yaw": 40}
        cand.send_json({"type": "signal", "kind": "gaze_check", "t_ms": 9200, "data": wild})
        assert until(cand, "error")["error"] == "invalid gaze_check sample"
    rows = [s for s in db.scalars(select(SignalSample)) if s.kind == "gaze_check"]
    assert [r.t_ms for r in rows] == [9000]
    assert rows[0].data["c"]["c1_eye_yaw"] == -21.0
    assert not db.scalars(select(Observation)).all()


def test_gaze_check_needs_visual_observation_agreement(client, org_setup):
    room = Room(client, mode="standard")
    sid = room.open()
    with room.ws(sid, "candidate") as cand:
        room.join(cand, "candidate")
        cand.send_json({"type": "signal", "kind": "gaze_check", "t_ms": 0, "data": GAZE_CHECK})
        assert until(cand, "rejected")["scope"] == "visual_observation"


def test_overlay_needs_visual_observation_agreement(client, org_setup):
    room = Room(client, mode="standard")
    sid = room.open()
    with room.ws(sid, "candidate") as cand:
        room.join(cand, "candidate")
        cand.send_json({"type": "overlay", "t_ms": 0, "data": overlay()})
        assert until(cand, "rejected")["scope"] == "visual_observation"


def test_turns_are_stored_with_the_real_speaker(client, org_setup, db):
    room = Room(client)
    sid = room.open()
    with room.ws(sid, "staff") as staff, room.ws(sid, "candidate") as cand:
        room.join(staff, "staff")
        room.join(cand, "candidate")
        # An interviewer claiming to be the candidate is recorded as staff.
        staff.send_json(
            {
                "type": "signal",
                "kind": "turn",
                "t_ms": 100,
                "data": {"speaker": "candidate", "speaking": False},
            }
        )
        # Interviewers may send nothing but their own turns.
        staff.send_json({"type": "signal", "kind": "visual", "t_ms": 0, "data": visual()})
        cand.send_json({"type": "signal", "kind": "turn", "t_ms": 900, "data": {"speaking": True}})
        # Both reach the interviewer; they come from two connections, so in either order.
        got = [until(staff, "signal")["data"] for _ in range(2)]
        assert sorted(got, key=lambda d: d["speaker"]) == [
            {"speaker": "candidate", "speaking": True},
            {"speaker": "staff", "speaking": False},
        ]
    rows = sorted(db.scalars(select(SignalSample)), key=lambda r: r.t_ms)
    assert [(r.kind, r.data["speaker"]) for r in rows] == [("turn", "staff"), ("turn", "candidate")]


def test_room_welcome_carries_turn_but_the_candidate_endpoint_does_not(client, org_setup):
    import httpx
    from pydantic import SecretStr

    from app.realtime import ice

    settings = get_settings()
    saved = (settings.turn_cloudflare_key_id, settings.turn_cloudflare_key_token)
    settings.turn_cloudflare_key_id = "key-id-1"
    settings.turn_cloudflare_key_token = SecretStr("key-secret-1")
    seen: list[httpx.Request] = []
    turn = {
        "urls": ["turn:turn.cloudflare.com:3478?transport=udp"],
        "username": "u",
        "credential": "c",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201, json={"iceServers": [turn]})

    ice.set_transport(httpx.MockTransport(handler))
    try:
        room = Room(client)
        sid = room.open()
        # The candidate's REST view of the room never includes TURN credentials.
        assert client.get("/api/candidate/live").json()["ice_servers"] == settings.ice_servers
        assert seen == []
        with room.ws(sid, "staff") as staff:
            staff_welcome = room.join(staff, "staff")
        with room.ws(sid, "candidate") as cand:
            cand_welcome = room.join(cand, "candidate")
        assert turn in staff_welcome["ice_servers"] and turn in cand_welcome["ice_servers"]
        # One request per participant, labelled with the session id only.
        assert len(seen) == 2
        assert all(json.loads(r.content)["customIdentifier"] == sid.replace("-", "") for r in seen)
    finally:
        ice.set_transport(None)
        settings.turn_cloudflare_key_id, settings.turn_cloudflare_key_token = saved
