"""Test harness.

SQLite (schema from metadata) by default. Set CANDOR_TEST_DATABASE_URL to a PostgreSQL
database to run the same suite against migrations + PostgreSQL, which also exercises the
append-only triggers.
"""

from __future__ import annotations

import os
import tempfile
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

_tmp = tempfile.mkdtemp()
TEST_DB = os.environ.get("CANDOR_TEST_DATABASE_URL", f"sqlite:///{_tmp}/test.db")
os.environ.update(
    {
        "CANDOR_ENVIRONMENT": "test",
        "CANDOR_DATABASE_URL": TEST_DB,
        "CANDOR_REDIS_URL": "",
        "CANDOR_SECRET_KEY": "test-secret-key-0123456789abcdef0123456789",
        "CANDOR_LOGIN_RATE_LIMIT_PER_MINUTE": "1000",
        "CANDOR_CANDIDATE_TOKEN_RATE_LIMIT_PER_MINUTE": "1000",
        # Pin everything tests depend on so a developer's local .env cannot leak in.
        "CANDOR_PUBLIC_WEB_URL": "http://localhost:3000",
        "CANDOR_ALLOWED_ORIGINS": "http://localhost:3000",
        "CANDOR_COOKIE_SECURE": "false",
        # Evidence, recordings and the email outbox go to a temporary directory.
        "CANDOR_MEDIA_DIR": f"{_tmp}/media",
        "CANDOR_EMAIL_BACKEND": "file",
        "CANDOR_EMAIL_OUTBOX_DIR": f"{_tmp}/outbox",
    }
)

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app.core.config import get_settings  # noqa: E402
from app.core.db import Base, get_db, get_engine, reset_engine  # noqa: E402
from app.core.ratelimit import get_limiter  # noqa: E402
from app.core.security import hash_password  # noqa: E402
from app.models import Organization, User  # noqa: E402
from app.models.enums import Role  # noqa: E402

IS_PG = TEST_DB.startswith("postgresql")
PASSWORD = "correct horse battery staple"
ORIGIN = "http://localhost:3000"


@pytest.fixture(scope="session", autouse=True)
def _schema() -> Iterator[None]:
    get_settings.cache_clear()
    reset_engine()
    engine = get_engine()
    if IS_PG:
        from alembic import command
        from alembic.config import Config

        with engine.begin() as c:
            c.execute(text("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"))
        cfg = Config(os.path.join(os.path.dirname(__file__), "..", "alembic.ini"))
        command.upgrade(cfg, "head")
    else:
        Base.metadata.create_all(engine)
    yield
    reset_engine()


@pytest.fixture(autouse=True)
def _clean() -> Iterator[None]:
    yield
    engine = get_engine()
    tables = [t.name for t in reversed(Base.metadata.sorted_tables)]
    with engine.begin() as c:
        if IS_PG:
            c.execute(text(f"TRUNCATE {', '.join(tables)} CASCADE"))
        else:
            for t in tables:
                c.execute(text(f"DELETE FROM {t}"))  # noqa: S608 (metadata names)
    get_limiter().reset()


@pytest.fixture
def db() -> Iterator[Session]:
    gen = get_db()
    s = next(gen)
    yield s
    s.close()


@pytest.fixture
def app_client() -> TestClient:
    from app.main import create_app

    return TestClient(create_app(), base_url="http://testserver")


def make_org(db: Session, slug: str = "acme") -> Organization:
    org = Organization(name=slug.title() + " Ltd", slug=slug)
    db.add(org)
    db.commit()
    return org


def make_user(db: Session, org: Organization, email: str, role: Role) -> User:
    u = User(
        org_id=org.id,
        email=email,
        full_name=email.split("@")[0].title(),
        role=role,
        password_hash=hash_password(PASSWORD),
    )
    db.add(u)
    db.commit()
    return u


class Staff:
    """A logged-in staff browser: holds the cookie and sends the CSRF header."""

    def __init__(self, client: TestClient, email: str) -> None:
        self.c = client
        r = client.post(
            "/api/auth/login",
            json={"email": email, "password": PASSWORD},
            headers={"origin": ORIGIN},
        )
        assert r.status_code == 200, r.text
        self.csrf = r.json()["csrf_token"]
        self.user = r.json()["user"]

    def _h(self) -> dict[str, str]:
        return {"x-csrf-token": self.csrf, "origin": ORIGIN}

    def get(self, url: str) -> Any:
        return self.c.get(url)

    def post(self, url: str, json: Any = None) -> Any:
        return self.c.post(url, json=json, headers=self._h())

    def patch(self, url: str, json: Any = None) -> Any:
        return self.c.patch(url, json=json, headers=self._h())


def future(hours: int = 48) -> str:
    return (datetime.now(UTC) + timedelta(hours=hours)).isoformat()


@pytest.fixture
def org_setup(db: Session) -> dict[str, Any]:
    org = make_org(db)
    admin = make_user(db, org, "admin@acme.example", Role.ORG_ADMIN)
    hr = make_user(db, org, "hr@acme.example", Role.HR_MANAGER)
    iv1 = make_user(db, org, "ivan@acme.example", Role.INTERVIEWER)
    iv2 = make_user(db, org, "ines@acme.example", Role.INTERVIEWER)
    return {"org": org, "admin": admin, "hr": hr, "interviewer": iv1, "other_interviewer": iv2}


def schedule(hr: Staff, interviewer_ids: list[str], mode: str = "monitored") -> dict[str, Any]:
    job = hr.post(
        "/api/jobs",
        {
            "title": "Backend Engineer",
            "requirements": ["5 years Python", "PostgreSQL"],
            "competencies": [{"name": "System design"}, {"name": "Communication"}],
        },
    )
    assert job.status_code == 201, job.text
    cand = hr.post("/api/candidates", {"full_name": "Sam Rivera", "email": "sam@example.org"})
    assert cand.status_code == 201, cand.text
    iv = hr.post(
        "/api/interviews",
        {
            "job_id": job.json()["id"],
            "candidate_id": cand.json()["id"],
            "scheduled_start": future(),
            "mode": mode,
            "interviewer_ids": interviewer_ids,
        },
    )
    assert iv.status_code == 201, iv.text
    return dict(iv.json())
