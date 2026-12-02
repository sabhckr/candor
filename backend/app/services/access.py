"""Who may see which interview. Shared by HTTP routes and the WebSocket hub."""

from __future__ import annotations

from app.models import Interview, User
from app.models.enums import Role


def can_access(user: User, iv: Interview) -> bool:
    """Same organisation, and either HR/admin or one of the assigned interviewers."""
    if iv.org_id != user.org_id:
        return False
    if user.role == Role.INTERVIEWER:
        return user.id in {u.id for u in iv.interviewers}
    return True
