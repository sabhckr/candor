"""Environment-based configuration. No secrets have defaults that work in production."""

from __future__ import annotations

from functools import lru_cache
from typing import Annotated, Literal

from pydantic import AliasChoices, Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="CANDOR_", env_file=".env", extra="ignore")

    environment: Literal["development", "test", "production"] = "development"
    database_url: str = "postgresql+psycopg://localhost/candor"
    redis_url: str | None = "redis://localhost:6379/0"

    # Used to key HMACs (IP hashing, audit chain). Must be set explicitly in production.
    secret_key: SecretStr = SecretStr("dev-only-insecure-secret-key-change-me")

    # Public base URL of the web app, used to build invitation links.
    public_web_url: str = "http://localhost:3000"
    # Origins allowed to make state-changing requests (CSRF defence in depth).
    # Comma-separated in the environment, e.g. "https://candor.example,https://admin.candor.example".
    allowed_origins: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: ["http://localhost:3000"]
    )

    cookie_secure: bool = False
    staff_session_hours: int = 12
    candidate_session_hours: int = 6
    invitation_valid_days: int = 7

    login_rate_limit_per_minute: int = 10
    candidate_token_rate_limit_per_minute: int = 20

    # ---- live interviews
    # WebRTC ICE servers handed to browsers, as JSON, e.g.
    # [{"urls": "turn:turn.example:3478", "username": "u", "credential": "p"}].
    # Empty means direct connections only (fine on one network; production needs TURN).
    ice_servers: list[dict[str, object]] = Field(default_factory=list)
    # Cloudflare Realtime TURN key (dashboard: Realtime > TURN Server). When both are set,
    # each participant gets short-lived TURN credentials on joining (app/realtime/ice.py).
    turn_cloudflare_key_id: str | None = None
    turn_cloudflare_key_token: SecretStr | None = None
    # How long those credentials stay valid; longer than the longest interview.
    turn_ttl_seconds: int = Field(default=6 * 3600, ge=600, le=48 * 3600)
    # Where encrypted recordings are written.
    media_dir: str = "media"
    # Base64 of 32 random bytes; wraps each recording's data key. Required in production.
    # In development a key is derived from secret_key so recordings still work.
    recording_key: SecretStr | None = None
    ffmpeg_path: str = "ffmpeg"

    # Speech-to-text with faster-whisper, on this server.
    transcription_enabled: bool = True
    whisper_model: str = "base.en"
    whisper_compute_type: str = "int8"

    # AI-written descriptions via the Claude API. Off unless a key is configured.
    anthropic_api_key: SecretStr | None = Field(
        default=None, validation_alias=AliasChoices("CANDOR_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY")
    )
    ai_model: str = "claude-opus-5-5"
    ai_summary_interval_seconds: int = 60

    # ---- background jobs and email
    # Run the job worker as a thread inside the API process. With one API process (today)
    # this lets jobs publish to the in-memory live bus. Set false and run `candor worker`
    # when the worker should be its own process.
    jobs_inline: bool = True
    # "file" writes each email as a JSON file under email_outbox_dir (development, tests);
    # "console" logs it; "smtp" sends it. Production must use "smtp".
    email_backend: Literal["file", "console", "smtp"] = "file"
    email_outbox_dir: str = "media/outbox"
    email_from: str = "Candor <no-reply@localhost>"
    smtp_host: str | None = None
    smtp_port: int = 587
    smtp_username: str | None = None
    smtp_password: SecretStr | None = None
    smtp_security: Literal["starttls", "ssl", "none"] = "starttls"

    # ---- written exams
    approval_link_minutes: int = 30
    approval_resend_per_hour: int = 5
    # Snapshots and identity photos are hard-deleted this many days after capture.
    evidence_retention_days: int = 7
    # Total time a sitting's clock may be stopped for screen-share pauses.
    exam_pause_allowance_seconds: int = 300
    exam_heartbeat_seconds: int = 12
    # The 10-second return rule (fixed at 10 s, the time the agreement states).
    # Slack for the request that reports the return to reach the server.
    exam_exit_network_slack_seconds: int = Field(default=3, ge=0, le=30)

    # ---- live exam room (LiveKit media server)
    # The browser-facing URL (wss://...), and the API key and secret that sign access
    # tokens. All three, or none: without them the live exam room cannot be switched on.
    livekit_url: str | None = None
    livekit_api_key: str | None = None
    livekit_api_secret: SecretStr | None = None
    # Lifetime of a room access token. The media server renews it for connected browsers.
    livekit_token_minutes: int = Field(default=15, ge=2, le=120)
    # No heartbeat for this long is recorded as "connection lost".
    exam_connection_lost_seconds: int = 40
    # A sitting that never started is closed this long after its invitation expires; one
    # that started is closed by its deadline.
    # A TrueType font for PDF exports. The built-in font covers Latin text only; set this
    # (for example to a Noto Sans file) so names in other scripts render.
    pdf_font_path: str | None = None
    answer_saves_per_minute: int = 240
    event_ingest_per_minute: int = 600

    @field_validator("allowed_origins", mode="before")
    @classmethod
    def _split_origins(cls, v: object) -> object:
        if isinstance(v, str):
            return [o.strip().rstrip("/") for o in v.split(",") if o.strip()]
        return v

    @model_validator(mode="after")
    def _production_guards(self) -> Settings:
        if self.environment == "production":
            if self.secret_key.get_secret_value().startswith("dev-only"):
                raise ValueError("CANDOR_SECRET_KEY must be set in production")
            if len(self.secret_key.get_secret_value()) < 32:
                raise ValueError("CANDOR_SECRET_KEY must be at least 32 characters")
            if not self.cookie_secure:
                raise ValueError("CANDOR_COOKIE_SECURE must be true in production")
            if self.recording_key is None:
                raise ValueError("CANDOR_RECORDING_KEY must be set in production")
            if self.email_backend != "smtp":
                # The file and console backends write one-time links where others can read.
                raise ValueError("CANDOR_EMAIL_BACKEND must be smtp in production")
        lk = (self.livekit_url, self.livekit_api_key, self.livekit_api_secret)
        if any(lk) and not all(lk):
            raise ValueError(
                "set all of CANDOR_LIVEKIT_URL, CANDOR_LIVEKIT_API_KEY and "
                "CANDOR_LIVEKIT_API_SECRET, or none of them"
            )
        if self.livekit_url:
            allowed = ("wss://",) if self.environment == "production" else ("wss://", "ws://")
            if not self.livekit_url.startswith(allowed):
                raise ValueError("CANDOR_LIVEKIT_URL must start with wss://")
        if (
            self.livekit_api_secret is not None
            and len(self.livekit_api_secret.get_secret_value()) < 32
        ):
            raise ValueError("CANDOR_LIVEKIT_API_SECRET must be at least 32 characters")
        if self.email_backend == "smtp" and not self.smtp_host:
            raise ValueError("CANDOR_SMTP_HOST must be set when CANDOR_EMAIL_BACKEND is smtp")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
