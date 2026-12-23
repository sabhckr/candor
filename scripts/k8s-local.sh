#!/usr/bin/env bash
# Candor on this computer's Kubernetes (Colima), without touching any other cluster.
#   scripts/k8s-local.sh up      start the machine, build, deploy, open http://localhost:3600
#   scripts/k8s-local.sh deploy  build and deploy only
#   scripts/k8s-local.sh prepare the machine, namespace and secrets only (Jenkins deploys)
#   scripts/k8s-local.sh open    forward http://localhost:3600 to the website
#   scripts/k8s-local.sh k9s     look around with k9s
#   scripts/k8s-local.sh stop    stop the machine and free its memory (data is kept)
set -euo pipefail
cd "$(dirname "$0")/.."
PROFILE=candor
CTX=colima-$PROFILE            # always named, so nothing can go to another cluster
NS=candor-local
OVERLAY=deploy/k8s/overlays/local
export DOCKER_CONTEXT=$CTX
k() { kubectl --context "$CTX" -n "$NS" "$@"; }

machine() {
  colima status -p $PROFILE >/dev/null 2>&1 ||
    colima start -p $PROFILE --cpus 3 --memory 3 --disk 20 --root-disk 10 --kubernetes \
      --ssh-config=false --mount "$PWD"
}

secrets() {
  [ -e $OVERLAY/.env ] && return
  local pg; pg=$(openssl rand -hex 24)
  (umask 077; cat > $OVERLAY/.env <<ENV
POSTGRES_PASSWORD=$pg
CANDOR_DATABASE_URL=postgresql+psycopg://candor:$pg@postgres/candor
CANDOR_SECRET_KEY=$(openssl rand -hex 32)
CANDOR_DEV_PASSWORD=$(openssl rand -hex 10)
ENV
  )
  echo "Wrote $OVERLAY/.env (sign-in password: CANDOR_DEV_PASSWORD)."
}

# The namespace and secret exist before anything is deployed, here or by Jenkins.
prepare() {
  secrets
  kubectl --context "$CTX" apply -f $OVERLAY/namespace.yaml
  k create secret generic candor-secrets --from-env-file=$OVERLAY/.env \
    --dry-run=client -o yaml | k apply -f -
}

deploy() {
  prepare
  docker build -t candor-api:local backend
  docker build -t candor-web:local web
  kubectl --context "$CTX" apply -k $OVERLAY
  # The image name stays the same, so ask for new copies.
  k rollout restart deployment/api deployment/web
  k rollout status statefulset/postgres --timeout=180s
  k rollout status deployment/api --timeout=240s
  k rollout status deployment/web --timeout=240s
  k exec deployment/api -c api -- python -m app.devseed >/dev/null
  echo "Deployed. Sign in as hr@sample.candor.test."
}

open_site() { echo "http://localhost:3600 (Ctrl+C to stop)"; k port-forward service/web 3600:80; }

case "${1:-}" in
  up) machine; deploy; open_site ;;
  prepare) machine; prepare ;;
  deploy) deploy ;;
  open) open_site ;;
  k9s) exec k9s --context "$CTX" -n "$NS" ;;
  stop) colima stop -p $PROFILE ;;
  *) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
