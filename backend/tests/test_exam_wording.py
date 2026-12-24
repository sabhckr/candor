"""Every word Candor shows about an exam sitting passes the wording guardrail, and none of
it claims more than a browser can do."""

from __future__ import annotations

import pytest

from app.services import email, exam_labels
from app.services.exam_runtime import CLIENT_EVENTS
from app.services.guardrails import prohibited_terms
from app.services.notice import EXAM_SCOPES, NOTICE_BODY, exam_scopes_for, required_scopes_for

EMAILS = [
    email.invitation_text(
        name="Sam", org="Acme", exam="Backend test", role="Developer", minutes=40, url="u", days=7
    ),
    email.approval_text(name="Sam", org="Acme", exam="Backend test", url="u", minutes=30),
    email.received_text(name="Sam", org="Acme", exam="Backend test"),
]
STRINGS = exam_labels.all_strings() + [part for pair in EMAILS for part in pair]
# Words the product must never use about a result or a person, beyond the guardrail's list.
NEVER = ("failed", "rejected", "cheat", "suspicious", "thinking time", "integrity score")


@pytest.mark.parametrize("text", STRINGS)
def test_exam_strings_pass_the_guardrail(text):
    assert prohibited_terms(text) == [], text
    assert not any(w in text.lower() for w in NEVER), text


def test_every_reportable_event_has_a_plain_label():
    for kind in CLIENT_EVENTS:
        assert kind in exam_labels.EVENT_LABELS, kind


def test_emails_name_the_organisation_and_purpose_and_never_ask_for_a_password():
    for subject, text in EMAILS:
        assert "Acme" in subject + text and "Backend test" in subject + text
    for _subject, text in EMAILS[:2]:
        assert "never ask for your email password" in text
        assert "access to your mailbox" in text


def test_exam_agreement_lists_only_what_is_switched_on():
    everything_off = {"camera_evidence": "none"}
    assert exam_scopes_for(everything_off) == ["exam_activity"]
    all_on = {
        "fullscreen": True,
        "screen_share": True,
        "copy_block": True,
        "watermark": True,
        "helper": True,
        "camera_evidence": "snapshots",
        "identity": True,
        "email_approval": True,
        "group_room": True,
        "exit_rule": True,
        "look_away": True,
    }
    scopes = exam_scopes_for(all_on)
    assert set(scopes) == set(EXAM_SCOPES) - {"exam_video"}
    # An exam's list never pulls in the interview categories, and an interview's list never
    # contains exam ones.
    assert required_scopes_for(scopes) == tuple(scopes)
    assert not set(required_scopes_for(["fullscreen", "screen_share"])) & set(EXAM_SCOPES)
    assert "live_video" in required_scopes_for([])


def test_the_agreement_does_not_claim_what_a_browser_cannot_do():
    exam = [c for c in NOTICE_BODY["categories"] if c.get("exam")]
    text = " ".join(c["what"] + c["purpose"] for c in exam).lower()
    text += " ".join(NOTICE_BODY["exam_never"] + NOTICE_BODY["exam_limits"]).lower()
    for claim in (
        "prevents screenshots",
        "locks your computer",
        "detects ai",
        "face recognition is used",
    ):
        assert claim not in text
    assert "cannot stop screenshots" in text
    assert "never asks for your email password" in text
    assert "no automatic face matching" in text


# ------------------------------------- found in review: labels that said the wrong thing


class _Ev:
    """Just enough of a SessionEvent for `label`."""

    def __init__(self, type: str, **details: object) -> None:
        self.type = type
        self.details = details


def test_a_questions_time_running_out_is_said_once():
    """`_q` already writes "question 3", so a template must not add the word again."""
    said = exam_labels.label(_Ev("question_time_up", position=2))
    assert said == "Time ran out on question 3"
    assert "question question" not in said


def test_leaving_full_screen_is_not_recorded_as_a_countdown():
    """Leaving full screen warns and the exam carries on; `mark_away` writes `grace_s: 0`
    for it. The record must not tell an examiner a countdown started, because none did."""
    said = exam_labels.label(_Ev("left_exam", reason="fullscreen", grace_s=0))
    assert "countdown" not in said
    assert "left full screen" in said.lower()
    assert "carried on" in said


def test_an_absence_that_can_end_the_sitting_still_says_so():
    said = exam_labels.label(_Ev("left_exam", reason="hidden", grace_s=10))
    assert "10-second countdown started" in said
