#!/bin/bash
# Development only. Opens a Cloudflare quick tunnel to the local web app (port 3100) and
# writes the tunnel's address into backend/.env, so emailed links point at the tunnel.
# A quick tunnel gets a new address every time, so run this first, then start the backend.
# Stop it with Ctrl+C. Never use this for production.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/backend/.env"
PORT="${1:-3100}"

command -v cloudflared >/dev/null || { echo "cloudflared is not installed. Run: brew install cloudflared"; exit 1; }
[ -f "$ENV_FILE" ] || { echo "No backend/.env found at $ENV_FILE"; exit 1; }

LOG="$(mktemp)"
cloudflared tunnel --url "http://localhost:$PORT" >"$LOG" 2>&1 &
PID=$!
trap 'kill "$PID" 2>/dev/null; rm -f "$LOG"' EXIT

URL=""
for _ in $(seq 1 45); do
  # api.trycloudflare.com is Cloudflare's own address, which appears in its error messages.
  URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | grep -vF '//api.' | head -1 || true)"
  [ -n "$URL" ] && break
  kill -0 "$PID" 2>/dev/null || break
  sleep 1
done
if [ -z "$URL" ]; then
  echo "The tunnel did not give an address. Its output was:"; cat "$LOG"; exit 1
fi

set_line() {  # set_line KEY VALUE: replace the line if present, otherwise add it
  if grep -q "^$1=" "$ENV_FILE"; then
    KEY="$1" VALUE="$2" perl -pi -e 's/^\Q$ENV{KEY}\E=.*/$ENV{KEY}=$ENV{VALUE}/' "$ENV_FILE"
  else
    printf '\n%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  fi
}
set_line CANDOR_PUBLIC_WEB_URL "$URL"
set_line CANDOR_ALLOWED_ORIGINS "$URL,http://localhost:$PORT"

echo
echo "Tunnel address:  $URL"
echo "backend/.env now points at it. Start (or restart) the backend now."
echo "Leave this window open. Ctrl+C closes the tunnel."
wait "$PID"
