"""Words Candor must never use to describe a person.

Candor observes behaviour (what was visible, audible, measured) and never characterises the
person behind it. This list backs three checks: organisation-defined observation categories,
AI-written descriptions (rejected, not edited, if they match), and interviewer quick tags.
Notes written by staff (interview notes, exam review notes, the identity-check note) are
checked too: a note describes what was seen or heard, not the person.
"""

from __future__ import annotations

import re

# Stems of the prohibited inferences: honesty/deception, cheating, intelligence, confidence,
# nervousness and other emotional states, personality, and close synonyms.
_STEMS = (
    r"honest\w*",
    r"dishonest\w*",
    r"truth\w*",
    r"lie",
    r"lies",
    r"lying",
    r"liar\w*",
    r"deceiv\w*",
    r"decept\w*",
    r"cheat\w*",
    r"fraud\w*",
    r"suspic\w*",
    r"trustworth\w*",
    r"untrustworth\w*",
    r"integrity",
    r"intelligen\w*",
    r"iq",
    r"smart\w*",
    r"clever\w*",
    r"confiden\w*",
    r"insecur\w*",
    r"nervous\w*",
    r"anxi\w*",
    r"stress\w*",
    r"calm\w*",
    r"emotion\w*",
    r"mood\w*",
    r"personalit\w*",
    r"introvert\w*",
    r"extrovert\w*",
    r"evasive\w*",
    r"hesitan\w*",
    r"uncomfortable",
    r"guilt\w*",
    # Attention, fatigue and outside help: not observable from eye, blink, pupil or sound
    # measurements, so never attributed to a person.
    r"unauthori[sz]ed",
    r"coached",
    r"assisted",
    r"distracted",
    r"inattentive\w*",
    r"attentive\w*",
    r"fatigu\w*",
    r"tired\w*",
    r"drows\w*",
    r"sleepy",
    r"bored\w*",
    r"disengag\w*",
    r"cognitive load",
)
_PATTERN = re.compile(r"\b(" + "|".join(_STEMS) + r")\b", re.IGNORECASE)


def prohibited_terms(text: str) -> list[str]:
    """Distinct prohibited words found in `text`, lower-cased, in order of appearance."""
    seen: list[str] = []
    for m in _PATTERN.finditer(text):
        word = m.group(0).lower()
        if word not in seen:
            seen.append(word)
    return seen
