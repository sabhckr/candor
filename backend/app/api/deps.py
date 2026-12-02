"""Request dependencies: sessions, CSRF, role checks and rate limits."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import as_utc, get_db, utcnow
from app.core.ratelimit import get_limiter
from app.core.security import constant_time_equals, keyed_hash, token_digest
from app.models import CandidateSession, StaffSession, User
from app.models.enums import InterviewStatus, Role

STAFF_COOKIE = "candor_staff"
CANDIDATE_COOKIE = "candor_candidate"
CSRF_HEADER = "x-csrf-token"
UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


def client_ip(request: Request) -> str:
    # Behind a proxy, configure uvicorn --forwarded-allow-ips so request.client is the real IP.
    return request.client.host if request.client else "unknown"


def _check_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if origin is not None and origin not in get_settings().allowed_origins:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "origin not allowed")


def _check_csrf(request: Request, expected: str) -> None:
    if request.method in UNSAFE_METHODS:
        _check_origin(request)
        supplied = request.headers.get(CSRF_HEADER, "")
        if not supplied or not constant_time_equals(supplied, expected):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "missing or invalid CSRF token")


def rate_limit(scope: str, limit: int) -> Callable[[Request], None]:
    def dep(request: Request) -> None:
        if not get_limiter().hit(f"{scope}:{keyed_hash(client_ip(request))}", limit):
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too many requests")

    return dep


# ------------------------------------------------------------------ staff


@dataclass
class StaffContext:
    user: User
    session: StaffSession


def staff_from_token(db: Session, token: str | None) -> StaffContext | None:
    """Resolve a staff cookie without CSRF checks (callers add the check that fits)."""
    if not token:
        return None
    sess = db.scalar(select(StaffSession).where(StaffSession.token_hash == token_digest(token)))
    if (
        sess is None
        or sess.revoked_at is not None
        or as_utc(sess.expires_at) <= utcnow()
        or not sess.user.is_active
    ):
        return None
    return StaffContext(user=sess.user, session=sess)


def get_staff(request: Request, db: Session = Depends(get_db)) -> StaffContext:
    token = request.cookies.get(STAFF_COOKIE)
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "not signed in")
    ctx = staff_from_token(db, token)
    if ctx is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "session expired")
    _check_csrf(request, ctx.session.csrf_token)
    return ctx


def require_roles(*roles: Role) -> Callable[[StaffContext], StaffContext]:
    def dep(ctx: StaffContext = Depends(get_staff)) -> StaffContext:
        if ctx.user.role not in roles:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "insufficient role")
        return ctx

    return dep


HR_ROLES = (Role.ORG_ADMIN, Role.HR_MANAGER)
ALL_STAFF = (Role.ORG_ADMIN, Role.HR_MANAGER, Role.INTERVIEWER)


# ------------------------------------------------------------------ candidate


def candidate_from_token(db: Session, token: str | None) -> CandidateSession | None:
    if not token:
        return None
    sess = db.scalar(
        select(CandidateSession).where(CandidateSession.token_hash == token_digest(token))
    )
    if (
        sess is None
        or sess.revoked_at is not None
        or as_utc(sess.expires_at) <= utcnow()
        or sess.interview.status == InterviewStatus.CANCELLED
        or sess.interview.candidate.erased_at is not None
    ):
        return None
    return sess


def get_candidate_session(request: Request, db: Session = Depends(get_db)) -> CandidateSession:
    token = request.cookies.get(CANDIDATE_COOKIE)
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "no candidate session")
    sess = candidate_from_token(db, token)
    if sess is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "candidate session expired")
    _check_csrf(request, sess.csrf_token)
    return sess
