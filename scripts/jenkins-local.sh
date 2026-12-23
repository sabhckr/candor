#!/usr/bin/env bash
# Jenkins on this computer, in the same machine as scripts/k8s-local.sh.
#   scripts/jenkins-local.sh up      start it: http://localhost:8480 (user "admin")
#   scripts/jenkins-local.sh stop    stop it (settings and build history are kept)
# CANDOR_BRANCH chooses the branch it builds (default main); it looks for new commits
# every five minutes. Only this computer can open it. It controls Docker in that machine,
# so treat its password like an administrator's.
set -euo pipefail
cd "$(dirname "$0")/.."
export DOCKER_CONTEXT=colima-candor
ENV_FILE=deploy/jenkins/.env

case "${1:-}" in
  up)
    scripts/k8s-local.sh prepare
    [ -e $ENV_FILE ] || (umask 077; echo "JENKINS_ADMIN_PASSWORD=$(openssl rand -hex 12)" > $ENV_FILE)
    docker build -t candor-jenkins deploy/jenkins
    docker rm -f candor-jenkins >/dev/null 2>&1 || true
    # Host network: the machine's own localhost, where Kubernetes listens. The address
    # below keeps Jenkins off the local network.
    docker run -d --name candor-jenkins --network host --restart unless-stopped \
      --env-file $ENV_FILE -e CANDOR_BRANCH="${CANDOR_BRANCH:-main}" \
      -e JENKINS_OPTS="--httpListenAddress=127.0.0.1 --httpPort=8480" \
      -e KUBECONFIG=/kube/config \
      --group-add "$(docker run --rm -v /var/run/docker.sock:/s redis:7-alpine stat -c %g /s)" \
      -v candor-jenkins:/var/jenkins_home \
      -v /var/run/docker.sock:/var/run/docker.sock \
      -v /etc/rancher/k3s/k3s.yaml:/kube/config:ro \
      candor-jenkins >/dev/null
    echo "Jenkins is starting: http://localhost:8480  user admin, password in $ENV_FILE"
    ;;
  stop) docker stop candor-jenkins ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
