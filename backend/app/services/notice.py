"""The monitoring disclosure shown to candidates before they consent.

The notice is data, versioned and content-hashed. Changing any wording requires a new
version string; consent records pin the exact version and SHA-256 the candidate saw.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import MonitoringNotice

CURRENT_VERSION = "2026-12.1"

# Scopes the candidate must accept for a monitored interview. Declining any of them
# routes the candidate to the alternative-arrangement flow; it never rejects them.
REQUIRED_SCOPES = ("live_video", "live_audio")

NOTICE_BODY: dict[str, Any] = {
    "title": "How this interview is monitored",
    "summary": (
        "This interview uses a camera, microphone and some measurements of your browser "
        "and environment. Everything below is shown to you before anything starts, "
        "nothing is switched on outside the interview session, and you can ask for a "
        "different arrangement at any time without it counting against you."
    ),
    "principles": [
        "Measurements are presented to your interviewers as context, not conclusions. "
        "No hiring decision is made automatically from monitoring data.",
        "Eye-gaze, sound and browser measurements cannot show whether someone is honest, "
        "confident or cheating, and your interviewers are told so.",
        "Your camera and microphone are used only while the interview page is open and "
        "the interview is in progress. Your browser shows when they are active.",
        "If you need an accommodation or prefer not to be monitored, you can request an "
        "alternative arrangement.",
    ],
    "scopes": [
        {
            "key": "live_video",
            "title": "Live camera video",
            "required": True,
            "description": "Your interviewers see your camera throughout the interview.",
            "collects": "Live video, streamed to interviewers in the session.",
            "does_not": "Not recorded unless you also allow session recording below.",
        },
        {
            "key": "live_audio",
            "title": "Live microphone audio",
            "required": True,
            "description": "Your interviewers hear you, as in any video interview.",
            "collects": "Live audio, streamed to interviewers in the session.",
            "does_not": "Not recorded unless you also allow session recording below.",
        },
        {
            "key": "transcription",
            "title": "Speech-to-text transcript",
            "required": False,
            "description": "Your spoken answers are transcribed so interviewers can review "
            "what was said and check it against the role's requirements.",
            "collects": "A timestamped text transcript of the interview.",
            "does_not": "Transcription is not used to judge accent, fluency or personality.",
        },
        {
            "key": "gaze_analytics",
            "title": "Approximate gaze and head orientation",
            "required": False,
            "description": "Your camera image is analysed to estimate roughly where you are "
            "looking and whether your face is in frame.",
            "collects": "Approximate gaze direction, head angle, face-in-frame and blink "
            "measurements, with confidence values.",
            "does_not": "Webcam gaze estimates are approximate and vary with glasses, "
            "lighting, camera position and individual differences. They are never treated "
            "as evidence of dishonesty or lack of confidence.",
        },
        {
            "key": "audio_environment",
            "title": "Room sound measurements",
            "required": False,
            "description": "Your microphone signal is measured for background noise level "
            "and whether more than one voice is present.",
            "collects": "Sound level, speech activity and overlapping-voice events with "
            "timestamps.",
            "does_not": "Background voices are not transcribed or identified, and raw room "
            "audio is not kept.",
        },
        {
            "key": "browser_integrity",
            "title": "Interview page activity",
            "required": False,
            "description": "The interview page records when it loses focus, leaves full "
            "screen, or receives large pastes into its answer fields.",
            "collects": "Timestamped events from the interview page only.",
            "does_not": "We cannot see other tabs, applications or your screen, and we do "
            "not scan your devices or network.",
        },
        {
            "key": "answer_analysis",
            "title": "AI-assisted answer review",
            "required": False,
            "description": "A language model compares your answers with the role's "
            "requirements and suggests follow-up questions to your interviewers.",
            "collects": "Structured notes linking your answers to the role's criteria.",
            "does_not": "AI output is labelled as AI interpretation, is reviewed by people, "
            "and is not used to guess whether text was AI-written.",
        },
        {
            "key": "session_recording",
            "title": "Session recording",
            "required": False,
            "description": "The interview video and audio are recorded so interviewers who "
            "could not attend can review it.",
            "collects": "An encrypted recording of the interview session.",
            "does_not": "Deleted automatically after the organisation's retention period, "
            "or sooner if you request deletion.",
        },
    ],
    "rights": [
        "You can open your privacy centre at any time to see what you agreed to, change "
        "optional choices, or withdraw.",
        "You can request a copy or deletion of your interview data.",
        "Declining monitoring leads to an alternative arrangement, not a rejection.",
    ],
}

SCOPE_KEYS: tuple[str, ...] = tuple(s["key"] for s in NOTICE_BODY["scopes"])


def notice_sha256(body: dict[str, Any]) -> str:
    return hashlib.sha256(
        json.dumps(body, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def ensure_current_notice(db: Session) -> MonitoringNotice:
    existing = db.scalar(
        select(MonitoringNotice).where(MonitoringNotice.version == CURRENT_VERSION)
    )
    digest = notice_sha256(NOTICE_BODY)
    if existing is not None:
        if existing.sha256 != digest:
            raise RuntimeError(
                f"monitoring notice {CURRENT_VERSION} text changed without a version bump"
            )
        return existing
    notice = MonitoringNotice(version=CURRENT_VERSION, body=NOTICE_BODY, sha256=digest)
    db.add(notice)
    db.commit()
    return notice
