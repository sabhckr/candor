#!/usr/bin/env bash
# Check a running Compose stack from the outside: pages, API, sign-in and vision files.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
base="http://localhost:${CANDOR_WEB_PORT:-3500}"
docker compose exec -T api python -m app.devseed >/dev/null
check() { # name, expected status, curl arguments
  local got; got=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "${@:3}")
  [ "$got" = "$2" ] && echo "ok   $1" || { echo "FAIL $1: $got, expected $2"; exit 1; }
}
check "sign-in page" 200 "$base/login"
check "API and database through the website" 200 "$base/api/health"
check "face model" 200 "$base/models/face_landmarker.task"
sign_in() { printf '{"email":"hr@sample.candor.test","password":"%s"}' "$1"; }
check "sign-in" 200 -H "Origin: $base" --json "$(sign_in "$CANDOR_DEV_PASSWORD")" "$base/api/auth/login"
check "wrong password refused" 401 -H "Origin: $base" --json "$(sign_in wrong-password)" "$base/api/auth/login"
# The only kind of sign-in another site can make a browser send without permission.
check "form sign-in from another site refused" 422 -H "Origin: https://elsewhere.example" \
  -H "Content-Type: text/plain" -d "$(sign_in "$CANDOR_DEV_PASSWORD")" "$base/api/auth/login"
jar=$(mktemp); trap 'rm -f "$jar"' EXIT
curl -s -o /dev/null -c "$jar" --json "$(sign_in "$CANDOR_DEV_PASSWORD")" "$base/api/auth/login"
check "change without the CSRF token refused" 403 -b "$jar" -H "Origin: $base" --json '{}' "$base/api/jobs"
