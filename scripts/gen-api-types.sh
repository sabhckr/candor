#!/usr/bin/env bash
# Regenerate web/src/lib/api-schema.d.ts from the FastAPI OpenAPI schema.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/backend"
CANDOR_ENVIRONMENT=test .venv/bin/python -c \
  "import json; from app.main import create_app; print(json.dumps(create_app().openapi()))" \
  > "$root/web/openapi.json"
cd "$root/web"
npx openapi-typescript openapi.json -o src/lib/api-schema.d.ts
