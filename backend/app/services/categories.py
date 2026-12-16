"""Observation categories: built-in ones tied to measurements, plus organisation-defined ones
for interviewers' own tags. Every category name and description passes the guardrail."""

from __future__ import annotations

import re
import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import ObservationCategory
from app.services.guardrails import prohibited_terms

BUILT_IN: tuple[tuple[str, str, str], ...] = (
    ("visibility", "Face & body visibility", "Whether the face and upper body are in view."),
    ("gaze", "Approximate gaze", "Estimated gaze direction from the webcam. Approximate."),
    ("head_pose", "Head orientation", "Estimated head turn, tilt and nod angles."),
    ("posture", "Posture", "Upper-body position relative to the camera."),
    ("hands", "Hand activity", "Hand visibility, movement and gesture frequency."),
    ("speech", "Speech & pauses", "Speaking time, pauses and the transcript."),
    ("audio", "Audio conditions", "Microphone level, background sound and clipping."),
    ("technical", "Connection & tracking", "Tracking availability and connection problems."),
    (
        "setup",
        "Setup checks",
        "Full screen, screen sharing, app check and phone companion, when enabled.",
    ),
    ("summary", "AI summaries", "Short AI-written descriptions of the measurements."),
    ("note", "Interviewer notes", "Free-text notes written by interviewers."),
)
BUILT_IN_KEYS = frozenset(k for k, _, _ in BUILT_IN)


def ensure_categories(db: Session, org_id: uuid.UUID) -> list[ObservationCategory]:
    existing = {
        c.key: c
        for c in db.scalars(select(ObservationCategory).where(ObservationCategory.org_id == org_id))
    }
    added = False
    for i, (key, label, description) in enumerate(BUILT_IN):
        if key not in existing:
            cat = ObservationCategory(
                org_id=org_id,
                key=key,
                label=label,
                description=description,
                built_in=True,
                sort_order=i,
            )
            db.add(cat)
            existing[key] = cat
            added = True
    if added:
        db.flush()
    return sorted(existing.values(), key=lambda c: (c.sort_order, c.label))


def check_wording(*texts: str, what: str = "categories") -> None:
    found: list[str] = []
    for t in texts:
        found += [w for w in prohibited_terms(t) if w not in found]
    if found:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"Candor records observable behaviour only, so {what} cannot describe honesty, "
            "cheating, intelligence, confidence, emotions or personality. Remove: "
            + ", ".join(found)
            + ". Describe what happened instead.",
        )


def slugify(label: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:50]
    return slug or "category"
