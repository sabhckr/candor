#!/usr/bin/env bash
# Write .env for docker compose with fresh random secrets. Never overwrites one.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -e .env ]; then echo ".env already exists; left as it is."; exit 0; fi
umask 077
cat > .env <<ENV
POSTGRES_PASSWORD=$(openssl rand -hex 24)
CANDOR_SECRET_KEY=$(openssl rand -hex 32)
# Password of the sample staff accounts made by "python -m app.devseed".
CANDOR_DEV_PASSWORD=$(openssl rand -hex 10)
ENV
echo "Wrote .env (this computer only; git ignores it)."
