"""The monitoring agreement shown to candidates before anything is switched on.

The notice is data, versioned and content-hashed. Changing any wording requires a new
version string; consent records pin the exact version and SHA-256 the candidate saw.

Since 2026-12.2 the notice is a single consolidated agreement: the candidate agrees to all
listed categories at once or asks for an alternative interview. It lists only monitoring
that this build actually performs; new categories require a new version and re-agreement.

2026-12.3 describes the eye measurements (eyelid opening, blinks, iris position, gaze
estimate, optional calibration), the live landmark overlay, sound direction from
multichannel microphones and turn-taking timing.

2026-12.4 adds four optional setup checks (full-screen window, screen sharing, app check,
phone companion). The hiring team chooses them per interview; the candidate sees and agrees
to the base categories plus exactly the checks enabled for their interview. Enabling a check
after the candidate agreed means the agreement no longer covers the interview until they
agree again.

2026-12.5 adds written exams. An exam sitting uses its own categories (marked "exam"): the
activity record always, plus exactly the safeguards the hiring team switched on for that
exam. None of the interview categories (video call, audio, transcript, AI summaries) apply
to an exam. The app list gains optional system-monitor entries used only when an exam's
settings include them.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import MonitoringNotice
from app.schemas import NoticeOut
from app.services.app_list import APP_LIST_VERSION, agreement_summary

CURRENT_VERSION = "2026-12.8"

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
        {
            "key": "fullscreen",
            "setup_check": True,
            "title": "Full-screen interview window",
            "what": "The interview runs in full screen. Your browser notes when the interview "
            "leaves full screen, when its tab is hidden (for example when you switch tabs or "
            "apps) and when its window loses focus, with the time each lasted. Nothing about "
            "what you switched to is seen or sent.",
            "purpose": "So interviewers know when the interview window was not in front. "
            "You are shown a button to return to full screen; nothing else happens.",
        },
        {
            "key": "screen_share",
            "setup_check": True,
            "title": "Screen sharing",
            "what": "You share your entire screen with your interviewers, live, for the "
            "interview. It is not recorded. Candor notes when sharing starts and stops, "
            "whether a whole screen or only a window was shared, and whether your computer "
            "reports more than one display.",
            "purpose": "So interviewers can see your screen, as they could if you sat in "
            "their office.",
        },
        {
            "key": "app_check",
            "setup_check": True,
            "title": "App check",
            "what": "A small Candor helper you run on your computer for the interview compares "
            "the names of running programs with a published list (below) and sends only which "
            "listed apps are running, when they start and when they close. It never sends the "
            "full list of your programs, your files, your screen or your keystrokes. You start "
            "it yourself with a pairing code and can close it at any time; interviewers see "
            "that it stopped.",
            "purpose": "So interviewers know whether apps that can control, stream or replace "
            "what the interview sees were running. A running app is a fact about a program "
            "name, not about how it was used.",
        },
        {
            "key": "phone_companion",
            "setup_check": True,
            "title": "Phone companion",
            "what": "You open a Candor page on your phone and leave it open on the desk. The "
            "page notes when it is left (another app opened or the screen locked), when the "
            "phone is moved, and when it stops responding. It does not use the phone's "
            "camera, microphone, location, contacts or other apps.",
            "purpose": "So interviewers know whether the phone stayed on the companion page.",
        },
        {
            "key": "exam_activity",
            "exam": True,
            "title": "Exam activity record",
            "what": "Your answers and when you chose or changed them, when each question was "
            "open, when you started and submitted, and when your connection to the exam "
            "dropped and came back. The exam clock is kept by the server.",
            "purpose": "To mark the exam, to keep your answers safe if your connection "
            "drops, and to give reviewers a factual timeline of the sitting.",
        },
        {
            "key": "exam_email_approval",
            "exam": True,
            "title": "Email approval",
            "what": "Before the exam unlocks, a one-time link is sent to the email address "
            "the hiring team holds for you, and you confirm from it. Candor never asks for "
            "your email password or for access to your mailbox.",
            "purpose": "To check that the person starting the exam can read that inbox.",
        },
        {
            "key": "exam_identity",
            "exam": True,
            "title": "Identity photo",
            "what": "One photo, taken when you press the button, of you holding a photo ID "
            "next to your face. You may cover the ID number. A person at the hiring "
            "organisation compares the two; there is no automatic face matching. The photo "
            "is encrypted and deleted after 7 days.",
            "purpose": "So a person can check that the invited candidate is taking the exam.",
        },
        {
            "key": "exam_fullscreen",
            "exam": True,
            "title": "Full-screen exam",
            "what": "The exam runs in full screen. Your browser notes when the exam leaves "
            "full screen, when its tab is hidden and when its window loses focus, with the "
            "time each lasted. Nothing about what you switched to is seen or sent.",
            "purpose": "So reviewers know when the exam page was not in front. You are "
            "shown a button to return to full screen. Unless your exam also uses the "
            "10-second return rule below, nothing else happens.",
        },
        {
            "key": "exam_screen_share",
            "exam": True,
            "title": "Screen sharing during the exam",
            "what": "You share your entire screen through your browser's own permission "
            "window and keep it shared for the exam. An examiner may watch it live at any "
            "time during the exam. It is not recorded. Candor notes when sharing starts and "
            "stops and whether a whole screen was shared. If sharing stops, the exam pauses "
            "until you share again.",
            "purpose": "So an examiner can see your screen, as they could in an exam room.",
        },
        {
            "key": "exam_group_room",
            "exam": True,
            "title": "Live exam room",
            "what": "During the exam your camera, your microphone and your shared screen are "
            "sent live to the hiring team's examiners, as in a video call. Examiners can see "
            "every candidate at once and can open one candidate to see and hear them. Other "
            "candidates cannot see or hear you, and you cannot see or hear them or the "
            "examiners. The live picture and sound are not recorded; if your camera is also "
            "recorded, “Camera recording” is listed here. Candor notes when you join and "
            "leave the room.",
            "purpose": "So examiners can supervise the exam live, as they could in an exam hall.",
        },
        {
            "key": "exam_look_away",
            "exam": True,
            "title": "Warnings during the exam",
            "what": "While the exam runs, your browser estimates from your camera which way "
            "your head and eyes point. When you look down, up or to one side for several "
            "seconds, or your face is out of view, Candor notes the direction and how long "
            "it lasted. It also notes from your microphone when there is talking or similar "
            "sound for several seconds, but not what is said. You see a reminder at the top "
            "of the page when this happens, and a warning over the page when you are out of "
            "view or leave the exam window. The examiner is told of every warning. This is "
            "worked out on your own computer; the measurements are not sent or kept. Your "
            "facial expressions and feelings are not judged. The estimate is approximate and "
            "can be wrong, for example with glasses, poor light, a second monitor or a "
            "disability. If looking at the screen is difficult for you, ask for another "
            "arrangement before you agree.",
            "purpose": "So you can put it right at once, and an examiner knows when to look. It "
            "has many ordinary reasons, does not end your exam or change your result, and is "
            "never treated as proof of anything.",
        },
        {
            "key": "exam_exit_rule",
            "exam": True,
            "title": "10-second return rule",
            "what": "If, while the exam is running, you leave full screen, hide or minimise "
            "the exam, switch to another window, or stop sharing your screen, camera or "
            "microphone, the questions are hidden and you have 10 seconds to come back. If "
            "you do not, your exam ends: your answers so far are kept, and you cannot "
            "continue or restart it yourself. You are told what happened and when. You can "
            "then ask the hiring team for a new sitting, and a person decides.",
            "purpose": "So every candidate sits the exam under the same conditions. Ending "
            "the exam is not a hiring decision; people review every sitting.",
        },
        {
            "key": "exam_copy_block",
            "exam": True,
            "title": "Copy and paste blocked in the exam",
            "what": "Inside the exam page, copying, cutting, pasting, dragging text and the "
            "right-click menu are switched off, and each attempt is counted with its time. "
            "What is on your clipboard is never read.",
            "purpose": "To keep the questions inside the exam.",
        },
        {
            "key": "exam_watermark",
            "exam": True,
            "title": "Watermark",
            "what": "Your name and a short session code are shown faintly over the questions.",
            "purpose": "So a photo or screenshot of a question can be traced to a sitting.",
        },
        {
            "key": "exam_app_check",
            "exam": True,
            "title": "App check during the exam",
            "what": "A small Candor helper you run on your computer compares the names of "
            "running programs with the apps listed for your exam (shown below) and sends "
            "only which of those are running, when they start and when they close. It never "
            "sends the full list of your programs, your files, your screen or your "
            "keystrokes, and it never opens, closes or controls any program. You start it "
            "yourself and can close it at any time; reviewers see that it stopped.",
            "purpose": "So reviewers know whether a listed app was running. A running app "
            "is a fact about a program name, not about how it was used.",
        },
        {
            "key": "exam_snapshots",
            "exam": True,
            "title": "Camera snapshots",
            "what": "A still photo from your camera at a set interval during the exam (the "
            "interval is shown with your exam). Snapshots are encrypted, can be viewed only "
            "by the hiring organisation's HR team, and are deleted after 7 days.",
            "purpose": "So a person can check who was at the computer. A snapshot shows a "
            "moment only, not what happened between snapshots.",
        },
        {
            "key": "exam_video",
            "exam": True,
            "title": "Camera recording",
            "what": "Your camera and microphone are recorded while the exam runs, from Start "
            "until it ends. The recording is encrypted, can be viewed only by the hiring "
            "organisation's HR team, and is deleted after 30 days. Your screen is not "
            "recorded.",
            "purpose": "So a reviewer can replay the sitting next to its activity record, "
            "with the times you were out of view or out of the exam marked.",
        },
    ],
    "exam_title": "Exam monitoring agreement",
    "exam_summary": (
        "This is a timed written exam. Below is everything that is recorded for your exam, "
        "why, who can see it and how long it is kept. You agree to all of it at once, or "
        "you can decline and ask for another arrangement. Declining does not count against "
        "you. Nothing is recorded until you have agreed and, where your exam uses it, "
        "approved by email; the camera and screen are used only in the steps listed, and "
        "continuous recording begins only when you press Start."
    ),
    "exam_never": [
        "No exam event is treated as proof of anything. Leaving the page, looking away, a dropped "
        "connection, a blocked paste or a listed app is shown to reviewers as what happened "
        "and for how long. It is never turned into a judgement about you.",
        "Nothing rejects a candidate automatically. A pass mark only labels a result as "
        "above or below it; people make every decision.",
        "Candor cannot and does not lock your computer, read your clipboard, files or "
        "browsing history, or see other apps (except the listed apps, and only if your "
        "exam uses the app check helper you start yourself).",
        "There is no automatic face recognition and no automatic score of your conduct.",
    ],
    "exam_limits": [
        "Time shown for a question is how long it was open, not how long you thought.",
        "Your answers are saved as you choose them. A refresh or a short loss of connection "
        "does not lose them, and you can rejoin with your time intact.",
        "A website cannot stop screenshots or a second device, and Candor does not claim to.",
    ],
    "app_check_list": {"version": APP_LIST_VERSION, "groups": agreement_summary()},
    "never": [
        "We never use your face, gaze, body language, voice or hand movement to judge "
        "honesty, deception, intelligence, confidence, nervousness, personality or "
        "whether you are cheating. Candor does not produce such judgements.",
        "No hiring decision is made automatically. People make decisions, and they are "
        "told that these measurements are approximate and can be wrong.",
        "Nothing starts until you agree and press Join in the interview room. Your camera "
        "and microphone stop when you leave, and your browser always shows when they are on.",
        "Unless your interview lists a setup check that says otherwise, we do not look at "
        "your other tabs, applications, screen, devices or network. Even with setup checks, "
        "we never read your files, keystrokes, messages or browsing history.",
        "Leaving full screen, a hidden tab, a listed app or a moved phone is shown to "
        "interviewers as what happened and for how long, with ordinary reasons it can happen. "
        "It is never turned into a judgement about you.",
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
# Optional checks the hiring team enables per interview.
SETUP_CHECKS: tuple[str, ...] = tuple(
    c["key"] for c in NOTICE_BODY["categories"] if c.get("setup_check")
)
# Categories of a written exam. `EXAM_BASE` is in every exam sitting's list and is what
# marks a list of checks as an exam's.
EXAM_SCOPES: tuple[str, ...] = tuple(c["key"] for c in NOTICE_BODY["categories"] if c.get("exam"))
EXAM_BASE = "exam_activity"
# Consolidated agreement: every base category of an interview, always.
BASE_SCOPES: tuple[str, ...] = tuple(
    k for k in SCOPE_KEYS if k not in SETUP_CHECKS and k not in EXAM_SCOPES
)


def is_exam(setup_checks: list[str] | None) -> bool:
    return EXAM_BASE in (setup_checks or ())


def required_scopes_for(setup_checks: list[str] | None) -> tuple[str, ...]:
    """What a candidate must agree to, in notice order.

    Interview: the base categories plus exactly the setup checks enabled for it.
    Exam sitting (its list contains `exam_activity`): exactly the exam categories its
    safeguards need, and none of the interview categories."""
    enabled = set(setup_checks or ())
    if EXAM_BASE in enabled:
        return tuple(k for k in EXAM_SCOPES if k in enabled)
    return BASE_SCOPES + tuple(k for k in SETUP_CHECKS if k in enabled)


def exam_scopes_for(safeguards: dict[str, Any]) -> list[str]:
    """The agreement categories an exam's safeguard switches need, in notice order."""
    camera = safeguards.get("camera_evidence", "none")
    on = {
        EXAM_BASE: True,
        "exam_email_approval": bool(safeguards.get("email_approval")),
        "exam_identity": bool(safeguards.get("identity")),
        "exam_fullscreen": bool(safeguards.get("fullscreen")),
        "exam_screen_share": bool(safeguards.get("screen_share")),
        "exam_group_room": bool(safeguards.get("group_room")),
        "exam_look_away": bool(safeguards.get("look_away")),
        "exam_exit_rule": bool(safeguards.get("exit_rule")),
        "exam_copy_block": bool(safeguards.get("copy_block")),
        "exam_watermark": bool(safeguards.get("watermark")),
        "exam_app_check": bool(safeguards.get("helper")),
        "exam_snapshots": camera == "snapshots",
        "exam_video": camera == "video",
    }
    return [k for k in EXAM_SCOPES if on.get(k)]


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
    try:
        db.commit()
    except IntegrityError:
        # Another request created this version at the same moment (the first requests after
        # a version bump often arrive together). This runs before any other write in the
        # request, so rolling back loses nothing; use the row the other request stored.
        db.rollback()
        stored = db.scalar(
            select(MonitoringNotice).where(MonitoringNotice.version == CURRENT_VERSION)
        )
        if stored is None:
            raise
        return stored
    return notice


def notice_out(
    db: Session,
    *,
    org_name: str | None = None,
    retention_days: int | None = None,
    setup_checks: list[str] | None = None,
) -> NoticeOut:
    """The notice, with the categories this interview needs. Without an interview (the public
    privacy notice), every setup check is listed as possible."""
    n = ensure_current_notice(db)
    required = required_scopes_for(setup_checks)
    return NoticeOut(
        version=n.version,
        sha256=n.sha256,
        body=n.body,
        required_scopes=list(required),
        org_name=org_name,
        retention_days=retention_days,
    )
