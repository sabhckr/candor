"""The monitoring agreement shown to candidates before anything is switched on.

The notice is data, versioned and content-hashed. Changing any wording requires a new
version string; consent records pin the exact version and SHA-256 the candidate saw.

Since 2026-12.2 the notice is a single consolidated agreement: the candidate agrees to all
listed categories at once or asks for an alternative interview. It lists only monitoring
that this build actually performs; new categories require a new version and re-agreement.

2026-12.3 describes the eye measurements (eyelid opening, blinks, iris position, gaze
estimate, optional calibration), the live landmark overlay, sound direction from
multichannel microphones and turn-taking timing.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import MonitoringNotice
from app.schemas import NoticeOut

CURRENT_VERSION = "2026-12.3"

NOTICE_BODY: dict[str, Any] = {
    "format": "consolidated",
    "title": "Interview monitoring agreement",
    "summary": (
        "This interview is a live video call with some automated observation of what your "
        "camera and microphone pick up. Below is everything that is monitored, why, who can "
        "see it and how long it is kept. You agree to all of it at once, or you can ask for "
        "an alternative interview. Choosing the alternative does not count against you."
    ),
    "categories": [
        {
            "key": "live_video",
            "title": "Live camera video",
            "what": "Your camera image, streamed live to your interviewers.",
            "purpose": "So your interviewers can see you, as in any video interview.",
        },
        {
            "key": "live_audio",
            "title": "Live microphone audio",
            "what": "Your microphone, streamed live to your interviewers.",
            "purpose": "So your interviewers can hear you.",
        },
        {
            "key": "transcription",
            "title": "Speech-to-text transcript",
            "what": "A timestamped transcript of what you say, including the length of pauses.",
            "purpose": "So interviewers can review your answers accurately.",
        },
        {
            "key": "visual_observation",
            "title": "Visual observation",
            "what": "Your browser analyses your camera image on your own device to measure "
            "whether your face and upper body are in view, approximate head angle and gaze "
            "direction, posture changes, and hand movement and visibility. It also measures "
            "your eyes: how open your eyelids are, when you blink and for how long, and where "
            "each iris sits, from which the centre of the pupil and your gaze direction are "
            "estimated. Pupil size is not measured. Only these numbers are sent, not extra "
            "images. While you are in the room, the positions of eye, hand and upper-body "
            "points are also sent live so they can be drawn over the video your interviewers "
            "already see; these positions are not stored. You can optionally calibrate the "
            "gaze estimate by looking at five dots; the calibration stays on your device.",
            "purpose": "To give interviewers a factual timeline of what was visible, for "
            "example when your camera view was interrupted.",
        },
        {
            "key": "audio_observation",
            "title": "Audio observation",
            "what": "Speech activity, pauses and background sound level, measured on your "
            "device, and the time between an interviewer finishing speaking and you starting. "
            "If your microphone has several channels, the approximate direction sound arrives "
            "from is also measured on your device. Most microphones have one channel, and "
            "then direction is not measured.",
            "purpose": "To note technical audio problems, pauses and response timing alongside "
            "the transcript.",
        },
        {
            "key": "ai_descriptions",
            "title": "AI-written summaries",
            "what": "A language model turns the measurements and transcript into short "
            "written descriptions for interviewers. It receives text and numbers only, "
            "never video or audio.",
            "purpose": "To make the measurements quicker to read. Every summary is labelled "
            "as AI-generated and is checked by a person.",
        },
        {
            "key": "session_recording",
            "title": "Session recording",
            "what": "An encrypted recording of the interview video and audio.",
            "purpose": "So interviewers can replay the interview alongside the timeline.",
        },
    ],
    "never": [
        "We never use your face, gaze, body language, voice or hand movement to judge "
        "honesty, deception, intelligence, confidence, nervousness, personality or "
        "whether you are cheating. Candor does not produce such judgements.",
        "No hiring decision is made automatically. People make decisions, and they are "
        "told that these measurements are approximate and can be wrong.",
        "Nothing starts until you agree and press Join in the interview room. Your camera "
        "and microphone stop when you leave, and your browser always shows when they are on.",
        "We do not look at your other tabs, applications, files, devices or network.",
        "Eye, blink, pupil, gaze and sound-direction measurements are never used to judge "
        "stress, attention, tiredness or whether anyone helped you. They are shown to "
        "interviewers as numbers with their uncertainty, and nothing is concluded from them.",
    ],
    "limits": [
        "Webcam gaze and pose estimates are approximate. They vary with camera position, "
        "lighting, glasses, disability, cultural norms and individual habits.",
        "Tracking can be unavailable at times (for example in poor light). The interviewer "
        "sees this as 'unavailable', not as a problem with you.",
        "Eye measurements are less reliable with glasses, reflections, low light, distance "
        "from the camera and head turns. Blink timing is limited by the camera's frame rate, "
        "and a normal webcam cannot measure pupil size.",
        "Sound direction needs a microphone with two or more channels and is approximate; "
        "rooms reflect sound, so it can point the wrong way.",
    ],
    "access": (
        "The interviewers assigned to your interview and the hiring organisation's HR team. "
        "Every access to recordings and observations is logged."
    ),
    "retention": (
        "Kept for the hiring organisation's retention period (shown below), then deleted "
        "automatically. You can ask for deletion sooner."
    ),
    "rights": [
        "Read the complete privacy notice at any time.",
        "Withdraw your agreement at any time before or during the interview. Monitoring "
        "stops and we will arrange an alternative.",
        "Ask for a copy of your interview data, or for it to be deleted.",
        "Ask for an accessibility adjustment or a different interview format.",
    ],
    "alternative": (
        "If you prefer not to be monitored, choose 'I'd like an alternative interview'. "
        "Typical alternatives are a video call without any observation, a phone call or an "
        "in-person interview. The hiring team will agree one with you."
    ),
    # The complete privacy notice. The agreement above is its summary.
    "privacy_notice": [
        {
            "heading": "Who is responsible",
            "body": [
                "The organisation that invited you is responsible for your interview data "
                "and decides how it is used in its hiring process. Candor is the software it "
                "uses to run the interview, and processes the data only on its instructions.",
            ],
        },
        {
            "heading": "What data is involved",
            "body": [
                "Details the hiring organisation already holds: your name, email address "
                "and the role you applied for.",
                "Your choices on this agreement, with the date, notice version, a keyed hash "
                "of your IP address and your browser's user-agent string.",
                "Your setup check: whether your camera and microphone worked, light level, "
                "network speed and browser features. No images or audio are kept from it.",
                "During the interview, only the categories listed in the agreement, and only "
                "while you are in the interview room.",
                "Notes and ratings written by your interviewers.",
                "A log of who opened your interview record, recordings and observations.",
            ],
        },
        {
            "heading": "Where it is processed",
            "body": [
                "Visual and audio measurements are computed by your own browser. Video "
                "frames are not uploaded for analysis.",
                "Transcription runs on the hiring organisation's Candor server with an "
                "open-source speech model. Audio is not sent to a third-party service for "
                "transcription.",
                "AI-written summaries, when the hiring organisation has enabled them, are "
                "produced by Anthropic's Claude API. It receives the transcript text and "
                "measurement numbers, never video or audio, and is not permitted to use them "
                "to train models.",
                "Recordings are encrypted before they are written to storage.",
            ],
        },
        {
            "heading": "How it is used, and how it is not",
            "body": [
                "To run the interview and to help interviewers review it accurately.",
                "No decision about you is made automatically. Measurements and AI summaries "
                "are context for people, who are told they are approximate.",
                "Candor never produces scores or labels for honesty, deception, cheating, "
                "intelligence, confidence, nervousness, emotion or personality.",
                "Your data is not sold or used for advertising, and is not used to train "
                "AI models.",
            ],
        },
        {
            "heading": "Your agreement and the alternative",
            "body": [
                "Monitoring takes place only with your agreement. You can withdraw it at "
                "any time, including during the interview, from the interview room or your "
                "privacy page. Monitoring stops immediately. Withdrawing does not undo what "
                "was recorded before; you can ask for that to be deleted.",
                "If you do not agree, the hiring organisation will offer an alternative "
                "interview format, and declining is not treated as a negative signal.",
            ],
        },
        {
            "heading": "How long it is kept",
            "body": [
                "Interview data is deleted automatically at the end of the hiring "
                "organisation's retention period. The audit log of who accessed it is kept "
                "for the same period. You can ask for earlier deletion at any time.",
            ],
        },
        {
            "heading": "Security",
            "body": [
                "Access is limited to the interviewers assigned to you and the hiring "
                "organisation's HR team, and every access is logged in a tamper-evident "
                "audit trail. Connections are encrypted and recordings are encrypted at rest.",
            ],
        },
        {
            "heading": "Your rights and how to use them",
            "body": [
                "From your privacy page you can withdraw your agreement, download a copy of "
                "your data, ask for it to be deleted, and ask for accessibility adjustments "
                "or a different interview format. Depending on where you live, data "
                "protection law may give you further rights, including complaining to your "
                "data protection authority.",
            ],
        },
    ],
}

SCOPE_KEYS: tuple[str, ...] = tuple(c["key"] for c in NOTICE_BODY["categories"])
# Consolidated agreement: a monitored interview needs every category.
REQUIRED_SCOPES: tuple[str, ...] = SCOPE_KEYS


def notice_sha256(body: dict[str, Any]) -> str:
    return hashlib.sha256(
        json.dumps(body, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


CURRENT_SHA256 = notice_sha256(NOTICE_BODY)


def ensure_current_notice(db: Session) -> MonitoringNotice:
    existing = db.scalar(
        select(MonitoringNotice).where(MonitoringNotice.version == CURRENT_VERSION)
    )
    if existing is not None:
        if existing.sha256 != CURRENT_SHA256:
            raise RuntimeError(
                f"monitoring notice {CURRENT_VERSION} text changed without a version bump"
            )
        return existing
    notice = MonitoringNotice(version=CURRENT_VERSION, body=NOTICE_BODY, sha256=CURRENT_SHA256)
    db.add(notice)
    db.commit()
    return notice


def notice_out(
    db: Session, *, org_name: str | None = None, retention_days: int | None = None
) -> NoticeOut:
    n = ensure_current_notice(db)
    return NoticeOut(
        version=n.version,
        sha256=n.sha256,
        body=n.body,
        required_scopes=list(REQUIRED_SCOPES),
        org_name=org_name,
        retention_days=retention_days,
    )
