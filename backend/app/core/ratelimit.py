"""Fixed-window rate limiting: Redis when configured, in-process fallback otherwise.

The in-process fallback is only correct for a single worker; production deployments
must set CANDOR_REDIS_URL (see docs/DEPLOYMENT.md).
"""

from __future__ import annotations

import logging
import threading
import time

import redis

from app.core.config import get_settings

log = logging.getLogger(__name__)


class RateLimiter:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._local: dict[str, tuple[int, int]] = {}
        self._redis: redis.Redis | None = None
        url = get_settings().redis_url
        if url:
            try:
                client = redis.Redis.from_url(url, socket_timeout=0.5, socket_connect_timeout=0.5)
                client.ping()
                self._redis = client
            except redis.RedisError:
                log.warning("redis unavailable; using in-process rate limiting")

    def hit(self, key: str, limit: int, window_seconds: int = 60) -> bool:
        """Record a hit; return True if the caller is still within the limit."""
        window = int(time.time()) // window_seconds
        bucket = f"candor:rl:{key}:{window}"
        if self._redis is not None:
            try:
                pipe = self._redis.pipeline()
                pipe.incr(bucket)
                pipe.expire(bucket, window_seconds * 2)
                count = int(pipe.execute()[0])
                return count <= limit
            except redis.RedisError:
                log.warning("redis error during rate limiting; falling back to local")
        with self._lock:
            stored_window, count = self._local.get(bucket, (window, 0))
            count += 1
            self._local[bucket] = (stored_window, count)
            if len(self._local) > 10_000:
                self._local = {k: v for k, v in self._local.items() if v[0] == window}
            return count <= limit

    def reset(self) -> None:
        with self._lock:
            self._local.clear()


_limiter: RateLimiter | None = None


def get_limiter() -> RateLimiter:
    global _limiter
    if _limiter is None:
        _limiter = RateLimiter()
    return _limiter
