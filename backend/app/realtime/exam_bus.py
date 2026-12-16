"""Publishing exam events to live listeners.

Every exam event goes through `publish_exam`, so when the planned Redis event bus replaces
the in-process one, this is the only call site that changes. Two topics: the exam's id (the
examiners' live board) and the assessment's id (that candidate's own page).
"""

from __future__ import annotations

import uuid
from typing import Any

from app.realtime.bus import bus


def publish_exam(
    exam_id: uuid.UUID, interview_id: uuid.UUID, event: dict[str, Any], *, to_candidate: bool = True
) -> None:
    payload = {**event, "interview_id": str(interview_id)}
    bus.publish(exam_id, payload)
    if to_candidate:
        bus.publish(interview_id, payload)
