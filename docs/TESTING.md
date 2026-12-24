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
| `tests/test_setup_checks.py` | setup checks off by default, ordering, agreement scopes and re-agreement, locked while the room is open, full-screen and screen events with scope checks, app-check pairing/reports/expiry/unpairing, phone events and throttling, a closed phone page reported once and reopened, watchdog lost/reconnect, 410 after end or withdrawal, guardrail over every setup-check text |
| `tests/test_app_check_helper.py` | the real helper script: name normalising, `ps`/`tasklist`/`/proc` parsing, list matching, https rule, a full run against the API until the room ends, Ctrl+C sends a final report, `--preview` sends nothing, the downloadable copy matches the source |
| `tests/test_live_rules.py` | rule thresholds and wording, needs-verification patterns, guardrail on rule and AI text, AI input is numbers + transcript only |
| `tests/test_exams.py` | question bank: one correct option, validation, versions kept on edit, archive never deletes, immutable versions (PostgreSQL trigger); CSV import preview, per-row errors, all-or-nothing confirm, size and row limits; exams: 30-question build, totals, pinned versions, per-topic selection, safeguard validation, archive; HR-only access, CSRF, organisation isolation |
| `tests/test_exam_sittings.py` | candidate CSV; emailed links through the job queue, retries, bounces; expired, revoked and replaced links; one sitting per link; the state machine and its audit trail; nothing accepted before consent; exact safeguard list in the consent record; decline and reconsider; re-agreement when safeguards change; approval links single-use, expiring, superseded, rate-limited and bound to their candidate; identity photo encrypted and reviewed; HR exceptions with a mandatory reason; server clock and deadline; no correct answers in any candidate schema; idempotent autosave and refresh; candidate isolation; submit stops all monitoring; screen-share refusal, pause, allowance and resume; events stored once and in order; lost and restored connections; sockets; snapshots rate-limited and encrypted; 7-day deletion of files and rows; role and organisation checks on board, evidence and exports; board statuses; marking rules; report; decision only by a person; exports; two Start requests give one paper and one start time; a submit racing the deadline ends and marks once; judgemental HR notes refused; every screen watch audited at start and stop, including when the examiner's browser closes; a watch refused and not logged when nothing is shared or the start cannot be logged; watch audit writes never on the event loop; older notes do not block the decision; **two Start requests released at the same instant on separate threads and connections have exactly one winner (15 rounds), and a Submit at the same instant as the deadline sweep ends and marks the sitting once (15 rounds)** |
| `tests/test_exam_wording.py` | every exam label, status and email passes the wording guardrail; emails name the organisation and never ask for a password; the agreement lists only what is switched on and claims nothing a browser cannot do |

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
`tests/unit/exam-runtime.test.ts` covers the answer queue (sent once, retried with the same id, newer choice replaces a waiting one, stops when the exam stops), the countdown (follows the server, ignores the computer's date, does not move while paused) and the event reporter (batching, same ids on retry, counted blocked attempts, silent after the end). `tests/unit/exams.test.ts` covers exam totals (fixed and per-topic), topics with too few questions, and that a draft sends switched-off settings as off. `tests/unit/setup.test.ts` covers full-screen/tab/focus tallies, screen, app and phone state at a time (live and replay); `tests/unit/qr.test.ts` checks the in-house QR encoder (size by version, finder patterns, determinism, the version-10 limit, the SVG path); its output was also decoded with macOS CoreImage during development. `tests/unit/scheduler.test.ts` covers the frame scheduler's priorities and
minimum rates.

API types are generated from the backend's OpenAPI (`npm run gen:api`), so contract
drift fails `typecheck`.

## End-to-end (Playwright)

Runs against a live stack with the sample organisation seeded:

```bash
cd backend && set -a && . ./.env && set +a && .venv/bin/python -m app.devseed
# start the API, then a PRODUCTION web build (see below), then:
cd web && CANDOR_DEV_PASSWORD=… npm run e2e
```

**Run the exam specs against `next build && next start`, not `next dev`.** In development
React's strict mode mounts the exam page, cleans up and mounts it again, and the cleanup
stops the activity reporter for good, so no event ever reaches the server and every
assertion about the activity record fails. Production does not double-invoke effects. The
web server must also be on the port the API allows as an origin (3100 by default), or
every staff request is refused with "origin not allowed".

**`CANDOR_API_ORIGIN` is read when the web app is built, not when it starts.** It is baked
into `.next/routes-manifest.json` by the rewrite in `web/next.config.ts`, so give it to the
build and not only to `next start`:

```bash
cd web && CANDOR_API_ORIGIN=http://127.0.0.1:8100 npm run build
CANDOR_API_ORIGIN=http://127.0.0.1:8100 npx next start -p 3100
# check what the build actually points at:
grep -o 'http://127.0.0.1:[0-9]*' .next/routes-manifest.json | sort -u
```

A plain `npm run build` silently repoints the proxy at the default (port 8000), and every
staff request then fails with "Something went wrong on our side" at sign-in. Any later
build, including the one in the checks above, overwrites the manifest, so rebuild with the
variable before running the specs again.

**Keep the LiveKit settings out of `backend/.env`.** Several backend tests check what the
API does on a machine with no media server, and they read `.env` like the app does, so a
real `CANDOR_LIVEKIT_*` in it makes them fail. Put them in `backend/.env.e2e` (gitignored)
and source it only for the server and the specs:

```bash
cd backend && set -a && . ./.env && . ./.env.e2e && set +a && .venv/bin/uvicorn app.main:app --port 8100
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

`e2e/setup-checks.spec.ts` schedules an interview with all four setup checks: the
candidate sees them in the agreement; *Join* opens full screen and leaving it is reported
with its duration; a synthetic entire-screen share reaches HR and stops; the real helper is
started with `python3` using the code from the room, reports, and is stopped with Ctrl+C;
an emulated iPhone opens the companion link, leaves the page and comes back, then is reloaded (reported as closed, then connected again); the feed and
panel contain no judgement words; the replay shows the panel. Needs `python3` on the path.

Expected console noise: MediaPipe prints `INFO: Created TensorFlow Lite XNNPACK delegate`
to stderr, which Chrome shows as a console error.

## Manual checks still required

* Camera/microphone **success** path on real hardware in Safari and Firefox, including the
  live room and MediaPipe tracking.
* Tracking quality with real faces (the synthetic camera has no face, so e2e covers the
  pipeline, not accuracy).
* Two machines on different networks (needs a TURN server).
* Screen sharing in Safari and Firefox; full screen on macOS with a second display.
* The phone companion on real iOS Safari and Android Chrome (motion permission, screen
  lock, Wake Lock).
* The helper on real Windows and Linux desktops with the listed apps running.
* Screen-reader pass (VoiceOver, NVDA) over the candidate flow.

## Step 5 browser checks owed (not verified until done in a real browser)

Listed here so they are not forgotten or assumed. See [DECISIONS.md](DECISIONS.md), R2 and R3.

- The candidate's page shows **"An examiner is watching your screen"** while an examiner
  watches, and the notice goes away when the examiner stops or closes their tab.
- The examiner sees **"This candidate is not sharing a screen right now, so there is nothing
  to watch"** when they press Watch screen and the candidate is not sharing.
- After the Chrome/Edge rule is built: a screen-share exam opened in Firefox or Safari is
  stopped at the device check with a clear message; the same exam works in Chrome and Edge;
  an exam without screen sharing works in all four.

## Live exam room

`e2e/exam-group-room.spec.ts` runs three candidates and an examiner against a real LiveKit
server: each candidate publishes camera, microphone and screen; the test asks the media
server what each may do (publish only, no names, examiner hidden); the examiner sees every
tile play, opens one with sound and goes back to all; one candidate leaves full screen and
is shown a strict warning that never ends the sitting however long they stay out, and the
examiner's board counts it; another hides the page, is ended by the 10-second return rule,
asks for a new sitting, and HR gives one.

```bash
livekit-server --dev --bind 127.0.0.1 --keys "APIe2e: <a secret of 32+ characters>"
# API started with CANDOR_LIVEKIT_URL=ws://127.0.0.1:7880 and the same key and secret
cd web && CANDOR_DEV_PASSWORD=… CANDOR_LIVEKIT_API_KEY=APIe2e \
  CANDOR_LIVEKIT_API_SECRET=… E2E_LIVEKIT_HTTP=http://127.0.0.1:7880 \
  npx playwright test exam-group-room
```

Run it against a production build (`next build && next start`): in development React
mounts the exam page twice, and the first unmount stops the screen share (as on `main`).
Passed on 18 Dec 2026 (Chrome, macOS, LiveKit 1.14.1).

Run the exam browser tests one at a time (`--workers=1`): they measure time and need the
window in front.

`e2e/exam-warnings.spec.ts` needs the same stack and ffmpeg. The drawn face leaves the
picture, the page leaves full screen and a tone plays: it checks the strict warnings come
within five seconds, the examiner is alerted by name, and the report plays the recording
with the absences in bold.

`e2e/exam-look-away.spec.ts` needs the same stack. It shows the real face model a drawn face
that looks at the screen and then down, and checks that nothing is noted at first, the look
down is noted, the live board warns, the exam carries on and only the face model is
downloaded. It proves the chain, not accuracy on people. Passed on 23 Dec 2026.

`e2e/exam-strict-rules.spec.ts` needs the same stack. It takes the strict rules one at a
time in one sitting: choosing an answer moves on by itself; a paste, a copy and the
right-click menu in a written answer are refused, the candidate is told why, repeated
attempts are counted into one event on the record, and what was typed is still saved; a
second drawn person in the camera covers the questions with a warning that cannot be
clicked past, reaches the record, and uncovers them once they are gone; a question with its
own time counts down, closes when the time is up, moves the exam on, is recorded once, and
cannot be answered or restarted by going back to read it. Passed on 24 Dec 2026.

## Written-answer questions

`tests/test_written_answers.py` (33 tests) covers the question bank, the CSV, the
candidate's paper and marking, on SQLite and PostgreSQL. `tests/unit/written-answers.test.ts`
covers the save queue carrying text and the typing hold.

**Not yet run in a browser.** The written answer box, its word count and the marking panel
have not been opened in Chrome.

## What has been run

Every Playwright spec now runs green against a production build, including the two that
were written blind and never executed (`exam.spec.ts` and `exam-written.spec.ts`). Running
them for the first time found four wrong assertions in the specs and one real bug (a
written answer typed in the last moment before a reload was lost). The four that need a
LiveKit server skip without one.

`e2e/responsive.spec.ts` checks the staff pages at 375, 768 and 1280 px and fails if
anything is pushed off the side of the window where it cannot be reached. It saves a
picture of each page at each width under `web/e2e-screens/` (gitignored).

The backend tests run on SQLite by default and on PostgreSQL with
`CANDOR_TEST_DATABASE_URL` set, which also covers the append-only triggers (including that
the question-versions guard lets `delete_questions` through and nothing else) and the job
queue's row locks. Both are run before every commit on this branch.

Load test (never against production; raise the per-address rate limits for the run):

```bash
CANDOR_LOAD_PASSWORD=… python backend/scripts/load_exam.py --base http://127.0.0.1:8000 \
    --origin http://localhost:3100 --email hr@sample.candor.test --candidates 50
```
