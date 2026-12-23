# syntax=docker/dockerfile:1
# The API. Also used, with another command, for migrations and for `candor worker`.
FROM python:3.12-slim AS build
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /src
RUN python -m venv /venv
# Dependencies first, from pyproject.toml alone, so a code change does not reinstall them.
COPY pyproject.toml ./
RUN mkdir app && touch app/__init__.py && /venv/bin/pip install ".[transcription,ai,reports]" \
    && /venv/bin/pip uninstall -y candor-backend
COPY app ./app
RUN /venv/bin/pip install --no-deps .

# Lint, types and tests, the two halves at the same time. Some tests read files outside
# backend/, which come from the "repo" context:
#   docker build --target test --build-context repo=. backend
FROM build AS dev
RUN /venv/bin/pip install ".[dev]"
COPY . .
COPY --from=repo companion /companion
COPY --from=repo web/public/downloads /web/public/downloads
ENV PATH=/venv/bin:$PATH PYTHONPATH=/src

FROM dev AS lint
RUN ruff check app tests && ruff format --check app tests && mypy app && touch /lint-ok

FROM dev AS test
RUN pytest -q -p no:cacheprovider
COPY --from=lint /lint-ok /

FROM python:3.12-slim
# ffmpeg makes finished recordings seekable; the font covers names outside Latin in PDFs.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-noto-core \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 candor \
    && install -d -o candor -g candor -m 700 /data
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PATH=/venv/bin:$PATH CANDOR_MEDIA_DIR=/data
WORKDIR /srv/candor
COPY --from=build /venv /venv
COPY migrations ./migrations
COPY alembic.ini ./
USER 10001:10001
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD ["python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/api/health', timeout=2)"]
# Migrations are a separate step (docker-compose.yml, deploy/k8s), not run on every boot.
#
# One process only: live exam and interview events use an in-memory bus.
#
# X-Forwarded-For is believed only from private addresses (the web container and the
# ingress). With "*" the first address in the header would win, and a client could write
# any address there to get round the per-address rate limits.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", \
     "--timeout-graceful-shutdown", "10", \
     "--forwarded-allow-ips", "127.0.0.1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"]
