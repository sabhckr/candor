"""Speech-to-text on this server with faster-whisper (no third-party transcription service).

The candidate's browser sends one utterance at a time (16 kHz mono 16-bit PCM, cut at
pauses by its voice-activity detector). The model loads lazily on first use, which may
download it once into `<media_dir>/models`. If loading fails, transcription reports
itself as unavailable and the interview carries on without it.
"""

from __future__ import annotations

import contextlib
import logging
import math
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from app.core.config import get_settings

log = logging.getLogger("candor.transcribe")
SAMPLE_RATE = 16_000
MAX_SECONDS = 30


@dataclass
class Transcript:
    text: str
    confidence: float | None


class Transcriber(Protocol):
    engine: str

    def status(self) -> tuple[str, str]: ...

    def transcribe(self, pcm16: bytes) -> Transcript: ...


class WhisperTranscriber:
    def __init__(self, model_name: str, compute_type: str, root: Path) -> None:
        self.engine = f"faster-whisper {model_name}"
        self._model_name = model_name
        self._compute_type = compute_type
        self._root = root
        self._model: Any = None
        self._error: str | None = None
        self._lock = threading.Lock()

    def status(self) -> tuple[str, str]:
        if self._error:
            return "unavailable", self._error
        if self._model is None:
            return "available", f"{self.engine} (loads on first use)"
        return "available", self.engine

    def _load(self) -> Any:
        with self._lock:
            if self._model is None and self._error is None:
                try:
                    from faster_whisper import WhisperModel  # type: ignore[import-untyped]

                    self._root.mkdir(parents=True, exist_ok=True)
                    self._model = WhisperModel(
                        self._model_name,
                        device="cpu",
                        compute_type=self._compute_type,
                        download_root=str(self._root),
                    )
                except Exception as e:  # noqa: BLE001 (any failure means "unavailable")
                    log.exception("speech model failed to load")
                    self._error = f"speech model failed to load ({type(e).__name__})"
            if self._model is None:
                raise RuntimeError(self._error or "speech model unavailable")
            return self._model

    def warm_up(self) -> None:
        with contextlib.suppress(RuntimeError):
            self._load()

    def transcribe(self, pcm16: bytes) -> Transcript:
        import numpy as np

        model = self._load()
        audio = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
        segments, _info = model.transcribe(
            audio,
            language="en" if self._model_name.endswith(".en") else None,
            beam_size=1,
            condition_on_previous_text=False,
            vad_filter=False,
        )
        texts, probs = [], []
        for seg in segments:
            texts.append(seg.text.strip())
            probs.append(math.exp(seg.avg_logprob))
        text = " ".join(t for t in texts if t)
        return Transcript(
            text=text, confidence=round(sum(probs) / len(probs), 3) if probs else None
        )


class DisabledTranscriber:
    engine = "disabled"

    def status(self) -> tuple[str, str]:
        return "disabled", "Transcription is turned off on this server."

    def transcribe(self, pcm16: bytes) -> Transcript:
        raise RuntimeError("transcription disabled")


_transcriber: Transcriber | None = None
# One model, one worker: CPU-bound and not re-entrant.
executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="whisper")


def get_transcriber() -> Transcriber:
    global _transcriber
    if _transcriber is None:
        s = get_settings()
        if not s.transcription_enabled:
            _transcriber = DisabledTranscriber()
        else:
            _transcriber = WhisperTranscriber(
                s.whisper_model, s.whisper_compute_type, Path(s.media_dir) / "models"
            )
    return _transcriber


def set_transcriber(t: Transcriber | None) -> None:
    """Swap the implementation (tests)."""
    global _transcriber
    _transcriber = t
