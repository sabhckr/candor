"""AI-written descriptions of a window of measurements, via the Claude API.

Input is text and numbers only: the transcript of the window and aggregate measurements.
Output is a short, neutral description, labelled AI-generated wherever it is shown.
Any description containing a prohibited characterisation is discarded, not edited.
"""

from __future__ import annotations

import json
import logging
from typing import Any, Protocol

from app.core.config import get_settings
from app.services.guardrails import prohibited_terms

log = logging.getLogger("candor.describe")

SYSTEM_PROMPT = """\
You write short, neutral descriptions of a video interview for the human interviewer. \
You receive, for one time window, the candidate's transcript and measurements taken from \
their webcam and microphone.

Describe only what the data shows: what was said (a neutral one-line gist of the topic), \
how long the candidate spoke and paused, whether their face and upper body were in view, \
and approximate head and gaze direction. Webcam gaze and head angles are approximate \
estimates, so call them approximate. If a tracker was unavailable, say the measurement was \
unavailable.

Never characterise the candidate. Do not state or hint at honesty, deception, cheating, \
intelligence, competence, confidence, nervousness, stress, emotion, mood, engagement, \
attitude or personality, and do not judge the quality or correctness of answers. Do not \
guess at reasons for any behaviour. People decide what matters; you only describe.

Write one to three plain sentences, at most 70 words."""

OUTPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {"description": {"type": "string"}},
    "required": ["description"],
    "additionalProperties": False,
}
MAX_CHARS = 600


class Describer(Protocol):
    model: str

    def status(self) -> tuple[str, str]: ...

    async def describe(self, window: dict[str, Any]) -> str | None: ...


class ClaudeDescriber:
    def __init__(self, api_key: str, model: str) -> None:
        import anthropic

        self.model = model
        self._client = anthropic.AsyncAnthropic(api_key=api_key, timeout=60.0, max_retries=2)

    def status(self) -> tuple[str, str]:
        return "available", f"Claude ({self.model}); receives transcript text and numbers only"

    async def describe(self, window: dict[str, Any]) -> str | None:
        import anthropic

        try:
            response = await self._client.beta.messages.create(
                model=self.model,
                max_tokens=2000,
                system=SYSTEM_PROMPT,
                messages=[
                    {
                        "role": "user",
                        "content": "Measurements and transcript for this window (JSON):\n"
                        + json.dumps(window, sort_keys=True),
                    }
                ],
                output_config={
                    "effort": "low",
                    "format": {"type": "json_schema", "schema": OUTPUT_SCHEMA},
                },
                # If the model declines, the API retries on a fallback model in the same call.
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
            )
        except anthropic.RateLimitError:
            log.warning("AI description skipped: rate limited")
            return None
        except anthropic.APIStatusError as e:
            log.warning("AI description failed: HTTP %s", e.status_code)
            return None
        except anthropic.APIConnectionError:
            log.warning("AI description failed: connection error")
            return None
        if response.stop_reason in ("refusal", "max_tokens"):
            log.warning("AI description skipped: stop_reason=%s", response.stop_reason)
            return None
        text = next((b.text for b in response.content if b.type == "text"), "")
        try:
            description = str(json.loads(text)["description"]).strip()
        except (ValueError, KeyError, TypeError):
            log.warning("AI description skipped: unparseable output")
            return None
        return accept(description)


def accept(description: str) -> str | None:
    """Guardrail: discard anything that characterises the person, or is empty/oversized."""
    if not description or len(description) > MAX_CHARS:
        return None
    found = prohibited_terms(description)
    if found:
        log.warning("AI description discarded by guardrail: %s", ", ".join(found))
        return None
    return description


class UnavailableDescriber:
    model = "none"

    def status(self) -> tuple[str, str]:
        return "disabled", "No Claude API key is configured, so AI summaries are off."

    async def describe(self, window: dict[str, Any]) -> str | None:
        return None


_describer: Describer | None = None


def get_describer() -> Describer:
    global _describer
    if _describer is None:
        s = get_settings()
        key = s.anthropic_api_key.get_secret_value() if s.anthropic_api_key else ""
        _describer = ClaudeDescriber(key, s.ai_model) if key else UnavailableDescriber()
    return _describer


def set_describer(d: Describer | None) -> None:
    global _describer
    _describer = d
