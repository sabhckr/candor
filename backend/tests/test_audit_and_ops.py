from __future__ import annotations

import pytest
from sqlalchemy import select, text, update
from sqlalchemy.exc import DBAPIError

from app.models import AuditEvent, ConsentRecord, Job
from app.models.enums import ActorType
from app.services import audit
from tests.conftest import IS_PG, Staff, schedule


def test_audit_chain_verifies_and_detects_tampering(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    schedule(hr, [])
    admin = Staff(type(app_client)(app_client.app), "admin@acme.example")
    assert admin.get("/api/audit/verify").json() == {"ok": True, "first_bad_seq": None}

    if IS_PG:
        # PostgreSQL enforces append-only at the database level.
        with pytest.raises(DBAPIError):
            db.execute(update(AuditEvent).values(action="tampered"))
            db.commit()
        db.rollback()
    else:
        ev = db.scalars(select(AuditEvent).order_by(AuditEvent.seq).offset(1).limit(1)).one()
        ev.details = {"edited": True}
        db.commit()
        ok, bad = audit.verify_chain(db, org_setup["org"].id)
        assert not ok and bad == ev.seq


@pytest.mark.skipif(not IS_PG, reason="append-only triggers are PostgreSQL-only")
@pytest.mark.parametrize("stmt", ["update", "delete"])
def test_consent_records_are_append_only(app_client, org_setup, db, stmt):
    from tests.test_candidate_flow import CandidateBrowser

    hr = Staff(app_client, "hr@acme.example")
    iv = schedule(hr, [])
    url = hr.post(f"/api/interviews/{iv['id']}/invitations").json()["url"]
    CandidateBrowser(app_client.app, url).consent()
    assert db.scalars(select(ConsentRecord)).all()
    with pytest.raises(DBAPIError, match="append-only"):
        if stmt == "update":
            db.execute(update(ConsentRecord).values(decisions={}))
        else:
            db.execute(text("DELETE FROM consent_records"))
        db.commit()
    db.rollback()


@pytest.mark.skipif(not IS_PG, reason="row-level lock modes are PostgreSQL-only")
def test_concurrent_writers_queue_on_the_audit_chain_without_deadlocking(org_setup, db):
    """Two requests each insert a row referencing the organisation (which takes a KEY SHARE
    lock on it) and then append an audit event. The audit lock must queue them, not
    deadlock them, and the chain must stay intact."""
    import threading

    from sqlalchemy.orm import Session

    org_id, user_id = org_setup["org"].id, org_setup["hr"].id
    db.commit()
    both_inserted = threading.Barrier(2, timeout=10)
    errors: list[BaseException] = []

    def writer(n: int) -> None:
        with Session(db.get_bind()) as s:
            try:
                s.add(Job(org_id=org_id, title=f"Job {n}", created_by=user_id))
                s.flush()
                both_inserted.wait()
                audit.record(
                    s, org_id=org_id, actor_type=ActorType.USER, actor_id=user_id, action=f"t.{n}"
                )
                s.commit()
            except BaseException as e:  # noqa: BLE001 - reported below
                errors.append(e)
                s.rollback()

    threads = [threading.Thread(target=writer, args=(n,)) for n in (1, 2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)
    assert not errors, errors
    assert audit.verify_chain(db, org_id) == (True, None)


def test_security_headers_and_request_id(app_client):
    r = app_client.get("/api/health")
    assert r.status_code == 200
    assert r.headers["x-frame-options"] == "DENY"
    assert r.headers["referrer-policy"] == "no-referrer"
    assert r.headers["cache-control"] == "no-store"
    assert len(r.headers["x-request-id"]) == 32


def test_probe_is_bounded(app_client):
    assert len(app_client.get("/api/health/probe?kb=10000").content) == 512 * 1024


def test_production_settings_refuse_insecure_defaults(monkeypatch):
    from pydantic import ValidationError

    from app.core.config import Settings

    with pytest.raises(ValidationError):
        Settings(environment="production")
    with pytest.raises(ValidationError):
        Settings(environment="production", secret_key="x" * 40, cookie_secure=False)
    # Recordings need their own master key in production.
    with pytest.raises(ValidationError):
        Settings(environment="production", secret_key="x" * 40, cookie_secure=True)
    ok = {
        "environment": "production",
        "secret_key": "x" * 40,
        "cookie_secure": True,
        "recording_key": "A" * 43 + "=",
    }
    # The file and console email backends would leave one-time links readable on the server.
    with pytest.raises(ValidationError):
        Settings(**ok)
    with pytest.raises(ValidationError):
        Settings(**ok, email_backend="smtp")
    Settings(**ok, email_backend="smtp", smtp_host="smtp.example.org")


def test_allowed_origins_accepts_comma_separated_env(monkeypatch):
    from app.core.config import Settings

    monkeypatch.setenv("CANDOR_ALLOWED_ORIGINS", "https://a.example, https://b.example/")
    assert Settings().allowed_origins == ["https://a.example", "https://b.example"]
