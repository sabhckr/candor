"""Email delivery through the job queue.

A provider interface with three backends: SMTP (production), a file outbox (development and
tests: one JSON file per message, which tests read) and the console. Emails are sent by the
`email.send` job with retries. One-time links are created by the job at the moment of
sending and exist only in the outgoing message: the database holds digests, never links.
"""

from __future__ import annotations

import json
import logging
import smtplib
import ssl
import uuid
from dataclasses import asdict, dataclass
from datetime import timedelta
from email.message import EmailMessage as MimeMessage
from email.utils import formatdate, make_msgid
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlsplit

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.db import as_utc, utcnow
from app.core.security import new_token, token_digest
from app.models import ApprovalToken, EmailMessage, Exam, Interview, User
from app.models.enums import ActorType, EmailStatus
from app.services import audit, jobs
from app.services.interviews import TERMINAL, issue_invitation

log = logging.getLogger("candor.email")


@dataclass
class OutgoingEmail:
    to: str
    subject: str
    text: str
    sender: str


class RecipientRefused(Exception):
    """The mail server refused this address. Retrying will not help."""


class Provider(Protocol):
    def send(self, msg: OutgoingEmail) -> None: ...


class FileProvider:
    def __init__(self, directory: str) -> None:
        self.dir = Path(directory)

    def send(self, msg: OutgoingEmail) -> None:
        self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        name = f"{utcnow().strftime('%Y%m%dT%H%M%S%f')}-{uuid.uuid4().hex[:8]}.json"
        tmp = self.dir / (name + ".part")
        tmp.write_text(json.dumps(asdict(msg), indent=2), encoding="utf-8")
        tmp.replace(self.dir / name)


class ConsoleProvider:
    def send(self, msg: OutgoingEmail) -> None:
        print(f"--- email to {msg.to}: {msg.subject}\n{msg.text}\n---")  # noqa: T201


class SmtpProvider:
    def send(self, msg: OutgoingEmail) -> None:
        s = get_settings()
        if not s.smtp_host:
            raise RuntimeError("SMTP is not configured")
        # Named here, or Python looks up this computer's own name for the message id and again
        # for the connection. That can take 5 seconds each time: long enough that people
        # pressed "send" again.
        helo = urlsplit(s.public_web_url).hostname or "localhost"
        mime = MimeMessage()
        mime["From"] = msg.sender
        mime["To"] = msg.to
        mime["Subject"] = msg.subject
        mime["Date"] = formatdate(localtime=False)
        mime["Message-ID"] = make_msgid(domain=helo)
        mime.set_content(msg.text)
        context = ssl.create_default_context()
        client: smtplib.SMTP
        if s.smtp_security == "ssl":
            client = smtplib.SMTP_SSL(
                s.smtp_host, s.smtp_port, local_hostname=helo, timeout=20, context=context
            )
        else:
            client = smtplib.SMTP(s.smtp_host, s.smtp_port, local_hostname=helo, timeout=20)
        try:
            if s.smtp_security == "starttls":
                client.starttls(context=context)
            if s.smtp_username and s.smtp_password:
                client.login(s.smtp_username, s.smtp_password.get_secret_value())
            try:
                client.send_message(mime)
            except smtplib.SMTPRecipientsRefused as exc:
                raise RecipientRefused(str(exc)[:200]) from exc
        finally:
            # Only closes the connection. A failed goodbye after the server has accepted the
            # email is not a failure to send: raising it would send the email again.
            client.close()


def get_provider() -> Provider:
    s = get_settings()
    if s.email_backend == "smtp":
        return SmtpProvider()
    if s.email_backend == "console":
        return ConsoleProvider()
    return FileProvider(s.email_outbox_dir)


# ------------------------------------------------------------------ templates
#
# Plain text, plain words. Every template names the organisation and the purpose, and none
# asks for a password. The wording test in tests/test_exam_wording.py runs these through
# the guardrail.

NO_MAILBOX_ACCESS = "Candor will never ask for your email password or for access to your mailbox."


def invitation_text(
    *, name: str, org: str, exam: str, role: str, minutes: int, url: str, days: int
) -> tuple[str, str]:
    subject = f"{org}: your invitation to the {exam}"
    text = (
        f"Hello {name},\n\n"
        f'{org} invites you to take a written exam, "{exam}", as part of your application '
        f"for {role}. The exam is taken online and has a time limit of {minutes} minutes.\n\n"
        f"Open your private link to read what the exam involves and what is recorded. "
        f"Nothing starts until you have read the conditions and agreed, and you can decline "
        f"and ask for another arrangement instead.\n\n"
        f"{url}\n\n"
        f"This link is for you only. It expires in {days} days.\n"
        f"{NO_MAILBOX_ACCESS}\n\n"
        f"If you did not apply to {org}, you can ignore this email.\n"
    )
    return subject, text


def approval_text(*, name: str, org: str, exam: str, url: str, minutes: int) -> tuple[str, str]:
    subject = f"Please confirm your {exam}"
    text = (
        f"Hello {name},\n\n"
        f'You are about to start "{exam}" for {org}. To confirm that it is you, open the '
        f"link below. It shows the conditions of the exam again and an Approve button.\n\n"
        f"{url}\n\n"
        f"This link works once and expires in {minutes} minutes.\n"
        f"{NO_MAILBOX_ACCESS}\n\n"
        f"If you did not expect this email, you can ignore it. Nothing will start.\n"
    )
    return subject, text


def received_text(*, name: str, org: str, exam: str) -> tuple[str, str]:
    subject = f"Your {exam} was received"
    text = (
        f"Hello {name},\n\n"
        f'Your exam "{exam}" for {org} was received. All monitoring for this exam has '
        f"stopped.\n\n"
        f"{org} will review the results and contact you. You can open your invitation link "
        f"again to see what you agreed to, or to ask for a copy or deletion of your data.\n"
    )
    return subject, text


# ------------------------------------------------------------------ queueing and sending


RESEND_AFTER = timedelta(seconds=60)


def refuse_if_just_sent(db: Session, interview_id: uuid.UUID, template: str) -> None:
    """One request, one email: a second press within a minute is refused with the reason,
    because a second email would also stop the link in the first one working."""
    # Two presses at the same moment are checked one after the other. `key_share` lets this
    # pass while an email is being sent (its new link refers to the same interview row).
    db.execute(
        select(Interview.id).where(Interview.id == interview_id).with_for_update(key_share=True)
    )
    last = latest_email(db, interview_id, template)
    if last is None or last.status not in (EmailStatus.QUEUED, EmailStatus.SENT):
        return
    # `_send` holds the email's row while it talks to the mail server: a locked row means
    # the email is going out right now. Otherwise it stays ours until the caller commits.
    being_sent = (
        db.scalar(
            select(EmailMessage.id)
            .where(EmailMessage.id == last.id)
            .with_for_update(skip_locked=True)
        )
        is None
    )
    # An email that had to wait counts from when it was sent, not from when it was asked for.
    since = as_utc(last.sent_at or last.created_at)
    if being_sent or utcnow() - since < RESEND_AFTER:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "an email was sent less than a minute ago. Check the inbox and the spam folder "
            "before asking for another",
        )


def queue_email(
    db: Session,
    *,
    interview: Interview,
    template: str,
    created_by: uuid.UUID | None = None,
) -> EmailMessage:
    """Record an email and queue its delivery. The caller commits. An earlier email of the
    same kind that is still waiting to be sent (or to be tried again) is dropped, so only
    this one goes out."""
    for waiting in db.scalars(
        select(EmailMessage).where(
            EmailMessage.interview_id == interview.id,
            EmailMessage.template == template,
            EmailMessage.status == EmailStatus.QUEUED,
        )
    ):
        waiting.status, waiting.error = EmailStatus.FAILED, "replaced by a newer email"
    em = EmailMessage(
        org_id=interview.org_id,
        interview_id=interview.id,
        template=template,
        to_email=interview.candidate.email,
        created_by=created_by,
    )
    db.add(em)
    db.flush()
    jobs.enqueue(db, "email.send", {"email_id": str(em.id)})
    return em


def issue_approval_token(db: Session, iv: Interview) -> str:
    """A fresh one-time approval token for this candidate and this sitting. Earlier unused
    tokens for the sitting stop working, so only the newest email's link is live."""
    now = utcnow()
    for old in db.scalars(
        select(ApprovalToken).where(
            ApprovalToken.interview_id == iv.id,
            ApprovalToken.used_at.is_(None),
            ApprovalToken.superseded_at.is_(None),
        )
    ):
        old.superseded_at = now
    token = new_token()
    db.add(
        ApprovalToken(
            interview_id=iv.id,
            candidate_id=iv.candidate_id,
            token_hash=token_digest(token),
            expires_at=now + timedelta(minutes=get_settings().approval_link_minutes),
        )
    )
    db.flush()
    return token


def _compose(db: Session, em: EmailMessage, iv: Interview) -> tuple[str, str]:
    s = get_settings()
    base = s.public_web_url.rstrip("/")
    exam = db.get(Exam, iv.exam_id) if iv.exam_id else None
    exam_title = exam.title if exam else iv.job.title
    name, org = iv.candidate.full_name, iv.org.name
    if em.template == "exam_invitation":
        actor = db.get(User, em.created_by) if em.created_by else None
        if actor is None:
            raise RuntimeError("an invitation email needs the staff member who sent it")
        _inv, token = issue_invitation(db, iv, actor)
        return invitation_text(
            name=name,
            org=org,
            exam=exam_title,
            role=iv.job.title,
            minutes=iv.duration_minutes,
            url=f"{base}/join#{token}",
            days=s.invitation_valid_days,
        )
    if em.template == "exam_approval":
        token = issue_approval_token(db, iv)
        return approval_text(
            name=name,
            org=org,
            exam=exam_title,
            url=f"{base}/join/approve#{token}",
            minutes=s.approval_link_minutes,
        )
    if em.template == "exam_received":
        return received_text(name=name, org=org, exam=exam_title)
    raise RuntimeError(f"unknown email template {em.template!r}")


@jobs.handler("email.send")
def _send(db: Session, payload: dict[str, Any], attempt: int, max_attempts: int) -> None:
    # Locked until it is sent and recorded, so a newer request cannot replace it half-way.
    em = db.get(EmailMessage, uuid.UUID(payload["email_id"]), with_for_update=True)
    if em is None or em.status != EmailStatus.QUEUED:
        return
    iv = db.get(Interview, em.interview_id) if em.interview_id else None
    if iv is None or iv.candidate.erased_at is not None:
        em.status, em.error = EmailStatus.FAILED, "the assessment no longer exists"
        return
    if em.template != "exam_received" and iv.status in TERMINAL:
        em.status, em.error = EmailStatus.FAILED, "the assessment is closed"
        return
    em.attempts = attempt
    try:
        subject, text = _compose(db, em, iv)
        em.subject = subject[:300]
        get_provider().send(
            OutgoingEmail(
                to=em.to_email, subject=subject, text=text, sender=get_settings().email_from
            )
        )
    except RecipientRefused as exc:
        db.rollback()
        _finish(db, em.id, EmailStatus.BOUNCED, str(exc), attempt)
        return
    except Exception as exc:
        db.rollback()
        final = attempt >= max_attempts
        _finish(
            db,
            em.id,
            EmailStatus.FAILED if final else EmailStatus.QUEUED,
            f"{type(exc).__name__}: {exc}",
            attempt,
        )
        if final:
            return
        raise
    em.status = EmailStatus.SENT
    em.sent_at = utcnow()
    em.error = None
    audit.record(
        db,
        org_id=em.org_id,
        actor_type=ActorType.SYSTEM,
        actor_id=None,
        action="email.sent",
        target_type="interview",
        target_id=iv.id,
        details={"template": em.template, "email_id": str(em.id)},
    )


def _finish(
    db: Session, email_id: uuid.UUID, status: EmailStatus, error: str, attempt: int
) -> None:
    em = db.get(EmailMessage, email_id)
    if em is None:
        return
    em.status = status
    em.error = error[:300]
    em.attempts = attempt
    if status in (EmailStatus.BOUNCED, EmailStatus.FAILED):
        audit.record(
            db,
            org_id=em.org_id,
            actor_type=ActorType.SYSTEM,
            actor_id=None,
            action=f"email.{status}",
            target_type="interview",
            target_id=em.interview_id,
            details={"template": em.template, "email_id": str(em.id)},
        )
    db.commit()


def latest_email(
    db: Session, interview_id: uuid.UUID, template: str | None = None
) -> EmailMessage | None:
    stmt = select(EmailMessage).where(EmailMessage.interview_id == interview_id)
    if template:
        stmt = stmt.where(EmailMessage.template == template)
    return db.scalar(stmt.order_by(EmailMessage.created_at.desc(), EmailMessage.id.desc()).limit(1))
