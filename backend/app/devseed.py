"""Development seed: a clearly labelled SAMPLE organisation for local testing.

    CANDOR_DEV_PASSWORD=... python -m app.devseed

Refuses to run when CANDOR_ENVIRONMENT=production. All seeded people and roles are
fictional and named as sample data so they are never mistaken for real records.
"""

from __future__ import annotations

import os
import sys

from sqlalchemy import select

from app.core.config import get_settings
from app.core.db import get_db
from app.core.security import MIN_PASSWORD_LENGTH, hash_password
from app.models import Candidate, Competency, Job, Organization, User
from app.models.enums import ActorType, Role
from app.services import audit
from app.services.notice import ensure_current_notice

SLUG = "sample"
STAFF = [
    ("admin@sample.candor.test", "Avery Admin (sample)", Role.ORG_ADMIN),
    ("hr@sample.candor.test", "Harper HR (sample)", Role.HR_MANAGER),
    ("interviewer@sample.candor.test", "Indra Interviewer (sample)", Role.INTERVIEWER),
]


def main() -> None:
    if get_settings().environment == "production":
        sys.exit("refusing to seed sample data in production")
    password = os.environ.get("CANDOR_DEV_PASSWORD", "")
    if len(password) < MIN_PASSWORD_LENGTH:
        sys.exit(f"set CANDOR_DEV_PASSWORD (>= {MIN_PASSWORD_LENGTH} chars)")
    db = next(get_db())
    ensure_current_notice(db)
    if db.scalar(select(Organization).where(Organization.slug == SLUG)):
        print("sample organisation already exists")
        return
    org = Organization(name="Sample Co (demo data)", slug=SLUG)
    db.add(org)
    db.flush()
    users = []
    for email, name, role in STAFF:
        u = User(
            org_id=org.id,
            email=email,
            full_name=name,
            role=role,
            password_hash=hash_password(password),
        )
        db.add(u)
        users.append(u)
    db.flush()
    db.add(
        Job(
            org_id=org.id,
            title="Platform Engineer (sample)",
            department="Engineering",
            description="Sample role for local testing.",
            requirements=["Experience operating PostgreSQL", "Python web services"],
            created_by=users[1].id,
            competencies=[
                Competency(name="System design", weight=3, position=0),
                Competency(name="Collaboration", weight=2, position=1),
            ],
        )
    )
    db.add(Candidate(org_id=org.id, full_name="Sam Sample", email="sam@sample.candor.test"))
    audit.record(
        db,
        org_id=org.id,
        actor_type=ActorType.SYSTEM,
        actor_id=None,
        action="org.sample_seeded",
    )
    db.commit()
    print("seeded sample organisation; staff emails:")
    for email, _, role in STAFF:
        print(f"  {email}  ({role})")


if __name__ == "__main__":
    main()
