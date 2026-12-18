from __future__ import annotations

import uuid
from typing import Any

import pytest
from sqlalchemy import select, text

from app.models import AuditEvent, Exam, Question, QuestionVersion
from app.models.enums import Role
from app.services import audit
from tests.conftest import IS_PG, ORIGIN, Staff, make_org, make_user

TOPICS = ("PHP", "Laravel", "JavaScript", "Databases")


def put(staff: Staff, url: str, json: Any) -> Any:
    return staff.c.put(url, json=json, headers={"x-csrf-token": staff.csrf, "origin": ORIGIN})


def core(d: dict[str, Any]) -> dict[str, Any]:
    """Without timestamps (SQLite returns them without a zone until re-read)."""
    return {k: v for k, v in d.items() if k not in ("created_at", "updated_at")}


def question(topic: str = "PHP", n: int = 1, **over: Any) -> dict[str, Any]:
    return {
        "topic": topic,
        "difficulty": "medium",
        "stem": f"{topic} question {n}?",
        "options": ["first", "second", "third", "fourth"],
        "correct_index": 1,
        "marks": 1,
        **over,
    }


def add_question(hr: Staff, **kw: Any) -> dict[str, Any]:
    r = hr.post("/api/questions", question(**kw))
    assert r.status_code == 201, r.text
    return dict(r.json())


def add_job(hr: Staff) -> str:
    r = hr.post("/api/jobs", {"title": "Backend Developer"})
    assert r.status_code == 201, r.text
    return str(r.json()["id"])


def exam_body(job_id: str, question_ids: list[str], **over: Any) -> dict[str, Any]:
    return {
        "title": "Backend Developer test",
        "job_id": job_id,
        "duration_minutes": 40,
        "question_ids": question_ids,
        **over,
    }


# ------------------------------------------------------------------ question bank


def test_question_is_created_with_exactly_one_correct_option(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    q = add_question(hr)
    assert q["version"] == 1 and q["correct_index"] == 1 and not q["archived"]
    assert [core(x) for x in hr.get("/api/questions").json()] == [core(q)]
    assert hr.get("/api/questions/topics").json() == [{"topic": "PHP", "questions": 1}]


@pytest.mark.parametrize(
    "over",
    [
        {"options": ["only one"]},
        {"options": [f"o{i}" for i in range(7)]},
        {"correct_index": 4},
        {"correct_index": -1},
        {"options": ["Same", "same", "other"]},
        {"stem": "   "},
        {"topic": ""},
        {"marks": 0},
        {"difficulty": "impossible"},
    ],
)
def test_invalid_questions_are_refused(app_client, org_setup, over):
    hr = Staff(app_client, "hr@acme.example")
    assert hr.post("/api/questions", question(**over)).status_code == 422


def test_editing_adds_a_version_and_keeps_the_old_one(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    q = add_question(hr)
    same = put(hr, f"/api/questions/{q['id']}", question())
    assert same.status_code == 200 and same.json()["version"] == 1
    edited = put(hr, f"/api/questions/{q['id']}", question(stem="Reworded?", correct_index=2))
    assert edited.status_code == 200, edited.text
    assert edited.json()["version"] == 2 and edited.json()["version_id"] != q["version_id"]
    versions = db.scalars(select(QuestionVersion).order_by(QuestionVersion.version)).all()
    assert [(v.version, v.stem, v.correct_index) for v in versions] == [
        (1, "PHP question 1?", 1),
        (2, "Reworded?", 2),
    ]


def test_archive_hides_restores_and_never_deletes(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    q = add_question(hr)
    assert hr.post(f"/api/questions/{q['id']}/archive").json()["archived"] is True
    assert hr.get("/api/questions").json() == []
    assert len(hr.get("/api/questions?include_archived=true").json()) == 1
    assert put(hr, f"/api/questions/{q['id']}", question(stem="x?")).status_code == 409
    assert db.scalar(select(Question)) is not None
    assert app_client.delete(f"/api/questions/{q['id']}").status_code == 405
    assert hr.post(f"/api/questions/{q['id']}/restore").json()["archived"] is False


@pytest.mark.skipif(not IS_PG, reason="append-only triggers are PostgreSQL-only")
def test_question_versions_cannot_be_edited_in_the_database(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    add_question(hr)
    with pytest.raises(Exception, match="append-only"):
        db.execute(text("UPDATE question_versions SET correct_index = 0"))
    db.rollback()


def test_question_bank_is_for_hr_and_admins_only(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    q = add_question(hr)
    job = add_job(hr)
    exam = hr.post("/api/exams", exam_body(job, [q["id"]])).json()
    app_client.cookies.clear()
    for url in ("/api/questions", "/api/exams", f"/api/exams/{exam['id']}"):
        assert app_client.get(url).status_code == 401
    iv = Staff(app_client, "ivan@acme.example")
    for url in (
        "/api/questions",
        "/api/questions/topics",
        f"/api/questions/{q['id']}",
        "/api/exams",
        f"/api/exams/{exam['id']}",
    ):
        assert iv.get(url).status_code == 403, url
    assert iv.post("/api/questions", question(n=2)).status_code == 403
    assert iv.post("/api/exams", exam_body(job, [q["id"]])).status_code == 403


def test_unsafe_requests_need_csrf(app_client, org_setup):
    Staff(app_client, "hr@acme.example")
    assert app_client.post("/api/questions", json=question()).status_code == 403


# ------------------------------------------------------------------ CSV import

HEADER = "topic,difficulty,marks,stem,option_1,option_2,option_3,option_4,option_5,option_6,correct"


def test_csv_preview_then_confirm(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    content = "\n".join(
        [
            "﻿" + HEADER,
            'Databases,easy,2,"Which clause filters rows, after grouping?",WHERE,HAVING,,,,,2',
            "PHP,,,What does PHP stand for?,Personal Home Page,Pretty Hard Puzzle,PHP: Hypertext"
            " Preprocessor,,,,3",
            ",,,,,,,,,,",
        ]
    )
    preview = hr.post("/api/questions/import", {"content": content})
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert (body["valid"], body["invalid"], body["imported"]) == (2, 0, 0)
    assert body["rows"][0]["row"] == 2
    assert body["rows"][0]["question"]["stem"] == "Which clause filters rows, after grouping?"
    assert body["rows"][0]["question"]["correct_index"] == 1
    assert body["rows"][1]["question"]["difficulty"] == "medium"
    assert db.scalar(select(Question)) is None  # a preview writes nothing
    done = hr.post("/api/questions/import", {"content": content, "confirm": True})
    assert done.status_code == 200 and done.json()["imported"] == 2
    assert {q["topic"] for q in hr.get("/api/questions").json()} == {"Databases", "PHP"}
    actions = db.scalars(select(AuditEvent.action)).all()
    assert "questions.imported" in actions
    # Importing the same file again reports every row as already present.
    again = hr.post("/api/questions/import", {"content": content}).json()
    assert again["invalid"] == 2
    assert "already in the question bank" in again["rows"][0]["errors"][0]


def test_csv_rows_report_their_own_errors_and_nothing_is_half_imported(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    content = "\n".join(
        [
            HEADER,
            "PHP,easy,1,Good one?,a,b,,,,,1",
            "PHP,easy,1,No correct?,a,b,,,,,",
            "PHP,easy,1,Out of range?,a,b,,,,,3",
            "PHP,easy,1,Gap?,a,,c,,,,1",
            "PHP,easy,1,Good one?,a,b,,,,,2",
            "PHP,unknown,x,Bad fields?,a,b,,,,,1",
        ]
    )
    r = hr.post("/api/questions/import", {"content": content}).json()
    assert [row["ok"] for row in r["rows"]] == [True, False, False, False, False, False]
    assert (r["valid"], r["invalid"]) == (1, 5)
    errors = [" ".join(row["errors"]) for row in r["rows"]]
    assert "number of the correct option" in errors[1]
    assert "must be one of the options" in errors[2]
    assert "without gaps" in errors[3]
    assert "line 2" in errors[4]
    assert "marks" in errors[5]
    assert all(row["question"] is None for row in r["rows"][1:])
    refused = hr.post("/api/questions/import", {"content": content, "confirm": True})
    assert refused.status_code == 409
    assert db.scalar(select(Question)) is None


def test_csv_needs_its_columns_and_is_size_limited(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    assert hr.post("/api/questions/import", {"content": "topic,stem\nPHP,x"}).status_code == 422
    assert hr.post("/api/questions/import", {"content": HEADER + "\n"}).status_code == 422
    big = HEADER + "\n" + "x" * 1_000_001
    assert hr.post("/api/questions/import", {"content": big}).status_code == 422
    many = HEADER + "\n" + "\n".join(f"PHP,easy,1,Q{i}?,a,b,,,,,1" for i in range(501))
    assert hr.post("/api/questions/import", {"content": many}).status_code == 422


# ------------------------------------------------------------------ exams


def test_hr_builds_a_thirty_question_exam_from_the_bank(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    ids = [add_question(hr, topic=TOPICS[i % 4], n=i, marks=1 + i % 2)["id"] for i in range(30)]
    r = hr.post(
        "/api/exams",
        exam_body(
            job,
            ids,
            pass_mark_percent=60,
            negative_marks=0.25,
            safeguards={"screen_share": True, "camera_evidence": "snapshots", "identity": True},
        ),
    )
    assert r.status_code == 201, r.text
    exam = r.json()
    assert exam["question_count"] == 30
    assert exam["total_marks"] == 45  # 15 questions worth 1 and 15 worth 2
    assert [q["question_id"] for q in exam["questions"]] == ids
    assert [q["position"] for q in exam["questions"]] == list(range(30))
    assert exam["job_title"] == "Backend Developer"
    s = exam["safeguards"]
    assert s["screen_share"] and s["identity"] and s["camera_evidence"] == "snapshots"
    # Defaults: nothing is collected by camera or helper unless HR switches it on.
    assert s["fullscreen"] and s["copy_block"] and s["watermark"] and s["email_approval"]
    assert s["snapshot_interval_s"] == 120 and s["helper"] is False and s["helper_apps"] == []
    assert core(hr.get(f"/api/exams/{exam['id']}").json()) == core(exam)
    assert [e["id"] for e in hr.get("/api/exams").json()] == [exam["id"]]
    uniform = put(hr, f"/api/exams/{exam['id']}", exam_body(job, ids, marks_per_question=2))
    assert uniform.status_code == 200 and uniform.json()["total_marks"] == 60
    ok, bad = audit.verify_chain(db, org_setup["org"].id)
    assert ok and bad is None
    actions = db.scalars(select(AuditEvent.action)).all()
    assert "exam.created" in actions and "exam.updated" in actions


def test_another_organisation_cannot_see_or_edit_exams_or_questions(app_client, org_setup, db):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    q = add_question(hr)
    exam = hr.post("/api/exams", exam_body(job, [q["id"]])).json()

    other = make_org(db, "globex")
    make_user(db, other, "hr@globex.example", Role.HR_MANAGER)
    app_client.cookies.clear()
    rival = Staff(app_client, "hr@globex.example")
    rival_job = add_job(rival)

    assert rival.get("/api/questions").json() == []
    assert rival.get("/api/questions/topics").json() == []
    assert rival.get("/api/exams").json() == []
    assert rival.get(f"/api/questions/{q['id']}").status_code == 404
    assert rival.get(f"/api/exams/{exam['id']}").status_code == 404
    assert put(rival, f"/api/questions/{q['id']}", question(stem="mine?")).status_code == 404
    assert rival.post(f"/api/questions/{q['id']}/archive").status_code == 404
    assert rival.post(f"/api/exams/{exam['id']}/archive").status_code == 404
    assert rival.post(f"/api/exams/{exam['id']}/use-latest-questions").status_code == 404
    edit = put(rival, f"/api/exams/{exam['id']}", exam_body(rival_job, [q["id"]]))
    assert edit.status_code == 404
    # Nor can they build their own exam out of another organisation's questions or role.
    assert rival.post("/api/exams", exam_body(rival_job, [q["id"]])).status_code == 422
    own = add_question(rival)
    assert rival.post("/api/exams", exam_body(job, [own["id"]])).status_code == 422
    # A CSV duplicate check never reveals what another organisation holds.
    csv = HEADER + "\nPHP,medium,1,PHP question 1?,first,second,,,,,1"
    assert rival.post("/api/questions/import", {"content": csv}).json()["invalid"] == 1
    assert db.scalar(select(Exam).where(Exam.org_id == other.id)) is None
    stored = db.get(Exam, uuid.UUID(exam["id"]))
    assert stored is not None and stored.archived_at is None


def test_an_exam_keeps_the_question_version_it_pinned(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    q = add_question(hr)
    exam = hr.post("/api/exams", exam_body(job, [q["id"]])).json()
    put(hr, f"/api/questions/{q['id']}", question(stem="Reworded?", marks=5))
    pinned = hr.get(f"/api/exams/{exam['id']}").json()
    assert pinned["questions"][0]["stem"] == "PHP question 1?"
    assert pinned["questions"][0]["is_latest"] is False and pinned["total_marks"] == 1
    # Saving the exam again does not silently move it to the new wording.
    saved = put(hr, f"/api/exams/{exam['id']}", exam_body(job, [q["id"]], title="Renamed"))
    assert saved.json()["title"] == "Renamed"
    assert saved.json()["questions"][0]["version"] == 1
    moved = hr.post(f"/api/exams/{exam['id']}/use-latest-questions").json()
    assert moved["questions"][0]["stem"] == "Reworded?"
    assert moved["questions"][0]["is_latest"] is True and moved["total_marks"] == 5


def test_archived_questions_stay_in_exams_but_cannot_be_added(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    a, b = add_question(hr, n=1), add_question(hr, n=2)
    exam = hr.post("/api/exams", exam_body(job, [a["id"]])).json()
    hr.post(f"/api/questions/{a['id']}/archive")
    hr.post(f"/api/questions/{b['id']}/archive")
    kept = put(hr, f"/api/exams/{exam['id']}", exam_body(job, [a["id"]]))
    assert kept.status_code == 200 and kept.json()["questions"][0]["archived"] is True
    assert (
        put(hr, f"/api/exams/{exam['id']}", exam_body(job, [a["id"], b["id"]])).status_code == 422
    )


def test_per_topic_selection(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    for i in range(3):
        add_question(hr, topic="PHP", n=i)
        add_question(hr, topic="Databases", n=i, marks=2)
    body = {
        "title": "Drawn test",
        "job_id": job,
        "duration_minutes": 30,
        "selection": "per_topic",
        "per_topic": {"PHP": 2, "Databases": 3},
    }
    r = hr.post("/api/exams", body)
    assert r.status_code == 201, r.text
    assert r.json()["question_count"] == 5 and r.json()["total_marks"] == 8
    assert r.json()["questions"] == []
    # A topic whose questions carry different marks has no single total.
    add_question(hr, topic="PHP", n=9, marks=3)
    assert hr.get(f"/api/exams/{r.json()['id']}").json()["total_marks"] is None
    assert (
        put(hr, f"/api/exams/{r.json()['id']}", {**body, "marks_per_question": 2}).json()[
            "total_marks"
        ]
        == 10
    )
    too_many = hr.post("/api/exams", {**body, "per_topic": {"Databases": 4}})
    assert too_many.status_code == 422 and "fewer than" in too_many.json()["detail"]


@pytest.mark.parametrize(
    "over",
    [
        {"question_ids": []},
        {"duration_minutes": 0},
        {"pass_mark_percent": 101},
        {"negative_marks": -1},
        {"per_topic": {"PHP": 1}},
        {"selection": "per_topic"},
        {"opens_at": "2027-01-02T10:00:00Z", "closes_at": "2027-01-01T10:00:00Z"},
        {"safeguards": {"camera_evidence": "always"}},
        {"safeguards": {"snapshot_interval_s": 5}},
        {"safeguards": {"face_matching": True}},
        {"safeguards": {"helper": True, "helper_apps": ["not_on_the_list"]}},
    ],
)
def test_invalid_exams_are_refused(app_client, org_setup, over):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    q = add_question(hr)
    body = exam_body(job, [q["id"]])
    body.update(over)
    assert hr.post("/api/exams", body).status_code == 422
    duplicate = exam_body(job, [q["id"], q["id"]])
    assert hr.post("/api/exams", duplicate).status_code == 422


def test_helper_apps_come_from_the_published_list_and_clear_when_off(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    q = add_question(hr)
    on = hr.post(
        "/api/exams",
        exam_body(job, [q["id"]], safeguards={"helper": True, "helper_apps": ["anydesk"]}),
    )
    assert on.status_code == 201 and on.json()["safeguards"]["helper_apps"] == ["anydesk"]
    off = hr.post(
        "/api/exams",
        exam_body(job, [q["id"]], safeguards={"helper": False, "helper_apps": ["anydesk"]}),
    )
    assert off.json()["safeguards"]["helper_apps"] == []


def test_archived_exam_is_hidden_and_locked(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    job = add_job(hr)
    q = add_question(hr)
    exam = hr.post("/api/exams", exam_body(job, [q["id"]])).json()
    assert hr.post(f"/api/exams/{exam['id']}/archive").json()["archived"] is True
    assert hr.get("/api/exams").json() == []
    assert len(hr.get("/api/exams?include_archived=true").json()) == 1
    assert put(hr, f"/api/exams/{exam['id']}", exam_body(job, [q["id"]])).status_code == 409


# ------------------------------------------------------------------ a page left open


def _exam_for_editing(hr: Staff) -> dict[str, Any]:
    job = hr.post("/api/jobs", {"title": "Editing conflicts"}).json()
    q = add_question(hr)
    r = hr.post("/api/exams", exam_body(job["id"], [q["id"]]))
    assert r.status_code == 201, r.text
    return hr.get(f"/api/exams/{r.json()['id']}").json()


def test_an_older_page_cannot_overwrite_a_newer_save(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    exam = _exam_for_editing(hr)
    url = f"/api/exams/{exam['id']}"
    body = exam_body(exam["job_id"], [q["question_id"] for q in exam["questions"]])
    # Two tabs opened the same version. The first saves snapshots...
    first = put(
        hr,
        url,
        {
            **body,
            "safeguards": {"camera_evidence": "snapshots"},
            "expected_updated_at": exam["updated_at"],
        },
    )
    assert first.status_code == 200, first.text
    # ...the second, still showing the old settings, is refused, and changes nothing.
    second = put(
        hr,
        url,
        {
            **body,
            "safeguards": {"camera_evidence": "video"},
            "expected_updated_at": exam["updated_at"],
        },
    )
    assert second.status_code == 409
    assert second.json()["detail"].startswith("this exam was changed elsewhere")
    assert hr.get(url).json()["safeguards"]["camera_evidence"] == "snapshots"
    # The page that saved can keep saving, using the version it got back.
    again = put(
        hr,
        url,
        {**body, "title": "Renamed", "expected_updated_at": first.json()["updated_at"]},
    )
    assert again.status_code == 200, again.text
    # After loading the latest version, the other page can save too.
    latest = hr.get(url).json()
    ok = put(hr, url, {**body, "expected_updated_at": latest["updated_at"]})
    assert ok.status_code == 200, ok.text


def test_a_save_without_a_version_still_works(app_client, org_setup):
    hr = Staff(app_client, "hr@acme.example")
    exam = _exam_for_editing(hr)
    body = exam_body(exam["job_id"], [q["question_id"] for q in exam["questions"]])
    r = put(hr, f"/api/exams/{exam['id']}", {**body, "title": "No version sent"})
    assert r.status_code == 200 and r.json()["title"] == "No version sent"


@pytest.mark.skipif(not IS_PG, reason="row locks need PostgreSQL")
def test_two_pages_saving_the_same_version_at_once_give_one_save(app_client, org_setup):
    import threading

    from fastapi.testclient import TestClient

    hr = Staff(app_client, "hr@acme.example")
    exam = _exam_for_editing(hr)
    url = f"/api/exams/{exam['id']}"
    body = exam_body(exam["job_id"], [q["question_id"] for q in exam["questions"]])
    pages = [Staff(TestClient(app_client.app), "hr@acme.example") for _ in range(2)]
    gate = threading.Barrier(2)
    codes: list[int] = [0, 0]

    def save(i: int) -> None:
        gate.wait(timeout=20)
        r = put(
            pages[i], url, {**body, "title": f"Page {i}", "expected_updated_at": exam["updated_at"]}
        )
        codes[i] = r.status_code

    for _ in range(5):
        exam = hr.get(url).json()
        gate.reset()
        threads = [threading.Thread(target=save, args=(i,)) for i in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=60)
        assert sorted(codes) == [200, 409], codes
