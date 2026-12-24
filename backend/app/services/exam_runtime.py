"""A sitting while it runs: the paper, the server clock, answers, events, pauses, the end
and marking. Correct answers never leave this module towards a candidate."""

from __future__ import annotations

import logging
import random
import uuid
from collections.abc import Mapping
from datetime import datetime, timedelta
from typing import Any, cast

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import as_utc, utcnow
from app.models import (
    Exam,
    ExamAnswer,
    ExamAnswerMark,
    ExamResult,
    ExamSession,
    Interview,
    Invitation,
    Question,
    QuestionVersion,
    SessionEvent,
)
from app.models.enums import ActorType, ExamState, QuestionKind, QuestionSelection
from app.services import exam_sessions as sessions
from app.services import livekit
from app.services.exam_sessions import RUNNING, S, notify, record_event, transition

log = logging.getLogger(__name__)

# ------------------------------------------------------------------ the paper


def _draw(db: Session, exam: Exam, rng: random.Random) -> list[QuestionVersion]:
    if exam.selection == QuestionSelection.FIXED:
        return [eq.version for eq in exam.questions]
    out: list[QuestionVersion] = []
    for topic, wanted in exam.per_topic.items():
        pool = list(
            db.scalars(
                select(QuestionVersion)
                .join(Question, Question.id == QuestionVersion.question_id)
                .where(
                    Question.org_id == exam.org_id,
                    Question.archived_at.is_(None),
                    Question.topic == topic,
                    QuestionVersion.version == Question.version,
                )
                .order_by(QuestionVersion.id)
            )
        )
        if len(pool) < wanted:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "this exam cannot start right now; please contact the hiring team",
            )
        out.extend(rng.sample(pool, wanted))
    return out


def build_paper(db: Session, exam: Exam) -> list[dict[str, Any]]:
    """Choose and order the questions for one sitting. The result is stored on the sitting,
    so reports show exactly what this candidate saw, in the order they saw it."""
    rng = random.SystemRandom()
    versions = _draw(db, exam, rng)
    if exam.shuffle_questions:
        rng.shuffle(versions)
    served = []
    for v in versions:
        order = list(range(len(v.options)))
        if exam.shuffle_options:
            rng.shuffle(order)
        served.append({"version_id": str(v.id), "options": order})
    return served


def _versions(db: Session, es: ExamSession) -> list[QuestionVersion]:
    ids = [uuid.UUID(q["version_id"]) for q in es.served or []]
    found = {
        v.id: v for v in db.scalars(select(QuestionVersion).where(QuestionVersion.id.in_(ids)))
    }
    return [found[i] for i in ids]


def paper_for_candidate(db: Session, es: ExamSession) -> list[dict[str, Any]]:
    """What the candidate's browser receives: wording and options in served order. No
    correct answers, no version ids, no original option positions, and never the mark
    scheme for a written question."""
    exam = sessions.exam_of(db, es)
    out = []
    for i, (q, v) in enumerate(zip(es.served or [], _versions(db, es), strict=True)):
        out.append(
            {
                "position": i,
                "topic": v.topic,
                "kind": v.kind.value,
                "stem": v.stem,
                "options": [v.options[j] for j in q["options"]],
                "max_words": v.max_words,
                "time_limit_seconds": v.time_limit_seconds,
                "marks": exam.marks_per_question or v.marks,
            }
        )
    return out


def answers_for_candidate(db: Session, es: ExamSession) -> dict[int, int | None]:
    """{position: shown option index} for the candidate's own saved choice answers."""
    out: dict[int, int | None] = {}
    served = es.served or []
    for a in db.scalars(select(ExamAnswer).where(ExamAnswer.session_id == es.id)):
        if a.option_index is None or a.position >= len(served):
            continue
        out[a.position] = served[a.position]["options"].index(a.option_index)
    return out


def written_answers_for_candidate(db: Session, es: ExamSession) -> dict[int, str]:
    """{position: what the candidate wrote} for their own written answers."""
    served = es.served or []
    return {
        a.position: a.text
        for a in db.scalars(select(ExamAnswer).where(ExamAnswer.session_id == es.id))
        if a.text is not None and a.position < len(served)
    }


def version_at(db: Session, es: ExamSession, position: int) -> QuestionVersion:
    """The question version served at `position`."""
    return _versions(db, es)[position]


def word_count(text: str) -> int:
    return len(text.split())


# ------------------------------------------------------------------ the clock


def _allowance_left_ms(es: ExamSession) -> int:
    return max(0, get_settings().exam_pause_allowance_seconds * 1000 - int(es.pause_used_ms or 0))


def effective_deadline(es: ExamSession, now: datetime | None = None) -> datetime | None:
    """The deadline on the server's clock. While paused it moves with the pause, up to what
    is left of the sitting's pause allowance."""
    if es.deadline_at is None:
        return None
    deadline = as_utc(es.deadline_at)
    if es.paused_at is not None:
        now = now or utcnow()
        paused_ms = max(0, int((now - as_utc(es.paused_at)).total_seconds() * 1000))
        deadline += timedelta(milliseconds=min(paused_ms, _allowance_left_ms(es)))
    return deadline


def clock(es: ExamSession, now: datetime | None = None) -> dict[str, Any]:
    now = now or utcnow()
    deadline = effective_deadline(es, now)
    remaining = None if deadline is None else max(0, int((deadline - now).total_seconds() * 1000))
    paused_ms = 0
    if es.paused_at is not None:
        paused_ms = max(0, int((now - as_utc(es.paused_at)).total_seconds() * 1000))
    left = max(0, _allowance_left_ms(es) - paused_ms)
    away_until = None
    # A warn-only absence has no countdown: it cannot run out, so the page must not show
    # one. The candidate confirms the warning and carries on.
    if es.away_since is not None and not warn_only(es.away_reason):
        away_until = as_utc(es.away_since) + timedelta(seconds=_grace_s())
    return {
        "server_now": now,
        "started_at": es.started_at,
        "deadline_at": deadline,
        "remaining_ms": remaining,
        "paused": es.paused_at is not None,
        "pause_allowance_left_ms": left,
        # The allowance ran out during this pause: an examiner must allow continuing.
        "needs_examiner": es.paused_at is not None and left == 0 and not es.continue_allowed,
        # The 10-second return rule: set while the candidate is away from the exam.
        "away_reason": es.away_reason if es.away_since is not None else None,
        # True while the absence only warns: there is a warning to confirm, not a countdown.
        "away_warning_only": es.away_since is not None and warn_only(es.away_reason),
        "away_until": away_until,
        "away_remaining_ms": None
        if away_until is None
        else max(0, int((away_until - now).total_seconds() * 1000)),
    }


def enforce(db: Session, es: ExamSession, now: datetime | None = None) -> bool:
    """End the sitting if its deadline has passed. Called on every read and write, so a
    late sweep can never let a late answer in. Returns whether it ended it."""
    if es.state not in RUNNING:
        return False
    now = now or utcnow()
    deadline = effective_deadline(es, now)
    # A warn-only absence never runs out: the sitting waits, under its own clock, for the
    # candidate to confirm the warning. Only the exam's own deadline can end it.
    if es.away_since is not None and not warn_only(es.away_reason):
        away_end = as_utc(es.away_since) + timedelta(seconds=_grace_s())
        enforce_at = away_end + timedelta(seconds=get_settings().exam_exit_network_slack_seconds)
        # Whichever came first decides: the exam's own end, or the end of the 10 seconds
        # (with the network slack, so the outcome does not depend on when the sweep runs).
        if now >= enforce_at and (deadline is None or enforce_at <= deadline):
            terminate(db, es, away_end)
            return es.state not in RUNNING
    if deadline is None or now < deadline:
        return False
    finish(db, es, S.EXPIRED)
    return True


def require_running(db: Session, es: ExamSession) -> None:
    if enforce(db, es):
        db.commit()
    if es.state not in RUNNING:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not running")


# ------------------------------------------------------------------ start, pause, resume


def start(db: Session, es: ExamSession, iv: Interview) -> None:
    if es.state != S.READY:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not ready to start")
    sessions.require_agreement(db, iv)
    exam = sessions.exam_of(db, es)
    now = utcnow()
    if exam.archived_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is closed")
    if exam.opens_at is not None and now < as_utc(exam.opens_at):
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam has not opened yet")
    if exam.closes_at is not None and now >= as_utc(exam.closes_at):
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam has closed")
    # Claim the start in one statement that succeeds only while the sitting is still ready.
    # Two Start requests can both have read "ready" (a double click, a retry, two tabs):
    # the database lets exactly one of them through, so there is one paper and one start
    # time, and the answers can never be marked against a paper the candidate did not see.
    claimed = cast(
        "CursorResult[Any]",
        db.execute(
            update(ExamSession)
            .where(
                ExamSession.id == es.id,
                ExamSession.state == S.READY,
                ExamSession.started_at.is_(None),
            )
            .values(
                served=build_paper(db, exam),
                started_at=now,
                deadline_at=now + timedelta(minutes=exam.duration_minutes),
                last_heartbeat_at=now,
                connection_lost=False,
            )
            .execution_options(synchronize_session=False)
        ),
    )
    db.refresh(es)
    if claimed.rowcount != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam has already been started")
    transition(db, es, S.ACTIVE)
    notify(db, es, "exam_started")


def pause(db: Session, es: ExamSession, reason: str, **details: Any) -> None:
    """Stop the clock and hide the questions (screen sharing stopped)."""
    if es.state != S.ACTIVE:
        return
    es.paused_at = utcnow()
    es.pause_reason = reason
    es.continue_allowed = False
    record_event(db, es, "screen_share_stopped", details)
    transition(db, es, S.INTERRUPTED, reason=reason)


def resume(db: Session, es: ExamSession, **details: Any) -> None:
    if es.state != S.INTERRUPTED or es.paused_at is None:
        return
    now = utcnow()
    paused_ms = max(0, int((now - as_utc(es.paused_at)).total_seconds() * 1000))
    left = _allowance_left_ms(es)
    if paused_ms >= left and not es.continue_allowed:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "the pause allowance for this exam is used up; an examiner must allow it to continue",
        )
    credited = min(paused_ms, left)
    if es.deadline_at is not None:
        es.deadline_at = as_utc(es.deadline_at) + timedelta(milliseconds=credited)
    es.pause_used_ms = int(es.pause_used_ms or 0) + credited
    es.paused_at = None
    es.pause_reason = None
    es.continue_allowed = False
    record_event(
        db,
        es,
        "screen_share_resumed",
        {**details, "paused_ms": paused_ms, "clock_stopped_ms": credited},
    )
    transition(db, es, S.ACTIVE)


def add_time(db: Session, es: ExamSession, minutes: int) -> None:
    if es.state not in RUNNING or es.deadline_at is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is not running")
    ms = minutes * 60_000
    es.deadline_at = as_utc(es.deadline_at) + timedelta(milliseconds=ms)
    es.extra_time_ms = int(es.extra_time_ms or 0) + ms
    record_event(db, es, "time_added", {"minutes": minutes})
    notify(db, es, "exam_clock_changed")


# ------------------------------------------------------------------ answers and events


def question_opens(db: Session, es: ExamSession) -> dict[int, datetime]:
    """{position: when the candidate first opened it}, from the activity record.

    The first open starts a question's own clock; opening it again does not, so going back
    to look at an answered question cannot be used to get more time. Looking inside the
    details in SQL is not portable, so the opens for this sitting are read in order and the
    first one for each question wins. There is one per question the candidate looks at, so
    this stays small.
    """
    out: dict[int, datetime] = {}
    rows = db.execute(
        select(SessionEvent.at, SessionEvent.details)
        .where(SessionEvent.session_id == es.id, SessionEvent.type == "question_opened")
        .order_by(SessionEvent.id)
    )
    for at, details in rows:
        position = (details or {}).get("position")
        if isinstance(position, int) and position not in out:
            out[position] = as_utc(at)
    return out


def question_opened_at(db: Session, es: ExamSession, position: int) -> datetime | None:
    """When the candidate first opened this question, or None if they never have."""
    return question_opens(db, es).get(position)


def clock_stops(db: Session, es: ExamSession) -> list[tuple[datetime, int]]:
    """(when the clock started again, how long it had been stopped) for each pause so far.

    `resume` credits the sitting's own deadline with `clock_stopped_ms` and records it, so
    reading it back is how a question's own time is moved by exactly the same amount.
    """
    out: list[tuple[datetime, int]] = []
    rows = db.execute(
        select(SessionEvent.at, SessionEvent.details)
        .where(SessionEvent.session_id == es.id, SessionEvent.type == "screen_share_resumed")
        .order_by(SessionEvent.id)
    )
    for at, details in rows:
        out.append((as_utc(at), int((details or {}).get("clock_stopped_ms") or 0)))
    return out


def question_deadlines(
    db: Session, es: ExamSession, now: datetime | None = None
) -> dict[int, datetime]:
    """{position: when its own time runs out} for every question with a time of its own that
    the candidate has already opened.

    A question's time moves with a pause, by exactly what the pause credited to the
    sitting's own deadline. Without that, a pause nobody chose -- a dropped screen share
    pauses the sitting from the candidate's own browser -- would silently eat the time for
    whichever question was open, and the two clocks would disagree. Capping it at what was
    credited means a sitting that has used up its pause allowance gets no more question time
    than exam time.
    """
    now = now or utcnow()
    opens = question_opens(db, es)
    stops = clock_stops(db, es)
    # Paused right now: the clock has been stopped since it stopped, up to what is left.
    paused_since = as_utc(es.paused_at) if es.paused_at is not None else None
    out: dict[int, datetime] = {}
    for position, version in enumerate(_versions(db, es)):
        if version.time_limit_seconds is None:
            continue
        opened = opens.get(position)
        if opened is None:
            continue
        # A question cannot be opened while the sitting is paused, so every pause that ended
        # after it was opened began after it was opened too, and counts in full.
        stopped_ms = sum(ms for at, ms in stops if at > opened)
        if paused_since is not None:
            running = max(0, int((now - max(paused_since, opened)).total_seconds() * 1000))
            stopped_ms += min(running, _allowance_left_ms(es))
        out[position] = opened + timedelta(
            seconds=version.time_limit_seconds, milliseconds=stopped_ms
        )
    return out


def question_deadline(db: Session, es: ExamSession, position: int) -> datetime | None:
    """When this question's own time runs out, or None if it has no time of its own (or has
    not been opened yet)."""
    return question_deadlines(db, es).get(position)


def question_time_left(db: Session, es: ExamSession) -> dict[int, int]:
    """{position: milliseconds left} for every question with its own time that the
    candidate has already opened. A question they have not opened is absent: its clock
    starts when they first see it. Sent with the paper so a refresh, or a second tab,
    cannot hand anyone a fresh allowance."""
    now = utcnow()
    return {
        position: max(0, int((due - now).total_seconds() * 1000))
        for position, due in question_deadlines(db, es, now).items()
    }


def question_time_up(db: Session, es: ExamSession, position: int) -> bool:
    """Whether this question's own time has run out, with the same network slack the return
    rule allows, so a save that left the candidate's computer in time is not lost."""
    due = question_deadlines(db, es).get(position)
    if due is None:
        return False
    slack = get_settings().exam_exit_network_slack_seconds
    return utcnow() >= due + timedelta(seconds=slack)


def save_answer(
    db: Session,
    es: ExamSession,
    position: int,
    shown_index: int | None,
    client_event_id: str,
    client_at: datetime | None,
    text: str | None = None,
) -> None:
    # Lock the sitting and read it again first. Ending a sitting claims the same row, so a
    # save and an end can no longer overlap: either the save lands before the sitting is
    # marked (and is scored) or it sees the sitting has ended and is refused.
    db.refresh(es, with_for_update=True)
    if es.state != S.ACTIVE or es.ended_at is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is paused or has ended")
    deadline = effective_deadline(es)
    if deadline is not None and utcnow() >= deadline:
        raise HTTPException(status.HTTP_409_CONFLICT, "this exam is paused or has ended")
    if es.away_since is not None:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "the questions are hidden until you return to the exam"
        )
    served = es.served or []
    if not 0 <= position < len(served):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown question")
    if question_time_up(db, es, position):
        raise HTTPException(status.HTTP_409_CONFLICT, "the time for this question has run out")
    version = version_at(db, es, position)
    written = version.kind is QuestionKind.WRITTEN
    if written and shown_index is not None:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "this question is answered in writing"
        )
    if not written and text is not None:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "this question is answered by choosing an option"
        )
    order = served[position]["options"]
    if shown_index is not None and not 0 <= shown_index < len(order):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown option")
    option = None if shown_index is None else int(order[shown_index])
    # An empty box is a cleared answer, not an answer of no words.
    if written and text is not None and not text.strip():
        text = None
    # The page keeps the candidate inside the limit; the server is the backstop, so a page
    # that stops counting cannot save a longer answer than the question allows.
    if text is not None and version.max_words is not None:
        over = word_count(text) - version.max_words
        if over > 0:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                f"this answer is {over} word{'s' if over != 1 else ''} over the "
                f"{version.max_words}-word limit",
            )
    current = db.scalar(
        select(ExamAnswer)
        .where(ExamAnswer.session_id == es.id, ExamAnswer.position == position)
        .with_for_update()
    )
    if written:
        before_text = current.text if current else None
        kind = (
            "answer_cleared"
            if text is None
            else "answer_written"
            if before_text is None
            else "answer_changed"
        )
        # Only the length is recorded: the activity record is append-only and never holds a
        # copy of what the candidate wrote. The answer itself lives in `exam_answers`.
        details: dict[str, Any] = {"position": position, "length": len(text or "")}
    else:
        before = current.option_index if current else None
        kind = (
            "answer_cleared"
            if option is None
            else "answer_selected"
            if before is None
            else "answer_changed"
        )
        details = {"position": position, "option": option}
    # The event id makes the save idempotent: a retry of the same save changes nothing.
    if not record_event(
        db,
        es,
        kind,
        details,
        client_event_id=client_event_id,
        client_at=client_at,
    ):
        return
    if current is None:
        db.add(ExamAnswer(session_id=es.id, position=position, option_index=option, text=text))
    elif written:
        if current.text != text:
            current.text = text
            current.changes += 1
            current.saved_at = utcnow()
    elif current.option_index != option:
        current.option_index = option
        current.changes += 1
        current.saved_at = utcnow()


# Events the candidate's browser may report, with the agreement category each needs and the
# only detail fields kept. Anything else is refused, so the page cannot be made to send more.
CLIENT_EVENTS: dict[str, tuple[str, tuple[str, ...]]] = {
    "question_opened": ("exam_activity", ("position",)),
    "first_interaction": ("exam_activity", ("position",)),
    "question_time_up": ("exam_activity", ("position",)),
    "page_hidden": ("exam_fullscreen", ()),
    "page_visible": ("exam_fullscreen", ("duration_ms",)),
    "focus_lost": ("exam_fullscreen", ()),
    "focus_regained": ("exam_fullscreen", ("duration_ms",)),
    "fullscreen_left": ("exam_fullscreen", ()),
    "fullscreen_entered": ("exam_fullscreen", ("duration_ms",)),
    "copy_blocked": ("exam_copy_block", ("count",)),
    "cut_blocked": ("exam_copy_block", ("count",)),
    "paste_blocked": ("exam_copy_block", ("count",)),
    "context_menu_blocked": ("exam_copy_block", ("count",)),
    "drop_blocked": ("exam_copy_block", ("count",)),
    "shortcut_blocked": ("exam_copy_block", ("count",)),
    "camera_interrupted": ("exam_snapshots", ()),
    "camera_restored": ("exam_snapshots", ("duration_ms",)),
    "room_connected": ("exam_group_room", ()),
    "room_disconnected": ("exam_group_room", ()),
    "looked_away": ("exam_look_away", ("direction",)),
    "looked_back": ("exam_look_away", ("direction", "duration_ms")),
    "face_not_seen": ("exam_look_away", ()),
    "face_seen_again": ("exam_look_away", ("duration_ms",)),
    "look_away_unavailable": ("exam_look_away", ()),
    "talking_started": ("exam_look_away", ()),
    "talking_stopped": ("exam_look_away", ("duration_ms",)),
    "others_seen": ("exam_look_away", ("people", "objects")),
    "others_gone": ("exam_look_away", ("duration_ms",)),
    "warning_strict": ("exam_look_away", ("reason",)),
    "warning_focus": ("exam_look_away", ("reason",)),
    "warning_over": ("exam_look_away", ("reason", "duration_ms")),
    "recording_unavailable": ("exam_video", ()),
}


def ingest_event(
    db: Session,
    es: ExamSession,
    iv: Interview,
    type_: str,
    details: dict[str, Any],
    client_event_id: str,
    client_at: datetime | None,
) -> bool:
    # Nothing here refuses the request. An event this exam does not record, or that this
    # build does not know, or that names a question the paper does not have, is not stored
    # and is not an error for the batch it arrived in: the batch is a list of independent
    # events, refusing it would throw away every other event in it, and the page reads a
    # refusal as "the exam has stopped taking events" and stops reporting for good -- which
    # would leave the rest of the sitting with no activity record at all. What was stored is
    # counted in the reply, and what was not is logged.
    spec = CLIENT_EVENTS.get(type_)
    if spec is None:
        log.warning("exam event %r is not one this build stores", type_)
        return False
    scope, fields = spec
    if not sessions.scope_on(iv, scope):
        # Not recorded by this exam, so nothing is stored -- but this is not an error for
        # the batch it arrived in. Refusing the whole request would throw away every other
        # event in it, and the page reads a refusal as "the exam has stopped taking events"
        # and stops reporting for good, which would leave the rest of the sitting with no
        # activity record at all.
        return False
    kept: dict[str, Any] = {}
    for f in fields:
        v = details.get(f)
        if isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 86_400_000:
            kept[f] = v
    if "position" in fields and not 0 <= kept.get("position", -1) < len(es.served or []):
        log.warning("exam event %r names a question this paper does not have", type_)
        return False
    new = record_event(db, es, type_, kept, client_event_id=client_event_id, client_at=client_at)
    if new and type_ in WORTH_A_LOOK:
        notify(db, es)
    return new


# Events that put a "Warning" chip on the live board for a while: worth a look, never proof.
WORTH_A_LOOK = frozenset(
    {
        "page_hidden",
        "focus_lost",
        "fullscreen_left",
        "copy_blocked",
        "cut_blocked",
        "paste_blocked",
        "context_menu_blocked",
        "drop_blocked",
        "shortcut_blocked",
        "camera_interrupted",
        "connection_lost",
        "left_exam",
        "room_disconnected",
        "looked_away",
        "face_not_seen",
        "others_seen",
        "talking_started",
        "warning_strict",
        "warning_focus",
        "recording_unavailable",
    }
)


def heartbeat(db: Session, es: ExamSession) -> None:
    es.last_heartbeat_at = utcnow()
    if es.connection_lost:
        es.connection_lost = False
        record_event(db, es, "connection_restored")
        notify(db, es)


# ------------------------------------------------------------------ the 10-second return rule

AWAY_REASONS = ("fullscreen", "hidden", "focus", "screen_share", "camera", "microphone")
# Leaving for one of these never ends a sitting. The candidate is shown a strict warning,
# the absence is a red flag on the record, and the exam carries on once they confirm it.
# Only leaving full screen: ending the exam punished a slip of the hand as hard as anything
# else, and a warning the candidate has to acknowledge says more. Hiding the page, losing
# focus or stopping a shared screen still run the return rule as before.
WARN_ONLY_REASONS = ("fullscreen",)
# The warning word for it, from exam_labels.WARNING_WORDS.
WARNING_LEFT_FULLSCREEN = 6


def warn_only(reason: str | None) -> bool:
    return reason in WARN_ONLY_REASONS


# The agreement promises 10 seconds, word for word, so this is not a setting.
EXIT_GRACE_SECONDS = 10


def _grace_s() -> int:
    return EXIT_GRACE_SECONDS


def away_expired(es: ExamSession, now: datetime | None = None) -> bool:
    """The candidate has been away for the whole 10 seconds (network slack aside)."""
    if es.away_since is None:
        return False
    return (now or utcnow()) >= as_utc(es.away_since) + timedelta(seconds=_grace_s())


def exit_rule_on(iv: Interview) -> bool:
    return sessions.scope_on(iv, "exam_exit_rule")


def screen_stopped_now(db: Session, es: ExamSession) -> bool:
    """Whether the sitting's last screen-share event says sharing is stopped."""
    # A refused share (a window instead of the screen) changes nothing: it is not counted.
    last = db.scalar(
        select(SessionEvent.type)
        .where(
            SessionEvent.session_id == es.id,
            SessionEvent.type.in_(
                [
                    "screen_share_started",
                    "screen_share_stopped",
                    "screen_share_resumed",
                    "screen_share_restarted",
                ]
            ),
        )
        .order_by(SessionEvent.id.desc())
        .limit(1)
    )
    return last == "screen_share_stopped"


def mark_away(
    db: Session,
    es: ExamSession,
    reason: str,
    *,
    client_event_id: str | None = None,
    client_at: datetime | None = None,
) -> None:
    """The candidate left the exam. The questions are hidden and the countdown starts on
    the server's clock. Leaving again while already away does not restart it."""
    if reason not in AWAY_REASONS:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "unknown reason")
    if es.state != S.ACTIVE or es.away_since is not None:
        return
    # One statement claims the start of the countdown, so two reports at once (full screen
    # and focus leave together) start it once, at the first.
    claimed = cast(
        "CursorResult[Any]",
        db.execute(
            update(ExamSession)
            .where(
                ExamSession.id == es.id,
                ExamSession.state == S.ACTIVE,
                ExamSession.ended_at.is_(None),
                ExamSession.away_since.is_(None),
            )
            .values(away_since=utcnow(), away_reason=reason)
            .execution_options(synchronize_session=False)
        ),
    )
    db.refresh(es)
    if claimed.rowcount != 1:
        return
    # The state change above already happened once, so the event is always written, under
    # a server id: a reused client id must not hide a leave from the record.
    record_event(
        db,
        es,
        "left_exam",
        {
            "reason": reason,
            "grace_s": 0 if warn_only(reason) else _grace_s(),
            "client_event_id": client_event_id,
        },
        client_at=client_at,
    )
    if warn_only(reason):
        # A red flag on the record, and an alert to the examiner, the moment it happens.
        # `reason` is the number from exam_labels.WARNING_WORDS, as every warning uses.
        record_event(db, es, "warning_strict", {"reason": WARNING_LEFT_FULLSCREEN})
    notify(db, es, "exam_clock_changed")


def mark_back(
    db: Session,
    es: ExamSession,
    *,
    client_event_id: str | None = None,
    acknowledged: bool = False,
) -> None:
    """The candidate is back in the exam in time: the questions return. Refused while the
    screen share the exam needs is still stopped, too late once the time is up, and, for an
    absence that only warns, until the candidate has confirmed the warning."""
    if es.state != S.ACTIVE or es.away_since is None:
        return
    if enforce(db, es):
        return
    if warn_only(es.away_reason) and not acknowledged:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "read the warning and confirm it to carry on with the exam",
        )
    if screen_stopped_now(db, es):
        raise HTTPException(
            status.HTTP_409_CONFLICT, "share your entire screen again to return to the exam"
        )
    since, reason = es.away_since, es.away_reason
    away_ms = max(0, int((utcnow() - as_utc(since)).total_seconds() * 1000))
    # Succeeds only if the sitting is still running and still away since the same moment:
    # if the sweep ended it a moment earlier, the return comes too late and changes nothing.
    claimed = cast(
        "CursorResult[Any]",
        db.execute(
            update(ExamSession)
            .where(
                ExamSession.id == es.id,
                ExamSession.state == S.ACTIVE,
                ExamSession.ended_at.is_(None),
                ExamSession.away_since == since,
            )
            .values(away_since=None, away_reason=None)
            .execution_options(synchronize_session=False)
        ),
    )
    db.refresh(es)
    if claimed.rowcount != 1:
        return
    record_event(
        db,
        es,
        "returned_to_exam",
        {"reason": reason, "duration_ms": away_ms, "client_event_id": client_event_id},
    )
    if warn_only(reason):
        # Who confirmed what, and how long the exam was not in front of them.
        record_event(
            db,
            es,
            "warning_over",
            {"reason": WARNING_LEFT_FULLSCREEN, "duration_ms": away_ms},
        )
    notify(db, es, "exam_clock_changed")


def away_end(es: ExamSession) -> datetime:
    """When the 10 seconds ran out for the current absence (only while away)."""
    if es.away_since is None:
        raise ValueError("not away")
    return as_utc(es.away_since) + timedelta(seconds=_grace_s())


def terminate(db: Session, es: ExamSession, away_end: datetime) -> None:
    """End the sitting by the return rule, keeping why and when for the candidate and HR."""
    if es.away_since is None:
        return
    termination = {
        "reason": es.away_reason or "unknown",
        "left_at": as_utc(es.away_since).isoformat(),
        "ended_at": as_utc(away_end).isoformat(),
        "grace_s": _grace_s(),
    }
    finish(db, es, S.TERMINATED, termination)


# ------------------------------------------------------------------ the end


def finish(
    db: Session, es: ExamSession, how: ExamState, termination: dict[str, Any] | None = None
) -> None:
    """Submit, expire or (by the return rule) terminate a running sitting, and mark it.
    From this moment the server accepts no more answers, events, heartbeats or snapshots
    for it. A terminated sitting keeps its own final state, so it is never mistaken for one
    that was handed in; its answers so far are marked like any other."""
    if es.state not in RUNNING:
        return
    now = utcnow()
    # Claim the end the same way as the start: a submit racing the deadline sweep (or a
    # double click on Submit) ends the sitting once, marks it once and sends one email.
    claimed = cast(
        "CursorResult[Any]",
        db.execute(
            update(ExamSession)
            .where(
                ExamSession.id == es.id,
                ExamSession.state.in_(list(RUNNING)),
                ExamSession.ended_at.is_(None),
                # The return rule ends a sitting only if the candidate is still away since
                # the moment the countdown started; a return that won the race keeps it.
                *([ExamSession.away_since == es.away_since] if how == S.TERMINATED else []),
            )
            .values(
                ended_at=now,
                submitted_at=now if how == S.SUBMITTED else None,
                paused_at=None,
                pause_reason=None,
                away_since=None,
                away_reason=None,
                termination=termination,
            )
            .execution_options(synchronize_session=False)
        ),
    )
    db.refresh(es)
    if claimed.rowcount != 1:
        return
    livekit.remove_candidate(db, es.exam_id, es.id)
    actor = ActorType.CANDIDATE if how == S.SUBMITTED else ActorType.SYSTEM
    if how == S.TERMINATED:
        why = (termination or {}).get("reason", "")
        transition(db, es, how, actor_type=actor, reason=f"return rule: {why}")
        mark(db, es)
        notify(db, es, "exam_ended", reason="left_exam")
        return
    transition(db, es, how, actor_type=actor)
    mark(db, es)
    transition(db, es, S.COMPLETED, actor_type=ActorType.SYSTEM)
    notify(db, es, "exam_ended", reason="submitted" if how == S.SUBMITTED else "time_up")
    iv = db.get(Interview, es.interview_id)
    if iv is not None:
        from app.services.email import queue_email

        queue_email(db, interview=iv, template="exam_received")


def sweep(db: Session) -> dict[str, int]:
    """Scheduled housekeeping: end sittings past their deadline, note lost connections, and
    close sittings that were never started before the exam or the invitation ran out."""
    now = utcnow()
    s = get_settings()
    out = {"expired": 0, "lost": 0, "abandoned": 0}
    lost_before = now - timedelta(seconds=s.exam_connection_lost_seconds)
    for es in db.scalars(select(ExamSession).where(ExamSession.state.in_(list(RUNNING)))):
        if enforce(db, es, now):
            out["expired"] += 1
            continue
        beat = es.last_heartbeat_at
        if not es.connection_lost and beat is not None and as_utc(beat) < lost_before:
            es.connection_lost = True
            record_event(
                db, es, "connection_lost", {"silent_s": int((now - as_utc(beat)).total_seconds())}
            )
            notify(db, es)
            out["lost"] += 1
    for es in db.scalars(
        select(ExamSession).where(ExamSession.state.in_(list(sessions.PRE_START)))
    ):
        exam = sessions.exam_of(db, es)
        closed = exam.closes_at is not None and as_utc(exam.closes_at) <= now
        # An unopened invitation whose link lapsed stays "invited": HR can send a new link.
        if not closed and es.state != S.INVITED:
            live_link = db.scalar(
                select(Invitation.id)
                .where(
                    Invitation.interview_id == es.interview_id,
                    Invitation.revoked_at.is_(None),
                    Invitation.expires_at > now,
                )
                .limit(1)
            )
            closed = live_link is None
        if closed:
            es.ended_at = now
            transition(db, es, S.EXPIRED, actor_type=ActorType.SYSTEM, reason="not started in time")
            out["abandoned"] += 1
    return out


# ------------------------------------------------------------------ marking


def _timing(db: Session, es: ExamSession, n: int) -> dict[str, Any]:
    """How long each question was open. This is time the question was on screen, not
    thinking time: nobody can measure that."""
    events = list(
        db.scalars(
            select(SessionEvent)
            .where(
                SessionEvent.session_id == es.id,
                SessionEvent.type.in_(["question_opened", "first_interaction"]),
            )
            .order_by(SessionEvent.at, SessionEvent.id)
        )
    )
    open_ms = [0] * n
    first_ms: list[int | None] = [None] * n
    end = as_utc(es.ended_at) if es.ended_at else utcnow()
    opened = [e for e in events if e.type == "question_opened"]
    for i, e in enumerate(opened):
        pos = int(e.details.get("position", -1))
        if not 0 <= pos < n:
            continue
        until = as_utc(opened[i + 1].at) if i + 1 < len(opened) else end
        open_ms[pos] += max(0, int((until - as_utc(e.at)).total_seconds() * 1000))
    last_open: dict[int, datetime] = {}
    for e in events:
        pos = int(e.details.get("position", -1))
        if not 0 <= pos < n:
            continue
        if e.type == "question_opened":
            last_open.setdefault(pos, as_utc(e.at))
        elif first_ms[pos] is None and pos in last_open:
            first_ms[pos] = max(0, int((as_utc(e.at) - last_open[pos]).total_seconds() * 1000))
    seen = [m for m in open_ms if m > 0]
    longest = max(range(n), key=lambda i: open_ms[i]) if seen else None
    early = None
    if es.deadline_at is not None and es.ended_at is not None:
        early = int((as_utc(es.deadline_at) - as_utc(es.ended_at)).total_seconds() * 1000)
    return {
        "label": "time the question was open",
        "open_ms": open_ms,
        "first_interaction_ms": first_ms,
        "average_open_ms": int(sum(seen) / len(seen)) if seen else None,
        "longest": None if longest is None else {"position": longest, "open_ms": open_ms[longest]},
        "finished_early_ms": early,
    }


def score(
    questions: list[tuple[str, int | None, int]],
    answers: dict[int, int | None],
    *,
    negative_marks: float,
    pass_mark_percent: int,
    written: Mapping[int, float | None] | None = None,
) -> dict[str, Any]:
    """Pure marking. `questions` is [(topic, correct option index, marks)] in served order,
    where a correct index of None means the question is answered in writing; `answers` maps
    position to the chosen option index (missing or None: unanswered).

    Correct: the question's marks. Wrong: zero, or minus `negative_marks` when the exam uses
    minus marks. Unanswered: always zero. The percentage is of the total and never below 0.

    Written questions are not marked here. `written` maps position to the marks a person
    awarded, or None when nobody has marked it yet; a missing position counts as unmarked.
    An unmarked answer adds nothing and is counted in `awaiting_marking`, so a part-marked
    paper never reads as a finished result.
    """
    written = written or {}
    correct = wrong = unanswered = awaiting = 0
    marks = minus = written_total = 0.0
    topics: dict[str, dict[str, Any]] = {}
    for pos, (topic, right, worth) in enumerate(questions):
        t = topics.setdefault(
            topic,
            {"topic": topic, "correct": 0, "wrong": 0, "unanswered": 0, "marks": 0.0, "total": 0},
        )
        t["total"] += worth
        if right is None:
            written_total += worth
            awarded = written.get(pos)
            if awarded is None:
                awaiting += 1
            else:
                marks += awarded
                t["marks"] += awarded
            continue
        chosen = answers.get(pos)
        if chosen is None:
            unanswered += 1
            t["unanswered"] += 1
        elif chosen == right:
            correct += 1
            marks += worth
            t["correct"] += 1
            t["marks"] += worth
        else:
            wrong += 1
            minus += negative_marks
            t["wrong"] += 1
            t["marks"] -= negative_marks
    total = float(sum(q[2] for q in questions))
    net = marks - minus
    percent = round(max(0.0, net) / total * 100, 2) if total else 0.0
    per_topic = []
    for t in topics.values():
        t["marks"] = round(t["marks"], 2)
        t["percent"] = round(max(0.0, t["marks"]) / t["total"] * 100, 2) if t["total"] else 0.0
        per_topic.append(t)
    return {
        "correct": correct,
        "wrong": wrong,
        "unanswered": unanswered,
        "marks": round(net, 2),
        "minus_marks": round(minus, 2),
        "total_marks": total,
        "percent": percent,
        # Only meaningful once every written answer has been marked.
        "above_pass_mark": awaiting == 0 and percent >= pass_mark_percent,
        "awaiting_marking": awaiting,
        "written_total_marks": round(written_total, 2),
        "per_topic": per_topic,
    }


def mark(db: Session, es: ExamSession) -> ExamResult:
    """Mark what the server can. Choice questions are marked here; written answers carry
    only the marks a person has already awarded, so re-running this after someone marks an
    answer brings the result up to date without ever marking a written answer itself."""
    exam = sessions.exam_of(db, es)
    versions = _versions(db, es)
    questions = [(v.topic, v.correct_index, exam.marks_per_question or v.marks) for v in versions]
    answers = {
        a.position: a.option_index
        for a in db.scalars(select(ExamAnswer).where(ExamAnswer.session_id == es.id))
    }
    written = {
        m.position: m.awarded_marks
        for m in db.scalars(select(ExamAnswerMark).where(ExamAnswerMark.session_id == es.id))
    }
    s = score(
        questions,
        answers,
        negative_marks=exam.negative_marks,
        pass_mark_percent=exam.pass_mark_percent,
        written=written,
    )
    result = db.scalar(select(ExamResult).where(ExamResult.session_id == es.id))
    if result is None:
        result = ExamResult(session_id=es.id, **s, timing={})
        db.add(result)
    else:
        for k, v in s.items():
            setattr(result, k, v)
    changed = sum(
        int(a.changes) for a in db.scalars(select(ExamAnswer).where(ExamAnswer.session_id == es.id))
    )
    result.timing = {**_timing(db, es, len(versions)), "answers_changed": changed}
    result.marked_at = utcnow()
    db.flush()
    return result
