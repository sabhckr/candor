"""When a candidate was out of view, out of the exam, looking away or talking: periods with a
start and an end, worked out from the activity record, for the recording's time bar.

`strong` marks the ones a reviewer should see first: out of view or out of the exam for
more than five seconds. A period says what happened and for how long, never why.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta

from app.core.db import as_utc
from app.models import SessionEvent

STRONG_AFTER = timedelta(seconds=5)

# start event -> (end events, group, label). One end closes every open start it matches.
_PAIRS: dict[str, tuple[tuple[str, ...], str, str]] = {
    "face_not_seen": (("face_seen_again",), "absent", "Not visible to the camera"),
    "camera_interrupted": (("camera_restored",), "absent", "Camera interrupted"),
    "page_hidden": (("page_visible",), "left", "Exam page hidden"),
    "focus_lost": (("focus_regained",), "left", "Another window in front"),
    "fullscreen_left": (("fullscreen_entered",), "left", "Out of full screen"),
    "left_exam": (("returned_to_exam",), "left", "Left the exam"),
    "screen_share_stopped": (("screen_share_restarted",), "left", "Screen sharing stopped"),
    "connection_lost": (("connection_restored",), "left", "Connection lost or page closed"),
    "looked_away": (("looked_back",), "look", "Looking away from the screen"),
    "talking_started": (("talking_stopped",), "talk", "Talking or sound nearby"),
}
# "warning_over" says which warning ended: the reasons for leaving and for the camera.
_WARNED = {2: ("left", "Left the exam window"), 3: ("absent", "Camera or microphone stopped")}
_ENDS = {end: start for start, (ends, _g, _l) in _PAIRS.items() for end in ends}


# Measured in the page, so a reload can lose the end. These show the candidate is back at the
# page; if the period did go on, its own end event still brings the full measured length.
_IN_PAGE = [k for k in _PAIRS if k not in ("left_exam", "screen_share_stopped", "connection_lost")]
_BACK_AT_PAGE = {
    "room_connected",
    "question_opened",
    "first_interaction",
    "answer_selected",
    "answer_changed",
    "answer_cleared",
}


@dataclass
class Period:
    group: str
    label: str
    start: datetime
    end: datetime

    @property
    def strong(self) -> bool:
        return self.group in ("absent", "left") and self.end - self.start > STRONG_AFTER


def periods(
    events: Sequence[SessionEvent], started: datetime | None, until: datetime
) -> list[Period]:
    """`until` closes periods still open: the end of the exam, or now while it runs."""
    if started is None:
        return []
    open_: dict[str, datetime] = {}
    found: list[Period] = []

    def add(group: str, label: str, start: datetime, end: datetime) -> None:
        start, end = max(start, as_utc(started)), min(end, as_utc(until))
        if end > start:
            found.append(Period(group, label, start, end))

    def close(kind: str, start: datetime, end: datetime) -> None:
        _ends, group, label = _PAIRS[kind]
        add(group, label, start, end)

    for ev in events:
        at, d = as_utc(ev.at), ev.details or {}
        if ev.type == "warning_over" and d.get("reason") in _WARNED:
            group, label = _WARNED[d["reason"]]
            add(group, label, at - timedelta(milliseconds=d.get("duration_ms", 0)), at)
            continue
        if ev.type in _BACK_AT_PAGE:
            for k in _IN_PAGE:
                if k in open_:
                    close(k, open_.pop(k), at)
            continue
        if ev.type == "connection_lost":
            # Noticed only after some silence: the page was gone from the last heartbeat.
            open_.setdefault(ev.type, at - timedelta(seconds=d.get("silent_s", 0)))
            continue
        if ev.type in _PAIRS:
            open_.setdefault(ev.type, at)
        elif (kind := _ENDS.get(ev.type)) is not None:
            seen = open_.pop(kind, None)
            ms = d.get("duration_ms")
            # The measured length counts from when it began; the first event of a look or an
            # absence is only sent some seconds in.
            if isinstance(ms, int):
                close(kind, at - timedelta(milliseconds=ms), at)
            elif seen is not None:
                close(kind, seen, at)
    for kind, seen in open_.items():
        close(kind, seen, as_utc(until))

    # Leaving the page often gives three events at once (hidden, focus, full screen): one
    # period with every name.
    out: list[Period] = []
    for p in sorted(found, key=lambda p: (p.start, p.end)):
        last = next((o for o in reversed(out) if o.group == p.group), None)
        if last is not None and p.start <= last.end:
            last.end = max(last.end, p.end)
            if p.label not in last.label.split(" · "):
                last.label += f" · {p.label}"
        else:
            out.append(p)
    return out
