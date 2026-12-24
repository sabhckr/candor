"""Helpers for exam tests: build an exam, invite candidates, read the email outbox and walk
a candidate through the onboarding steps."""

from __future__ import annotations

import json
import os
import re
import uuid
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.services import jobs
from tests.conftest import ORIGIN, Staff

JPEG = b"\xff\xd8\xff\xe0" + b"candor-test-image" * 40
OUTBOX = Path(os.environ["CANDOR_EMAIL_OUTBOX_DIR"])
LINK = re.compile(r"http://localhost:3000/join(?:/approve)?#([A-Za-z0-9_-]+)")
GOOD_DEVICE: dict[str, Any] = {
    "browser": {"fullscreen": True, "display_capture": True, "secure_context": True},
    "network": {"status": "ok", "rtt_ms": 40},
}


def clear_outbox() -> None:
    if OUTBOX.is_dir():
        for f in OUTBOX.glob("*.json"):
            f.unlink()


def outbox(to: str | None = None) -> list[dict[str, Any]]:
    if not OUTBOX.is_dir():
        return []
    msgs = [json.loads(f.read_text()) for f in sorted(OUTBOX.glob("*.json"))]
    return [m for m in msgs if to is None or m["to"] == to]


def token_in(msg: dict[str, Any]) -> str:
    m = LINK.search(msg["text"])
    assert m, msg["text"]
    return m.group(1)


def put(staff: Staff, url: str, json: Any) -> Any:
    return staff.c.put(url, json=json, headers={"x-csrf-token": staff.csrf, "origin": ORIGIN})


def written_question(n: int = 1, **over: Any) -> dict[str, Any]:
    return {
        "topic": "PHP",
        "kind": "written",
        "stem": f"Explain, in your own words, what a prepared statement does ({n}).",
        "guidance": "Look for: the query and the data are sent apart.",
        "marks": 5,
        **over,
    }


def make_exam(
    hr: Staff, n: int = 4, written: int = 0, seconds: int | None = None, **over: Any
) -> dict[str, Any]:
    """`n` choice questions, then `written` written ones, in that order. `seconds` gives
    every question its own time to answer."""
    job = hr.post("/api/jobs", {"title": "Backend Developer"}).json()["id"]
    ids = []
    for i in range(n):
        q = hr.post(
            "/api/questions",
            {
                "topic": "PHP" if i % 2 == 0 else "Databases",
                "stem": f"Question {i}?",
                "options": ["right", "wrong one", "wrong two", "wrong three"],
                "correct_index": 0,
                "marks": 2,
                "time_limit_seconds": seconds,
            },
        )
        assert q.status_code == 201, q.text
        ids.append(q.json()["id"])
    for i in range(written):
        q = hr.post("/api/questions", {**written_question(i), "time_limit_seconds": seconds})
        assert q.status_code == 201, q.text
        ids.append(q.json()["id"])
    safeguards = {
        "fullscreen": False,
        "copy_block": False,
        "watermark": False,
        "email_approval": False,
        **over.pop("safeguards", {}),
    }
    body = {
        "title": "Backend Developer test",
        "job_id": job,
        "duration_minutes": 30,
        "question_ids": ids,
        "safeguards": safeguards,
        **over,
    }
    r = hr.post("/api/exams", body)
    assert r.status_code == 201, r.text
    return dict(r.json())


def add_candidate(hr: Staff, email: str = "sam@example.org", name: str = "Sam Rivera") -> str:
    r = hr.post("/api/candidates", {"full_name": name, "email": email})
    assert r.status_code == 201, r.text
    return str(r.json()["id"])


def invite(hr: Staff, exam: dict[str, Any], candidate_ids: list[str]) -> list[dict[str, Any]]:
    r = hr.post(f"/api/exams/{exam['id']}/assign", {"candidate_ids": candidate_ids})
    assert r.status_code == 200, r.text
    jobs.run_due()
    return list(hr.get(f"/api/exams/{exam['id']}/sittings").json())


class Sitter:
    """A candidate's browser, opened from the link in their invitation email."""

    def __init__(self, app: Any, email: str) -> None:
        self.email = email
        self.c = TestClient(app)
        msg = [m for m in outbox(email) if "/join#" in m["text"]][-1]
        r = self.c.post("/api/candidate/session", json={"token": token_in(msg)})
        assert r.status_code == 200, r.text
        self.csrf = r.json()["csrf_token"]

    def _h(self) -> dict[str, str]:
        return {"x-csrf-token": self.csrf, "origin": ORIGIN}

    def get(self, url: str) -> Any:
        return self.c.get(url)

    def post(self, url: str, json: Any = None) -> Any:
        return self.c.post(url, json=json, headers=self._h())

    def image(self, url: str, data: bytes = JPEG) -> Any:
        return self.c.post(url, content=data, headers={**self._h(), "content-type": "image/jpeg"})

    def portal(self) -> dict[str, Any]:
        r = self.get("/api/candidate/exam")
        assert r.status_code == 200, r.text
        return dict(r.json())

    def state(self) -> str:
        return str(self.portal()["state"])

    def consent(self, agree: bool = True) -> Any:
        n = self.get("/api/candidate/notice").json()
        return self.post(
            "/api/candidate/consent",
            {"notice_version": n["version"], "notice_sha256": n["sha256"], "agree": agree},
        )

    def approve(self) -> Any:
        jobs.run_due()
        msg = [m for m in outbox(self.email) if "/join/approve#" in m["text"]][-1]
        return self.c.post(
            "/api/public/exam-approval/approve",
            json={"token": token_in(msg)},
            headers={"origin": ORIGIN},
        )

    def to_ready(self) -> None:
        """Agree and complete whichever onboarding steps this exam uses."""
        self.portal()
        assert self.consent().status_code == 201
        for _ in range(6):
            st = self.state()
            if st == "awaiting_authorization":
                assert self.approve().status_code == 200
            elif st == "identity":
                assert self.image("/api/candidate/exam/identity").status_code == 200
            elif st == "device_check":
                d = dict(GOOD_DEVICE)
                sg = self.portal()["safeguards"]
                if sg["camera_evidence"] != "none" or sg.get("group_room"):
                    d["camera"] = {"status": "ok"}
                if sg.get("group_room"):
                    d["microphone"] = {"status": "ok"}
                assert self.post("/api/candidate/exam/device-check", d).status_code == 200
            elif st == "screen_share":
                r = self.post("/api/candidate/exam/screen", {"surface": "monitor"})
                assert r.status_code == 200, r.text
            else:
                break
        assert self.state() == "ready"

    def start(self) -> dict[str, Any]:
        r = self.post("/api/candidate/exam/start")
        assert r.status_code == 200, r.text
        return dict(r.json())

    def answer(self, position: int, option: int | None, event_id: str | None = None) -> Any:
        return self.post(
            "/api/candidate/exam/answers",
            {"position": position, "option": option, "event_id": event_id or uuid.uuid4().hex},
        )

    def write(self, position: int, text: str | None, event_id: str | None = None) -> Any:
        return self.post(
            "/api/candidate/exam/answers",
            {"position": position, "text": text, "event_id": event_id or uuid.uuid4().hex},
        )

    def event(self, type_: str, event_id: str | None = None, **details: int) -> Any:
        return self.post(
            "/api/candidate/exam/events",
            {
                "events": [
                    {"type": type_, "event_id": event_id or uuid.uuid4().hex, "details": details}
                ]
            },
        )
