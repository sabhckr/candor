from __future__ import annotations

from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import (
    ALL_STAFF,
    STAFF_COOKIE,
    StaffContext,
    client_ip,
    get_staff,
    rate_limit,
    require_roles,
)
from app.core.config import get_settings
from app.core.db import get_db, utcnow
from app.core.security import (
    hash_password,
    keyed_hash,
    new_token,
    token_digest,
    verify_password,
)
from app.models import StaffSession, User
from app.models.enums import ActorType, Role
from app.schemas import LoginIn, OrgOut, SessionOut, StaffCreateIn, UserOut
from app.services import audit

router = APIRouter(prefix="/api/auth", tags=["auth"])
staff_router = APIRouter(prefix="/api/staff", tags=["staff"])


def _session_out(user: User, csrf: str) -> SessionOut:
    return SessionOut(
        user=UserOut.model_validate(user), org=OrgOut.model_validate(user.org), csrf_token=csrf
    )


@router.post(
    "/login",
    response_model=SessionOut,
    dependencies=[Depends(rate_limit("login", get_settings().login_rate_limit_per_minute))],
)
def login(
    body: LoginIn, request: Request, response: Response, db: Session = Depends(get_db)
) -> SessionOut:
    user = db.scalar(select(User).where(func.lower(User.email) == body.email.lower()))
    ok = verify_password(user.password_hash if user else None, body.password)
    if user is None or not ok or not user.is_active:
        if user is not None:
            audit.record(
                db,
                org_id=user.org_id,
                actor_type=ActorType.USER,
                actor_id=user.id,
                action="auth.login_failed",
                details={"ip_hash": keyed_hash(client_ip(request))},
            )
            db.commit()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid email or password")

    settings = get_settings()
    token, csrf = new_token(), new_token()
    now = utcnow()
    db.add(
        StaffSession(
            user_id=user.id,
            token_hash=token_digest(token),
            csrf_token=csrf,
            expires_at=now + timedelta(hours=settings.staff_session_hours),
            user_agent=(request.headers.get("user-agent") or "")[:400],
        )
    )
    user.last_login_at = now
    audit.record(
        db,
        org_id=user.org_id,
        actor_type=ActorType.USER,
        actor_id=user.id,
        action="auth.login",
        details={"ip_hash": keyed_hash(client_ip(request))},
    )
    db.commit()
    response.set_cookie(
        STAFF_COOKIE,
        token,
        max_age=settings.staff_session_hours * 3600,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )
    return _session_out(user, csrf)


@router.post("/logout", status_code=204)
def logout(
    response: Response, ctx: StaffContext = Depends(get_staff), db: Session = Depends(get_db)
) -> None:
    ctx.session.revoked_at = utcnow()
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="auth.logout",
    )
    db.commit()
    response.delete_cookie(STAFF_COOKIE, path="/")


@router.get("/me", response_model=SessionOut)
def me(ctx: StaffContext = Depends(get_staff)) -> SessionOut:
    return _session_out(ctx.user, ctx.session.csrf_token)


# ------------------------------------------------------------------ staff management


@staff_router.get("", response_model=list[UserOut])
def list_staff(
    ctx: StaffContext = Depends(require_roles(*ALL_STAFF)), db: Session = Depends(get_db)
) -> list[User]:
    return list(
        db.scalars(select(User).where(User.org_id == ctx.user.org_id).order_by(User.full_name))
    )


@staff_router.post("", response_model=UserOut, status_code=201)
def create_staff(
    body: StaffCreateIn,
    ctx: StaffContext = Depends(require_roles(Role.ORG_ADMIN)),
    db: Session = Depends(get_db),
) -> User:
    if db.scalar(select(User).where(func.lower(User.email) == body.email.lower())):
        raise HTTPException(status.HTTP_409_CONFLICT, "a user with that email already exists")
    user = User(
        org_id=ctx.user.org_id,
        email=body.email.lower(),
        full_name=body.full_name,
        role=body.role,
        password_hash=hash_password(body.password),
    )
    db.add(user)
    db.flush()
    audit.record(
        db,
        org_id=ctx.user.org_id,
        actor_type=ActorType.USER,
        actor_id=ctx.user.id,
        action="staff.created",
        target_type="user",
        target_id=user.id,
        details={"role": str(body.role)},
    )
    db.commit()
    return user
