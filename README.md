# Candor

**Interview intelligence that presents evidence and leaves decisions to people.**

Candor is an HR-provided interview platform. Candidates join voluntarily after a transparent,
versioned monitoring notice and choose, scope by scope, what they agree to. Interviewers
get context labelled as **◆ measured**, **◇ AI interpretation** or **● human judgment**.
Nothing in Candor rejects a candidate automatically, and declining monitoring leads to an
alternative arrangement, not a penalty.

## What works today (first vertical slice)

| Area | Status |
| --- | --- |
| Staff sign-in, roles (admin / HR / interviewer), org isolation | working, tested |
| Roles & rubrics, candidates, scheduling, interviewer assignment | working, tested |
| Invitation links (fragment token, expiry, revocation) | working, tested |
| Monitoring notice (versioned + hashed), granular opt-in consent | working, tested |
| Candidate device check (camera, lighting, frozen frame, mic, network, browser) | working; e2e with synthetic devices |
| Decline → alternative arrangement, accommodation requests, HR replies | working, tested |
| Candidate privacy centre (change/withdraw consent, data requests, history) | working, tested |
| Hash-chained audit log + append-only DB triggers | working, tested |
| Live video room, transcription, gaze/audio analytics, integrity events, reports | **not built yet**: shown in the UI as "Not in this build" |

See [docs/ROADMAP.md](docs/ROADMAP.md) for the full TODO list.

## Run it locally

Requirements: Python 3.12, Node 22+, PostgreSQL 15+, Redis (optional; rate limits fall back
to in-process for a single worker).

```bash
# 1. Backend
cd backend
python3.12 -m venv .venv && .venv/bin/pip install -e ".[dev]"
cp .env.example .env          # then fill in CANDOR_SECRET_KEY and CANDOR_DEV_PASSWORD
createdb candor
set -a && . ./.env && set +a
.venv/bin/alembic upgrade head
.venv/bin/python -m app.devseed            # sample org "Sample Co (demo data)"
.venv/bin/uvicorn app.main:app --port 8100 --reload

# 2. Web (second terminal)
cd web && npm install
CANDOR_API_ORIGIN=http://127.0.0.1:8100 npx next dev -p 3100
```

Open <http://localhost:3100> and sign in as `hr@sample.candor.test` with the
`CANDOR_DEV_PASSWORD` from `backend/.env`. Schedule an interview, create an invitation
link, and open it in a private window to go through the candidate flow.

For a real organisation (no sample data):

```bash
cd backend && .venv/bin/candor bootstrap --org "Acme" --slug acme --email you@acme.com --name "Your Name"
```

## Tests

```bash
cd backend && .venv/bin/pytest && .venv/bin/ruff check app tests && .venv/bin/mypy app
cd web && npm run typecheck && npm run lint && npm run build && npm run e2e
```

Details, including the PostgreSQL run and what each suite covers, are in
[docs/TESTING.md](docs/TESTING.md).

## Documentation

* [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): system design, schema, API, real-time video
  and AI architecture
* [docs/SECURITY.md](docs/SECURITY.md): threat model and controls, with the tests that cover them
* [docs/ROADMAP.md](docs/ROADMAP.md): milestones and TODO list
* [docs/TESTING.md](docs/TESTING.md)

## Limitations to know

* Webcam gaze estimation (when built) is approximate. It varies with hardware, glasses,
  lighting and individual differences, and is never evidence of dishonesty.
* A normal website cannot see other tabs or applications, block extensions, or scan
  devices. Candor does not claim to.
* `docker-compose.yml` and the Dockerfiles have not been run yet.
