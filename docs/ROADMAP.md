# Roadmap and TODO

Living list. ✅ done · 🔜 next · ⬜ later. "Done" means implemented **and** covered by tests
or a recorded manual check; anything else is marked.

## Phase 1: inspection and architecture ✅

- ✅ Inspect existing repository (unrelated project; Candor started as a new repo)
- ✅ Architecture, schema, API, real-time, AI design ([ARCHITECTURE.md](ARCHITECTURE.md))
- ✅ Threat model ([SECURITY.md](SECURITY.md))

## Phase 2: product foundation ✅ (first vertical slice)

- ✅ Staff auth: argon2id, hashed server-side sessions, CSRF, Origin checks, rate limits
- ✅ Organisations, roles (admin / HR / interviewer), staff creation by admin
- ✅ Roles & rubrics (requirements, weighted competencies)
- ✅ Candidates, interview scheduling, interviewer assignment, three interview formats
- ✅ Invitation links (fragment token, one live link, expiry, revocation)
- ✅ Versioned, hashed notice; **one consolidated monitoring agreement** (all categories,
  purposes, retention, access, rights, alternative); complete public privacy notice;
  agreement to an older version must be renewed; append-only records
- ✅ Candidate onboarding: welcome → monitoring agreement → device check → waiting room
- ✅ Real browser device check: camera resolution, lighting (luma), frozen frame, mic level
  and noise floor, RTT and throughput, WebRTC/fullscreen/secure-context support
- ✅ Decline → alternative-arrangement flow; accommodation requests; HR resolution with
  format change; replies shown to the candidate
- ✅ Candidate privacy centre: agreement status, withdraw (with confirmation), request a copy
  or deletion, history
- ✅ Hash-chained audit log + PostgreSQL append-only triggers + `candor verify-audit`
- ✅ HR dashboard, interview detail, roles page; interviewer-scoped views

### Phase 2b (small follow-ups)
- 🔜 Data-request fulfilment: export bundle (JSON + media links) and erasure job that
  pseudonymises the candidate, keeping consent/audit rows with personal fields removed
- 🔜 Retention purge job driven by `organizations.retention_days`
- 🔜 Staff deactivation, password change/reset, org settings page
- 🔜 Email delivery of invitations (provider-agnostic SMTP adapter); today HR copies the link
- 🔜 Manual check of the camera **success** path in Safari and Firefox (Chrome is covered by
  e2e with synthetic devices; the in-app browser pane blocks camera access)

## Phase 3: live interview ✅ (first version)

- ✅ Room lifecycle: HR opens, candidate joins by explicit click, end for everyone; one open
  room per interview; alternative-format interviews have no room
- ✅ WebSocket hub: cookie + Origin + CSRF-hello authentication, presence, signalling relay,
  per-message agreement checks, rate gate, consent changes pushed live
- ✅ P2P WebRTC mesh (candidate ↔ interviewers); observe-only join for staff
- ✅ Candidate room: visible "Monitoring active" bar, per-tracker status, camera/mic toggles
  (pause measurement), Leave, Withdraw agreement; everything stops on leave, withdrawal,
  end, scope removal, disconnect or page hide (e2e-tested)
- ✅ Encrypted recording (per-recording key, seekable playback, audited), only if agreed
- ✅ Interviewer notes with quick-tag categories, wording-checked
- ✅ Cloudflare Realtime TURN: short-lived per-participant credentials in the room welcome,
  falling back to static servers (`app/realtime/ice.py`)
- 🔜 Self-hosted TURN option in docker-compose (coturn)
- 🔜 Redis pub/sub event bus so the API can run more than one worker
- 🔜 Reconnect without losing the room (today a drop shows "Rejoin")
- ⬜ SFU (LiveKit) for larger panels and poor networks; staff-to-staff video in panels
- ⬜ Identity confirmation at start (one-time code or interviewer check)
- ⬜ Interviewer audio transcription (today only the candidate's microphone is transcribed)

## Phase 4: live behavioural observation ✅ (first version)

- ✅ On-device MediaPipe face (visibility, faces, quality), head pose, approximate gaze
  regions with confidence, blinks, direction changes; GPU with CPU fallback; low-light state
- ✅ Hands: left/right visibility, activity, movement bursts, trajectories, region
- ✅ Posture: shoulders visible, tilt, distance proxy
- ✅ Audio: level, background level, speech activity, pauses, clipping
- ✅ Server transcription (faster-whisper, CPU), timestamped with confidence
- ✅ Rules engine: detected episodes and needs-verification patterns, all wording-checked
- ✅ AI descriptions (Claude, numbers + transcript only, discarded if they characterise
  the person); clearly "unavailable" without an API key
- ✅ HR live room: video + visibility/gaze/head-posture/hands/audio/transcript panels,
  explicit unavailable states, observation feed with provenance filters and review,
  synchronised timeline
- ✅ Replay: recording synced to the timeline lanes, panels at the playhead, click to seek
- ✅ Customisable observation categories (settings page)
- 🔜 Show ongoing episodes in the feed while they last (today they appear when they end)
- ✅ Ocular measurement: eyelids, blinks and durations, iris/pupil-centre position, gaze
  angles and dwell, optional 5-point calibration, loss reasons, glare and eye light
- ✅ Sound direction: GCC-PHAT / SRP-PHAT in a worker for multichannel microphones,
  side-only for unknown stereo, honest "unavailable" for one channel
- ✅ Live landmark overlay (eyes, gaze vectors, hand and body skeletons) synced to video,
  eye close-ups, answer-timing panel, device capability report, new timeline lanes
- ✅ Separate per-model pipelines with adaptive rates; persistent camera lifecycle with
  reconnection; system-muted microphone detection
- 🔜 Verify array profiles (ReSpeaker, UMA-8) on real hardware; add more
- 🔜 Real-face accuracy study for eye measurements (glasses, lighting, skin tones)
- 🔜 Real-hardware check of tracking accuracy across lighting, glasses and skin tones,
  with results published in the docs
- 🔜 Retention purge for signals, transcripts, observations and recordings

## Phase 5: setup checks ✅ (first version)

- ✅ HR picks setup checks per monitored interview; each one is a category in the one
  monitoring agreement, shown only when the interview uses it; changing them after the
  candidate agreed asks for agreement again; locked while the room is open
- ✅ Full-screen interview: exits, hidden tab and lost focus with durations; neutral prompt
  to return; short blips ignored
- ✅ Screen sharing to interviewers over the existing P2P mesh (second track, renegotiated),
  live only and never recorded; surface type and "more than one display" reported
- ✅ App check helper: stdlib Python 3.10+, one-time 8-digit pairing code, sends only ids
  from the published app list, `--preview` shows what it would send; CI on three OSes
- ✅ Phone companion page: page left / back, picked up or moved; no camera, mic or location;
  token kept in the URL fragment
- ✅ Unsigned one-file helper binaries for Linux, macOS and Windows built in CI (PyInstaller)
- 🔜 Sign them (Apple Developer ID + notarisation, Windows code signing) and offer them in
  the interview room instead of the script
- 🔜 Real-phone check (iOS Safari motion permission, Android Chrome, screen lock timing)
- ✅ Closing the phone page is reported as closed (`pagehide`), separately from going quiet
- ⬜ Large-paste events from Candor's own answer fields

## Phase 6: reporting ⬜

- ⬜ Rubric scoring per competency with linked evidence (human)
- ⬜ LLM structured outputs: claims to verify, follow-up questions, CV-vs-answer
  contradictions, all cited and labelled as AI interpretation
- ⬜ Post-interview report grouped by provenance; PDF export; consistent comparisons by role

## Phase 7: hardening (ongoing)

- ⬜ Nonce-based CSP; HSTS; security.txt
- ⬜ MFA / SSO for staff
- ⬜ PostgreSQL row-level security as tenancy defence in depth
- ⬜ `pip-audit` / `npm audit` in CI; container image scanning
- ⬜ Accessibility audit (WCAG 2.2 AA) with screen-reader passes on the candidate flow
- ⬜ Load test of signalling and ingest; observability (OpenTelemetry traces, metrics)
- ⬜ Verified production deployment (Compose and a local Kubernetes cluster run;
  the production overlay has not been used on a real cluster, see DEPLOYMENT.md)

## Phase 8: written exams and safeguards (built; not yet verified in a browser)

Plan and decisions: [phase-8-plan.md](phase-8-plan.md). Limits: [LIMITATIONS.md](LIMITATIONS.md).

**Verified so far:** backend tests on SQLite, web unit tests, type checks, lint, a
production build of the web app, migrations up and down on SQLite, and a 50-candidate load
run on SQLite. **Not verified:** PostgreSQL (migrations, triggers, row locks), any page in
a real browser, the end-to-end browser test, CI on the three operating systems, real email
delivery, and anything on Windows, Safari, Firefox or a phone. Treat every item below as
"built and API-tested", not as "done" in this roadmap's sense, until those are checked.

- ✅ 1. Question bank (immutable versions, archive, CSV import) and exam settings
- ✅ 2. Candidate CSV import, assigning an exam, background job queue in PostgreSQL,
  email delivery (SMTP / file / console) with retries and bounce status
- ✅ 3. Sitting state machine (every change audited), consent with the exact safeguard
  list, one-time email approval, identity photo reviewed by a person, HR exceptions
- ✅ 4. Exam page, server clock, idempotent autosave, submit, expiry sweep
- ✅ 5. Screen sharing with whole-screen check where the browser reports it, pause and
  resume with a 5-minute allowance, copy blocking, watermark
- ✅ 6. Append-only activity record, heartbeat (socket with HTTP fallback), lost and
  restored connections, rejoin with answers and time intact
- ✅ 7. Snapshots, encrypted, hard-deleted after 7 days with an audit record
- ✅ 8. Live board over the existing bus, with examiner actions and "Watch screen"
- ✅ 9. Automatic marking, candidate report, PDF and Excel exports, results list
- ✅ 10. Security, privacy and limitations documents; load-test script

Still open inside Phase 8:

- 🔜 Run everything on PostgreSQL and in real browsers; run and fix `web/e2e/exam.spec.ts`;
  add an end-to-end job to CI
- 🔜 Desktop helper in exams (pairing to a sitting, per-exam app list incl. Task Manager)
- ✅ Video recording as exam camera evidence
- 🔜 Retention period for answers, results, events and audit: `TODO(company decision)`
- 🔜 Per-organisation defaults for the exam settings (today every setting is per exam, and
  approval lifetime, pause allowance and retention days are server settings)
- 🔜 Later bounces through an email provider webhook
- 🔜 Approval and identity steps for interviews (the pieces are assessment-level, the
  interview pages do not use them yet)
- 🔜 Measured contrast of the watermark; screen-reader pass on the exam page
- ⬜ Screenshot detection: not possible in a browser; see LIMITATIONS.md

Earlier roadmap items this work moved:

- Phase 2b "Email delivery of invitations": built for exams (interview invitations still
  use the copied link).
- Phase 2b "Retention purge job": built for snapshots and identity photos only.
- Phase 3 "Identity confirmation at start": built for exams.
- Phase 3 "Reconnect without losing the room": done for exams; interviews unchanged.
- Phase 6 "Post-interview report; PDF export": the exam report and exports exist; the
  interview report is not built and can reuse `services/exam_reports.py`.
