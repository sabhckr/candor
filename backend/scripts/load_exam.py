#!/usr/bin/env python3
"""Load test: N candidates take one exam at the same time, uploading snapshots.

Runs against a live Candor API (never the production one). It signs in as an HR user,
builds a small exam with snapshots on, creates N candidates, hands each a private link and
then drives every candidate through the whole sitting concurrently: open link, agree,
device check, start, answer every question (with a heartbeat and one snapshot), submit.
It prints latency percentiles per step and how many requests failed.

    python scripts/load_exam.py --base http://127.0.0.1:8000 --origin http://localhost:3100 \\
        --email hr@example.org --candidates 50

The password is read from CANDOR_LOAD_PASSWORD. Start the API for the test with
CANDOR_CANDIDATE_TOKEN_RATE_LIMIT_PER_MINUTE and CANDOR_LOGIN_RATE_LIMIT_PER_MINUTE raised
(all candidates come from one address here, which the per-address limits would stop).
"""

from __future__ import annotations

import argparse
import asyncio
import os
import statistics
import sys
import time
import uuid
from collections import defaultdict
from typing import Any

import httpx

JPEG = b"\xff\xd8\xff\xe0" + os.urandom(40_000)  # the size of a small webcam still
DEVICE = {
    "browser": {"fullscreen": True, "display_capture": True, "secure_context": True},
    "network": {"status": "ok", "rtt_ms": 30},
    "camera": {"status": "ok"},
}


class Stats:
    def __init__(self) -> None:
        self.ms: dict[str, list[float]] = defaultdict(list)
        self.errors: dict[str, int] = defaultdict(int)

    async def call(
        self, step: str, coro: Any, ok: tuple[int, ...] = (200, 201, 204)
    ) -> httpx.Response:
        t = time.perf_counter()
        r: httpx.Response = await coro
        self.ms[step].append((time.perf_counter() - t) * 1000)
        if r.status_code not in ok:
            self.errors[f"{step} -> {r.status_code}"] += 1
        return r

    def report(self) -> None:
        print(f"{'step':<16}{'n':>6}{'p50 ms':>10}{'p95 ms':>10}{'max ms':>10}")
        for step, values in self.ms.items():
            values.sort()
            p95 = values[min(len(values) - 1, int(len(values) * 0.95))]
            print(
                f"{step:<16}{len(values):>6}{statistics.median(values):>10.0f}{p95:>10.0f}{values[-1]:>10.0f}"
            )
        total = sum(self.errors.values())
        print(f"failed requests: {total}")
        for what, n in sorted(self.errors.items()):
            print(f"  {what}: {n}")


async def setup(
    args: argparse.Namespace,
) -> tuple[httpx.AsyncClient, dict[str, str], str, list[str]]:
    hr = httpx.AsyncClient(base_url=args.base, timeout=60)
    r = await hr.post(
        "/api/auth/login",
        json={"email": args.email, "password": os.environ["CANDOR_LOAD_PASSWORD"]},
        headers={"origin": args.origin},
    )
    r.raise_for_status()
    h = {"x-csrf-token": r.json()["csrf_token"], "origin": args.origin}
    tag = uuid.uuid4().hex[:8]
    job = (await hr.post("/api/jobs", json={"title": f"Load test {tag}"}, headers=h)).json()["id"]
    qids = []
    for i in range(args.questions):
        q = await hr.post(
            "/api/questions",
            json={
                "topic": f"load-{tag}",
                "stem": f"Load question {i}?",
                "options": ["a", "b", "c", "d"],
                "correct_index": i % 4,
            },
            headers=h,
        )
        qids.append(q.json()["id"])
    exam = await hr.post(
        "/api/exams",
        json={
            "title": f"Load test {tag}",
            "job_id": job,
            "duration_minutes": 30,
            "question_ids": qids,
            "safeguards": {
                "email_approval": False,
                "fullscreen": True,
                "camera_evidence": "snapshots",
                "snapshot_interval_s": 60,
            },
        },
        headers=h,
    )
    exam.raise_for_status()
    exam_id = exam.json()["id"]
    cands = []
    for i in range(args.candidates):
        c = await hr.post(
            "/api/candidates",
            json={"full_name": f"Load {i}", "email": f"load-{tag}-{i}@example.org"},
            headers=h,
        )
        cands.append(c.json()["id"])
    a = await hr.post(
        f"/api/exams/{exam_id}/assign",
        json={"candidate_ids": cands, "send_invitations": False},
        headers=h,
    )
    a.raise_for_status()
    rows = (await hr.get(f"/api/exams/{exam_id}/sittings")).json()
    links = []
    for row in rows:
        link = await hr.post(f"/api/exam-sittings/{row['session_id']}/link", headers=h)
        links.append(link.json()["url"].split("#", 1)[1])
    return hr, h, exam_id, links


async def sit(args: argparse.Namespace, token: str, stats: Stats, go: asyncio.Event) -> None:
    async with httpx.AsyncClient(base_url=args.base, timeout=60) as c:
        r = await stats.call("open link", c.post("/api/candidate/session", json={"token": token}))
        if r.status_code != 200:
            return
        h = {"x-csrf-token": r.json()["csrf_token"], "origin": args.origin}
        await stats.call("portal", c.get("/api/candidate/exam"))
        n = (await stats.call("notice", c.get("/api/candidate/notice"))).json()
        await stats.call(
            "agree",
            c.post(
                "/api/candidate/consent",
                json={"notice_version": n["version"], "notice_sha256": n["sha256"], "agree": True},
                headers=h,
            ),
        )
        await stats.call(
            "device check", c.post("/api/candidate/exam/device-check", json=DEVICE, headers=h)
        )
        await go.wait()  # everyone starts together
        r = await stats.call("start", c.post("/api/candidate/exam/start", headers=h))
        if r.status_code != 200:
            return
        questions = r.json()["questions"]
        await stats.call(
            "snapshot",
            c.post(
                "/api/candidate/exam/snapshots",
                content=JPEG,
                headers={**h, "content-type": "image/jpeg"},
            ),
        )
        for q in questions:
            pos = q["position"]
            await stats.call(
                "event",
                c.post(
                    "/api/candidate/exam/events",
                    json={
                        "events": [
                            {
                                "type": "question_opened",
                                "event_id": uuid.uuid4().hex,
                                "details": {"position": pos},
                            }
                        ]
                    },
                    headers=h,
                ),
            )
            await stats.call(
                "answer",
                c.post(
                    "/api/candidate/exam/answers",
                    json={"position": pos, "option": pos % 4, "event_id": uuid.uuid4().hex},
                    headers=h,
                ),
            )
            if pos % 5 == 0:
                await stats.call("heartbeat", c.post("/api/candidate/exam/heartbeat", headers=h))
            await asyncio.sleep(args.think)
        await stats.call("submit", c.post("/api/candidate/exam/submit", headers=h))


async def main() -> int:
    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    p.add_argument("--base", default="http://127.0.0.1:8000")
    p.add_argument("--origin", default="http://localhost:3000")
    p.add_argument("--email", required=True)
    p.add_argument("--candidates", type=int, default=50)
    p.add_argument("--questions", type=int, default=20)
    p.add_argument("--think", type=float, default=0.2, help="seconds between answers")
    args = p.parse_args()
    hr, _h, exam_id, links = await setup(args)
    stats, go = Stats(), asyncio.Event()
    started = time.perf_counter()
    tasks = [asyncio.create_task(sit(args, t, stats, go)) for t in links]
    await asyncio.sleep(2)
    go.set()
    await asyncio.gather(*tasks)
    took = time.perf_counter() - started
    rows = (await hr.get(f"/api/exams/{exam_id}/sittings")).json()
    await hr.aclose()
    done = sum(1 for r in rows if r["state"] == "completed")
    print(f"{args.candidates} candidates, {args.questions} questions each, in {took:.1f} s")
    print(f"sittings completed and marked: {done} of {len(rows)}")
    stats.report()
    return 0 if done == len(rows) and not stats.errors else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
