from __future__ import annotations

import contextlib
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable

from fastapi import FastAPI, Request, Response
from sqlalchemy import text

from app.api.routes import (
    auth,
    candidate,
    companion,
    exam_candidate,
    exam_staff,
    exams,
    hiring,
    live,
)
from app.core.config import get_settings
from app.core.db import get_engine
from app.realtime import hub
from app.services import jobs


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        extra = getattr(record, "ctx", None)
        if isinstance(extra, dict):
            payload.update(extra)
        return json.dumps(payload)


def _configure_logging() -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers = [handler]
    root.setLevel(logging.INFO)


log = logging.getLogger("candor.http")

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}


def create_app() -> FastAPI:
    settings = get_settings()
    if settings.environment != "test":
        _configure_logging()

    @contextlib.asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        # Background jobs (emails, exam expiry, evidence deletion) run in this process by
        # default; tests drive them directly.
        inline = settings.jobs_inline and settings.environment != "test"
        if inline:
            jobs.start_worker_thread()
        yield
        if inline:
            jobs.stop_worker_thread()

    app = FastAPI(
        lifespan=lifespan,
        title="Candor API",
        version="0.1.0",
        docs_url="/api/docs" if settings.environment != "production" else None,
        openapi_url="/api/openapi.json" if settings.environment != "production" else None,
    )

    @app.middleware("http")
    async def request_context(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        rid = request.headers.get("x-request-id") or uuid.uuid4().hex
        start = time.perf_counter()
        response = await call_next(request)
        for k, v in SECURITY_HEADERS.items():
            response.headers.setdefault(k, v)
        response.headers["X-Request-ID"] = rid
        # Paths only: query strings and bodies may carry personal data or tokens.
        log.info(
            "request",
            extra={
                "ctx": {
                    "request_id": rid,
                    "method": request.method,
                    "path": request.url.path,
                    "status": response.status_code,
                    "ms": round((time.perf_counter() - start) * 1000, 1),
                }
            },
        )
        return response

    app.include_router(auth.router)
    app.include_router(auth.staff_router)
    app.include_router(hiring.router)
    app.include_router(exams.router)
    app.include_router(exam_staff.router)
    app.include_router(exam_candidate.router)
    app.include_router(candidate.router)
    app.include_router(live.router)
    app.include_router(companion.router)
    app.include_router(hub.router)

    @app.get("/api/health", tags=["ops"])
    def health() -> dict[str, str]:
        with get_engine().connect() as conn:
            conn.execute(text("select 1"))
        return {"status": "ok"}

    @app.get("/api/health/probe", tags=["ops"])
    def probe(kb: int = 64) -> Response:
        """Fixed-size payload the device check downloads to estimate bandwidth."""
        size = max(1, min(kb, 512)) * 1024
        return Response(b"0" * size, media_type="application/octet-stream")

    return app


app = create_app()
