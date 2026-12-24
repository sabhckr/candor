# Candor

**Interview intelligence that presents evidence and leaves decisions to people.**

Candor is an HR-provided interview platform. Candidates join voluntarily after one clearly
worded monitoring agreement, with a full privacy notice and an alternative interview always
available. Interviewers see live video beside approximate measurements, each labelled
**◆ detected**, **◇ AI description**, **? needs human verification** or **● interviewer note**.
Nothing in Candor rejects a candidate automatically, and declining monitoring leads to an
alternative arrangement, not a penalty.

## What works today

| Area | Status |
| --- | --- |
| Staff sign-in, roles (admin / HR / interviewer), org isolation | working, tested |
| Roles & rubrics, candidates, scheduling, interviewer assignment | working, tested |
| Invitation links (fragment token, expiry, revocation) | working, tested |
| Consolidated monitoring agreement (versioned + hashed), public privacy notice | working, tested |
| Candidate device check (camera, lighting, frozen frame, mic, network, browser) | working; e2e with synthetic devices |
| Decline → alternative arrangement, accommodation requests, HR replies | working, tested |
| Candidate privacy centre (agreement status, withdraw, data requests, history) | working, tested |
| Hash-chained audit log + append-only DB triggers | working, tested |
| Written exams (Phase 8): question bank, exams, invitations by email, consent, email approval, identity photo, exam page with server clock and autosave, screen-share pause, copy blocking, watermark, snapshots with 7-day deletion, live board, marking, PDF and Excel reports | built; API-tested on SQLite **and PostgreSQL**; **not yet checked in a browser**; helper and video evidence in exams not built. See docs/ROADMAP.md and docs/LIMITATIONS.md |
| Written-answer questions: a question answered in writing instead of by choosing, with a mark scheme for the marker, an optional word limit, and marks awarded per answer by a person | built; API-tested on SQLite and PostgreSQL; **not yet checked in a browser**. Candor never marks a written answer, and a sitting waiting on one reports "Awaiting marking", not a pass or fail |
| Live exam room: every candidate's camera, microphone and screen on one examiner page (LiveKit), open one with sound and go back to all; optional 10-second return rule that ends a sitting when the candidate hides the page, loses focus or stops sharing (leaving full screen warns and is flagged instead, and the exam carries on once the candidate confirms); re-sit requests that HR grants | built; API-tested on SQLite and PostgreSQL; end-to-end tested in Chrome with a local LiveKit server and three candidates. Needs a LiveKit server (`CANDOR_LIVEKIT_*`). See docs/LIMITATIONS.md |
| Live interview room: P2P video, explicit Join, monitoring indicator, withdraw mid-interview | working; e2e with synthetic devices |
| On-device face, approximate gaze, head pose, posture, hands, audio measurements | working; pipeline e2e-tested, accuracy not yet measured on real faces |
| Eye measurement (eyelids, blinks, iris / pupil-centre, gaze angles, optional calibration) | working; unit-tested; real-face accuracy not yet measured; pupil size deliberately not measured |
| Live gaze direction (vector on the video, CENTER/LEFT/RIGHT/UP/DOWN/UNKNOWN, held time, change log, timeline, calibrated screen point) | working; unit- and e2e-tested with a synthetic camera; real-camera validation not yet done |
| Sound direction (GCC-PHAT / SRP-PHAT) for multichannel microphones | working; unit-tested on synthetic signals; array profiles unverified on hardware; most mics are 1 channel and show "unavailable" |
| Live landmark overlay, eye close-ups, answer timing, device capability report | working; e2e |
| HR live room: panels, observation feed, notes, review, synchronised timeline | working; e2e |
| Server transcription (faster-whisper) | working when the model is available; tested |
| AI descriptions (Claude) | working with `ANTHROPIC_API_KEY`; shown as unavailable without it |
| Encrypted recording and replay with timeline sync | working (needs ffmpeg); tested |
| Custom observation categories | working, tested |
| Setup checks chosen by HR per interview (full screen, screen sharing, app check, phone companion), each disclosed in the agreement | working; unit-, API- and e2e-tested |
| Full-screen interview: exits, hidden tab and lost focus reported with durations; neutral "Return to full screen" prompt | working; e2e |
| Screen sharing to interviewers (live only, not recorded), surface type and multiple displays reported | working; e2e with a synthetic screen |
| App check desktop helper (`companion/app-check`): reports only apps on a published list, paired with a one-time code | working on macOS, Windows, Linux (CI, run when the helper changes); CI also builds unsigned one-file binaries; **signing not done yet** |
| Phone companion (QR link): reports when its page is left and when the phone moves; no camera | working; e2e with an emulated iPhone; not yet tried on real phones |
| Reports, rubric scoring | **not built yet** |

See [docs/ROADMAP.md](docs/ROADMAP.md) for the full TODO list.

## Run it locally

Requirements: Python 3.12, Node 22+, PostgreSQL 15+, ffmpeg (for recordings), Redis
(optional; rate limits fall back to in-process for a single worker). Optional:
`ANTHROPIC_API_KEY` for AI descriptions. The first transcription downloads the Whisper
`base.en` model (~140 MB) into `backend/media/models`.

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
../scripts/fetch-vision-assets.sh          # MediaPipe runtime + models into web/public
CANDOR_API_ORIGIN=http://127.0.0.1:8100 npx next dev -p 3100
```

Open <http://localhost:3100> and sign in as `hr@sample.candor.test` with the
`CANDOR_DEV_PASSWORD` from `backend/.env`. Schedule an interview, create an invitation
link, and open it in a private window to go through the candidate flow.

Docker, Kubernetes, Jenkins and releases: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

For a real organisation (no sample data):

```bash
cd backend && .venv/bin/candor bootstrap --org "Acme" --slug acme --email you@acme.com --name "Your Name"
```

## Tests

```bash
cd backend && .venv/bin/pytest && .venv/bin/ruff check app tests && .venv/bin/mypy app
cd web && npm test && npm run typecheck && npm run lint && npm run build && npm run e2e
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

* Webcam gaze, head pose and hand tracking are approximate. They vary with hardware,
  glasses, lighting and individual differences, and Candor never treats them as evidence of
  honesty, ability or anything else about the person. The exam's look-away limits are
  deliberately tight, so they will call a glance at the keyboard a look away sometimes;
  they warn and record, and decide nothing.
* Looking for objects besides the candidate recognises a short list of everyday things (a
  phone, a book, a tablet, a remote) and will both miss and over-call. A second face can be
  a reflection, a poster or someone walking past. It covers the exam and asks; it never
  concludes anything.
* Video is peer to peer: production needs a TURN server, and the API currently runs as a
  single process (the live event bus is in memory).
* Only the candidate's microphone is transcribed.
* A normal website cannot see other tabs or applications, block extensions, or scan
  devices. Candor does not claim to.
* The production Kubernetes overlay and its release step have not been run on a real cluster
  yet. Compose and the local cluster have.

## Contributors

* [Ishak Hasan Sabbir](https://github.com/sabhckr)
* [Asiful Mowla](https://github.com/Thunder5316R)
* [John Henry](https://github.com/John-Henry77161)

## License

Copyright (c) 2026 Ishak Hasan Sabbir. All rights reserved. Candor is proprietary, not open
source: you may view this repository, but copying, republishing, modifying or running it
anywhere else needs written permission. See [LICENSE](LICENSE).
