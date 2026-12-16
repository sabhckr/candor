"""Operator CLI.

    candor bootstrap --org "Acme" --slug acme --email admin@acme.example --name "Ada Admin"

The password is read from the terminal (or CANDOR_BOOTSTRAP_PASSWORD for automation);
it is never accepted as a command-line argument, where it would land in shell history.
"""

from __future__ import annotations

import argparse
import getpass
import os
import sys

from sqlalchemy import select

from app.core.db import get_db
from app.core.security import MIN_PASSWORD_LENGTH, hash_password
from app.models import Organization, User
from app.models.enums import ActorType, Role
from app.services import audit
from app.services.notice import ensure_current_notice


def _password() -> str:
    pw = os.environ.get("CANDOR_BOOTSTRAP_PASSWORD")
    if pw is None:
        pw = getpass.getpass("Admin password: ")
        if getpass.getpass("Repeat password: ") != pw:
            sys.exit("passwords do not match")
    if len(pw) < MIN_PASSWORD_LENGTH:
        sys.exit(f"password must be at least {MIN_PASSWORD_LENGTH} characters")
    return pw


def bootstrap(args: argparse.Namespace) -> None:
    db = next(get_db())
    ensure_current_notice(db)
    if db.scalar(select(Organization).where(Organization.slug == args.slug)):
        sys.exit(f"organisation {args.slug!r} already exists")
    if db.scalar(select(User).where(User.email == args.email.lower())):
        sys.exit(f"user {args.email!r} already exists")
    org = Organization(name=args.org, slug=args.slug)
    db.add(org)
    db.flush()
    user = User(
        org_id=org.id,
        email=args.email.lower(),
        full_name=args.name,
        role=Role.ORG_ADMIN,
        password_hash=hash_password(_password()),
    )
    db.add(user)
    db.flush()
    audit.record(
        db,
        org_id=org.id,
        actor_type=ActorType.SYSTEM,
        actor_id=None,
        action="org.bootstrapped",
        target_type="user",
        target_id=user.id,
    )
    db.commit()
    print(f"created organisation {org.slug} and admin {user.email}")


def verify_audit(args: argparse.Namespace) -> None:
    db = next(get_db())
    org = db.scalar(select(Organization).where(Organization.slug == args.slug))
    if org is None:
        sys.exit("unknown organisation")
    ok, bad = audit.verify_chain(db, org.id)
    print("audit chain ok" if ok else f"audit chain BROKEN at seq {bad}")
    sys.exit(0 if ok else 1)


def worker(args: argparse.Namespace) -> None:
    """Run background jobs (emails, exam expiry, evidence deletion) in this process. Use it
    with CANDOR_JOBS_INLINE=false on the API; note that a separate worker cannot reach the
    API's in-memory live bus, so board updates for job-driven changes arrive on the next
    poll until the Redis event bus lands."""
    from app.services import jobs

    print("candor worker: running (Ctrl+C to stop)")
    try:
        jobs.work_forever()
    except KeyboardInterrupt:
        print("stopped")


def purge_evidence(args: argparse.Namespace) -> None:
    from app.services import evidence

    db = next(get_db())
    n = evidence.purge_expired(db)
    db.commit()
    print(f"deleted {n} snapshot and identity-photo files past the retention period")


def main() -> None:
    p = argparse.ArgumentParser(prog="candor")
    sub = p.add_subparsers(required=True)
    b = sub.add_parser("bootstrap", help="create an organisation and its first admin")
    b.add_argument("--org", required=True)
    b.add_argument("--slug", required=True)
    b.add_argument("--email", required=True)
    b.add_argument("--name", required=True)
    b.set_defaults(fn=bootstrap)
    v = sub.add_parser("verify-audit", help="verify an organisation's audit hash chain")
    v.add_argument("--slug", required=True)
    v.set_defaults(fn=verify_audit)
    w = sub.add_parser("worker", help="run background jobs in a process of their own")
    w.set_defaults(fn=worker)
    e = sub.add_parser("purge-evidence", help="delete snapshots and ID photos past retention now")
    e.set_defaults(fn=purge_evidence)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
