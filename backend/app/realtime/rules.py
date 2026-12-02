"""Deterministic observation rules over the per-second measurements.

Two kinds of output, never mixed:

* DETECTED: a measurement crossed a stated threshold for a stated time ("face not in view
  for 7 s"). The title says exactly that, with the numbers.
* NEEDS_VERIFICATION: a recurring pattern that only a person can interpret. Its text names
  ordinary explanations and says it is not a conclusion.

Nothing here scores or labels the candidate. All wording is checked by
`tests/test_live_rules.py` against the guardrail list.

Eye (blink, iris, pupil-centre), sound-direction and turn-timing measurements are shown to
interviewers as numbers only. No rule here turns them into observations about the person:
the only eye rule reports when eye measurement itself was unavailable.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Any

from app.models.enums import Provenance, SignalKind

# Thresholds (seconds of consecutive one-second samples unless noted).
FACE_OUT_S = 5
MULTI_FACE_S = 3
BODY_OUT_S = 10
GAZE_AWAY_S = 6
GAZE_MIN_CONFIDENCE = 0.4
HEAD_TURN_DEG = 35
HEAD_TURN_S = 5
LONG_PAUSE_MS = 8_000
CLIPPING_S = 3
NOISY_DB = -35.0
NOISY_S = 10
SLOW_FPS = 5.0
SLOW_FPS_S = 10
EYES_LOST_S = 10
MAX_EPISODE_S = 120  # long episodes are reported in pieces so the live feed stays current

RECURRING_WINDOW_MS = 120_000
RECURRING_GLANCES = 6
RECURRING_FACE_OUT = 3
RECURRING_FACE_WINDOW_MS = 180_000
RECURRING_COOLDOWN_MS = 300_000

ALTERNATIVES = (
    "This is a pattern, not a conclusion. Only the candidate can explain it; ask if it "
    "matters for this interview."
)


# Directions are given from the candidate's own point of view.
GAZE_WORDS = {
    "left": "toward their left",
    "right": "toward their right",
    "up": "upward",
    "down": "downward",
}


@dataclass
class Draft:
    t_ms: int
    end_ms: int | None
    category_key: str
    provenance: Provenance
    title: str
    detail: str
    confidence: float | None
    evidence: dict[str, Any]
    source: str


@dataclass
class _Run:
    """A run of consecutive samples where a condition held."""

    start_ms: int | None = None
    last_ms: int = 0
    n: int = 0
    acc: dict[str, float] = field(default_factory=dict)
    label: str = ""

    def hit(self, t_ms: int, label: str = "", **values: float) -> None:
        if self.start_ms is None:
            self.start_ms, self.acc, self.label = t_ms, {}, label
        self.last_ms, self.n = t_ms, self.n + 1
        for k, v in values.items():
            self.acc[k] = self.acc.get(k, 0.0) + v

    def mean(self, key: str) -> float:
        return self.acc.get(key, 0.0) / self.n if self.n else 0.0

    def seconds(self) -> int:
        return self.n

    def reset(self) -> None:
        self.start_ms, self.n, self.acc, self.label = None, 0, {}, ""


def _secs(n: int) -> str:
    return f"{n} s" if n < 90 else f"{n // 60} min {n % 60} s"


class RulesEngine:
    def __init__(self) -> None:
        self.face_out = _Run()
        self.multi_face = _Run()
        self.body_out = _Run()
        self.gaze_away = _Run()
        self.head_turn = _Run()
        self.clipping = _Run()
        self.noisy = _Run()
        self.slow = _Run()
        self.eyes_lost = _Run()
        self.spoken = False
        self.silence_start: int | None = None
        self.glances: deque[tuple[int, str]] = deque()
        self.face_out_episodes: deque[int] = deque()
        self.last_recurring: dict[str, int] = {}
        self.prev_region = "center"

    # ------------------------------------------------------------------ entry point

    def feed(self, kind: SignalKind, t_ms: int, data: dict[str, Any]) -> list[Draft]:
        if kind == SignalKind.VISUAL:
            return self._visual(t_ms, data)
        if kind == SignalKind.AUDIO:
            return self._audio(t_ms, data)
        if kind == SignalKind.DEVICE:
            return self._device(t_ms, data)
        if kind in (SignalKind.TURN, SignalKind.GAZE, SignalKind.GAZE_CHECK):
            # Shown on the timeline as measured; nothing is ever concluded from them.
            return []
        return self._tracking(t_ms, data)

    # ------------------------------------------------------------------ helpers

    def _close(
        self,
        run: _Run,
        held: bool,
        t_ms: int,
        min_s: int,
        make: Any,
        *,
        label: str = "",
        **values: float,
    ) -> list[Draft]:
        """Advance a run; emit when it ends (or reaches MAX_EPISODE_S) after min_s."""
        out: list[Draft] = []
        if held and run.start_ms is not None and label and label != run.label:
            # Same condition, different direction: close the old episode first.
            if run.seconds() >= min_s:
                out.append(make(run))
            run.reset()
        if held:
            run.hit(t_ms, label, **values)
            if run.seconds() >= MAX_EPISODE_S:
                out.append(make(run))
                run.reset()
            return out
        if run.start_ms is not None:
            if run.seconds() >= min_s:
                out.append(make(run))
            run.reset()
        return out

    @staticmethod
    def _draft(
        run: _Run,
        category: str,
        title: str,
        detail: str,
        conf: float | None,
        rule: str,
        **evidence: Any,
    ) -> Draft:
        start = run.start_ms or 0
        return Draft(
            t_ms=start,
            end_ms=run.last_ms + 1000,
            category_key=category,
            provenance=Provenance.DETECTED,
            title=title,
            detail=detail,
            confidence=None if conf is None else round(max(0.0, min(1.0, conf)), 2),
            evidence={"rule": rule, "seconds": run.seconds(), **evidence},
            source=f"rule:{rule}",
        )

    def _recurring(self, key: str, t_ms: int) -> bool:
        last = self.last_recurring.get(key)
        if last is not None and t_ms - last < RECURRING_COOLDOWN_MS:
            return False
        self.last_recurring[key] = t_ms
        return True

    # ------------------------------------------------------------------ visual

    def _visual(self, t: int, d: dict[str, Any]) -> list[Draft]:
        out: list[Draft] = []
        trackers = d["trackers"]
        tracking_rate = min(1.0, float(d["fps"]) / 10.0)

        if trackers["face"] == "ok":

            def face_out(r: _Run) -> Draft:
                return self._draft(
                    r,
                    "visibility",
                    f"Face not in view for {_secs(r.seconds())}",
                    "The face tracker found no face in most frames.",
                    r.mean("rate"),
                    "face_out",
                    face_visible_mean=round(r.mean("vis"), 2),
                )

            before = self.face_out.start_ms
            got = self._close(
                self.face_out,
                d["face_visible"] < 0.2,
                t,
                FACE_OUT_S,
                face_out,
                rate=tracking_rate,
                vis=float(d["face_visible"]),
            )
            out += got
            if got and before is not None:
                out += self._face_out_pattern(before)

            def multi(r: _Run) -> Draft:
                return self._draft(
                    r,
                    "visibility",
                    f"More than one face in view for {_secs(r.seconds())}",
                    "Could be someone passing behind, a photo, a screen or a reflection. "
                    "Check the recording if it matters.",
                    r.mean("q"),
                    "multiple_faces",
                    max_faces=int(r.acc.get("max", 0)),
                )

            out += self._close(
                self.multi_face,
                d["faces"] >= 2,
                t,
                MULTI_FACE_S,
                multi,
                q=float(d["face_quality"]),
            )
            if d["faces"] >= 2:
                self.multi_face.acc["max"] = max(self.multi_face.acc.get("max", 0), d["faces"])

            head = d.get("head")
            yaw = float(head["yaw"]) if head else 0.0

            def head_turn(r: _Run) -> Draft:
                side = "their left" if r.label == "left" else "their right"
                return self._draft(
                    r,
                    "head_pose",
                    f"Head turned toward {side} (about {round(abs(r.mean('yaw')))}°) "
                    f"for {_secs(r.seconds())}",
                    "Estimated head angle from the webcam image. Approximate.",
                    r.mean("rate"),
                    "head_turned",
                    mean_yaw=round(r.mean("yaw"), 1),
                )

            out += self._close(
                self.head_turn,
                head is not None and abs(yaw) > HEAD_TURN_DEG,
                t,
                HEAD_TURN_S,
                head_turn,
                label="left" if yaw > 0 else "right",
                yaw=yaw,
                rate=tracking_rate,
            )

            gaze = d.get("gaze")
            away = (
                gaze is not None
                and gaze["region"] not in ("center", "unknown")
                and gaze["confidence"] >= GAZE_MIN_CONFIDENCE
            )
            region = gaze["region"] if gaze else "unknown"

            def gaze_away(r: _Run) -> Draft:
                return self._draft(
                    r,
                    "gaze",
                    f"Approximate gaze away from the screen, {GAZE_WORDS.get(r.label, r.label)}, "
                    f"for {_secs(r.seconds())}",
                    "Webcam gaze estimates are approximate and vary with camera position, "
                    "glasses and lighting. Looking away while thinking is common.",
                    r.mean("conf"),
                    "gaze_away",
                    region=r.label,
                )

            out += self._close(
                self.gaze_away,
                away,
                t,
                GAZE_AWAY_S,
                gaze_away,
                label=region,
                conf=float(gaze["confidence"]) if gaze else 0.0,
            )
            out += self._glance_pattern(t, region if away else "center")

            eyes = d.get("eyes")

            def eyes_lost(r: _Run) -> Draft:
                reason = f" ({r.label})" if r.label else ""
                return self._draft(
                    r,
                    "technical",
                    f"Eye measurement unavailable for {_secs(r.seconds())}{reason}",
                    "Blink, eyelid and iris measurements are missing for this period. "
                    "Glasses, reflections, lighting, distance and head angle all affect them. "
                    "This says nothing about the candidate.",
                    None,
                    "eyes_lost",
                )

            out += self._close(
                self.eyes_lost,
                eyes is not None and eyes["state"] != "ok" and d["face_visible"] >= 0.2,
                t,
                EYES_LOST_S,
                eyes_lost,
                label=(eyes or {}).get("loss_reason") or "",
            )
        else:
            for run in (
                self.face_out,
                self.multi_face,
                self.head_turn,
                self.gaze_away,
                self.eyes_lost,
            ):
                run.reset()

        if trackers["pose"] == "ok":

            def body_out(r: _Run) -> Draft:
                return self._draft(
                    r,
                    "visibility",
                    f"Upper body not in view for {_secs(r.seconds())}",
                    "The pose tracker found no shoulders in most frames.",
                    r.mean("rate"),
                    "body_out",
                )

            out += self._close(
                self.body_out,
                d["body_visible"] < 0.2,
                t,
                BODY_OUT_S,
                body_out,
                rate=tracking_rate,
            )
        else:
            self.body_out.reset()

        def slow(r: _Run) -> Draft:
            return self._draft(
                r,
                "technical",
                f"Tracking ran slowly for {_secs(r.seconds())}",
                f"About {r.mean('fps'):.1f} frames per second were analysed, so visual "
                "measurements in this period are less reliable.",
                None,
                "slow_tracking",
                mean_fps=round(r.mean("fps"), 1),
            )

        any_tracker = any(trackers[k] == "ok" for k in ("face", "hands", "pose"))
        out += self._close(
            self.slow,
            any_tracker and d["fps"] < SLOW_FPS,
            t,
            SLOW_FPS_S,
            slow,
            fps=float(d["fps"]),
        )
        return out

    def _glance_pattern(self, t: int, region: str) -> list[Draft]:
        out: list[Draft] = []
        if region != "center" and self.prev_region == "center":
            self.glances.append((t, region))
        self.prev_region = region
        while self.glances and t - self.glances[0][0] > RECURRING_WINDOW_MS:
            self.glances.popleft()
        if region == "center":
            return out
        same = [g for g in self.glances if g[1] == region]
        if len(same) >= RECURRING_GLANCES and self._recurring(f"glance:{region}", t):
            out.append(
                Draft(
                    t_ms=same[0][0],
                    end_ms=t + 1000,
                    category_key="gaze",
                    provenance=Provenance.NEEDS_VERIFICATION,
                    title=f"Recurring glances toward the same side ({region}, "
                    f"{len(same)} times in 2 min)",
                    detail="Common reasons include thinking, a second screen, notes the "
                    "interview allows, or where the camera sits. " + ALTERNATIVES,
                    confidence=None,
                    evidence={
                        "rule": "recurring_glances",
                        "region": region,
                        "glance_times_ms": [g[0] for g in same],
                    },
                    source="rule:recurring_glances",
                )
            )
        return out

    def _face_out_pattern(self, start: int) -> list[Draft]:
        self.face_out_episodes.append(start)
        while self.face_out_episodes and start - self.face_out_episodes[0] > (
            RECURRING_FACE_WINDOW_MS
        ):
            self.face_out_episodes.popleft()
        n = len(self.face_out_episodes)
        if n >= RECURRING_FACE_OUT and self._recurring("face_out", start):
            return [
                Draft(
                    t_ms=self.face_out_episodes[0],
                    end_ms=start,
                    category_key="visibility",
                    provenance=Provenance.NEEDS_VERIFICATION,
                    title=f"Out of camera view several times ({n} times in 3 min)",
                    detail="Common reasons include camera position, a connection problem, "
                    "adjusting the setup or moving around. " + ALTERNATIVES,
                    confidence=None,
                    evidence={
                        "rule": "recurring_face_out",
                        "starts_ms": list(self.face_out_episodes),
                    },
                    source="rule:recurring_face_out",
                )
            ]
        return []

    # ------------------------------------------------------------------ audio

    def _audio(self, t: int, d: dict[str, Any]) -> list[Draft]:
        out: list[Draft] = []
        speaking = d["speech"] >= 0.3
        if speaking:
            if self.silence_start is not None and self.spoken:
                gap = t - self.silence_start
                if gap >= LONG_PAUSE_MS:
                    out.append(
                        Draft(
                            t_ms=self.silence_start,
                            end_ms=t,
                            category_key="speech",
                            provenance=Provenance.DETECTED,
                            title=f"Pause of {_secs(round(gap / 1000))} in the candidate's speech",
                            detail="Silence on the candidate's microphone. The interviewer "
                            "may have been speaking during this time.",
                            confidence=None,
                            evidence={"rule": "long_pause", "pause_ms": gap},
                            source="rule:long_pause",
                        )
                    )
            self.spoken, self.silence_start = True, None
        elif self.silence_start is None:
            self.silence_start = t

        def clip(r: _Run) -> Draft:
            return self._draft(
                r,
                "audio",
                f"Microphone clipping for {_secs(r.seconds())}",
                "The input was too loud, so the audio and transcript may be distorted.",
                None,
                "clipping",
            )

        out += self._close(self.clipping, bool(d["clipping"]), t, CLIPPING_S, clip)

        def noisy(r: _Run) -> Draft:
            return self._draft(
                r,
                "audio",
                f"Loud background sound for {_secs(r.seconds())}",
                f"Background level around {r.mean('db'):.0f} dBFS; speech and the "
                "transcript may be harder to follow.",
                None,
                "background_noise",
                mean_noise_db=round(r.mean("db"), 1),
            )

        out += self._close(
            self.noisy,
            d["noise_floor_db"] > NOISY_DB,
            t,
            NOISY_S,
            noisy,
            db=float(d["noise_floor_db"]),
        )
        return out

    # ------------------------------------------------------------------ device

    @staticmethod
    def _device(t: int, d: dict[str, Any]) -> list[Draft]:
        cam = (
            f"camera {d['camera_width']}×{d['camera_height']} at {d['camera_fps']:.0f} fps"
            if d["camera_width"]
            else "no camera"
        )
        ch = d["mic_channels"]
        mic = f"microphone {ch} channel{'s' if ch != 1 else ''}" if ch else "no microphone"
        on = sorted({p["runs_on"] for p in d["pipelines"] if p["state"] == "ok"})
        detail = "Measurements ran on: " + (", ".join(on) if on else "nothing") + "."
        if d["limits"]:
            detail += " Limits of this hardware: " + " ".join(d["limits"])
        return [
            Draft(
                t_ms=t,
                end_ms=None,
                category_key="technical",
                provenance=Provenance.DETECTED,
                title=f"Measurement setup: {cam}, {mic}",
                detail=detail,
                confidence=None,
                evidence={"rule": "device_report", **d},
                source="rule:device_report",
            )
        ]

    # ------------------------------------------------------------------ tracking

    @staticmethod
    def _tracking(t: int, d: dict[str, Any]) -> list[Draft]:
        names = {
            "face": "Face tracking",
            "hands": "Hand tracking",
            "pose": "Posture tracking",
            "eyes": "Eye measurement",
            "audio": "Audio measurement",
            "direction": "Sound direction",
            "camera": "Camera",
            "microphone": "Microphone",
        }
        name = names[d["tracker"]]
        reason = f": {d['reason']}" if d.get("reason") else ""
        if d["state"] == "unavailable":
            title = f"{name} unavailable{reason}"
        elif d["state"] == "resumed" and d["tracker"] in ("camera", "microphone"):
            title = f"{name} switched back on"
        elif d["state"] == "resumed":
            title = f"{name} available again"
        elif d["state"] == "calibrated":
            title = f"{name} calibrated by the candidate{reason}"
        elif d["state"] == "stopped" and d["tracker"] in ("camera", "microphone"):
            title = f"{name} switched off by the candidate"
        else:
            return []
        return [
            Draft(
                t_ms=t,
                end_ms=None,
                category_key="technical",
                provenance=Provenance.DETECTED,
                title=title,
                detail=(
                    "The candidate looked at five dots on their screen so gaze estimates can "
                    "be mapped to screen positions. Estimates remain approximate."
                    if d["state"] == "calibrated"
                    else "Measurements from this source are missing until it is available "
                    "again. This says nothing about the candidate."
                ),
                confidence=None,
                evidence={"rule": "tracking_state", **d},
                source="rule:tracking_state",
            )
        ]
