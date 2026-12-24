"""Every word Candor shows about an exam sitting: status chips and event labels.

They describe what happened and for how long. None says why, and none describes the person.
tests/test_exam_wording.py runs every string here through the wording guardrail.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from app.core.db import as_utc
from app.models import ExamSession, SessionEvent
from app.models.enums import ExamState

S = ExamState

CHIPS: dict[str, str] = {
    "awaiting_consent": "Awaiting consent",
    "awaiting_authorization": "Awaiting authorization",
    "identity": "Identity step",
    "device_check": "Device check",
    "screen_sharing": "Screen sharing",
    "ready": "Ready to start",
    "active": "Active",
    "warning": "Warning",
    "interrupted": "Interrupted",
    "completed": "Completed",
    "declined": "Declined: alternative needed",
    "withdrawn": "Agreement withdrawn",
    "revoked": "Revoked",
    "not_started": "Not started in time",
    "away": "Away: 10-second countdown",
    "left_exam": "Ended: left the exam",
}
CHIP_HELP = {
    "warning": "A recent event worth a look. It is not proof of anything.",
    "interrupted": "Paused or disconnected.",
    "away": "Left the exam window; the questions are hidden until they return.",
    "left_exam": "Ended by the 10-second return rule. People decide what happens next.",
}
WARNING_WINDOW = timedelta(seconds=90)


def chip(es: ExamSession, last_notable_at: datetime | None, now: datetime) -> str:
    st = es.state
    if st in (S.INVITED, S.OPENED, S.AWAITING_CONSENT):
        return "awaiting_consent"
    if st == S.AWAITING_AUTHORIZATION:
        return "awaiting_authorization"
    if st == S.IDENTITY:
        return "identity"
    if st == S.DEVICE_CHECK:
        return "device_check"
    if st == S.SCREEN_SHARE:
        return "screen_sharing"
    if st == S.READY:
        return "ready"
    if st == S.ACTIVE and es.away_since is not None:
        return "away"
    if st == S.INTERRUPTED or (st == S.ACTIVE and es.connection_lost):
        return "interrupted"
    if st == S.ACTIVE:
        if last_notable_at is not None and now - as_utc(last_notable_at) <= WARNING_WINDOW:
            return "warning"
        return "active"
    if st == S.DECLINED:
        return "declined"
    if st == S.WITHDRAWN:
        return "withdrawn"
    if st == S.REVOKED:
        return "revoked"
    if st == S.TERMINATED:
        return "left_exam"
    if st == S.EXPIRED and es.started_at is None:
        return "not_started"
    return "completed"


def _dur(ms: Any) -> str:
    if not isinstance(ms, int):
        return ""
    s = round(ms / 1000)
    if s < 60:
        return f" for {s} s"
    return f" for {s // 60} min {s % 60:02d} s"


def _q(d: dict[str, Any]) -> str:
    p = d.get("position")
    return f"question {p + 1}" if isinstance(p, int) else "a question"


def _times(d: dict[str, Any]) -> str:
    n = d.get("count")
    return f" ({n} times)" if isinstance(n, int) and n > 1 else ""


STATE_LABELS: dict[str, str] = {
    "opened": "Opened the invitation link",
    "awaiting_consent": "Reading the exam conditions",
    "awaiting_authorization": "Agreed; waiting for email approval",
    "identity": "Identity step",
    "device_check": "Device check",
    "screen_share": "Choosing a screen to share",
    "ready": "Ready to start",
    "active": "Exam running",
    "interrupted": "Exam paused",
    "submitted": "Submitted the exam",
    "expired": "Time ran out; the exam was handed in as it stood",
    "completed": "Marked",
    "declined": "Declined the conditions",
    "withdrawn": "Withdrew agreement",
    "revoked": "Revoked by the hiring team",
    "terminated": "Exam ended by the 10-second return rule; answers so far were kept",
}

# How the candidate left the exam, for the return-rule events.
AWAY_WORDS: dict[str, str] = {
    "fullscreen": "left full screen",
    "hidden": "the exam was hidden or minimised",
    "focus": "another window was in front",
    "screen_share": "screen sharing stopped",
    "camera": "the camera stopped",
    "microphone": "the microphone stopped",
}

# Directions are the candidate's own, sent as numbers (web/src/lib/exam/look-away.ts).
LOOK_WORDS: dict[int, str] = {1: "to the left", 2: "to the right", 3: "down", 4: "up"}

# Why the candidate was shown a warning, sent as a number (web/src/lib/exam/warnings.ts).
WARNING_WORDS: dict[int, str] = {
    1: "not visible to the camera",
    2: "left the exam window",
    3: "camera or microphone stopped",
    4: "looking away from the screen",
    5: "talking or sound nearby",
    6: "left full screen",
}

# One template per event type. `{dur}`, `{q}` and `{times}` are filled from the details.
EVENT_LABELS: dict[str, str] = {
    "answer_selected": "Answered {q}",
    "answer_changed": "Changed the answer to {q}",
    "answer_cleared": "Cleared the answer to {q}",
    "question_opened": "Opened {q}",
    "first_interaction": "First click on {q}",
    "page_hidden": "Left the exam page",
    "page_visible": "Back on the exam page; it was hidden{dur}",
    "focus_lost": "Exam window lost focus",
    "focus_regained": "Exam window in focus again; out of focus{dur}",
    "fullscreen_left": "Left full screen",
    "fullscreen_entered": "Back in full screen; out{dur}",
    "screen_share_started": "Screen sharing started",
    "screen_share_stopped": "Screen sharing stopped; exam paused",
    "screen_share_resumed": "Screen sharing resumed; exam paused{dur}",
    "screen_share_refused": "Shared a window or tab; asked to share the entire screen",
    "question_time_up": "Time ran out on {q}",
    "others_seen": "Someone or something else came into view of the camera; the exam was covered",
    "others_gone": "The camera saw only the candidate again{dur}",
    "copy_blocked": "Copy blocked{times}",
    "cut_blocked": "Cut blocked{times}",
    "paste_blocked": "Paste blocked{times}",
    "context_menu_blocked": "Right-click menu blocked{times}",
    "drop_blocked": "Drag and drop blocked{times}",
    "shortcut_blocked": "Keyboard shortcut blocked{times}",
    "camera_interrupted": "Camera interrupted",
    "camera_restored": "Camera restored; interrupted{dur}",
    "connection_lost": "Connection lost",
    "connection_restored": "Connection restored",
    "snapshot": "Snapshot taken",
    "identity_photo": "Identity photo taken",
    "device_check": "Device check submitted",
    "email_approved": "Approved by email",
    "approval_email_queued": "Approval email sent",
    "exception_allowed": "Exception allowed by the hiring team",
    "continue_allowed": "Examiner allowed the exam to continue",
    "time_added": "Examiner added time",
    "left_exam": "Left the exam: {why}; 10-second countdown started",
    "returned_to_exam": "Back in the exam; away{dur}",
    "screen_share_restarted": "Screen sharing started again",
    "room_connected": "Joined the live exam room",
    "room_disconnected": "Lost the connection to the live exam room",
    "looked_away": "Looked {way} for several seconds",
    "looked_back": "Looked back at the screen; looked {way}{dur}",
    "face_not_seen": "Face out of view of the camera",
    "face_seen_again": "Face in view again; out of view{dur}",
    "talking_started": "Talking or sound near the microphone",
    "talking_stopped": "Quiet again; talking or sound{dur}",
    "warning_strict": "Strict warning shown to the candidate: {warn}",
    "warning_focus": "Reminder to stay focused shown to the candidate: {warn}",
    "warning_over": "Back after a strict warning ({warn}){dur}",
    "recording_started": "Camera recording started",
    "recording_unavailable": "Camera recording could not run",
    "look_away_unavailable": "Looking-away notes could not run on this computer",
    "resit_requested": "Asked the hiring team for a new sitting",
    "resit_given": "The hiring team gave a new sitting",
}
ORDINARY_REASONS = (
    "Ordinary reasons include a notification, a system dialog, an accidental key press, an "
    "unstable connection, thinking, or notes on paper."
)


def label(ev: SessionEvent) -> str:
    d = ev.details or {}
    if ev.type == "state_changed":
        return STATE_LABELS.get(str(d.get("to")), "Status changed")
    if ev.type == "screen_share_stopped" and d.get("paused") is False:
        return "Screen sharing stopped"
    # An absence that only warns starts no countdown, so it must not be recorded as one:
    # `mark_away` writes `grace_s: 0` for it and the sitting carries on.
    if ev.type == "left_exam" and d.get("grace_s") == 0:
        why = AWAY_WORDS.get(str(d.get("reason")), "the exam was not in front")
        return f"{why.capitalize()}; strict warning shown, the exam carried on"
    tpl = EVENT_LABELS.get(ev.type)
    if tpl is None:
        return ev.type.replace("_", " ").capitalize()
    dur = _dur(d.get("duration_ms", d.get("paused_ms")))
    why = AWAY_WORDS.get(str(d.get("reason")), "the exam was not in front")
    way = LOOK_WORDS.get(d.get("direction", 0), "away")
    warn = WARNING_WORDS.get(d.get("reason", 0), "see the activity record")
    return tpl.format(q=_q(d), dur=dur, times=_times(d), why=why, way=way, warn=warn)


def all_strings() -> list[str]:
    """Everything this module can show, with sample details filled in (for the wording test)."""
    sample = {"position": 6, "duration_ms": 42_000, "paused_ms": 61_000, "count": 3}
    filled = [
        t.format(
            q=_q(sample),
            dur=_dur(sample["duration_ms"]),
            times=_times(sample),
            why=why,
            way=way,
            warn=warn,
        )
        for t in EVENT_LABELS.values()
        for why in AWAY_WORDS.values()
        for way in (*LOOK_WORDS.values(), "away")
        for warn in (*WARNING_WORDS.values(), "see the activity record")
    ]
    return [
        *CHIPS.values(),
        *CHIP_HELP.values(),
        *STATE_LABELS.values(),
        *dict.fromkeys(filled),  # each once: most labels use only one of the parts
        *AWAY_WORDS.values(),
        "Screen sharing stopped",
        ORDINARY_REASONS,
    ]
