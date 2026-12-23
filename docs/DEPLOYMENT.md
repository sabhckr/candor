# Deployment

| Piece | Where | Does |
|---|---|---|
| Images | `backend/Dockerfile`, `web/Dockerfile` | API and website; both run without root |
| Compose | `docker-compose.yml` | the whole stack on one machine |
| Kubernetes | `deploy/k8s` | `base`, plus overlays `local` and `production` |
| GitHub Actions | `.github/workflows/ci.yml` | tests, builds, starts, scans; publishes from `main` |
| Jenkins | `Jenkinsfile`, `deploy/jenkins` | builds and deploys to a cluster it can reach |

GitHub Actions cannot reach a computer at home, and a self-hosted runner on a public
repository would let a stranger's pull request run code on it. So GitHub publishes images,
and Jenkins, running next to the cluster, fetches `main` and deploys.

## Limits to know first

- **One API copy.** Live events use an in-memory bus (ARCHITECTURE.md, "Fan-out caveat").
  Do not raise `replicas` for `api`. The website can have several copies.
- **A release interrupts the API for some seconds.** Do not release during an exam.
- **Migrations are not undone** by going back to an older image. Back up the database first.
- Kubernetes on one computer is for learning and testing. If the computer stops, so does
  everything on it.

## Docker Compose

```bash
scripts/docker-env.sh                 # random secrets in .env, once
docker compose up --build --wait
scripts/docker-smoke.sh               # sample data, then checks pages, API and sign-in
```

Open <http://localhost:3500>. Sign in as `hr@sample.candor.test` with `CANDOR_DEV_PASSWORD`
from `.env`. `docker compose down` stops it; adding `-v` also deletes its data.

## Kubernetes on this computer

Needs `colima docker docker-buildx kubernetes-cli k9s` (Homebrew). The machine may use 3 GB
of memory, so stop it when it is not needed.

```bash
scripts/k8s-local.sh up               # http://localhost:3600
scripts/k8s-local.sh k9s              # look around
scripts/k8s-local.sh stop             # free the memory; data is kept
```

In k9s: `:pods`, then `l` for logs, `d` to describe, `s` for a shell, `Esc` to go back and
`:q` to leave. `ctrl-d` deletes what is selected.

## Jenkins on this computer

```bash
scripts/jenkins-local.sh up           # http://localhost:8480, user "admin"
```

The password is in `deploy/jenkins/.env`. The job `candor` looks for new commits on `main`
every five minutes. For each it waits for GitHub's test results, builds the images and
deploys to the local cluster; tick `FULL_TESTS` to run every test here too. If the new
version does not start, `deploy/release.sh` puts back the exact version that was running.

The job must only build branches you trust: it controls Docker on its machine.

## Production cluster

Not done yet: no cluster, domain or production database has been chosen.

1. A cluster with an ingress controller that allows WebSockets, a network plugin that
   enforces NetworkPolicies, and cert-manager with a ClusterIssuer called `letsencrypt`.
2. PostgreSQL 17 with daily backups and a tested restore.
3. Replace `candor.example.com` in `deploy/k8s/overlays/production`.
4. Create the secret from a file kept out of git:

   ```bash
   kubectl apply -f deploy/k8s/overlays/production/namespace.yaml
   kubectl -n candor create secret generic candor-secrets --from-env-file=production.env
   ```

   It needs `CANDOR_DATABASE_URL`, `CANDOR_SECRET_KEY`, `CANDOR_RECORDING_KEY`,
   `CANDOR_ICE_SERVERS` with a TURN server, and `CANDOR_SMTP_HOST`, `_USERNAME`,
   `_PASSWORD` with `CANDOR_EMAIL_FROM`. For the live exam room add `CANDOR_LIVEKIT_URL`,
   `_API_KEY` and `_API_SECRET`. **Keep a copy of the recording key somewhere safe:**
   without it, existing recordings cannot be opened. `--from-env-file` keeps quotes, so
   write values without them.
5. If the images on ghcr.io are private, give the cluster an image pull secret.
6. Give Jenkins the cluster's kubeconfig and set `PRODUCTION_CONTEXT`. Its release step
   then appears, and waits for a person to approve.
7. Create the first administrator:
   `kubectl -n candor exec -it deployment/api -- candor bootstrap --help`

Set `CANDOR_REDIS_URL` wherever there is more than one process: without it rate limits are
counted in each process separately.
