"""Observation rules and AI-description guardrails."""

from __future__ import annotations

import asyncio
import uuid
from typing import Any

import pytest

from app.models.enums import Provenance, SignalKind
from app.realtime import describe
from app.realtime.hub import Runtime, summarise_window
from app.realtime.rules import RulesEngine
from app.services.guardrails import prohibited_terms
from tests.test_live import audio, device, eyes, visual


def run(engine: RulesEngine, samples: list[tuple[SignalKind, dict[str, Any]]]) -> list[Any]:
    out = []
    for i, (kind, data) in enumerate(samples):
        out += engine.feed(kind, i * 1000, data)
    return out


def gaze(region: str, conf: float = 0.8) -> dict[str, Any]:
    return visual(
        gaze={
            "region": region,
            "x": 0.5,
            "y": 0.0,
            "confidence": conf,
            "on_screen": 0.0 if region != "center" else 1.0,
            "transitions": 1,
            "blinks": 0,
        }
    )


def test_short_episodes_are_not_reported():
    e = RulesEngine()
    out = run(
        e, [(SignalKind.VISUAL, visual(face_visible=0.0))] * 3 + [(SignalKind.VISUAL, visual())]
    )
    assert out == []


def test_gaze_away_is_detected_with_direction_and_confidence():
    e = RulesEngine()
    out = run(
        e, [(SignalKind.VISUAL, gaze("left", 0.6))] * 7 + [(SignalKind.VISUAL, gaze("center"))]
    )
    assert len(out) == 1
    o = out[0]
    assert o.provenance == Provenance.DETECTED and o.category_key == "gaze"
    assert o.title == "Approximate gaze away from the screen, toward their left, for 7 s"
    assert o.confidence == 0.6
    assert "approximate" in o.detail


def test_low_confidence_gaze_is_ignored():
    e = RulesEngine()
    assert (
        run(
            e, [(SignalKind.VISUAL, gaze("left", 0.2))] * 10 + [(SignalKind.VISUAL, gaze("center"))]
        )
        == []
    )


def test_recurring_glances_need_human_verification():
    e = RulesEngine()
    samples = []
    for _ in range(6):
        samples += [(SignalKind.VISUAL, gaze("right")), (SignalKind.VISUAL, gaze("center"))] * 1
        samples += [(SignalKind.VISUAL, gaze("center"))] * 3
    out = run(e, samples)
    flagged = [o for o in out if o.provenance == Provenance.NEEDS_VERIFICATION]
    assert len(flagged) == 1
    assert "not a conclusion" in flagged[0].detail
    assert "thinking" in flagged[0].detail  # ordinary explanations come first
    # Cooldown: the same pattern is not repeated straight away.
    assert not [o for o in run(e, samples) if o.provenance == Provenance.NEEDS_VERIFICATION]


def test_tracking_off_resets_visual_rules():
    e = RulesEngine()
    off = visual(
        trackers={"face": "unavailable", "hands": "ok", "pose": "ok", "reason": "low light"},
        face_visible=0.0,
    )
    out = run(e, [(SignalKind.VISUAL, off)] * 10)
    assert out == []  # no face measurement is not the same as "face not in view"


def test_long_pause_after_speech():
    e = RulesEngine()
    samples = (
        [(SignalKind.AUDIO, audio())]
        + [(SignalKind.AUDIO, audio(speech=0.0))] * 9
        + [(SignalKind.AUDIO, audio())]
    )
    out = run(e, samples)
    assert [o.title for o in out] == ["Pause of 9 s in the candidate's speech"]
    assert "interviewer may have been speaking" in out[0].detail


def test_every_rule_text_passes_the_guardrail():
    e = RulesEngine()
    samples: list[tuple[SignalKind, dict[str, Any]]] = []
    for region in ("left", "right", "up", "down"):
        for _ in range(7):
            samples += [(SignalKind.VISUAL, gaze(region)), (SignalKind.VISUAL, gaze("center"))]
    samples += [(SignalKind.VISUAL, gaze("down"))] * 7 + [(SignalKind.VISUAL, gaze("center"))]
    samples += [(SignalKind.VISUAL, visual(face_visible=0.0))] * 6 + [(SignalKind.VISUAL, visual())]
    for _ in range(3):
        samples += [(SignalKind.VISUAL, visual(face_visible=0.0))] * 6 + [
            (SignalKind.VISUAL, visual())
        ]
    samples += [(SignalKind.VISUAL, visual(faces=2))] * 4 + [(SignalKind.VISUAL, visual())]
    samples += [(SignalKind.VISUAL, visual(body_visible=0.0))] * 11 + [
        (SignalKind.VISUAL, visual())
    ]
    samples += [(SignalKind.VISUAL, visual(head={"yaw": 50, "pitch": 0, "roll": 0}))] * 6
    samples += [(SignalKind.VISUAL, visual(fps=2))] * 11 + [(SignalKind.VISUAL, visual())]
    samples += [(SignalKind.AUDIO, audio(clipping=True))] * 4 + [(SignalKind.AUDIO, audio())]
    samples += [(SignalKind.AUDIO, audio(noise_floor_db=-20))] * 11 + [(SignalKind.AUDIO, audio())]
    samples += [
        (SignalKind.TRACKING, {"tracker": "face", "state": "unavailable", "reason": "low light"})
    ]
    lost = eyes(state="lost", loss_reason="reflections on glasses", left=None, right=None)
    samples += [(SignalKind.VISUAL, visual(eyes=lost))] * 11 + [(SignalKind.VISUAL, visual())]
    samples += [
        (SignalKind.TRACKING, {"tracker": "eyes", "state": "calibrated", "reason": "error 6%"}),
        (SignalKind.DEVICE, device()),
        (SignalKind.TURN, {"speaker": "staff", "speaking": False}),
    ]
    out = run(e, samples)
    rules = {o.evidence.get("rule") for o in out}
    assert rules >= {
        "gaze_away",
        "face_out",
        "recurring_face_out",
        "multiple_faces",
        "body_out",
        "head_turned",
        "slow_tracking",
        "clipping",
        "background_noise",
        "tracking_state",
        "recurring_glances",
        "eyes_lost",
        "device_report",
    }
    for o in out:
        assert prohibited_terms(o.title + " " + o.detail) == [], o.title


@pytest.mark.parametrize(
    "text",
    [
        "The candidate seemed nervous while answering.",
        "Their gaze suggests they may be cheating.",
        "A confident, intelligent answer.",
        "Possibly lying about the dates.",
    ],
)
def test_ai_text_with_characterisations_is_discarded(text):
    assert describe.accept(text) is None


def test_neutral_ai_text_is_kept():
    text = (
        "The candidate spoke for about 45 seconds about a payments migration. Their face "
        "was in view throughout; approximate gaze was on screen most of the time."
    )
    assert describe.accept(text) == text


def test_ai_input_is_numbers_and_transcript_only():
    rt = Runtime(uuid.uuid4(), uuid.uuid4())
    for i in range(10):
        rt.remember(i * 1000, "visual", visual())
        rt.remember(i * 1000, "audio", audio())
    rt.recent_text.append((1000, 4000, "I led the database upgrade."))
    window = summarise_window(rt, 0, 10_000)
    assert window is not None
    assert window["transcript"] == "I led the database upgrade."
    assert window["face_in_view_share"] == 1.0 and window["speech_seconds"] == 8
    flat = str(window)
    assert "path" not in flat and "data:" not in flat  # no raw trajectories or images
    assert summarise_window(rt, 60_000, 70_000) is None


def test_system_prompt_forbids_characterisation():
    for word in ("honesty", "cheating", "confidence", "nervousness", "personality"):
        assert word in describe.SYSTEM_PROMPT


def test_unavailable_describer_produces_nothing():
    assert asyncio.run(describe.UnavailableDescriber().describe({})) is None


def test_eye_and_sound_measurements_never_become_conclusions():
    """Blinks, eyelid closure, iris position and sound direction are shown as numbers only."""
    e = RulesEngine()
    busy = eyes(blinks=12, blink_ms=[400] * 12, closed_ms=900, dwell_ms=60_000)
    samples: list[tuple[SignalKind, dict[str, Any]]] = [
        (SignalKind.VISUAL, visual(eyes=busy)) for _ in range(30)
    ]
    side = {
        "state": "ok",
        "method": "srp-phat",
        "channels": 4,
        "sample_rate": 48000,
        "bearing": 80.0,
        "confidence": 0.9,
        "active": 1.0,
        "side": "left",
        "field_deg": 180,
    }
    samples += [(SignalKind.AUDIO, audio(speech=0.0, direction=side)) for _ in range(30)]
    samples += [(SignalKind.TURN, {"speaker": "staff", "speaking": b}) for b in (True, False)]
    # Gaze direction changes, however many and whichever way, are not conclusions either.
    samples += [
        (
            SignalKind.GAZE,
            {"direction": d, "previous": "center", "confidence": 0.9, "calibrated": False},
        )
        for d in ["left", "down", "right", "unknown", "up"] * 20
    ]
    assert run(e, samples) == []


@pytest.mark.parametrize(
    "text",
    [
        "Blinking suggests they were stressed.",
        "Looked distracted and tired.",
        "Probably assisted by someone off camera.",
        "Unauthorized help from the left.",
        "Seemed inattentive.",
    ],
)
def test_guardrail_covers_attention_fatigue_and_outside_help(text):
    assert prohibited_terms(text) != []
