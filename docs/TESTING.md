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
| `tests/test_audit_and_ops.py` | audit chain + tamper detection, append-only triggers, security headers, production config guards (incl. recording key) |
| `tests/test_live.py` | room lifecycle, socket security (Origin, CSRF hello, assignment, closed rooms), measurement ingest and strict schemas, rules → feed, video-only mode stores nothing, withdrawal mid-interview, transcription (fake engine), notes and reviews (judgmental notes refused), categories and guardrail, encrypted recording round trip with ffmpeg |
| `tests/test_live_rules.py` | rule thresholds and wording, needs-verification patterns, guardrail on rule and AI text, AI input is numbers + transcript only |

## Frontend

```bash
cd web
npm test            # unit tests (node --test, no browser): DSP, ocular, gaze, scheduler, turns, overlay sync
npm run typecheck && npm run lint && npm run build
```

`tests/unit/dsp.test.ts` synthesises plane waves with fractional delays and checks that
GCC-PHAT recovers the delay and SRP-PHAT recovers the bearing on each array profile, that
an unknown stereo pair gives only a side, and that one or duplicated channels are reported
as unavailable. `tests/unit/ocular.test.ts` covers eye geometry signs, baseline-relative
blink detection and duration, loss reasons, calibration fitting and One-Euro smoothing.
`tests/unit/gaze.test.ts` covers direction classification from angles and from a calibrated
screen point, the 150 ms change and 300 ms unknown hysteresis, noise and short losses not
changing the direction, gaze periods for the change log and timeline, and overlay
interpolation (positions blended, categories never mixed, no extrapolation, no blending
across gaps). `tests/unit/gaze-check.test.ts` simulates the guided gaze check at 30 fps:
a tracker that measures the eyes separately from the head passes A–D; eye angles reading
0.6× too small are corrected by the gain from B; a tracker that mixes head movement into
the eye angle fails A, B and C and gets no gain; a direction invented during blinks fails D;
no data gives no verdict. The live-room e2e runs the whole check on the synthetic camera
(no face) and expects "not enough data" for every test, never a pass or fail.
`tests/unit/scheduler.test.ts` covers the frame scheduler's priorities and
minimum rates.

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
agreement and device check, the waiting room, and HR seeing the measured result.

`e2e/live-room.spec.ts` runs a whole live interview: HR opens the room and joins to
observe; the candidate sees nothing switched on until they press *Join interview*; HR
receives video and live measurements (MediaPipe runs on the synthetic camera); camera
off/on appears in the feed; a note is added and a judgmental one is refused; a detection
is reviewed; the candidate withdraws, every track stops on their side and HR is told;
the replay opens. Set `E2E_SCREENSHOTS=<dir>` to save screenshots of both rooms.

Expected console noise: MediaPipe prints `INFO: Created TensorFlow Lite XNNPACK delegate`
to stderr, which Chrome shows as a console error.

## Manual checks still required

* Camera/microphone **success** path on real hardware in Safari and Firefox, including the
  live room and MediaPipe tracking.
* Tracking quality with real faces (the synthetic camera has no face, so e2e covers the
  pipeline, not accuracy).
* Two machines on different networks (needs a TURN server).
* Screen-reader pass (VoiceOver, NVDA) over the candidate flow.
