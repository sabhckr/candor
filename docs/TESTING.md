# Testing

## Backend (pytest)

```bash
cd backend
.venv/bin/pytest                    # SQLite, fast
CANDOR_TEST_DATABASE_URL=postgresql+psycopg://localhost/candor_test .venv/bin/pytest
.venv/bin/ruff check app tests && .venv/bin/mypy app
```

The PostgreSQL run applies the real Alembic migrations (dropping and recreating the
`public` schema of the test database), so it also tests the append-only triggers. The test
database must be dedicated to tests.

| File | Covers |
| --- | --- |
| `tests/test_auth_rbac.py` | login, hashed sessions, enumeration resistance, rate limiting, CSRF/Origin, logout, role guards, interviewer scoping, org isolation |
| `tests/test_candidate_flow.py` | invitation links, notice integrity, opt-in consent, device-check readiness, decline → alternative, accommodations, privacy centre, cancellation, cookie separation |
| `tests/test_audit_and_ops.py` | audit chain + tamper detection, append-only triggers, security headers, production config guards |

## Frontend

```bash
cd web
npm run typecheck && npm run lint && npm run build
```

API types are generated from the backend's OpenAPI (`npm run gen:api`), so contract
drift fails `typecheck`.

## End-to-end (Playwright)

Runs against a live stack with the sample organisation seeded:

```bash
cd backend && set -a && . ./.env && set +a && .venv/bin/python -m app.devseed
# start the API and web servers (see README), then:
cd web && CANDOR_DEV_PASSWORD=… npm run e2e
```

Chrome runs with `--use-fake-device-for-media-stream`, so the device check exercises the
real `getUserMedia`, canvas luminance, freeze detection and WebAudio level code against a
synthetic camera and tone. It covers HR scheduling and invitation, the candidate's
consent and device check, the waiting room, and HR seeing the measured result.

## Manual checks still required

* Camera/microphone **success** path on real hardware in Safari and Firefox.
* Screen-reader pass (VoiceOver, NVDA) over the candidate flow.
