"""In-process publish/subscribe for interview rooms.

HTTP handlers run in a worker thread; WebSocket handlers run on the event loop. `publish`
is safe to call from either. Each subscriber gets its own bounded queue so a slow viewer
cannot hold up the candidate's stream: when a queue is full the oldest event is dropped.

Scope: one API process. Running several workers needs a shared broker (Redis pub/sub); the
interface here is what that adapter will implement. See docs/ARCHITECTURE.md.
"""

from __future__ import annotations

import asyncio
import contextlib
import threading
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any

QUEUE_SIZE = 512


@dataclass(eq=False)
class Subscription:
    interview_id: uuid.UUID
    loop: asyncio.AbstractEventLoop
    queue: asyncio.Queue[dict[str, Any]] = field(
        default_factory=lambda: asyncio.Queue(maxsize=QUEUE_SIZE)
    )
    dropped: int = 0

    def offer(self, event: dict[str, Any]) -> None:
        while True:
            try:
                self.queue.put_nowait(event)
                return
            except asyncio.QueueFull:
                with contextlib.suppress(asyncio.QueueEmpty):
                    self.queue.get_nowait()
                    self.dropped += 1


class EventBus:
    def __init__(self) -> None:
        self._subs: dict[uuid.UUID, set[Subscription]] = {}
        self._lock = threading.Lock()

    def publish(self, interview_id: uuid.UUID, event: dict[str, Any]) -> None:
        """Deliver to every subscriber of the room. Callable from any thread: each
        subscriber's queue is only touched from its own event loop."""
        with self._lock:
            targets = list(self._subs.get(interview_id, ()))
        try:
            running: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        for sub in targets:
            if sub.loop is running:
                sub.offer(event)
            elif not sub.loop.is_closed():
                with contextlib.suppress(RuntimeError):  # loop shutting down
                    sub.loop.call_soon_threadsafe(sub.offer, event)

    @contextlib.asynccontextmanager
    async def subscribe(self, interview_id: uuid.UUID) -> AsyncIterator[Subscription]:
        sub = Subscription(interview_id, asyncio.get_running_loop())
        with self._lock:
            self._subs.setdefault(interview_id, set()).add(sub)
        try:
            yield sub
        finally:
            with self._lock:
                room = self._subs.get(interview_id)
                if room is not None:
                    room.discard(sub)
                    if not room:
                        del self._subs[interview_id]

    def subscriber_count(self, interview_id: uuid.UUID) -> int:
        with self._lock:
            return len(self._subs.get(interview_id, ()))


bus = EventBus()


def notify_consent_changed(interview_id: uuid.UUID) -> None:
    """Tell live connections to re-read consent. The candidate's room stops capture and the
    server stops accepting monitoring data as soon as this arrives."""
    bus.publish(interview_id, {"type": "consent_changed"})
