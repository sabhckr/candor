"""Exam sittings end to end at the API: invitations, consent, approval, identity, the exam
itself, pauses, the activity record, evidence, the board, marking and reports."""

from __future__ import annotations

import io
import uuid
from datetime import timedelta
from typing import Any

import pytest
from sqlalchemy import select
from starlette.websockets import WebSocketDisconnect

from app.core.config import get_settings
from app.core.db import as_utc, utcnow
from app.models import (
    ApprovalToken,
    AuditEvent,
    ConsentRecord,
    EmailMessage,
    EvidenceItem,
    ExamAnswer,
    ExamSession,
    Invitation,
    JobRecord,
    RetentionLog,
    SessionEvent,
)
from app.models.enums import ActorType, EmailStatus, ExamState, JobStatus, Role
from app.services import audit, email, evidence, exam_runtime, jobs
from app.services import exam_sessions as sessions
from app.services.email import OutgoingEmail, SmtpProvider
from tests.conftest import IS_PG, ORIGIN, Staff, make_org, make_user
from tests.exam_helpers import (
    GOOD_DEVICE,
    JPEG,
    Sitter,
    add_candidate,
    clear_outbox,
    invite,
    make_exam,
    outbox,
    put,
    token_in,
)

REASON = {"reason": "Candidate phoned; their camera driver failed"}


@pytest.fixture(autouse=True)
def _outbox():
    clear_outbox()
    yield
    clear_outbox()


@pytest.fixture
def hr(app_client, org_setup) -> Staff:
    return Staff(app_client, "hr@acme.example")


def sitting(db: Any) -> ExamSession:
    db.expire_all()
    es = db.scalar(select(ExamSession))
    assert es is not None
    return es


def ready(hr: Staff, app: Any, **exam_over: Any) -> tuple[Sitter, dict[str, Any], dict[str, Any]]:
    exam = make_exam(hr, **exam_over)
    rows = invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app, "sam@example.org")
    s.to_ready()
    return s, exam, rows[0]


def right(paper: dict[str, Any], position: int) -> int:
    return int(paper["questions"][position]["options"].index("right"))


# ------------------------------------------------------------------ candidates (CSV)


def test_candidate_csv_preview_duplicates_and_confirm(hr, db):
    add_candidate(hr, "old@example.org", "Old Hand")
    content = "\n".join(
        [
            "Name,Email,Position",
            "Ada Lovelace,ADA@example.org,Backend Developer",
            "Old Hand,old@example.org,Backend Developer",
            "No Email,not-an-email,Backend Developer",
            ",blank@example.org,",
            "Ada Again,ada@example.org,",
        ]
    )
    r = hr.post("/api/candidates/import", {"content": content}).json()
    assert [x["status"] for x in r["rows"]] == ["new", "existing", "error", "error", "error"]
    assert (r["new"], r["existing"], r["invalid"], r["imported"]) == (1, 1, 3, 0)
    assert "line 2" in r["rows"][4]["errors"][0]
    assert (
        hr.post("/api/candidates/import", {"content": content, "confirm": True}).status_code == 409
    )
    good = (
        "name,email,position\nAda Lovelace,ada@example.org,Backend Developer\n"
        "Old Hand,old@example.org,"
    )
    done = hr.post("/api/candidates/import", {"content": good, "confirm": True}).json()
    assert done["imported"] == 1 and len(done["candidate_ids"]) == 2
    emails = {c["email"] for c in hr.get("/api/candidates").json()}
    assert emails == {"ada@example.org", "old@example.org"}
    assert hr.post("/api/candidates/import", {"content": "email\nx@example.org"}).status_code == 422


def test_candidate_csv_never_reveals_another_organisation(app_client, hr, db):
    add_candidate(hr, "shared@example.org")
    other = make_org(db, "globex")
    make_user(db, other, "hr@globex.example", Role.HR_MANAGER)
    app_client.cookies.clear()
    rival = Staff(app_client, "hr@globex.example")
    r = rival.post("/api/candidates/import", {"content": "name,email\nX,shared@example.org"}).json()
    assert r["rows"][0]["status"] == "new"


# ------------------------------------------------------------------ invitations and email


def test_assigning_sends_each_candidate_one_emailed_link_through_the_queue(hr, db):
    exam = make_exam(hr)
    ids = [add_candidate(hr, "a@example.org", "Ann"), add_candidate(hr, "b@example.org", "Ben")]
    r = hr.post(f"/api/exams/{exam['id']}/assign", {"candidate_ids": ids}).json()
    assert r == {"assigned": 2, "already_assigned": 0, "emails_queued": 2}
    # Nothing is sent inside the request: the emails wait in the job queue.
    assert outbox() == []
    assert len(db.scalars(select(JobRecord)).all()) == 2
    assert jobs.run_due() == 2
    msgs = outbox()
    assert {m["to"] for m in msgs} == {"a@example.org", "b@example.org"}
    text = msgs[0]["text"]
    assert "Acme Ltd" in text and "written exam" in text and "Backend Developer test" in text
    assert "never ask for your email password" in text
    assert "Acme Ltd" in msgs[0]["subject"]
    # The link is in the email only: the database holds its hash.
    token = token_in(msgs[0])
    db.expire_all()
    assert token not in {i.token_hash for i in db.scalars(select(Invitation))}
    assert {e.status for e in db.scalars(select(EmailMessage))} == {EmailStatus.SENT}
    rows = hr.get(f"/api/exams/{exam['id']}/sittings").json()
    assert [x["invitation_email"] for x in rows] == ["sent", "sent"]
    assert {x["chip_label"] for x in rows} == {"Awaiting consent"}
    # Assigning again changes nothing: one sitting per candidate and exam.
    again = hr.post(f"/api/exams/{exam['id']}/assign", {"candidate_ids": ids}).json()
    assert again == {"assigned": 0, "already_assigned": 2, "emails_queued": 0}
    assert len(db.scalars(select(ExamSession)).all()) == 2


def test_failed_emails_are_retried_then_marked(hr, db, monkeypatch):
    exam = make_exam(hr)
    calls = {"n": 0}

    class Flaky:
        def send(self, msg: Any) -> None:
            calls["n"] += 1
            if calls["n"] < 3:
                raise OSError("mail server unreachable")

    monkeypatch.setattr(email, "get_provider", lambda: Flaky())
    hr.post(f"/api/exams/{exam['id']}/assign", {"candidate_ids": [add_candidate(hr)]})
    assert jobs.run_due() == 1
    db.expire_all()
    job = db.scalar(select(JobRecord))
    assert job.status == JobStatus.QUEUED and job.attempts == 1 and "unreachable" in job.last_error
    assert jobs.due_in(job) > 0  # waits before the next try
    for _ in range(2):
        job.run_at = utcnow()
        db.commit()
        jobs.run_due()
        db.expire_all()
        job = db.scalar(select(JobRecord))
    assert job.status == JobStatus.DONE and calls["n"] == 3
    assert db.scalar(select(EmailMessage)).status == EmailStatus.SENT


def test_refused_address_is_a_bounce_and_is_not_retried(hr, db, monkeypatch):
    exam = make_exam(hr)

    class Refuses:
        def send(self, msg: Any) -> None:
            raise email.RecipientRefused("550 no such user")

    monkeypatch.setattr(email, "get_provider", lambda: Refuses())
    rows = invite(hr, exam, [add_candidate(hr)])
    assert rows[0]["invitation_email"] == "bounced"
    db.expire_all()
    assert db.scalar(select(JobRecord)).status == JobStatus.DONE
    assert "email.bounced" in db.scalars(select(AuditEvent.action)).all()


def test_email_gives_up_after_the_last_attempt(hr, db, monkeypatch):
    exam = make_exam(hr)

    class Down:
        def send(self, msg: Any) -> None:
            raise OSError("down")

    monkeypatch.setattr(email, "get_provider", lambda: Down())
    hr.post(f"/api/exams/{exam['id']}/assign", {"candidate_ids": [add_candidate(hr)]})
    for _ in range(5):
        job = db.scalar(select(JobRecord))
        job.run_at = utcnow()
        db.commit()
        jobs.run_due()
        db.expire_all()
    assert db.scalar(select(EmailMessage)).status == EmailStatus.FAILED


def test_expired_revoked_and_replaced_links_cannot_open_a_sitting(app_client, hr, db):
    exam = make_exam(hr)
    row = invite(hr, exam, [add_candidate(hr)])[0]
    first = token_in(outbox()[-1])
    # A second link (resend) stops the first.
    age_emails(db)
    assert hr.post(f"/api/exam-sittings/{row['session_id']}/invite").status_code == 200
    jobs.run_due()
    second = token_in(outbox()[-1])
    assert first != second
    assert app_client.post("/api/candidate/session", json={"token": first}).status_code == 404
    # A link HR copies is shown once and also replaces earlier ones.
    link = hr.post(f"/api/exam-sittings/{row['session_id']}/link").json()["url"]
    assert app_client.post("/api/candidate/session", json={"token": second}).status_code == 404
    third = link.split("#")[1]
    inv = db.scalar(select(Invitation).where(Invitation.revoked_at.is_(None)))
    inv.expires_at = utcnow() - timedelta(minutes=1)
    db.commit()
    assert app_client.post("/api/candidate/session", json={"token": third}).status_code == 404
    # Revoking the sitting stops every link and any open browser session.
    hr.post(f"/api/exam-sittings/{row['session_id']}/link")
    jobs.run_due()
    assert hr.post(f"/api/exam-sittings/{row['session_id']}/revoke", REASON).status_code == 200
    assert sitting(db).state == ExamState.REVOKED
    assert hr.post(f"/api/exam-sittings/{row['session_id']}/link").status_code == 409


def test_a_link_opened_twice_is_still_one_sitting(app_client, hr, db):
    exam = make_exam(hr)
    invite(hr, exam, [add_candidate(hr)])
    a = Sitter(app_client.app, "sam@example.org")
    b = Sitter(app_client.app, "sam@example.org")
    a.to_ready()
    assert b.state() == "ready"
    a.start()
    assert b.post("/api/candidate/exam/start").status_code == 409
    assert len(db.scalars(select(ExamSession)).all()) == 1


def test_safeguards_not_built_yet_block_invitations_and_say_so(hr):
    for sg, why in (
        ({"helper": True, "helper_apps": ["anydesk"]}, "not in this build"),
        ({"camera_evidence": "video"}, "live exam room"),
    ):
        exam = make_exam(hr, safeguards=sg)
        r = hr.post(
            f"/api/exams/{exam['id']}/assign",
            {"candidate_ids": [add_candidate(hr, f"{uuid.uuid4().hex}@example.org")]},
        )
        assert r.status_code == 409 and why in r.json()["detail"]


def test_exam_sittings_stay_out_of_interview_routes(app_client, hr, db):
    exam = make_exam(hr)
    row = invite(hr, exam, [add_candidate(hr)])[0]
    iv = row["interview_id"]
    assert hr.get("/api/interviews").json() == []
    assert hr.get(f"/api/interviews/{iv}").status_code == 404
    assert hr.post(f"/api/interviews/{iv}/live").status_code == 409  # no interview room
    assert hr.post(f"/api/interviews/{iv}/invitations").status_code == 404
    assert put(hr, f"/api/interviews/{iv}/setup-checks", {"setup_checks": []}).status_code == 404


# ------------------------------------------------------------------ state machine


def test_illegal_transitions_are_rejected_and_legal_ones_audited(app_client, hr, db):
    exam = make_exam(hr)
    invite(hr, exam, [add_candidate(hr)])
    es = sitting(db)
    for bad in (ExamState.ACTIVE, ExamState.SUBMITTED, ExamState.COMPLETED, ExamState.READY):
        with pytest.raises(sessions.IllegalTransition):
            sessions.transition(db, es, bad, actor_type=ActorType.SYSTEM)
    db.rollback()
    s = Sitter(app_client.app, "sam@example.org")
    s.to_ready()
    s.start()
    s.post("/api/candidate/exam/submit")
    changes = [
        (e.details["from"], e.details["to"])
        for e in db.scalars(
            select(AuditEvent)
            .where(AuditEvent.action == "exam.state_changed")
            .order_by(AuditEvent.seq)
        )
    ]
    assert changes == [
        ("invited", "opened"),
        ("opened", "awaiting_consent"),
        ("awaiting_consent", "device_check"),
        ("device_check", "ready"),
        ("ready", "active"),
        ("active", "submitted"),
        ("submitted", "completed"),
    ]
    es = sitting(db)
    for bad in ExamState:
        if bad != ExamState.COMPLETED:
            with pytest.raises(sessions.IllegalTransition):
                sessions.transition(db, es, bad, actor_type=ActorType.SYSTEM)
    ok, _ = audit.verify_chain(db, es.org_id)
    assert ok


def test_every_state_has_transition_rules():
    assert set(sessions.ALLOWED) == set(ExamState)
    assert (
        sessions.ALLOWED[ExamState.COMPLETED] == sessions.ALLOWED[ExamState.REVOKED] == frozenset()
    )


# ------------------------------------------------------------------ consent


def test_nothing_is_accepted_before_the_candidate_agrees(app_client, hr, db):
    exam = make_exam(
        hr, safeguards={"identity": True, "camera_evidence": "snapshots", "fullscreen": True}
    )
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    assert s.state() == "awaiting_consent"
    refused = [
        s.image("/api/candidate/exam/identity"),
        s.image("/api/candidate/exam/snapshots"),
        s.post("/api/candidate/exam/device-check", GOOD_DEVICE),
        s.post("/api/candidate/exam/screen", {"surface": "monitor"}),
        s.post("/api/candidate/exam/start"),
        s.post("/api/candidate/exam/heartbeat"),
        s.event("page_hidden"),
        s.answer(0, 0),
        s.get("/api/candidate/exam/paper"),
        s.post("/api/candidate/exam/approval/send"),
    ]
    assert all(r.status_code == 409 for r in refused), [r.status_code for r in refused]
    with (
        pytest.raises(WebSocketDisconnect),
        s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as ws,
    ):
        ws.receive_json()
    db.expire_all()
    assert db.scalars(select(EvidenceItem)).all() == []
    assert {e.type for e in db.scalars(select(SessionEvent))} == {"state_changed"}
    assert sitting(db).last_heartbeat_at is None


def test_consent_record_lists_exactly_the_safeguards_switched_on(app_client, hr, db):
    exam = make_exam(hr, safeguards={"watermark": True, "copy_block": True, "email_approval": True})
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    notice = s.get("/api/candidate/notice").json()
    expected = ["exam_activity", "exam_email_approval", "exam_copy_block", "exam_watermark"]
    assert notice["required_scopes"] == expected
    assert s.consent().status_code == 201
    rec = db.scalar(select(ConsentRecord))
    es = sitting(db)
    assert sorted(k for k, v in rec.decisions.items() if v) == sorted(expected)
    assert rec.notice_sha256 == notice["sha256"] and rec.interview_id == es.interview_id
    assert rec.candidate_id is not None and rec.created_at is not None
    # None of the interview categories (video call, audio, transcript) apply to an exam.
    assert rec.decisions["live_video"] is False and rec.decisions["transcription"] is False


def test_declining_ends_onboarding_offers_an_alternative_and_can_be_reconsidered(
    app_client, hr, db
):
    exam = make_exam(hr)
    row = invite(hr, exam, [add_candidate(hr)])[0]
    s = Sitter(app_client.app, "sam@example.org")
    s.portal()
    assert s.consent(agree=False).status_code == 201
    assert s.state() == "declined"
    assert s.post("/api/candidate/exam/start").status_code == 409
    assert s.post("/api/candidate/exam/device-check", GOOD_DEVICE).status_code == 409
    # The existing alternative-arrangement path stays open: declining is not a penalty.
    alt = s.post(
        "/api/candidate/accommodations", {"kind": "decline_monitoring", "details": "phone?"}
    )
    assert alt.status_code == 201
    board = hr.get(f"/api/exams/{exam['id']}/sittings").json()[0]
    assert board["chip_label"] == "Declined: alternative needed" and board["consent"] == "declined"
    assert row["session_id"] == board["session_id"]
    assert s.consent().status_code == 201
    assert s.state() == "device_check"


def test_changing_safeguards_after_agreement_asks_the_candidate_again(app_client, hr, db):
    exam = make_exam(hr)
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.to_ready()
    body = {
        "title": exam["title"],
        "job_id": exam["job_id"],
        "duration_minutes": 30,
        "question_ids": [q["question_id"] for q in exam["questions"]],
        "safeguards": {**exam["safeguards"], "watermark": True},
    }
    assert put(hr, f"/api/exams/{exam['id']}", body).status_code == 200
    assert s.state() == "awaiting_consent"
    assert s.post("/api/candidate/exam/start").status_code == 409
    assert "exam_watermark" in s.get("/api/candidate/notice").json()["required_scopes"]
    assert s.consent().status_code == 201


def test_withdrawing_during_the_exam_ends_it_and_stops_everything(app_client, hr, db):
    s, _exam, _row = ready(hr, app_client.app)
    s.start()
    assert s.post("/api/candidate/consent/withdraw").status_code == 201
    assert s.state() == "withdrawn"
    assert s.answer(0, 0).status_code == 409
    assert s.post("/api/candidate/exam/heartbeat").status_code == 409


# ------------------------------------------------------------------ email approval


def approval_exam(hr: Staff, app: Any, email_addr: str = "sam@example.org") -> Sitter:
    exam = make_exam(hr, safeguards={"email_approval": True})
    invite(hr, exam, [add_candidate(hr, email_addr)])
    s = Sitter(app, email_addr)
    s.portal()
    assert s.consent().status_code == 201
    assert s.state() == "awaiting_authorization"
    jobs.run_due()
    return s


def age_emails(db: Any) -> None:
    """Make every email so far two minutes older, past the one-a-minute limit."""
    db.expire_all()
    for em in db.scalars(select(EmailMessage)):
        em.created_at = em.created_at - timedelta(minutes=2)
        if em.sent_at is not None:
            em.sent_at = em.sent_at - timedelta(minutes=2)
    db.commit()


def approval_token(addr: str = "sam@example.org") -> str:
    return token_in([m for m in outbox(addr) if "/join/approve#" in m["text"]][-1])


def post_public(client: Any, path: str, token: str) -> Any:
    return client.post(
        f"/api/public/exam-approval/{path}", json={"token": token}, headers={"origin": ORIGIN}
    )


def test_email_approval_is_single_use_and_unlocks_the_sitting(app_client, hr, db):
    s = approval_exam(hr, app_client.app)
    msg = [m for m in outbox("sam@example.org") if "/join/approve#" in m["text"]][-1]
    assert "never ask for your email password" in msg["text"] and "Acme Ltd" in msg["text"]
    assert "works once" in msg["text"] and "30 minutes" in msg["text"]
    token = approval_token()
    row = db.scalar(select(ApprovalToken))
    assert row.token_hash != token and len(token) >= 40  # 256 random bits, stored hashed
    # Later steps stay locked until approval.
    assert s.post("/api/candidate/exam/device-check", GOOD_DEVICE).status_code == 409
    # Looking at the conditions does not use the link up.
    from fastapi.testclient import TestClient

    phone = TestClient(app_client.app)  # the email may be opened on another device
    info = post_public(phone, "check", token)
    assert info.status_code == 200 and info.json()["exam_title"] == "Backend Developer test"
    assert [c["title"] for c in info.json()["conditions"]][0] == "Exam activity record"
    assert post_public(phone, "check", token).status_code == 200
    done = post_public(phone, "approve", token)
    assert done.status_code == 200 and done.json() == {
        "approved": True,
        "next_step": "device_check",
    }
    assert s.state() == "device_check"
    again = post_public(phone, "approve", token)
    assert again.status_code == 410 and "already been used" in again.json()["detail"]["message"]
    assert post_public(phone, "check", token).status_code == 410
    assert post_public(phone, "approve", "x" * 43).status_code == 410


def test_expired_and_replaced_approval_links_are_refused_with_a_way_forward(app_client, hr, db):
    s = approval_exam(hr, app_client.app)
    old = approval_token()
    row = db.scalar(select(ApprovalToken))
    row.expires_at = utcnow() - timedelta(seconds=1)
    db.commit()
    r = post_public(s.c, "approve", old)
    assert r.status_code == 410 and r.json()["detail"] == {
        "message": "This approval link has expired.",
        "can_resend": True,
    }
    assert s.state() == "awaiting_authorization"
    age_emails(db)
    assert s.post("/api/candidate/exam/approval/send").status_code == 200
    jobs.run_due()
    new = approval_token()
    assert new != old
    assert post_public(s.c, "approve", new).status_code == 200


def test_a_newer_approval_email_stops_the_older_link(app_client, hr, db):
    s = approval_exam(hr, app_client.app)
    old = approval_token()
    age_emails(db)
    s.post("/api/candidate/exam/approval/send")
    jobs.run_due()
    r = post_public(s.c, "approve", old)
    assert r.status_code == 410 and "newer" in r.json()["detail"]["message"]


def test_approval_resend_is_rate_limited(app_client, hr, db):
    s = approval_exam(hr, app_client.app)
    codes = []
    for _ in range(7):
        age_emails(db)
        codes.append(s.post("/api/candidate/exam/approval/send").status_code)
    assert codes[:5] == [200] * 5 and codes[5:] == [429, 429]


def approval_emails() -> list[dict[str, Any]]:
    return [m for m in outbox("sam@example.org") if "/join/approve#" in m["text"]]


def test_pressing_send_again_at_once_sends_no_second_email(app_client, hr, db):
    s = approval_exam(hr, app_client.app)
    token = approval_token()
    for _ in range(3):
        r = s.post("/api/candidate/exam/approval/send")
        assert r.status_code == 409 and "less than a minute ago" in r.json()["detail"]
    jobs.run_due()
    assert len(approval_emails()) == 1
    # The link in the one email still works.
    assert post_public(s.c, "approve", token).status_code == 200


def test_staff_cannot_send_the_invitation_twice_in_a_minute(hr, db):
    row = invite(hr, make_exam(hr), [add_candidate(hr)])[0]
    before = len(outbox())
    assert hr.post(f"/api/exam-sittings/{row['session_id']}/invite").status_code == 409
    jobs.run_due()
    assert len(outbox()) == before
    age_emails(db)
    assert hr.post(f"/api/exam-sittings/{row['session_id']}/invite").status_code == 200
    jobs.run_due()
    assert len(outbox()) == before + 1


def test_an_email_still_waiting_is_replaced_not_sent_as_well(app_client, hr, db):
    s = approval_exam(hr, app_client.app)
    age_emails(db)
    assert s.post("/api/candidate/exam/approval/send").status_code == 200
    age_emails(db)  # still not sent after a minute, so asking again is allowed
    assert s.post("/api/candidate/exam/approval/send").status_code == 200
    jobs.run_due()
    assert len(approval_emails()) == 2  # the first one, and only the newest of the two
    assert post_public(s.c, "approve", approval_token()).status_code == 200


def test_an_email_that_had_to_wait_counts_from_when_it_was_sent(app_client, hr, db):
    s = approval_exam(hr, app_client.app)
    em = db.scalar(select(EmailMessage).where(EmailMessage.template == "exam_approval"))
    em.created_at = em.created_at - timedelta(minutes=10)  # asked for long ago, sent just now
    db.commit()
    assert s.post("/api/candidate/exam/approval/send").status_code == 409


@pytest.mark.skipif(not IS_PG, reason="row locks need PostgreSQL")
def test_asking_again_while_the_email_is_going_out_sends_no_second_one(app_client, hr, monkeypatch):
    exam = make_exam(hr, safeguards={"email_approval": True})
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.portal()
    assert s.consent().status_code == 201
    monkeypatch.setattr(email, "RESEND_AFTER", timedelta(0))  # only the lock can refuse
    codes: list[int] = []
    provider = email.get_provider()

    class Slow:
        def send(self, msg: OutgoingEmail) -> None:
            codes.append(s.post("/api/candidate/exam/approval/send").status_code)
            provider.send(msg)

    monkeypatch.setattr(email, "get_provider", Slow)
    jobs.run_due()
    assert codes == [409]
    assert len(approval_emails()) == 1


def test_a_failed_goodbye_after_the_email_was_accepted_does_not_send_it_again(
    app_client, hr, db, monkeypatch
):
    accepted: list[str] = []

    class Client:
        def __init__(self, *_a: Any, **_k: Any) -> None: ...

        def __enter__(self) -> Any:
            return self

        def __exit__(self, *_a: Any) -> None:
            raise TimeoutError("no answer to QUIT")

        def quit(self) -> None:
            raise TimeoutError("no answer to QUIT")

        def send_message(self, mime: Any) -> None:
            accepted.append(mime["To"])

        def __getattr__(self, _name: str) -> Any:
            return lambda *a, **k: None

    monkeypatch.setattr("smtplib.SMTP", Client)
    monkeypatch.setenv("CANDOR_SMTP_HOST", "smtp.example.org")
    get_settings.cache_clear()
    monkeypatch.setattr(email, "get_provider", SmtpProvider)
    try:
        hr.post(f"/api/exams/{make_exam(hr)['id']}/assign", {"candidate_ids": [add_candidate(hr)]})
        for _ in range(3):
            for job in db.scalars(select(JobRecord)):
                job.run_at = utcnow()
            db.commit()
            jobs.run_due()
            db.expire_all()
    finally:
        monkeypatch.delenv("CANDOR_SMTP_HOST")
        get_settings.cache_clear()
    assert len(accepted) == 1
    assert db.scalar(select(EmailMessage)).status == EmailStatus.SENT


def test_smtp_does_not_look_up_this_computers_name(monkeypatch):
    def slow(*_a: Any) -> str:
        raise AssertionError("looked up the computer's own name")

    seen: dict[str, Any] = {}

    class Client:
        def __init__(self, host: str, port: int, **kw: Any) -> None:
            seen.update(kw)

        def __enter__(self) -> Any:
            return self

        def __exit__(self, *_a: Any) -> None: ...

        def __getattr__(self, _name: str) -> Any:
            return lambda *a, **k: None

    monkeypatch.setattr("socket.getfqdn", slow)
    monkeypatch.setattr("smtplib.SMTP", Client)
    monkeypatch.setenv("CANDOR_SMTP_HOST", "smtp.example.org")
    get_settings.cache_clear()
    try:
        SmtpProvider().send(OutgoingEmail("a@example.org", "b@example.org", "Hi", "Hello"))
    finally:
        monkeypatch.delenv("CANDOR_SMTP_HOST")
        get_settings.cache_clear()
    assert seen["local_hostname"]


def test_an_approval_link_only_works_for_its_own_candidate_and_sitting(app_client, hr, db):
    exam = make_exam(hr, safeguards={"email_approval": True})
    invite(
        hr,
        exam,
        [add_candidate(hr, "a@example.org", "Ann"), add_candidate(hr, "b@example.org", "Ben")],
    )
    a, b = Sitter(app_client.app, "a@example.org"), Sitter(app_client.app, "b@example.org")
    for s in (a, b):
        s.portal()
        s.consent()
    jobs.run_due()
    token_a = approval_token("a@example.org")
    # Ben's browser cannot use Ann's link, and it does not unlock Ben's sitting.
    assert post_public(b.c, "check", token_a).status_code == 403
    assert post_public(b.c, "approve", token_a).status_code == 403
    assert b.state() == "awaiting_authorization" and a.state() == "awaiting_authorization"
    # Used by Ann, it moves only Ann's sitting on.
    assert post_public(a.c, "approve", token_a).status_code == 200
    assert a.state() == "device_check" and b.state() == "awaiting_authorization"


# ------------------------------------------------------------------ identity and exceptions


def test_identity_photo_is_encrypted_replaced_on_retake_and_reviewed_by_a_person(
    app_client, hr, db
):
    exam = make_exam(hr, safeguards={"identity": True})
    row = invite(hr, exam, [add_candidate(hr)])[0]
    s = Sitter(app_client.app, "sam@example.org")
    s.portal()
    s.consent()
    assert s.state() == "identity"
    assert s.image("/api/candidate/exam/identity", b"<html>not an image</html>").status_code == 422
    big = b"\xff\xd8\xff" + b"0" * (evidence.MAX_IMAGE_BYTES + 1)
    assert s.image("/api/candidate/exam/identity", big).status_code == 413
    assert s.image("/api/candidate/exam/identity").status_code == 200
    assert s.state() == "device_check"
    item = db.scalar(select(EvidenceItem))
    stored = (evidence._root() / item.storage_key).read_bytes()
    assert JPEG not in stored and b"candor-test-image" not in stored
    assert evidence.read(item) == JPEG
    report = hr.get(f"/api/exam-sittings/{row['session_id']}").json()
    assert report["row"]["identity"] == "taken" and report["row"]["identity_result"] is None
    img = hr.get(f"/api/exam-evidence/{report['evidence'][0]['id']}")
    assert (
        img.status_code == 200
        and img.content == JPEG
        and img.headers["cache-control"] == "no-store"
    )
    r = hr.post(
        f"/api/exam-sittings/{row['session_id']}/identity-review",
        {"result": "matches", "note": "Compared with the snapshot"},
    )
    assert r.status_code == 200 and r.json()["row"]["identity_result"] == "matches"
    assert (
        hr.post(
            f"/api/exam-sittings/{row['session_id']}/identity-review", {"result": "same person"}
        ).status_code
        == 422
    )
    actions = db.scalars(select(AuditEvent.action)).all()
    assert "evidence.viewed" in actions and "exam.identity_reviewed" in actions


def test_hr_can_allow_a_failed_check_with_a_mandatory_audited_reason(app_client, hr, db):
    exam = make_exam(hr, safeguards={"camera_evidence": "snapshots"})
    row = invite(hr, exam, [add_candidate(hr)])[0]
    s = Sitter(app_client.app, "sam@example.org")
    s.portal()
    s.consent()
    r = s.post("/api/candidate/exam/device-check", {**GOOD_DEVICE, "camera": {"status": "denied"}})
    assert r.status_code == 200 and r.json()["state"] == "device_check"
    assert r.json()["device_missing"] == ["camera"]
    url = f"/api/exam-sittings/{row['session_id']}/exception"
    assert hr.post(url, {"check": "device_check"}).status_code == 422
    assert hr.post(url, {"check": "device_check", "reason": "ok"}).status_code == 422
    assert hr.post(url, {"check": "email_approval", **REASON}).status_code == 422
    done = hr.post(url, {"check": "device_check", **REASON})
    assert done.status_code == 200 and done.json()["state"] == "ready"
    ev = db.scalar(select(AuditEvent).where(AuditEvent.action == "exam.exception_allowed"))
    assert ev.details["reason"] == REASON["reason"] and ev.actor_type == ActorType.USER
    assert s.portal()["waived"] == ["device_check"]


def test_an_exam_without_camera_never_needs_one(app_client, hr):
    s, _exam, _row = ready(hr, app_client.app)
    assert s.portal()["safeguards"]["camera_evidence"] == "none"
    assert s.image("/api/candidate/exam/snapshots").status_code == 409


# ------------------------------------------------------------------ the exam


def test_server_keeps_the_clock_and_the_paper_has_no_correct_answers(app_client, hr, db):
    s, exam, _row = ready(hr, app_client.app)
    before = utcnow()
    paper = s.start()
    es = sitting(db)
    # PostgreSQL returns times in the session's zone, SQLite without one: compare instants.
    assert before <= as_utc(es.started_at) <= utcnow()
    assert es.deadline_at - es.started_at == timedelta(minutes=30)
    assert 29 * 60_000 < paper["clock"]["remaining_ms"] <= 30 * 60_000
    raw = s.get("/api/candidate/exam/paper").text + s.get("/api/candidate/exam").text
    assert "correct" not in raw and "version_id" not in raw
    assert len(paper["questions"]) == 4
    assert all(
        sorted(q["options"]) == sorted(["right", "wrong one", "wrong two", "wrong three"])
        for q in paper["questions"]
    )
    # The order this candidate saw is stored for the report.
    assert len(es.served) == 4 and all(sorted(q["options"]) == [0, 1, 2, 3] for q in es.served)
    assert {q["version_id"] for q in es.served} == {q["version_id"] for q in exam["questions"]}


def test_no_candidate_route_can_return_a_correct_answer():
    from app.main import create_app

    spec = create_app().openapi()
    schemas = spec["components"]["schemas"]

    def refs(node: Any) -> set[str]:
        out: set[str] = set()
        if isinstance(node, dict):
            if "$ref" in node:
                out.add(node["$ref"].rsplit("/", 1)[1])
            for v in node.values():
                out |= refs(v)
        elif isinstance(node, list):
            for v in node:
                out |= refs(v)
        return out

    seen: set[str] = set()
    todo = set()
    for path, ops in spec["paths"].items():
        if path.startswith(("/api/candidate", "/api/public")):
            todo |= refs(ops)
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        todo |= refs(schemas[name])
    assert "ExamPortalOut" in seen and "PaperOut" in seen
    for name in seen:
        props = set(schemas[name].get("properties", {}))
        assert not props & {
            "correct_index",
            "correct",
            "percent",
            "marks_awarded",
            "above_pass_mark",
        }, name


def test_answers_save_idempotently_and_survive_a_refresh(app_client, hr, db):
    s, _exam, _row = ready(hr, app_client.app)
    paper = s.start()
    eid = uuid.uuid4().hex
    assert s.answer(0, right(paper, 0), eid).status_code == 204
    assert s.answer(0, right(paper, 0), eid).status_code == 204  # a retry of the same save
    assert s.answer(1, 1).status_code == 204
    assert s.answer(1, 2).status_code == 204
    assert s.answer(2, 0).status_code == 204
    assert s.answer(2, None).status_code == 204
    db.expire_all()
    kinds = [
        e.type
        for e in db.scalars(select(SessionEvent).order_by(SessionEvent.id))
        if e.type.startswith("answer")
    ]
    assert kinds == [
        "answer_selected",
        "answer_selected",
        "answer_changed",
        "answer_selected",
        "answer_cleared",
    ]
    rows = {a.position: a for a in db.scalars(select(ExamAnswer))}
    assert rows[1].changes == 1 and rows[2].option_index is None
    # A refresh (a fresh page load) gets the same paper and the saved answers back.
    fresh = Sitter(app_client.app, "sam@example.org")
    again = fresh.get("/api/candidate/exam/paper").json()
    assert again["questions"] == paper["questions"]
    assert again["answers"] == {"0": right(paper, 0), "1": 2}
    assert s.answer(9, 0).status_code == 422 and s.answer(0, 5).status_code == 422
    assert (
        s.post(
            "/api/candidate/exam/answers", {"position": 0, "option": 0, "event_id": "x"}
        ).status_code
        == 422
    )


def test_the_server_deadline_ends_the_exam_whatever_the_candidates_clock_says(app_client, hr, db):
    s, _exam, row = ready(hr, app_client.app)
    paper = s.start()
    s.answer(0, right(paper, 0))
    es = sitting(db)
    es.deadline_at = utcnow() - timedelta(seconds=1)
    db.commit()
    # A request stamped with a client time far in the past changes nothing.
    late = s.post(
        "/api/candidate/exam/answers",
        {
            "position": 1,
            "option": 0,
            "event_id": uuid.uuid4().hex,
            "client_at": "2020-01-01T00:00:00Z",
        },
    )
    assert late.status_code == 409
    es = sitting(db)
    assert es.state == ExamState.COMPLETED and es.submitted_at is None
    assert db.scalar(select(ExamAnswer).where(ExamAnswer.position == 1)) is None
    portal = s.portal()
    assert portal["received"] is True and portal["ended_reason"] == "time_up"
    report = hr.get(f"/api/exam-sittings/{row['session_id']}").json()
    assert report["result"]["correct"] == 1 and report["result"]["unanswered"] == 3


def test_the_scheduled_sweep_ends_overdue_and_never_started_sittings(app_client, hr, db):
    exam = make_exam(hr)
    invite(
        hr,
        exam,
        [add_candidate(hr, "a@example.org", "Ann"), add_candidate(hr, "b@example.org", "Ben")],
    )
    a = Sitter(app_client.app, "a@example.org")
    a.to_ready()
    a.start()
    b = Sitter(app_client.app, "b@example.org")
    b.portal()
    for es in db.scalars(select(ExamSession)):
        if es.deadline_at is not None:
            es.deadline_at = utcnow() - timedelta(seconds=1)
    for inv in db.scalars(select(Invitation)):
        inv.expires_at = utcnow() - timedelta(seconds=1)
    db.commit()
    assert "exam.sweep" in jobs.run_periodic(force=True)
    db.expire_all()
    states = {s.state for s in db.scalars(select(ExamSession))}
    assert states == {ExamState.COMPLETED, ExamState.EXPIRED}
    rows = {r["candidate_name"]: r for r in hr.get(f"/api/exams/{exam['id']}/sittings").json()}
    assert (
        rows["Ann"]["chip_label"] == "Completed"
        and rows["Ben"]["chip_label"] == "Not started in time"
    )


def test_one_candidate_cannot_reach_another_candidates_sitting(app_client, hr, db):
    exam = make_exam(hr)
    rows = invite(
        hr,
        exam,
        [add_candidate(hr, "a@example.org", "Ann"), add_candidate(hr, "b@example.org", "Ben")],
    )
    a, b = Sitter(app_client.app, "a@example.org"), Sitter(app_client.app, "b@example.org")
    a.to_ready()
    b.to_ready()
    pa = a.start()
    b.start()
    a.answer(0, right(pa, 0))
    by_name = {r["candidate_name"]: r["session_id"] for r in rows}
    db.expire_all()
    answers = db.scalars(select(ExamAnswer)).all()
    assert [str(x.session_id) for x in answers] == [by_name["Ann"]]
    assert b.get("/api/candidate/exam/paper").json()["answers"] == {}
    # Candidate cookies open no staff route, including another sitting's report or board.
    for url in (
        f"/api/exam-sittings/{by_name['Ann']}",
        f"/api/exam-sittings/{by_name['Ann']}/timeline",
        f"/api/exams/{exam['id']}/sittings",
        f"/api/exams/{exam['id']}",
        "/api/questions",
    ):
        assert b.get(url).status_code == 401, url


def test_submit_confirms_receipt_and_all_monitoring_stops(app_client, hr, db):
    s, _exam, _row = ready(
        hr, app_client.app, safeguards={"camera_evidence": "snapshots", "fullscreen": True}
    )
    s.start()
    assert s.image("/api/candidate/exam/snapshots").status_code == 204
    done = s.post("/api/candidate/exam/submit").json()
    assert (
        done["received"] is True and done["ended_reason"] == "submitted" and done["clock"] is None
    )
    assert "percent" not in done and "result" not in done  # the score is not shown
    count = len(db.scalars(select(SessionEvent)).all())
    stopped = [
        s.image("/api/candidate/exam/snapshots"),
        s.post("/api/candidate/exam/heartbeat"),
        s.event("page_hidden"),
        s.answer(0, 0),
        s.post("/api/candidate/exam/screen/stopped"),
        s.post("/api/candidate/exam/submit"),
    ]
    assert [r.status_code for r in stopped] == [409, 409, 409, 409, 200, 409]
    with (
        pytest.raises(WebSocketDisconnect),
        s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as ws,
    ):
        ws.receive_json()
    db.expire_all()
    assert len(db.scalars(select(SessionEvent)).all()) == count
    assert len(db.scalars(select(EvidenceItem)).all()) == 1
    jobs.run_due()
    msg = outbox("sam@example.org")[-1]
    assert (
        "was received" in msg["subject"] and "monitoring for this exam has stopped" in msg["text"]
    )


def test_started_exams_lock_their_questions_and_marking(app_client, hr):
    s, exam, _row = ready(hr, app_client.app)
    s.start()
    body = {
        "title": "Renamed",
        "job_id": exam["job_id"],
        "duration_minutes": 30,
        "question_ids": [q["question_id"] for q in exam["questions"]],
        "safeguards": exam["safeguards"],
    }
    assert put(hr, f"/api/exams/{exam['id']}", body).json()["title"] == "Renamed"
    assert put(hr, f"/api/exams/{exam['id']}", {**body, "duration_minutes": 60}).status_code == 409
    assert put(hr, f"/api/exams/{exam['id']}", {**body, "negative_marks": 1}).status_code == 409
    assert (
        put(
            hr, f"/api/exams/{exam['id']}", {**body, "question_ids": body["question_ids"][:2]}
        ).status_code
        == 409
    )
    assert hr.get(f"/api/exams/{exam['id']}").json()["duration_minutes"] == 30


# ------------------------------------------------------------------ screen sharing and pauses


def test_a_window_or_tab_is_refused_and_an_entire_screen_accepted(app_client, hr, db):
    exam = make_exam(hr, safeguards={"screen_share": True})
    invite(hr, exam, [add_candidate(hr)])
    s = Sitter(app_client.app, "sam@example.org")
    s.portal()
    s.consent()
    s.post("/api/candidate/exam/device-check", GOOD_DEVICE)
    assert s.state() == "screen_share"
    for surface in ("window", "browser"):
        r = s.post("/api/candidate/exam/screen", {"surface": surface})
        assert r.status_code == 422 and "entire screen" in r.json()["detail"]
    assert s.post("/api/candidate/exam/start").status_code == 409
    assert s.post("/api/candidate/exam/screen", {"surface": "monitor"}).json()["state"] == "ready"
    # Sharing dropped before Start: back to the screen step, nothing else happens.
    assert s.post("/api/candidate/exam/screen/stopped").json()["state"] == "screen_share"
    assert s.post("/api/candidate/exam/screen", {"surface": "unknown"}).json()["state"] == "ready"
    types = [
        e.type
        for e in db.scalars(select(SessionEvent).order_by(SessionEvent.id))
        if e.type.startswith("screen")
    ]
    assert types == [
        "screen_share_refused",
        "screen_share_refused",
        "screen_share_started",
        "screen_share_stopped",
        "screen_share_started",
    ]


def test_stopped_sharing_pauses_the_exam_and_the_clock_and_resumes(app_client, hr, db):
    s, _exam, row = ready(hr, app_client.app, safeguards={"screen_share": True})
    paper = s.start()
    s.answer(0, right(paper, 0))
    paused = s.post("/api/candidate/exam/screen/stopped").json()
    assert paused["state"] == "interrupted" and paused["clock"]["paused"] is True
    # While paused the questions are withheld and answers are not accepted.
    assert s.get("/api/candidate/exam/paper").json()["questions"] == []
    assert s.answer(1, 0).status_code == 409
    board = hr.get(f"/api/exam-sittings/{row['session_id']}").json()["row"]
    assert board["chip_label"] == "Interrupted" and board["screen_share"] == "stopped"
    # 90 seconds pass with the clock stopped.
    es = sitting(db)
    deadline = es.deadline_at
    es.paused_at = utcnow() - timedelta(seconds=90)
    db.commit()
    remaining = s.portal()["clock"]["remaining_ms"]
    resumed = s.post("/api/candidate/exam/screen", {"surface": "monitor"}).json()
    assert resumed["state"] == "active" and resumed["clock"]["paused"] is False
    es = sitting(db)
    assert timedelta(seconds=89) < es.deadline_at - deadline < timedelta(seconds=92)
    assert 89_000 < es.pause_used_ms < 92_000
    assert abs(resumed["clock"]["remaining_ms"] - remaining) < 2_000
    assert s.get("/api/candidate/exam/paper").json()["answers"] == {"0": right(paper, 0)}
    ev = db.scalar(select(SessionEvent).where(SessionEvent.type == "screen_share_resumed"))
    assert 89_000 < ev.details["paused_ms"] < 92_000


def test_after_the_pause_allowance_an_examiner_must_allow_continuing(app_client, hr, db):
    s, _exam, row = ready(hr, app_client.app, safeguards={"screen_share": True})
    s.start()
    s.post("/api/candidate/exam/screen/stopped")
    es = sitting(db)
    deadline = es.deadline_at
    es.paused_at = utcnow() - timedelta(minutes=8)
    db.commit()
    clock = s.portal()["clock"]
    assert clock["needs_examiner"] is True and clock["pause_allowance_left_ms"] == 0
    r = s.post("/api/candidate/exam/screen", {"surface": "monitor"})
    assert r.status_code == 409 and "examiner" in r.json()["detail"]
    board = hr.get(f"/api/exams/{_exam['id']}/sittings").json()[0]
    assert board["needs_examiner"] is True
    url = f"/api/exam-sittings/{row['session_id']}/allow-continue"
    assert hr.post(url, {"reason": ""}).status_code == 422
    assert hr.post(url, REASON).status_code == 200
    assert s.post("/api/candidate/exam/screen", {"surface": "monitor"}).json()["state"] == "active"
    es = sitting(db)
    # The clock stopped for the 5-minute allowance only, not for all 8 minutes.
    assert es.deadline_at - deadline == timedelta(minutes=5) and es.pause_used_ms == 300_000
    assert "exam.continue_allowed" in db.scalars(select(AuditEvent.action)).all()


def test_hr_can_add_time_back_with_an_audited_reason(app_client, hr, db):
    s, _exam, row = ready(hr, app_client.app)
    s.start()
    before = sitting(db).deadline_at
    url = f"/api/exam-sittings/{row['session_id']}/add-time"
    assert hr.post(url, {"minutes": 5}).status_code == 422
    assert hr.post(url, {"minutes": 5, **REASON}).status_code == 200
    assert sitting(db).deadline_at - before == timedelta(minutes=5)
    ev = db.scalar(select(AuditEvent).where(AuditEvent.action == "exam.time_added"))
    assert ev.details == {"minutes": 5, "reason": REASON["reason"]}


# ------------------------------------------------------------------ activity record


def test_one_event_the_exam_cannot_store_does_not_cost_the_batch_it_came_in(app_client, hr):
    """Otherwise the page, which reads a refusal as "the exam has stopped taking events",
    would stop reporting and leave the rest of the sitting with no activity record."""
    s, _exam, _row = ready(hr, app_client.app, safeguards={"fullscreen": True})
    s.start()
    r = s.post(
        "/api/candidate/exam/events",
        {
            "events": [
                {"type": "keystroke", "event_id": uuid.uuid4().hex, "details": {}},
                {"type": "fullscreen_left", "event_id": uuid.uuid4().hex, "details": {}},
                {"type": "paste_blocked", "event_id": uuid.uuid4().hex, "details": {"count": 1}},
                {"type": "page_hidden", "event_id": uuid.uuid4().hex, "details": {}},
            ]
        },
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"stored": 2}, "the two this exam records, and no refusal"


def test_events_are_stored_once_in_order_and_only_what_the_exam_records(app_client, hr, db):
    s, _exam, row = ready(hr, app_client.app, safeguards={"fullscreen": True})
    s.start()
    eid = uuid.uuid4().hex
    assert s.event("question_opened", eid, position=0).json() == {"stored": 1}
    assert s.event("question_opened", eid, position=0).json() == {"stored": 0}
    s.event("fullscreen_left")
    s.event("fullscreen_entered", duration_ms=8000)
    s.event("page_hidden")
    s.event("page_visible", duration_ms=42_000)
    # Not recorded by this exam (copy blocking and snapshots are off), unknown, or malformed:
    # none of them is stored, and none of them is an error for the batch it arrived in. The
    # batch is a list of independent events; refusing it would throw away every other event
    # in it, and the page reads a refusal as "the exam has stopped taking events" and stops
    # reporting for good, leaving the rest of the sitting with no activity record at all.
    for bad in (
        ("paste_blocked", {"count": 1}),
        ("camera_interrupted", {}),
        ("keystroke", {}),
        ("state_changed", {}),
        ("question_opened", {"position": 99}),
    ):
        r = s.event(bad[0], **bad[1])
        assert r.status_code == 200, f"{bad[0]} -> {r.text}"
        assert r.json() == {"stored": 0}, bad[0]
    extra = s.post(
        "/api/candidate/exam/events",
        {
            "events": [
                {
                    "type": "page_hidden",
                    "event_id": uuid.uuid4().hex,
                    "details": {"url": 1, "duration_ms": 5},
                }
            ]
        },
    )
    assert extra.status_code == 200
    db.expire_all()
    stored = db.scalar(select(SessionEvent).order_by(SessionEvent.id.desc()))
    assert stored.details == {}  # details outside the published fields are dropped
    timeline = hr.get(f"/api/exam-sittings/{row['session_id']}/timeline").json()
    labels = [e["label"] for e in timeline]
    assert labels[-6:] == [
        "Opened question 1",
        "Left full screen",
        "Back in full screen; out for 8 s",
        "Left the exam page",
        "Back on the exam page; it was hidden for 42 s",
        "Left the exam page",
    ]
    assert [e["at"] for e in timeline] == sorted(e["at"] for e in timeline)
    assert [e["id"] for e in timeline] == sorted(e["id"] for e in timeline)
    assert [e["notable"] for e in timeline[-6:]] == [False, True, False, True, False, True]
    board = hr.get(f"/api/exam-sittings/{row['session_id']}").json()["row"]
    assert (
        board["focus_changes"] == 3
        and board["chip_label"] == "Warning"
        and board["fullscreen"] == "in"
    )


def test_copy_attempts_are_counted_without_any_clipboard_content(app_client, hr, db):
    s, _exam, row = ready(hr, app_client.app, safeguards={"copy_block": True})
    s.start()
    assert s.event("paste_blocked", count=3).status_code == 200
    assert s.event("copy_blocked", count=1).status_code == 200
    assert s.event("context_menu_blocked").status_code == 200
    db.expire_all()
    details = [e.details for e in db.scalars(select(SessionEvent)) if e.type.endswith("_blocked")]
    assert details == [{"count": 3}, {"count": 1}, {}]
    board = hr.get(f"/api/exam-sittings/{row['session_id']}").json()["row"]
    assert board["blocked_attempts"] == 5


def test_missing_heartbeats_are_recorded_as_connection_lost_then_restored(app_client, hr, db):
    s, _exam, row = ready(hr, app_client.app)
    paper = s.start()
    s.answer(0, right(paper, 0))
    es = sitting(db)
    deadline = es.deadline_at
    es.last_heartbeat_at = utcnow() - timedelta(seconds=120)
    db.commit()
    assert exam_runtime.sweep(db)["lost"] == 1
    db.commit()
    assert exam_runtime.sweep(db)["lost"] == 0  # reported once, not every sweep
    db.commit()
    board = hr.get(f"/api/exam-sittings/{row['session_id']}").json()["row"]
    assert board["connection"] == "lost" and board["chip_label"] == "Interrupted"
    # The candidate comes back: same answers, and the clock was never stopped.
    hb = s.post("/api/candidate/exam/heartbeat").json()
    assert hb["state"] == "active" and hb["clock"]["remaining_ms"] > 0
    assert s.get("/api/candidate/exam/paper").json()["answers"] == {"0": right(paper, 0)}
    assert sitting(db).deadline_at == deadline
    types = [
        e.type
        for e in db.scalars(select(SessionEvent).order_by(SessionEvent.id))
        if e.type.startswith("connection")
    ]
    assert types == ["connection_lost", "connection_restored"]


def test_the_exam_socket_heartbeats_and_announces_the_end(app_client, hr, db):
    s, _exam, _row = ready(hr, app_client.app)
    s.start()
    with (
        pytest.raises(WebSocketDisconnect),
        s.c.websocket_connect("/api/ws/exam", headers={"origin": "https://evil.example"}) as bad,
    ):
        bad.receive_json()
    with s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as ws:
        ws.send_json({"csrf": s.csrf})
        first = ws.receive_json()
        assert first["type"] == "clock" and first["clock"]["remaining_ms"] > 0
        es = sitting(db)
        es.last_heartbeat_at = None
        db.commit()
        ws.send_json({"type": "hb"})
        assert ws.receive_json()["type"] == "clock"
        assert sitting(db).last_heartbeat_at is not None
        es = sitting(db)
        es.deadline_at = utcnow() - timedelta(seconds=1)
        db.commit()
        ws.send_json({"type": "hb"})
        kinds: list[str] = []
        while "exam_ended" not in kinds and len(kinds) < 10:
            kinds.append(ws.receive_json()["type"])
        assert "exam_ended" in kinds
    with (
        pytest.raises(WebSocketDisconnect),
        s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as ws2,
    ):
        ws2.send_json({"csrf": "wrong"})
        ws2.receive_json()


# ------------------------------------------------------------------ camera evidence


def test_snapshots_are_encrypted_rate_limited_and_only_while_active(app_client, hr, db):
    s, _exam, row = ready(
        hr, app_client.app, safeguards={"camera_evidence": "snapshots", "screen_share": True}
    )
    assert s.image("/api/candidate/exam/snapshots").status_code == 409  # not before Start
    s.start()
    assert s.image("/api/candidate/exam/snapshots").status_code == 204
    # No more often than the interval the candidate agreed to.
    assert s.image("/api/candidate/exam/snapshots").status_code == 429
    assert s.event("camera_interrupted").status_code == 200
    item = db.scalar(select(EvidenceItem))
    assert item.kind == "snapshot" and item.wrapped_key
    assert JPEG not in (evidence._root() / item.storage_key).read_bytes()
    s.post("/api/candidate/exam/screen/stopped")
    from app.core.ratelimit import get_limiter

    get_limiter().reset()
    assert s.image("/api/candidate/exam/snapshots").status_code == 409  # paused: nothing taken
    report = hr.get(f"/api/exam-sittings/{row['session_id']}").json()
    assert [e["kind"] for e in report["evidence"]] == ["snapshot"]
    assert report["evidence_retention_days"] == 7


def test_evidence_is_for_authorised_staff_of_the_same_organisation_only(app_client, hr, db):
    s, exam, row = ready(hr, app_client.app, safeguards={"camera_evidence": "snapshots"})
    s.start()
    s.image("/api/candidate/exam/snapshots")
    item = db.scalar(select(EvidenceItem))
    sid = row["session_id"]
    urls = [
        f"/api/exam-evidence/{item.id}",
        f"/api/exam-sittings/{sid}",
        f"/api/exam-sittings/{sid}/timeline",
        f"/api/exam-sittings/{sid}/export.pdf",
        f"/api/exam-sittings/{sid}/export.xlsx",
        f"/api/exams/{exam['id']}/sittings",
        f"/api/exams/{exam['id']}/results.xlsx",
    ]
    assert all(s.get(u).status_code == 401 for u in urls)
    app_client.cookies.clear()
    assert all(app_client.get(u).status_code == 401 for u in urls)
    interviewer = Staff(app_client, "ivan@acme.example")
    assert [interviewer.get(u).status_code for u in urls] == [403] * len(urls)
    assert interviewer.post(f"/api/exam-sittings/{sid}/revoke", REASON).status_code == 403
    with (
        pytest.raises(WebSocketDisconnect),
        app_client.websocket_connect(
            f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
        ) as ws,
    ):
        ws.receive_json()
    other = make_org(db, "globex")
    make_user(db, other, "hr@globex.example", Role.HR_MANAGER)
    app_client.cookies.clear()
    rival = Staff(app_client, "hr@globex.example")
    assert [rival.get(u).status_code for u in urls] == [404] * len(urls)
    assert (
        rival.post(
            f"/api/exam-sittings/{sid}/exception", {"check": "identity", **REASON}
        ).status_code
        == 404
    )
    assert (
        rival.post(
            f"/api/exams/{exam['id']}/assign", {"candidate_ids": [str(uuid.uuid4())]}
        ).status_code
        == 404
    )
    with (
        pytest.raises(WebSocketDisconnect),
        app_client.websocket_connect(
            f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
        ) as ws,
    ):
        ws.receive_json()
    assert "evidence.viewed" not in db.scalars(select(AuditEvent.action)).all()


def test_snapshots_and_identity_photos_are_really_gone_after_seven_days(app_client, hr, db):
    s, _exam, row = ready(
        hr, app_client.app, safeguards={"camera_evidence": "snapshots", "identity": True}
    )
    s.start()
    s.image("/api/candidate/exam/snapshots")
    items = {i.kind: i for i in db.scalars(select(EvidenceItem))}
    assert set(items) == {"id_photo", "snapshot"}
    paths = {k: evidence._root() / i.storage_key for k, i in items.items()}
    snapshot_id = items["snapshot"].id
    assert all(p.is_file() for p in paths.values())
    # Six days old: kept.
    for i in items.values():
        i.captured_at = utcnow() - timedelta(days=6, hours=23)
    db.commit()
    assert evidence.purge_expired(db) == 0
    db.commit()
    assert all(p.is_file() for p in paths.values())
    # The snapshot passes seven days; the identity photo (retaken later) has not.
    items["snapshot"].captured_at = utcnow() - timedelta(days=7, minutes=1)
    db.commit()
    assert "evidence.purge" in jobs.run_periodic(force=True)
    db.expire_all()
    assert [i.kind for i in db.scalars(select(EvidenceItem))] == ["id_photo"]
    assert not paths["snapshot"].exists() and paths["id_photo"].is_file()
    log = db.scalar(select(RetentionLog))
    assert (log.kind, log.deleted) == ("snapshot", 1)
    ev = db.scalar(select(AuditEvent).where(AuditEvent.action == "evidence.purged"))
    assert ev.details["deleted"] == 1 and ev.actor_type == ActorType.SYSTEM
    gone = hr.get(f"/api/exam-evidence/{snapshot_id}")
    assert gone.status_code == 404
    # Then the identity photo too: no file, no row, and the empty folder is removed.
    db.scalar(select(EvidenceItem)).captured_at = utcnow() - timedelta(days=8)
    db.commit()
    assert evidence.purge_expired(db) == 1
    db.commit()
    assert db.scalars(select(EvidenceItem)).all() == []
    assert not paths["id_photo"].exists() and not paths["id_photo"].parent.exists()
    report = hr.get(f"/api/exam-sittings/{row['session_id']}").json()
    assert report["evidence"] == []
    ok, _ = audit.verify_chain(db, log.org_id)
    assert ok


# ------------------------------------------------------------------ live board


def test_board_shows_each_status_from_the_state_machine(app_client, hr, db):
    exam = make_exam(
        hr, safeguards={"email_approval": True, "screen_share": True, "identity": True}
    )
    names = ["Ann", "Ben", "Cyd", "Dee", "Eve", "Fay"]
    invite(hr, exam, [add_candidate(hr, f"{n.lower()}@example.org", n) for n in names])
    sit = {n: Sitter(app_client.app, f"{n.lower()}@example.org") for n in names[1:]}
    sit["Ben"].portal()
    for n in names[2:]:
        sit[n].portal()
        sit[n].consent()
    for n in names[3:]:
        sit[n].approve()
        sit[n].image("/api/candidate/exam/identity")
        sit[n].post("/api/candidate/exam/device-check", GOOD_DEVICE)
    for n in names[4:]:
        sit[n].post("/api/candidate/exam/screen", {"surface": "monitor"})
        sit[n].start()
    sit["Fay"].post("/api/candidate/exam/submit")
    rows = {r["candidate_name"]: r for r in hr.get(f"/api/exams/{exam['id']}/sittings").json()}
    assert {n: rows[n]["chip_label"] for n in names} == {
        "Ann": "Awaiting consent",
        "Ben": "Awaiting consent",
        "Cyd": "Awaiting authorization",
        "Dee": "Screen sharing",
        "Eve": "Active",
        "Fay": "Completed",
    }
    eve = rows["Eve"]
    assert (eve["consent"], eve["email_approval"], eve["identity"], eve["screen_share"]) == (
        "agreed",
        "approved",
        "taken",
        "sharing",
    )
    assert eve["connection"] == "ok" and eve["started_at"] and eve["ended_at"] is None
    assert eve["last_event"]["label"] == "Exam running" and eve["code"] and eve["session_id"]
    assert rows["Cyd"]["email_approval"] == "pending" and rows["Ann"]["consent"] == "pending"
    assert (
        rows["Fay"]["ended_at"]
        and rows["Fay"]["percent"] == 0.0
        and rows["Fay"]["decision"] is None
    )


def test_board_socket_pushes_a_row_when_a_sitting_changes(app_client, hr, db):
    s, exam, row = ready(hr, app_client.app)
    with app_client.websocket_connect(
        f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
    ) as ws:
        ws.send_json({"csrf": hr.csrf})
        assert ws.receive_json()["type"] == "welcome"
        s.start()
        seen = []
        for _ in range(4):
            msg = ws.receive_json()
            seen.append(msg["row"]["chip_label"])
            if msg["row"]["chip_label"] == "Active":
                break
        assert seen[-1] == "Active" and msg["row"]["session_id"] == row["session_id"]
        hr.post(f"/api/exam-sittings/{row['session_id']}/revoke", REASON)
        labels = [ws.receive_json()["row"]["chip_label"] for _ in range(2)]
        assert "Revoked" in labels
    with (
        pytest.raises(WebSocketDisconnect),
        app_client.websocket_connect(
            f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
        ) as bad,
    ):
        bad.send_json({"csrf": "wrong"})
        bad.receive_json()


# ------------------------------------------------------------------ marking and reports


def q(topic: str, right_: int, marks: int) -> tuple[str, int, int]:
    return (topic, right_, marks)


def test_marking_rules_correct_wrong_unanswered_and_minus_marks():
    paper = [q("PHP", 0, 2), q("PHP", 1, 2), q("SQL", 2, 3), q("SQL", 3, 3)]
    full = exam_runtime.score(
        paper, {0: 0, 1: 1, 2: 2, 3: 3}, negative_marks=0, pass_mark_percent=60
    )
    assert (full["correct"], full["wrong"], full["unanswered"]) == (4, 0, 0)
    assert (full["marks"], full["total_marks"], full["percent"], full["above_pass_mark"]) == (
        10,
        10,
        100,
        True,
    )
    mixed = exam_runtime.score(paper, {0: 0, 1: 0, 2: None}, negative_marks=0, pass_mark_percent=60)
    assert (mixed["correct"], mixed["wrong"], mixed["unanswered"]) == (1, 1, 2)
    assert (mixed["marks"], mixed["minus_marks"], mixed["percent"], mixed["above_pass_mark"]) == (
        2,
        0,
        20,
        False,
    )
    minus = exam_runtime.score(paper, {0: 0, 1: 0, 2: 0}, negative_marks=0.5, pass_mark_percent=10)
    assert (minus["marks"], minus["minus_marks"], minus["percent"], minus["above_pass_mark"]) == (
        1.0,
        1.0,
        10.0,
        True,
    )
    topics = {t["topic"]: t for t in minus["per_topic"]}
    assert topics["PHP"] == {
        "topic": "PHP",
        "correct": 1,
        "wrong": 1,
        "unanswered": 0,
        "marks": 1.5,
        "total": 4,
        "percent": 37.5,
    }
    assert (
        topics["SQL"]["marks"] == -0.5
        and topics["SQL"]["percent"] == 0.0
        and topics["SQL"]["unanswered"] == 1
    )
    # Minus marks can take the total below zero; the percentage stops at zero.
    worst = exam_runtime.score(
        paper, {0: 1, 1: 0, 2: 0, 3: 0}, negative_marks=5, pass_mark_percent=0
    )
    assert worst["marks"] == -20 and worst["percent"] == 0.0 and worst["above_pass_mark"] is True
    blank = exam_runtime.score(paper, {}, negative_marks=1, pass_mark_percent=1)
    assert (
        blank["unanswered"],
        blank["marks"],
        blank["minus_marks"],
        blank["above_pass_mark"],
    ) == (4, 0, 0, False)
    exact = exam_runtime.score(paper, {2: 2, 3: 3}, negative_marks=0, pass_mark_percent=60)
    assert exact["percent"] == 60 and exact["above_pass_mark"] is True
    assert exam_runtime.score([], {}, negative_marks=0, pass_mark_percent=50)["percent"] == 0.0


def finished(hr: Staff, app: Any, db: Any, **over: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    s, exam, row = ready(hr, app, **over)
    paper = s.start()
    s.event("question_opened", position=0)
    s.answer(0, right(paper, 0))
    s.answer(1, right(paper, 1))
    wrong = (right(paper, 2) + 1) % 4
    s.answer(2, wrong)
    s.answer(2, (wrong + 1) % 4 if (wrong + 1) % 4 != right(paper, 2) else (wrong + 2) % 4)
    s.post("/api/candidate/exam/submit")
    return exam, row


def test_report_shows_result_topics_timing_and_what_the_candidate_saw(app_client, hr, db):
    exam, row = finished(hr, app_client.app, db, negative_marks=0.5, pass_mark_percent=40)
    rep = hr.get(f"/api/exam-sittings/{row['session_id']}").json()
    res = rep["result"]
    assert (res["correct"], res["wrong"], res["unanswered"]) == (2, 1, 1)
    assert (res["marks"], res["minus_marks"], res["total_marks"], res["percent"]) == (
        3.5,
        0.5,
        8.0,
        43.75,
    )
    assert res["above_pass_mark"] is True and res["pass_label"] == "Above pass mark"
    assert {t["topic"] for t in res["per_topic"]} == {"PHP", "Databases"}
    assert res["timing"]["label"] == "time the question was open"
    assert res["timing"]["answers_changed"] == 1 and res["timing"]["finished_early_ms"] > 0
    assert rep["decision"] is None and rep["decision_label"] == "Waiting for HR"
    assert rep["sorting_note"] == "Sorting aid, not a decision"
    assert rep["exam_id"] == exam["id"] and rep["row"]["code"] and rep["row"]["session_id"]
    first = rep["questions"][0]
    assert first["options"][first["correct"]] == "right" and first["chosen"] == first["correct"]
    assert rep["questions"][3]["chosen"] is None and rep["questions"][2]["changes"] == 1
    text = str(rep).lower()
    for word in ("failed", "rejected", "cheat", "suspicious", "thinking time"):
        assert word not in text
    assert "exam.report_viewed" in db.scalars(select(AuditEvent.action)).all()


def test_only_a_person_sets_the_decision(app_client, hr, db):
    _exam, row = finished(hr, app_client.app, db, pass_mark_percent=100)
    url = f"/api/exam-sittings/{row['session_id']}/review"
    rep = hr.get(f"/api/exam-sittings/{row['session_id']}").json()
    # Below the pass mark is a label. Nothing was decided or rejected by the system.
    assert rep["result"]["pass_label"] == "Below pass mark" and rep["decision"] is None
    es = sitting(db)
    assert es.state == ExamState.COMPLETED
    assert put(hr, url, {"notes": "Strong on PHP", "decision": "rejected"}).status_code == 422
    saved = put(hr, url, {"notes": "Strong on PHP; interview next", "decision": "advance"}).json()
    assert saved["decision_label"] == "Advance" and saved["notes"].startswith("Strong")
    ev = db.scalar(select(AuditEvent).where(AuditEvent.action == "exam.decision_recorded"))
    assert ev.actor_type == ActorType.USER and ev.details == {"decision": "advance"}
    cleared = put(hr, url, {"notes": "", "decision": None}).json()
    assert cleared["decision_label"] == "Waiting for HR"


def test_exports_are_audited_and_hold_what_the_report_holds(app_client, hr, db):
    pytest.importorskip("openpyxl")
    pytest.importorskip("reportlab")
    from openpyxl import load_workbook

    exam, row = finished(hr, app_client.app, db)
    sid = row["session_id"]
    xlsx = hr.get(f"/api/exam-sittings/{sid}/export.xlsx")
    assert xlsx.status_code == 200 and "attachment" in xlsx.headers["content-disposition"]
    wb = load_workbook(io.BytesIO(xlsx.content))
    assert wb.sheetnames == ["Summary", "Topics", "Answers", "Timeline"]
    summary = {r[0]: r[1] for r in wb["Summary"].iter_rows(values_only=True) if r[0]}
    assert summary["Candidate"] == "Sam Rivera" and summary["Decision"] == "Waiting for HR"
    assert summary["Session code"] == row["code"] and "Below pass mark" in summary["Pass mark"]
    answers = list(wb["Answers"].iter_rows(values_only=True))
    assert len(answers) == 5 and answers[1][5] == "correct" and answers[4][5] == "unanswered"
    pdf = hr.get(f"/api/exam-sittings/{sid}/export.pdf")
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF") and len(pdf.content) > 1500
    assert hr.get(f"/api/exam-sittings/{sid}/export.csv").status_code == 404
    results = hr.get(f"/api/exams/{exam['id']}/results.xlsx")
    ws = load_workbook(io.BytesIO(results.content))["Results"]
    rows = list(ws.iter_rows(values_only=True))
    assert rows[1][0] == "Sorting aid, not a decision. People decide."
    assert (
        rows[3][0] == "Sam Rivera"
        and rows[3][5] == "Below pass mark"
        and rows[3][6] == "Waiting for HR"
    )
    actions = db.scalars(select(AuditEvent.action)).all()
    assert actions.count("exam.report_exported") == 2 and "exam.results_exported" in actions


def test_spreadsheet_cells_cannot_be_run_as_formulas():
    from app.services.exam_reports import _safe

    assert _safe("=HYPERLINK(1)") == "'=HYPERLINK(1)" and _safe("@x") == "'@x"
    assert _safe("Sam") == "Sam" and _safe(3) == 3


# ------------------------------------------------------------------ plan steps 2 to 4


def test_starting_twice_gives_one_paper_and_one_start_time(app_client, hr, db):
    from fastapi import HTTPException

    from app.core.db import get_db
    from app.models import Interview

    s, _exam, _row = ready(hr, app_client.app)
    db.expire_all()
    other = next(get_db())
    try:
        # Two requests arriving together: each has read the sitting as "ready" before
        # either has written anything.
        first = db.scalar(select(ExamSession))
        second = other.scalar(select(ExamSession))
        assert first.state == second.state == ExamState.READY
        exam_runtime.start(db, first, db.get(Interview, first.interview_id))
        db.commit()
        paper, started = list(first.served), first.started_at
        with pytest.raises(HTTPException) as refused:
            exam_runtime.start(other, second, other.get(Interview, second.interview_id))
        assert refused.value.status_code == 409
        other.rollback()
    finally:
        other.close()
    es = sitting(db)
    assert es.served == paper and es.started_at == started and es.state == ExamState.ACTIVE
    # What the candidate's page shows is the stored paper, so answers match their questions.
    assert len(s.get("/api/candidate/exam/paper").json()["questions"]) == len(paper)
    changes = db.scalars(select(AuditEvent).where(AuditEvent.action == "exam.state_changed"))
    assert [e.details["to"] for e in changes].count("active") == 1
    assert s.post("/api/candidate/exam/start").status_code == 409


def test_a_submit_racing_the_deadline_ends_and_marks_the_sitting_once(app_client, hr, db):
    from app.core.db import get_db
    from app.models import ExamResult

    s, _exam, _row = ready(hr, app_client.app)
    paper = s.start()
    s.answer(0, right(paper, 0))
    db.expire_all()
    other = next(get_db())
    try:
        first = db.scalar(select(ExamSession))
        second = other.scalar(select(ExamSession))
        assert first.state == second.state == ExamState.ACTIVE
        exam_runtime.finish(db, first, ExamState.SUBMITTED)
        db.commit()
        exam_runtime.finish(other, second, ExamState.EXPIRED)  # the sweep, a moment later
        other.commit()
    finally:
        other.close()
    es = sitting(db)
    assert es.state == ExamState.COMPLETED and es.submitted_at is not None
    assert len(db.scalars(select(ExamResult)).all()) == 1
    received = db.scalars(
        select(EmailMessage).where(EmailMessage.template == "exam_received")
    ).all()
    assert len(received) == 1
    ends = [
        e.details["to"]
        for e in db.scalars(
            select(AuditEvent)
            .where(AuditEvent.action == "exam.state_changed")
            .order_by(AuditEvent.seq)
        )
    ][-2:]
    assert ends == ["submitted", "completed"]


def test_hr_notes_on_a_sitting_pass_the_wording_guardrail(app_client, hr, db):
    from app.models import ExamReview

    _exam, row = finished(hr, app_client.app, db, safeguards={"identity": True})
    sid = row["session_id"]
    judged = put(
        hr,
        f"/api/exam-sittings/{sid}/review",
        {"notes": "He was cheating and dishonest, clearly nervous", "decision": "not_advance"},
    )
    assert judged.status_code == 422
    for word in ("cheating", "dishonest", "nervous"):
        assert word in judged.json()["detail"]
    # Nothing of a refused note is saved, including the decision sent with it.
    assert db.scalar(select(ExamReview)) is None
    neutral = put(
        hr,
        f"/api/exam-sittings/{sid}/review",
        {"notes": "Left the exam page twice for about 40 s. Ask about it in the interview."},
    )
    assert neutral.status_code == 200 and neutral.json()["notes"].startswith("Left the exam page")
    bad_id = hr.post(
        f"/api/exam-sittings/{sid}/identity-review",
        {"result": "unclear", "note": "Looks suspicious and evasive"},
    )
    assert bad_id.status_code == 422 and "suspicious" in bad_id.json()["detail"]
    db.expire_all()
    assert db.scalar(select(ExamReview)).identity_result is None
    ok_id = hr.post(
        f"/api/exam-sittings/{sid}/identity-review",
        {"result": "unclear", "note": "The photo is blurred; the name on the ID cannot be read"},
    )
    assert ok_id.status_code == 200 and ok_id.json()["row"]["identity_result"] == "unclear"


def rtc(board: Any, interview_id: str, kind: str) -> None:
    board.send_json({"type": "rtc", "interview_id": interview_id, "data": {"kind": kind}})


def _watch_events(db: Any) -> list[tuple[str, dict[str, Any], str | None]]:
    db.expire_all()
    return [
        (e.action.removeprefix("exam.screen_watch_"), e.details, e.actor_id)
        for e in db.scalars(
            select(AuditEvent)
            .where(AuditEvent.action.like("exam.screen_watch_%"))
            .order_by(AuditEvent.seq)
        )
    ]


def test_every_screen_watch_is_audited_and_announced_to_the_candidate(app_client, hr, db):
    s, exam, row = ready(hr, app_client.app, safeguards={"screen_share": True})
    s.start()
    es = sitting(db)
    board_url = f"/api/ws/exam-board/{exam['id']}"
    with s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as cand:
        cand.send_json({"csrf": s.csrf})
        assert cand.receive_json()["type"] == "clock"
        with app_client.websocket_connect(board_url, headers={"origin": ORIGIN}) as board:
            board.send_json({"csrf": hr.csrf})
            peer = board.receive_json()["peer"]
            # Signalling without a watch is dropped: nothing reaches the candidate unaudited.
            board.send_json(
                {"type": "rtc", "interview_id": row["interview_id"], "data": {"kind": "ice"}}
            )
            board.send_json(
                {"type": "rtc", "interview_id": row["interview_id"], "data": {"kind": "watch"}}
            )
            msg = cand.receive_json()
            assert msg["type"] == "rtc" and msg["data"] == {"kind": "watch"} and msg["from"] == peer
            started = _watch_events(db)
            assert [k for k, _d, _a in started] == ["started"]
            assert started[0][1] == {"candidate_id": str(row["candidate_id"])}
            assert started[0][2] == hr.user["id"]
            # Asking again while already watching is not a second watch.
            board.send_json(
                {"type": "rtc", "interview_id": row["interview_id"], "data": {"kind": "watch"}}
            )
            assert cand.receive_json()["data"] == {"kind": "watch"}
            board.send_json(
                {"type": "rtc", "interview_id": row["interview_id"], "data": {"kind": "stop"}}
            )
            assert cand.receive_json()["data"] == {"kind": "stop"}
            events = _watch_events(db)
            assert [k for k, _d, _a in events] == ["started", "stopped"]
            assert events[1][1]["how"] == "examiner stopped"
            # A second watch, ended by the examiner's browser closing.
            board.send_json(
                {"type": "rtc", "interview_id": row["interview_id"], "data": {"kind": "watch"}}
            )
            assert cand.receive_json()["data"] == {"kind": "watch"}
        assert cand.receive_json()["data"] == {"kind": "stop"}
    events = _watch_events(db)
    assert [k for k, _d, _a in events] == ["started", "stopped", "started", "stopped"]
    assert events[3][1]["how"] == "examiner disconnected"
    assert all(a == hr.user["id"] for _k, _d, a in events)
    targets = {
        e.target_id
        for e in db.scalars(select(AuditEvent).where(AuditEvent.action.like("exam.screen_watch_%")))
    }
    assert targets == {str(es.id)}
    ok, _ = audit.verify_chain(db, es.org_id)
    assert ok


def test_a_watch_request_for_another_exams_candidate_is_ignored(app_client, hr, db):
    s, exam, row = ready(hr, app_client.app, safeguards={"screen_share": True})
    s.start()
    other_exam = make_exam(hr, n=1)
    with app_client.websocket_connect(
        f"/api/ws/exam-board/{other_exam['id']}", headers={"origin": ORIGIN}
    ) as board:
        board.send_json({"csrf": hr.csrf})
        board.receive_json()
        board.send_json(
            {"type": "rtc", "interview_id": row["interview_id"], "data": {"kind": "watch"}}
        )
        board.send_json(
            {"type": "rtc", "interview_id": str(uuid.uuid4()), "data": {"kind": "watch"}}
        )
    assert _watch_events(db) == []
    assert exam["id"] != other_exam["id"]


def board_reply(board: Any) -> dict[str, Any]:
    """The next message on the board socket that is not a pushed row."""
    for _ in range(10):
        msg = board.receive_json()
        if msg["type"] != "row":
            return dict(msg)
    raise AssertionError("no reply on the board socket")


def test_a_watch_is_refused_and_not_logged_when_no_screen_is_being_shared(app_client, hr, db):
    # Paused: the candidate stopped sharing, so there is nothing to watch.
    s, exam, row = ready(hr, app_client.app, safeguards={"screen_share": True})
    s.start()
    s.post("/api/candidate/exam/screen/stopped")
    with app_client.websocket_connect(
        f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
    ) as board:
        board.send_json({"csrf": hr.csrf})
        board.receive_json()
        rtc(board, row["interview_id"], "watch")
        assert board_reply(board) == {"type": "watch_refused", "interview_id": row["interview_id"]}
        # A stop without a watch writes nothing either.
        rtc(board, row["interview_id"], "stop")
    assert _watch_events(db) == []


def test_an_exam_without_screen_sharing_cannot_be_watched(app_client, hr, db):
    s, exam, row = ready(hr, app_client.app)
    s.start()
    with s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as cand:
        cand.send_json({"csrf": s.csrf})
        assert cand.receive_json()["type"] == "clock"
        with app_client.websocket_connect(
            f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
        ) as board:
            board.send_json({"csrf": hr.csrf})
            board.receive_json()
            rtc(board, row["interview_id"], "watch")
            assert board_reply(board)["type"] == "watch_refused"
        # Nothing reached the candidate's page: the next thing it hears is its own heartbeat.
        cand.send_json({"type": "hb"})
        assert cand.receive_json()["type"] == "clock"
    assert _watch_events(db) == []


def test_a_watch_whose_start_cannot_be_logged_does_not_happen(app_client, hr, db, monkeypatch):
    s, exam, row = ready(hr, app_client.app, safeguards={"screen_share": True})
    s.start()
    real = audit.record

    def failing(db_: Any, **kw: Any) -> Any:
        if kw.get("action") == "exam.screen_watch_started":
            raise RuntimeError("audit log unavailable")
        return real(db_, **kw)

    monkeypatch.setattr(audit, "record", failing)
    with s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as cand:
        cand.send_json({"csrf": s.csrf})
        assert cand.receive_json()["type"] == "clock"
        with app_client.websocket_connect(
            f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
        ) as board:
            board.send_json({"csrf": hr.csrf})
            board.receive_json()
            rtc(board, row["interview_id"], "watch")
            assert board_reply(board)["type"] == "watch_refused"
            rtc(board, row["interview_id"], "stop")
        cand.send_json({"type": "hb"})
        assert cand.receive_json()["type"] == "clock"
    # No start was saved, so there is no "stopped" entry without one, and nothing was sent.
    assert _watch_events(db) == []


def test_an_older_note_does_not_block_the_decision_but_is_checked_when_edited(app_client, hr, db):
    from app.models import ExamReview

    _exam, row = finished(hr, app_client.app, db, safeguards={"identity": True})
    sid = row["session_id"]
    # A note saved before the wording rule applied to exam notes.
    old = "Seemed nervous on the phone beforehand"
    db.add(ExamReview(session_id=uuid.UUID(sid), notes=old, identity_note=old))
    db.commit()
    url = f"/api/exam-sittings/{sid}/review"
    kept = put(hr, url, {"notes": old, "decision": "advance"})
    assert kept.status_code == 200 and kept.json()["decision"] == "advance"
    assert kept.json()["notes"] == old
    same_id = hr.post(
        f"/api/exam-sittings/{sid}/identity-review", {"result": "matches", "note": old}
    )
    assert same_id.status_code == 200
    # Editing the note brings it under the rule.
    edited = put(hr, url, {"notes": old + " and evasive", "decision": "hold"})
    assert edited.status_code == 422
    db.expire_all()
    assert db.scalar(select(ExamReview)).decision == "advance"
    cleaned = put(hr, url, {"notes": "Spoke quietly on the phone beforehand", "decision": "hold"})
    assert cleaned.status_code == 200 and cleaned.json()["decision"] == "hold"


def test_watch_audit_writes_never_run_on_the_servers_event_loop(app_client, hr, db, monkeypatch):
    """The audit write waits for a lock other activity in the organisation also takes. On
    the event loop that wait would stall every live interview and exam on the server."""
    import asyncio

    s, exam, row = ready(hr, app_client.app, safeguards={"screen_share": True})
    s.start()
    real = audit.record
    on_loop: dict[str, bool] = {}

    def spying(db_: Any, **kw: Any) -> Any:
        if str(kw.get("action", "")).startswith("exam.screen_watch_"):
            try:
                asyncio.get_running_loop()
                running = True
            except RuntimeError:
                running = False
            on_loop[f"{kw['action']} {kw.get('details', {}).get('how', '')}".strip()] = running
        return real(db_, **kw)

    monkeypatch.setattr(audit, "record", spying)
    with s.c.websocket_connect("/api/ws/exam", headers={"origin": ORIGIN}) as cand:
        cand.send_json({"csrf": s.csrf})
        cand.receive_json()
        with app_client.websocket_connect(
            f"/api/ws/exam-board/{exam['id']}", headers={"origin": ORIGIN}
        ) as board:
            board.send_json({"csrf": hr.csrf})
            board.receive_json()
            rtc(board, row["interview_id"], "watch")
            assert cand.receive_json()["data"] == {"kind": "watch"}
            rtc(board, row["interview_id"], "stop")
            assert cand.receive_json()["data"] == {"kind": "stop"}
            rtc(board, row["interview_id"], "watch")
            assert cand.receive_json()["data"] == {"kind": "watch"}
        assert cand.receive_json()["data"] == {"kind": "stop"}
    assert on_loop == {
        "exam.screen_watch_started": False,
        "exam.screen_watch_stopped examiner stopped": False,
        "exam.screen_watch_stopped examiner disconnected": False,
    }


# ------------------------------------------------------------------ truly simultaneous requests

ROUNDS = 15


def _together(*calls: Any) -> list[Any]:
    """Run the calls in separate threads, each with its own database connection, released
    at the same instant. Each call has already read the sitting before the release, which
    is the moment two overlapping requests are in. Returns what each returned or raised."""
    import threading

    from app.core.db import get_db

    gate = threading.Barrier(len(calls))
    out: list[Any] = [None] * len(calls)

    def run(i: int, call: Any) -> None:
        db = next(get_db())
        try:
            es = db.scalar(select(ExamSession).where(ExamSession.id == call[0]))
            assert es is not None
            _ = es.state, es.started_at, es.ended_at  # the read each request has made
            gate.wait(timeout=20)
            out[i] = call[1](db, es)
            db.commit()
        except Exception as exc:  # noqa: BLE001 (the outcome under test)
            db.rollback()
            out[i] = exc
        finally:
            db.close()

    threads = [threading.Thread(target=run, args=(i, c)) for i, c in enumerate(calls)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    assert not any(t.is_alive() for t in threads), "a request never finished"
    return out


def _many_ready(hr: Staff, app: Any, n: int, **exam_over: Any) -> list[Sitter]:
    exam = make_exam(hr, **exam_over)
    emails = [f"round{i}@example.org" for i in range(n)]
    invite(hr, exam, [add_candidate(hr, e, f"Round {i}") for i, e in enumerate(emails)])
    sitters = [Sitter(app, e) for e in emails]
    for s in sitters:
        s.to_ready()
    return sitters


def _session_of(db: Any, email: str) -> uuid.UUID:
    """The sitting opened by this candidate's link (by email, not by creation order, which
    can tie when sittings are created within the same instant)."""
    from app.models import Candidate, Interview

    sid = db.scalar(
        select(ExamSession.id)
        .join(Interview, Interview.id == ExamSession.interview_id)
        .join(Candidate, Candidate.id == Interview.candidate_id)
        .where(Candidate.email == email)
    )
    assert sid is not None
    return sid


def test_two_start_requests_at_the_same_moment_have_exactly_one_winner(app_client, hr, db):
    """Two Start requests that overlap for real: separate threads, separate database
    connections, both past the "ready" check, released together. Repeated 15 times."""
    from fastapi import HTTPException

    from app.models import Interview

    sitters = _many_ready(hr, app_client.app, ROUNDS)
    ids = [_session_of(db, s.email) for s in sitters]
    assert len(set(ids)) == ROUNDS

    def start(db_: Any, es: ExamSession) -> list[dict[str, Any]]:
        exam_runtime.start(db_, es, db_.get(Interview, es.interview_id))
        return list(es.served)

    for sid, sitter in zip(ids, sitters, strict=True):
        a, b = _together((sid, start), (sid, start))
        winners = [r for r in (a, b) if isinstance(r, list)]
        refused = [r for r in (a, b) if isinstance(r, HTTPException)]
        assert len(winners) == 1 and len(refused) == 1, (a, b)
        assert refused[0].status_code == 409
        db.expire_all()
        es = db.get(ExamSession, sid)
        # One paper (the winner's), one start time, one "active" transition.
        assert es.state == ExamState.ACTIVE and es.served == winners[0]
        assert es.started_at is not None and es.deadline_at is not None
        starts = [
            e
            for e in db.scalars(
                select(AuditEvent).where(
                    AuditEvent.action == "exam.state_changed", AuditEvent.target_id == str(sid)
                )
            )
            if e.details["to"] == "active"
        ]
        assert len(starts) == 1
        # The candidate's page gets that same paper, so answers match their questions.
        shown = sitter.get("/api/candidate/exam/paper").json()["questions"]
        assert len(shown) == len(es.served)
    ok, _ = audit.verify_chain(db, db.get(ExamSession, ids[0]).org_id)
    assert ok


def test_a_submit_at_the_same_moment_as_the_deadline_sweep_ends_the_sitting_once(
    app_client, hr, db
):
    """The candidate's Submit and the deadline sweep hit the same running sitting at the
    same instant, each on its own thread and connection. Repeated 15 times."""
    from app.models import ExamResult

    sitters = _many_ready(hr, app_client.app, ROUNDS)
    for s in sitters:
        paper = s.start()
        s.answer(0, right(paper, 0))
    ids = [_session_of(db, s.email) for s in sitters]
    assert len(set(ids)) == ROUNDS
    # Every deadline has just passed, so the sweep will end each sitting it reaches.
    for es in db.scalars(select(ExamSession)):
        es.deadline_at = utcnow() - timedelta(seconds=1)
    db.commit()

    def submit(db_: Any, es: ExamSession) -> str:
        # What the submit route does once the request is past its own deadline check.
        exam_runtime.finish(db_, es, ExamState.SUBMITTED)
        return "submit"

    def sweep(db_: Any, es: ExamSession) -> str:
        # What the scheduled sweep does for each running sitting.
        exam_runtime.enforce(db_, es)
        return "sweep"

    for sid in ids:
        a, b = _together((sid, submit), (sid, sweep))
        assert {a, b} == {"submit", "sweep"}, (a, b)  # neither request errored
        db.expire_all()
        es = db.get(ExamSession, sid)
        assert es.state == ExamState.COMPLETED and es.ended_at is not None
        results = db.scalars(select(ExamResult).where(ExamResult.session_id == sid)).all()
        assert len(results) == 1 and results[0].correct == 1
        receipts = db.scalars(
            select(EmailMessage).where(
                EmailMessage.interview_id == es.interview_id,
                EmailMessage.template == "exam_received",
            )
        ).all()
        assert len(receipts) == 1
        ends = [
            e.details["to"]
            for e in db.scalars(
                select(AuditEvent)
                .where(AuditEvent.action == "exam.state_changed", AuditEvent.target_id == str(sid))
                .order_by(AuditEvent.seq)
            )
        ][-2:]
        # Ended once, by whichever request won, then marked once.
        assert ends in (["submitted", "completed"], ["expired", "completed"])
        assert (es.submitted_at is not None) == (ends[0] == "submitted")
    ok, _ = audit.verify_chain(db, db.get(ExamSession, ids[0]).org_id)
    assert ok


# ------------------------------------------------------------------ the last instant


def test_an_answer_is_refused_once_the_deadline_has_passed_even_if_read_before(app_client, hr, db):
    """The answer request read the sitting while it was running; by the time it saves,
    the deadline has passed. The save re-reads the sitting and is refused."""
    from app.core.db import get_db

    s, _exam, _row = ready(hr, app_client.app)
    paper = s.start()
    sid = db.scalar(select(ExamSession)).id
    a = next(get_db())
    try:
        es_a = a.get(ExamSession, sid)
        exam_runtime.require_running(a, es_a)  # passes: still running
        # Meanwhile the deadline passes (written by another connection).
        db.expire_all()
        es = db.get(ExamSession, sid)
        es.deadline_at = utcnow() - timedelta(seconds=1)
        db.commit()
        with pytest.raises(Exception) as err:
            exam_runtime.save_answer(a, es_a, 0, right(paper, 0), uuid.uuid4().hex, None)
        assert getattr(err.value, "status_code", None) == 409
    finally:
        a.rollback()
        a.close()


@pytest.mark.skipif(not IS_PG, reason="row locks need PostgreSQL")
def test_an_answer_saved_as_the_sitting_ends_is_scored(app_client, hr, db):
    """A save in progress while the sitting is ended (deadline sweep or hand-in): the end
    waits for the save, then marks it, so what the report shows is what is scored."""
    import threading

    from sqlalchemy import text

    from app.core.db import get_db
    from app.models import ExamResult

    s, _exam, _row = ready(hr, app_client.app)
    paper = s.start()
    sid = db.scalar(select(ExamSession)).id
    a = next(get_db())
    b = next(get_db())
    done = threading.Event()
    errors: list[BaseException] = []

    def end_it() -> None:
        try:
            b.execute(text("SET lock_timeout = '20s'"))
            exam_runtime.finish(b, b.get(ExamSession, sid), ExamState.SUBMITTED)
            b.commit()
        except BaseException as exc:  # noqa: BLE001 (reported below)
            errors.append(exc)
        finally:
            done.set()

    try:
        es_a = a.get(ExamSession, sid)
        exam_runtime.require_running(a, es_a)
        exam_runtime.save_answer(a, es_a, 0, right(paper, 0), uuid.uuid4().hex, None)
        a.flush()  # the save holds the sitting's row
        t = threading.Thread(target=end_it)
        t.start()
        # The end must wait for the save rather than mark without it.
        assert not done.wait(1.5)
        a.commit()
        t.join(30)
        assert not errors, errors
    finally:
        a.close()
        b.close()
    db.expire_all()
    res = db.scalar(select(ExamResult).where(ExamResult.session_id == sid))
    assert res is not None and res.correct == 1
    rep = hr.get(f"/api/exam-sittings/{sid}").json()
    assert rep["result"]["correct"] == 1
    assert rep["questions"][0]["chosen"] == rep["questions"][0]["correct"]
