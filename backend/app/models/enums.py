from __future__ import annotations

from enum import StrEnum

from sqlalchemy import Enum as SAEnum


class Role(StrEnum):
    ORG_ADMIN = "org_admin"
    HR_MANAGER = "hr_manager"
    INTERVIEWER = "interviewer"


class InterviewMode(StrEnum):
    # Live video plus the analytics the candidate opted into.
    MONITORED = "monitored"
    # Live video call only; no analytics regardless of consent.
    STANDARD = "standard"
    # Alternative arrangement agreed with the candidate (e.g. in person, phone).
    ALTERNATIVE = "alternative"


class InterviewStatus(StrEnum):
    SCHEDULED = "scheduled"  # created, no invitation yet
    INVITED = "invited"  # invitation link issued
    CONSENT_DECLINED = "consent_declined"  # candidate declined required monitoring
    READY = "ready"  # consented and device check submitted; in waiting room
    IN_PROGRESS = "in_progress"
    COMPLETED = "completed"
    CANCELLED = "cancelled"


class ConsentAction(StrEnum):
    GRANTED = "granted"  # required scopes accepted (optional scopes may be False)
    DECLINED = "declined"  # one or more required scopes declined
    UPDATED = "updated"  # candidate changed optional scopes
    WITHDRAWN = "withdrawn"  # candidate withdrew all consent


class AccommodationKind(StrEnum):
    DECLINE_MONITORING = "decline_monitoring"
    ACCESSIBILITY = "accessibility"
    RESCHEDULE = "reschedule"
    OTHER = "other"


class RequestStatus(StrEnum):
    OPEN = "open"
    ACKNOWLEDGED = "acknowledged"
    RESOLVED = "resolved"


class DataRequestKind(StrEnum):
    DELETION = "deletion"
    ACCESS = "access"


class ActorType(StrEnum):
    USER = "user"
    CANDIDATE = "candidate"
    SYSTEM = "system"


def enum_column(enum_cls: type[StrEnum]) -> SAEnum:
    return SAEnum(
        enum_cls,
        native_enum=False,
        length=32,
        validate_strings=True,
        values_callable=lambda e: [m.value for m in e],
    )
