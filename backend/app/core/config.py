"""Environment-based configuration. No secrets have defaults that work in production."""

from __future__ import annotations

from functools import lru_cache
from typing import Annotated, Literal

from pydantic import Field, SecretStr, field_validator, model_validator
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
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
