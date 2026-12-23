"""Background jobs kept in PostgreSQL.

A job is a row in `job_queue`, inserted in the same transaction as the change that needs it,
so an invitation and its email either both exist or neither does. A worker claims due rows
(`FOR UPDATE SKIP LOCKED`, so several workers never take the same job), runs the handler and
retries failures with a growing delay. Jobs survive restarts; Redis is not involved.

The worker runs as a thread inside the API process by default (`CANDOR_JOBS_INLINE`), which
lets a job publish to the in-memory live bus. `candor worker` runs the same loop on its own.
"""

from __future__ import annotations

import contextlib
import logging
import threading
import time
from collections.abc import Callable, Iterator
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.db import as_utc, get_db, utcnow
from app.models import JobRecord
from app.models.enums import JobStatus

log = logging.getLogger("candor.jobs")

# (db, payload, attempt number starting at 1, max attempts). Raise to retry.
Handler = Callable[[Session, dict[str, Any], int, int], None]
Periodic = Callable[[Session], Any]

_handlers: dict[str, Handler] = {}
_periodic: dict[str, tuple[int, Periodic]] = {}
_last_run: dict[str, float] = {}

STALE_AFTER = timedelta(minutes=10)
BACKOFF_SECONDS = (30, 120, 600, 1800, 3600)


def handler(kind: str) -> Callable[[Handler], Handler]:
    def register(fn: Handler) -> Handler:
        _handlers[kind] = fn
        return fn

    return register


def periodic(name: str, every_seconds: int) -> Callable[[Periodic], Periodic]:
    """A function the worker calls about every `every_seconds` (first call at start)."""

    def register(fn: Periodic) -> Periodic:
        _periodic[name] = (every_seconds, fn)
        return fn

    return register


def enqueue(
    db: Session,
    kind: str,
    payload: dict[str, Any],
    *,
    run_at: datetime | None = None,
    max_attempts: int = 5,
) -> JobRecord:
    """Queue a job. The caller commits, so the job lands with the change it belongs to."""
    job = JobRecord(
        kind=kind, payload=payload, run_at=run_at or utcnow(), max_attempts=max_attempts
    )
    db.add(job)
    db.flush()
    return job


@contextlib.contextmanager
def _session() -> Iterator[Session]:
    gen = get_db()
    db = next(gen)
    try:
        yield db
    finally:
        with contextlib.suppress(StopIteration):
            next(gen)


def _claim(db: Session) -> JobRecord | None:
    now = utcnow()
    # A worker that died mid-job leaves its row "running": put those back.
    for stale in db.scalars(
        select(JobRecord)
        .where(JobRecord.status == JobStatus.RUNNING, JobRecord.locked_at < now - STALE_AFTER)
        .with_for_update(skip_locked=True)
    ):
        stale.status = JobStatus.QUEUED
        stale.run_at = now
    job = db.scalar(
        select(JobRecord)
        .where(JobRecord.status == JobStatus.QUEUED, JobRecord.run_at <= now)
        .order_by(JobRecord.run_at, JobRecord.created_at)
        .limit(1)
        .with_for_update(skip_locked=True)
    )
    if job is not None:
        job.status = JobStatus.RUNNING
        job.locked_at = now
        job.attempts += 1
    db.commit()
    return job


def run_due(limit: int = 100) -> int:
    """Run jobs that are due, one at a time. Returns how many ran (including failures)."""
    ran = 0
    while ran < limit:
        with _session() as db:
            job = _claim(db)
            if job is None:
                return ran
            ran += 1
            job_id, kind = job.id, job.kind
            fn = _handlers.get(kind)
            error: str | None = None
            try:
                if fn is None:
                    raise LookupError(f"no handler for job kind {kind!r}")
                fn(db, dict(job.payload), job.attempts, job.max_attempts)
                db.commit()
            except Exception as exc:  # noqa: BLE001 (record and retry; one job must not stop the rest)
                db.rollback()
                error = f"{type(exc).__name__}: {exc}"[:2000]
                log.warning("job %s (%s) failed: %s", job_id, kind, error)
            current = db.get(JobRecord, job_id)
            if current is None:
                continue
            if error is None:
                current.status = JobStatus.DONE
                current.finished_at = utcnow()
                current.last_error = None
            elif current.attempts >= current.max_attempts:
                current.status = JobStatus.FAILED
                current.finished_at = utcnow()
                current.last_error = error
            else:
                delay = BACKOFF_SECONDS[min(current.attempts - 1, len(BACKOFF_SECONDS) - 1)]
                current.status = JobStatus.QUEUED
                current.run_at = utcnow() + timedelta(seconds=delay)
                current.last_error = error
            current.locked_at = None
            db.commit()
    return ran


def run_periodic(force: bool = False) -> list[str]:
    """Call periodic functions that are due. Returns the names that ran."""
    ran: list[str] = []
    now = time.monotonic()
    for name, (every, fn) in list(_periodic.items()):
        last = _last_run.get(name)
        if not force and last is not None and now - last < every:
            continue
        _last_run[name] = now
        with _session() as db:
            try:
                fn(db)
                db.commit()
                ran.append(name)
            except Exception:  # noqa: BLE001 (keep the worker alive)
                db.rollback()
                log.exception("periodic job %s failed", name)
    return ran


def due_in(job: JobRecord) -> float:
    return (as_utc(job.run_at) - utcnow()).total_seconds()


# ------------------------------------------------------------------ worker loop

_stop = threading.Event()
_thread: threading.Thread | None = None


def work_forever(poll_seconds: float = 2.0) -> None:
    _load_handlers()
    while not _stop.is_set():
        try:
            run_due()
            run_periodic()
        except Exception:  # noqa: BLE001 (e.g. the database is briefly unreachable)
            log.exception("job worker loop error")
        _stop.wait(poll_seconds)


def start_worker_thread() -> None:
    global _thread
    if _thread is not None and _thread.is_alive():
        return
    _stop.clear()
    _thread = threading.Thread(target=work_forever, name="candor-jobs", daemon=True)
    _thread.start()


def stop_worker_thread() -> None:
    _stop.set()


def _load_handlers() -> None:
    """Import the modules that register handlers and periodic functions."""
    from app.services import email, exam_recordings, exam_sessions  # noqa: F401
