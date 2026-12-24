# Candor architecture

> Observe behaviour. Present evidence. Let people decide.

Candor is an interview platform for HR teams. Candidates take part voluntarily after a
transparent, versioned monitoring notice. Interviewers get live video, environment and
setup-check signals and AI assistance, each clearly labelled as **measured**, **AI
interpretation** or **human judgment**. Nothing in Candor rejects a candidate on its own.

This document is the Phase 1 deliverable: repository assessment, structure, schema, API,
real-time and AI architecture, and the roadmap. The threat model is in
[SECURITY.md](SECURITY.md). Implementation status per milestone is in [ROADMAP.md](ROADMAP.md).

---

## 1. Repository assessment

The session started in `~/Documents/abyssinject`, an unrelated, complete project (an offline
SQL-injection research tool: Python CLI/API plus a Go ingester). It shares no domain,
data model or UI with an interview platform, and repurposing it would have meant
deleting working code. Candor is therefore a **new repository** at `~/Documents/candor`.
AbyssInject is untouched.

Conventions carried over from the user's existing work, because they suit a system that
handles sensitive evidence:

* append-only, HMAC hash-chained audit log, verifiable from the CLI;
* tokens and secrets stored only as digests;
* explicit "not implemented" labelling instead of mock features;
* strict typing (`mypy --strict`, TypeScript `strict`), ruff, and tests per requirement.

## 2. System overview

```
           Candidate browser                               Interviewer / HR browser
 ┌─────────────────────────────────────┐          ┌──────────────────────────────────────┐
 │ consent · device check · room       │◀────────▶│ live room · replay · categories      │
 │ MediaPipe face/hands/pose (on device)│ WebRTC   │ video + panels + timeline + feed     │
 │ audio meter + speech segmentation    │ media    │                                      │
 │ MediaRecorder (if agreed)            │ (P2P)    │                                      │
 └──────┬─────────────────┬────────────┘          └──────┬──────────────────┬────────────┘
        │ HTTPS /api      │ WebSocket /api/ws/live        │ HTTPS /api       │ WebSocket
        ▼                 ▼ (signalling, measurements,    ▼                  ▼ (signalling,
 ┌─────────────────────────┐   speech audio)       ┌──────────────────────────┐  live feed)
 │ Next.js (same origin)   │──────────────────────▶│ FastAPI (single process) │
 │ proxies /api and /api/ws│                       │  REST · realtime hub     │
 └─────────────────────────┘                       │  rules engine · guardrail│
                                                   │  faster-whisper (CPU)    │
                                                   │  Claude descriptions     │
                                                   └───┬─────────┬───────┬────┘
                                                       ▼         ▼       ▼
                                                 PostgreSQL  media/  Anthropic API
                                                             (AES-GCM (optional;
                                                             recordings) numbers +
                                                                     transcript only)
```

**Why these boundaries**

* **Same-origin API.** The browser talks only to the Next.js origin; `/api/*` is rewritten
  to FastAPI. Session cookies stay first-party (`HttpOnly`, `SameSite=Lax`), and no CORS
  policy is needed.
* **FastAPI is the single authority** for authorisation, consent and audit. The Next.js
  server holds no secrets and makes no decisions.
* **Media never transits FastAPI.** WebRTC flows peer to peer; FastAPI only relays
  signalling, and only to peers the agreement and the room allow.
* **Measurement happens on the candidate's device**; the server receives numbers, checks
  each message against the agreement in force, and stores and fans them out. Slow work
  (transcription, AI descriptions) runs off the event loop, so a slow model never blocks
  the interview, and each module is switched off by its own category.

## 3. Directory structure

```
candor/
├── backend/                     FastAPI service
│   ├── app/
│   │   ├── core/                config, db, security (hashing/tokens), rate limiting
│   │   ├── models/              SQLAlchemy models + enums (one module per concern)
│   │   ├── schemas/             Pydantic request/response models (validated, bounded)
│   │   ├── services/            domain rules: notice, interviews (state machine), audit,
│   │   │                        live sessions, categories, guardrails, recordings
│   │   ├── realtime/            WebSocket hub, event bus, rules engine, transcription,
│   │   │                        AI descriptions
│   │   ├── api/
│   │   │   ├── deps.py          sessions, CSRF/Origin checks, role guards, rate limits
│   │   │   └── routes/          auth · hiring · candidate · live
│   │   ├── cli.py               `candor bootstrap`, `candor verify-audit`
│   │   ├── devseed.py           labelled sample org for local development
│   │   └── main.py              app factory, security headers, JSON logging
│   ├── migrations/              Alembic (incl. append-only triggers)
│   └── tests/                   pytest; SQLite by default, PostgreSQL via env
├── web/                         Next.js 16 (App Router, Cache Components) + Tailwind 4
│   ├── src/app/
│   │   ├── login/               staff sign-in
│   │   ├── dashboard/           HR + interviewer workspace (thin server pages + view.tsx);
│   │   │                        live/[sid] (live room), live/[sid]/replay, settings/categories
│   │   ├── join/                candidate flow, interview room and privacy centre
│   │   └── privacy-notice/      the complete privacy notice (public)
│   ├── src/components/          ui primitives, candidate steps, live panels/timeline/feed
│   ├── src/lib/                 typed API client, device checks, sessions
│   │   └── live/                socket, WebRTC mesh, MediaPipe tracker, audio meter,
│   │                            recorder, candidate and staff room controllers
│   ├── public/worklets/         audio capture worklet
│   ├── public/models, mediapipe MediaPipe models and runtime (fetched, not committed)
│   └── e2e/                     Playwright, with Chrome's synthetic camera and microphone
├── scripts/                   gen-api-types.sh (OpenAPI → TS), fetch-vision-assets.sh
├── docs/                        architecture, security, roadmap, testing, deployment
├── docker-compose.yml           postgres, redis, api, web
└── .github/workflows/         ci.yml (backend, web), app-check.yml (helper on 3 systems, only when it changes)
```

Planned additions: `backend/app/reports/`, `agent/` (optional managed desktop agent,
Phase 5). Run `scripts/fetch-vision-assets.sh` once to download the MediaPipe runtime and
models into `web/public/`.

## 4. Database schema

PostgreSQL is the system of record. UUID primary keys; all timestamps `timestamptz`.

### Implemented (migration `3bd30bd0472d`)

| Table | Purpose | Key columns / rules |
| --- | --- | --- |
| `organizations` | tenant | `slug` unique, `retention_days` (default 90) |
| `users` | staff accounts | `role ∈ {org_admin, hr_manager, interviewer}`, argon2id `password_hash`, `email` unique |
| `staff_sessions` | server-side sessions | `token_hash` (SHA-256 of cookie), `csrf_token`, `expires_at`, `revoked_at` |
| `jobs` | roles | `requirements` JSON list, `is_open` |
| `competencies` | rubric criteria per job | `weight 1–5`, `position`; same rubric for every candidate |
| `candidates` | people being interviewed | unique `(org_id, email)`, `erased_at` for erasure |
| `interviews` | one scheduled interview | `mode ∈ {monitored, standard, alternative}`, `status` state machine (below) |
| `interview_interviewers` | assignment | composite PK |
| `invitations` | candidate access links | `token_hash`, `expires_at`, `first_opened_at`, `revoked_at`; one live link per interview |
| `candidate_sessions` | candidate cookie sessions | as staff sessions, scoped to one interview |
| `monitoring_notices` | versioned disclosure text | `version` unique, `body` JSON, `sha256` of canonical JSON |
| `consent_records` | **append-only** consent log | `notice_id` + `notice_sha256` pinned, `action ∈ {granted, declined, updated, withdrawn}`, `decisions {scope: bool}`, `ip_hash` (HMAC), user agent |
| `accommodation_requests` | adjustments and alternatives | `kind`, `details`, `status`, `resolution_note`, `resolved_by` |
| `data_requests` | access/deletion requests | `kind ∈ {access, deletion}`, `status` |
| `device_checks` | pre-interview measurements | `results` JSON (validated schema), `ready` (computed server-side) |
| `audit_events` | **append-only**, hash-chained per org | `seq` unique per org, `prev_hash`, `hash = HMAC(secret, prev_hash ‖ canonical(event))` |

On PostgreSQL, `consent_records` and `audit_events` carry triggers that reject `UPDATE` and
`DELETE`. That is enforced by the database itself, independently of application code.

**Interview status machine** (computed in `services/interviews.refresh_status`):

```
scheduled ──invite──▶ invited ──consent ok + device ready──▶ ready ──(P3) start──▶ in_progress ──▶ completed
                         │  ▲                                  │
       required scope ✗  ▼  │ re-consent / mode→alternative      │
                   consent_declined ◀────── withdraw ──────────┘
any pre-start state ──cancel──▶ cancelled (revokes links, ends candidate sessions)
```

### Implemented (migration `d2f564ce0daf`, live interviews)

| Table | Purpose | Key columns / rules |
| --- | --- | --- |
| `live_sessions` | one opening of the interview room | `status ∈ {open, ended}` (one open per interview, partial unique index), `started_at` is the session clock's zero, `end_reason ∈ {completed, consent_withdrawn, abandoned}` |
| `signal_samples` | per-second measurements | `kind ∈ {visual, audio, tracking}`, `t_ms` on the session clock, validated JSON `data`; **written only if the agreement in force covers the matching category** |
| `transcript_segments` | speech-to-text | `start_ms`, `end_ms`, `speaker` (candidate only today), `text`, `confidence`, `engine` |
| `observation_categories` | per-org feed categories | built-ins (visibility, gaze, head pose, posture, hands, speech, audio, technical, summary, note) plus custom; `enabled`, `quick_tag`, `sort_order`; labels pass the wording guardrail |
| `observations` | the feed | `provenance ∈ {detected, ai_description, needs_verification, human}`, `title`, `detail`, `confidence`, `evidence` JSON, `source` (rule id, model or user), review status |
| `recordings` | encrypted session recordings | `status`, `offset_ms` on the session clock, `duration_ms`, wrapped per-recording data key |

### Implemented (migration `47d68ccd4d2d`, question bank and exams)

| Table | Notes |
| --- | --- |
| `questions` | per organisation; topic tag, difficulty and current version number; archived, never deleted |
| `question_versions` | immutable content (stem, 2 to 6 options, one correct index, marks); append-only trigger on PostgreSQL |
| `exams` | linked to a job; time limit, window, pass mark, marking rules, selection (fixed / per topic), shuffle flags, `safeguards` JSON validated by `schemas.exams.Safeguards` |
| `exam_questions` | question versions pinned to a fixed-list exam, in order |

Routes are in `api/routes/exams.py` (`/api/questions…`, `/api/exams…`), HR and admin only.
Correct answers appear only in staff schemas.

### Implemented (migration `3118804baed3`, exam sittings)

`interviews` now holds every assessment: `kind` is `interview` or `exam`, and an exam
sitting's `setup_checks` holds the exam categories of the agreement its safeguards need.
That is why invitations, candidate cookies, consent records, device checks, accommodation
and data requests work for exams with no change. Interview-only routes refuse exam rows.

| Table | Notes |
| --- | --- |
| `exam_sessions` | one per assessment (unique): state, server clock (`started_at`, `deadline_at`, pause bookkeeping), the served question and option order, heartbeat |
| `approval_tokens` | one-time email approval links, digest only |
| `exam_answers` | the current answer per served question |
| `session_events` | append-only activity record; `(session_id, client_event_id)` unique so retries store once |
| `evidence_items` | encrypted snapshots and identity photos; hard-deleted after 7 days |
| `exam_exceptions`, `exam_results`, `exam_reviews` | HR exceptions; server marking; notes, identity review and the decision (only ever set by a person) |
| `job_queue`, `email_messages`, `retention_log` | background jobs; email delivery status (no bodies); what the retention job deleted |

### Implemented (migration `a7c3e91f0b42`, live exam room, return rule, re-sits)

`exam_sessions` gains `away_since` and `away_reason` (the running countdown),
`termination` (why and when a sitting ended under the return rule), and the re-sit fields
`resit_requested_at`, `resit_note`, `resit_session_id` and `resit_of_id` (links between the
ended sitting and the new one). The new state `terminated` needs no schema change (states
are stored as text). `services/livekit.py` signs room tokens; media flows browser → LiveKit
→ examiner browsers and never through the API. Web: `lib/exam/room-media.ts` (candidate
publishing), `lib/exam/presence.ts` (what counts as away), `components/exam/live-room.tsx`
(the examiner grid at `/dashboard/exams/[id]/room`).

Code map: `services/exam_sessions.py` (state machine, onboarding, HR actions),
`services/exam_runtime.py` (paper, clock, answers, events, pause, end, marking),
`services/exam_board.py` (board row, timeline, report), `services/exam_reports.py` (PDF,
Excel), `services/evidence.py`, `services/jobs.py`, `services/email.py`,
`services/exam_labels.py` (every word shown about a sitting), `realtime/exam_bus.py`
(the one publish call the planned Redis bus will replace), `api/routes/exam_staff.py`,
`api/routes/exam_candidate.py`. Web: `components/exam/*`, `lib/exam/*`.

### Planned

| Table | Phase | Notes |
| --- | --- | --- |
| `connection_events` | 3b | reconnects, bitrate drops, frozen frames |
| `ai_outputs` | 6 | structured post-interview LLM output with prompt version and input refs |
| `evaluations` / `evaluation_scores` | 6 | human scores per competency with evidence links |
| `reports` | 6 | immutable rendered report versions + hash |
| `retention_jobs` | 2b | purge ledger (what was deleted, when, by which policy) |

## 5. API design

REST + JSON under `/api`, generated OpenAPI at `/api/openapi.json` (disabled in production),
TypeScript types generated from it (`scripts/gen-api-types.sh`). Errors are
`{"detail": ...}`. Unsafe methods require the `X-CSRF-Token` header that matches the session
and an allowed `Origin`.

### Implemented

| Method & path | Who | Purpose |
| --- | --- | --- |
| `POST /api/auth/login` | public, rate-limited | sets `candor_staff` cookie; returns user, org, CSRF token |
| `POST /api/auth/logout` · `GET /api/auth/me` | staff | revoke / read session |
| `GET /api/staff` · `POST /api/staff` | staff · admin | list / create staff |
| `GET /api/notice/current` | staff | the exact disclosure candidates see |
| `GET/POST /api/jobs` · `GET /api/jobs/{id}` | staff · HR | roles with requirements and rubric |
| `GET/POST /api/candidates` | HR | candidates |
| `GET /api/interviews` | staff | HR sees all; interviewers only their assignments |
| `POST /api/interviews` | HR | schedule (validates org ownership of job, candidate, interviewers) |
| `GET /api/interviews/{id}` | staff (assigned) | detail incl. consent history, device checks, requests |
| `POST /api/interviews/{id}/invitations` | HR | issue link (returned once; revokes older links) |
| `POST /api/interviews/{id}/cancel` | HR | cancel and revoke candidate access |
| `POST /api/accommodations/{id}/resolve` | HR | acknowledge/resolve, optionally change interview mode |
| `GET /api/interviews/{id}/audit` · `GET /api/audit/verify` | HR · admin | audit trail / chain verification |
| `POST /api/candidate/session` | public, rate-limited | exchange invitation token for `candor_candidate` cookie |
| `GET /api/candidate/me` · `GET /api/candidate/notice` | candidate | portal state, current notice |
| `POST /api/candidate/consent` | candidate | agree to (or decline) the single monitoring agreement; must quote notice version + SHA-256 |
| `POST /api/candidate/consent/withdraw` | candidate | withdraw; ends any open room at once |
| `GET /api/public/privacy-notice` | public | the complete privacy notice |
| `POST /api/candidate/device-check` | candidate | measured results; server computes `ready` |
| `POST /api/candidate/accommodations` · `POST …/data-requests` | candidate | requests |
| `GET /api/candidate/privacy` | candidate | privacy centre data |
| `GET /api/health` · `GET /api/health/probe` | public | liveness; bounded bandwidth probe |
| `GET /api/live/capabilities` | staff | what this server can do (transcription, AI, recording), so the UI says "unavailable" honestly |
| `POST/GET /api/interviews/{id}/live` | staff (assigned) | open the room (needs a current agreement; not for alternative format) / list sessions |
| `POST /api/live/{sid}/end` | staff | end for everyone |
| `GET /api/live/{sid}/replay` | staff | signals, transcript, observations, recordings, categories (audited) |
| `POST /api/live/{sid}/observations` · `POST /api/observations/{id}/review` | staff | interviewer notes (wording-checked) / mark noted, dismissed or unreviewed |
| `GET/POST/PATCH /api/observation-categories` | staff · HR | categories (labels wording-checked) |
| `GET /api/candidate/live` | candidate | room open?, effective scopes, ICE servers |
| `POST /api/candidate/live/recordings` · `PUT …/chunks/{seq}` · `POST …/finish` | candidate | recording upload (only with the recording category agreed) |
| `GET /api/recordings/{id}/media` | staff | decrypted, seekable playback (Range); playback is audited |
| `POST /api/candidate/exam/recordings` · `PUT …/chunks/{seq}` · `POST …/finish` | candidate | exam camera recording upload (only when the exam's agreement lists it) |
| `GET /api/exam-recordings/{id}/media` | HR | the same playback for exam recordings, audited |
| `WS /api/ws/live/{sid}?role=candidate\|staff` | both | see §6 |
| `PUT /api/interviews/{id}/setup-checks` | HR | choose setup checks (not while the room is open) |
| `POST /api/candidate/live/app-check/pair` · `POST /api/candidate/live/phone/link` | candidate | one-time pairing code (10 min) / phone link (30 min) |
| `GET /api/candidate/live/companions` · `GET /api/live/{sid}/companions` | candidate / staff | the same status of paired devices to both sides |
| `GET /api/companion/app-list` | public | the published app list the helper matches against |
| `POST /api/companion/app-check/pair` · `POST /api/companion/app-check/report` | helper | pair with the code; report listed app ids every 5 s |
| `POST /api/companion/phone/event` | phone page | open, heartbeat, hidden, visible, moved, closed |

### Planned

| Phase | Endpoints |
| --- | --- |
| 2b | `POST /api/data-requests/{id}/fulfil` (export bundle / erasure job), `PATCH /api/org/retention`, staff deactivation, password reset |
| 3b | SFU room tokens (if we move off the P2P mesh), identity confirmation |
| 6 | `GET/POST …/evaluations`, `POST …/reports` (render), `GET /api/reports/{id}.pdf`, comparisons by job |

## 6. Real-time architecture (built)

**Media: peer-to-peer WebRTC mesh, signalled over Candor's own WebSocket.** Media never
passes through Candor's servers. For each pair of peers the one with the smaller id makes
the offer (no glare). This suits one candidate and one or two interviewers; larger panels
and poor networks will need an SFU (LiveKit was the original plan and remains the upgrade
path). **Production needs a TURN server**; without one, peers behind symmetric NAT or
strict firewalls cannot connect. Either list one in `CANDOR_ICE_SERVERS` (static
credentials), or set a Cloudflare Realtime TURN key (`CANDOR_TURN_CLOUDFLARE_KEY_ID` and
`_TOKEN`): `app/realtime/ice.py` then requests short-lived credentials
(`CANDOR_TURN_TTL_SECONDS`, default 6 h) for each participant as they join, labelled only
with the session id. They are sent only in the socket's `welcome`, never from
`GET /api/candidate/live`. If Cloudflare can't be reached the room opens with the static
servers.

**The socket** (`/api/ws/live/{sid}?role=…`, `app/realtime/hub.py`):

1. Origin must be allowed; the session cookie identifies the staff member or candidate;
   staff must be able to see the interview; the room must be open; candidates need the
   agreement in force.
2. The first message must carry the CSRF token, or the socket closes.
3. `welcome` returns the peer id, peers present, the session clock, effective scopes, ICE
   servers, and for staff the capabilities and categories.
4. Messages: `rtc` (relayed only to the named peer), `signal` (candidate → server: strict
   schemas with `extra="forbid"`, scope-checked per message, refused with `rejected`),
   binary speech frames (`<uint32 header len><JSON {t_ms,end_ms}><16 kHz int16 PCM>`,
   only with `transcription` agreed), `ping`/`pong` (clock re-anchoring), and server pushes
   (`signal`, `observation`, `observation_updated`, `transcript`, `scopes`,
   `session_ended`). Rate gate per connection.
5. A consent change is pushed to every live connection; scopes are re-read, and withdrawal
   ends the session, which closes every socket and stops every device on the candidate's
   side.

**Session clock.** `t_ms` = milliseconds since the room opened, on the server's clock.
Clients anchor to it at `welcome` and re-anchor on each `pong` (half the round trip), so
video, recording offsets, measurements, transcript and observations share one timeline.

**Fan-out caveat.** The event bus is in-process. With more than one API worker, rooms must
be pinned to a worker or the bus moved to Redis pub/sub (planned).

**Never secretly on.** The candidate's camera and microphone are requested only after
they press *Join interview*, which lists what will switch on. A persistent *Monitoring
active* bar lists the categories while in the room. Leaving, withdrawing, the interviewer
ending the session, a scope being removed, a socket drop or page hide stops every track,
tracker and upload (`lib/live/candidate-room.ts`). Turning the camera or microphone off
pauses the measurements that use it and is reported to the interviewer as a detection, not
as anything about the candidate.

**Recording** (only with `session_recording` agreed): the candidate's browser records its
own camera and microphone (MediaRecorder, 4 s chunks). Each chunk is AES-GCM encrypted on
arrival with a per-recording data key, which is wrapped by a master key
(`CANDOR_RECORDING_KEY`, required in production). At the end, chunks are remuxed with
ffmpeg (`-c copy`) and stored as 1 MiB encrypted blocks, so playback can seek with HTTP
Range requests without decrypting the whole file. Starting playback is audited.

## 7. Observation pipeline (built)

Principles: **agreement-gated, on device first, provenance on every output, humans decide.**

| Stage | Where | What it produces | Gate |
| --- | --- | --- | --- |
| Face, gaze, head pose, blinks | candidate browser, MediaPipe Face Landmarker (GPU, CPU fallback) | face visible %, faces, image quality; head yaw/pitch/roll from landmark geometry; approximate gaze region (centre / their left / their right / up / down) from iris position and head pose, with confidence; direction changes | `visual_observation` |
| Eyes (ocular) | same face model (478 points with irises), its own pipeline at up to 30 fps | per eye: eyelid opening relative to the person's own open-eye baseline, raw aspect ratio, iris (pupil-centre estimate) position in the eye opening, iris size in pixels, tracking jitter; blinks with durations (resolution = frame interval), closures ≥ 0.5 s; gaze angles from head pose + iris (One-Euro smoothed), dwell time, optional 5-point screen calibration with its residual error; eye-region brightness and glare share; plain-language loss reason (no face, turned away, too small, too dark, reflections). **Pupil size is not measured.** | `visual_observation` |
| Hands | MediaPipe Hand Landmarker | per hand (the candidate's own left/right): visibility, activity, movement bursts ("gestures"), recent path, region (face / torso / lower / edge) | `visual_observation` |
| Posture and body | MediaPipe Pose Landmarker (lite) | shoulders visible, shoulder tilt, centre, scale (distance proxy) | `visual_observation` |
| Audio | candidate browser, AudioWorklet + energy VAD with adaptive noise floor | level, peak, background level, speech fraction, clipping, current pause; speech start/stop (turn) events | `audio_observation` |
| Sound direction | candidate browser: second capture of the same microphone with processing off → multichannel AudioWorklet → MessagePort → Web Worker (`acoustic.worker.ts`) | GCC-PHAT TDOA and SRP-PHAT beamforming over a known array profile → bearing, spread, confidence, radar bins; unknown stereo → side only (TDOA + level difference); one channel or duplicated channels → unavailable with the hardware reason. Not opened at all when the mic reports one channel. | `audio_observation` |
| Answer timing | staff browser VAD (turn events only, no audio leaves the device) + candidate turns | latency from an interviewer's turn (≥ 0.8 s) ending to the candidate starting; overlaps counted separately | `audio_observation` |
| Eye-in-head and head pose | vision worker (`ocular.ts`) on every face frame | **two separate measurements.** Eyes: each eye's iris centre (pupil-centre estimate) and upper lid measured against its corners in the head's own 3D frame (landmarks rotated so the head faces forward, so a head turn alone does not register as eye movement), relative to that eye's own resting position (median while facing the camera, frozen for calibration); both eyes combined by reliability, one eye alone with lower confidence, disagreement (> 12° / 10°) not averaged. Head: yaw, pitch, roll from landmark geometry. Gaze relative to the camera = head + eyes. Blinks: no direction (shown as unavailable). Drawn as separate HEAD (blue, from the nose) and EYE (orange, from each iris) vectors | `visual_observation` |
| Guided gaze check | candidate browser (`gaze-check.ts`, `GazeCheckOverlay`), optional, about a minute | on-screen dot and one instruction at a time; every face frame of each step is recorded in the worker (eye-in-head before correction, head, availability), steps scored against a centre reference: **A** eyes only, head still (eye angle moves the right way, head barely); **B** eyes on a dot while the head turns and nods (eye angle against head angle should have slope −1); **C** head and eyes in opposite directions (opposite signs); **D** slow blinks (gaze unavailable while closed). B's slope gives an eye-angle gain (1/−slope, only when r ≤ −0.6 and the head moved ≥ 8°, clamped 0.7–2.5) applied for the rest of the session; a changed gain clears an earlier screen calibration. The result (numbers and pass flags only, `null` = not enough data) is one `gaze_check` signal shown in the HR "Gaze tracking check" panel; never an observation | `visual_observation` |
| Gaze direction | vision worker (`gaze.ts` `GazeClassifier`) on every face frame | CENTER / LEFT / RIGHT / UP / DOWN / UNKNOWN (the candidate's own sides): from head + eye-in-head angles (±18° yaw, ±15° pitch = center), or from the calibrated screen point when calibrated. A change needs 150 ms of agreement; UNKNOWN needs 300 ms of tracking loss or confidence < 0.3; blinks give no direction (closures ≥ 300 ms are stored as unknown). Each change is a `gaze` signal timed by the first frame that showed it (stored, replayed, drawn on the timeline); never becomes an observation | `visual_observation` |
| Landmark overlay | candidate browser → socket → staff, 12 Hz, **never stored** | eye contours, iris points, current gaze (direction, held time, angles, confidence, calibrated screen point and its error), loss reason, hand and upper-body skeletons; drawn over the original video (never replacing it), aligned using the WebRTC jitter-buffer delay and interpolated between frames ≤ 250 ms apart (positions only, no extrapolation); the gaze vector starts between the irises and is scaled by the distance between the eyes, so it stays attached as the head moves | `visual_observation` |
| Device capabilities | candidate browser, once after start | camera size/fps, mic channels/rate/array profile, WebGL, each pipeline's processor (GPU/CPU/audio thread/worker/server) and rate, plain statements of hardware limits | either observation scope |
| Transcription | server, faster-whisper `base.en` int8 on CPU (one worker) | timestamped segments with confidence | `transcription` |
| Rules | server (`app/realtime/rules.py`) | **detected** observations when a stated threshold holds for a stated time (face not in view ≥ 5 s, more than one face ≥ 3 s, gaze away ≥ 6 s with confidence ≥ threshold, head turned ≥ 5 s, long pause, clipping, background noise, slow tracking, tracker state, camera/microphone switched off); **needs verification** for patterns (recurring glances, repeatedly out of view) | per category |
| AI descriptions | server, Claude (`claude-opus-5-5`, structured JSON output), once a minute | plain-language summary of the last window's **numbers and transcript only** (no images, no audio) | `ai_descriptions`; off without an API key |

* **Raw video never leaves the browser for analysis.** Only per-second numbers are sent,
  plus the live landmark overlay, which the server validates, relays and discards.
* **Rendering is separate from inference.** All vision models run in one worker
  (`vision.worker.ts` → `vision-engine.ts`), fed by a `MediaStreamTrackProcessor` on the
  existing camera track (fallback: one hidden video sampled with
  `requestVideoFrameCallback`). Only the newest frame is processed; superseded frames are
  counted as skipped. `FrameScheduler` runs face/eyes first and fits hands and pose into the
  rest of the frame budget, each with a minimum rate. Measured (counted) rates per pipeline
  are reported, never targets. Sound direction runs in its own worker fed from the audio
  thread. Every output carries the camera's capture time mapped to the session clock.
* **Camera lifecycle.** One camera stream for the call, the self-view and measurement. A
  disconnected camera is re-acquired and swapped into the call
  (`RTCRtpSender.replaceTrack`) and the vision worker (`setTrack`). A system-muted
  microphone is reported to both sides.
* **Eye, blink, pupil, gaze and sound-direction numbers never become observations about
  the person.** The only eye rule reports that eye measurement was *unavailable*; sound
  direction and answer timing produce no observations at all, and none of them is sent to
  the AI describer.
* **One wording guardrail** (`app/services/guardrails.py`) covers rule text, AI output
  (discarded if it matches), category labels and interviewer notes: nothing about honesty,
  deception, cheating, intelligence, confidence, nervousness, emotion, stress or
  personality.
* **Directions are the candidate's own** ("toward their left"); the HR gaze panel's screen
  diagram and head glyph are drawn as seen facing the candidate, like the video.
* **Calibrated vs approximate gaze is always labelled.** Without calibration the panel and
  video label say "approx." and no screen point is drawn. A screen point appears only after
  calibration with an error ≤ 20% of the screen width, with that error drawn as a ring.
* **Episodes are reported when they end** (or every 120 s while ongoing), with start, end,
  duration and confidence. The live panels show the current state in the meantime.
* **Unavailable is explicit.** Every panel says why it has nothing: not covered by the
  agreement, camera switched off, tracker failed (with reason, e.g. low light), no recent
  measurements, or the server capability is off.

## 8. Setup checks (Phase 5, built) and what a web app can and cannot do

HR chooses setup checks per monitored interview. Each is a category of the one monitoring
agreement (`required_scopes_for(setup_checks)` = base scopes + chosen checks); the candidate
sees only the ones this interview uses, marked "Setup check for this interview". Choosing
them after the candidate agreed makes the agreement out of date until they agree again, and
they can't change while the room is open.

| Check | Mechanism | Reported | Limits stated in product |
| --- | --- | --- | --- |
| Full screen | Fullscreen API, requested in the *Join* click; `visibilitychange`, `blur` | left full screen / tab hidden / out of focus, with durations (changes under 1 s ignored) | can't see what the candidate switched to; some OSes and assistive tech leave full screen on their own |
| Screen sharing | `getDisplayMedia`, sent as a second WebRTC track to interviewers | started (entire screen / window / tab), stopped, declined; more than one display (`screen.isExtended`) | live only, never recorded; only what the candidate chose to share |
| App check | desktop helper (`companion/app-check`), stdlib Python, paired by a one-time code | ids of **listed** apps running (remote control, virtual camera, streaming, AI assistant); start/stop; lost connection | sees only process names it matches against the published list; nothing else leaves the computer; easy to stop, and stopping is shown |
| Phone companion | a web page opened from a QR code, kept open on the desk | page left / back (other app, screen locked), picked up or moved, closed, stopped responding | no camera, microphone or location; can't see what else the phone does |

App and phone events are created on the server from the companion endpoints
(`ingest_server_signal`), so the candidate's browser can't send them over the WebSocket.
Companion tokens are stored as digests; the phone token travels in the URL fragment so it
never reaches server logs; device rows are locked on update so concurrent reports apply
once; a watchdog marks devices lost after 20 s (helper) / 30 s (phone; 10 min while the page
is hidden). Ending the room or withdrawing consent answers 410 and the helper exits.

Interviewers see a **Setup checks** panel (live and in replay) and neutral feed entries
("Left full screen for 5 s", "Listed app running: AnyDesk (remote control)"). Each
observation lists ordinary explanations. None is labelled as cheating, and the rule
guardrail rejects judgement words in any setup-check text.

## 9. Provenance as the product's visual contract

Every observation carries one of four marks:

* ◆ **Detected** (blue): a measurement crossed a stated threshold (device check, sound
  level, face not in view). Approximate, never interpreted.
* ◇ **AI description** (violet): model-written description of measurements, with model
  name in `source`. Must be checked against the video.
* **? Needs human verification** (amber): a pattern across measurements; explicitly not a
  conclusion.
* ● **Interviewer note** (brown): written by a person; wording-checked like everything else.

Each machine observation can be marked *Noted* or *Dismissed* by a reviewer; dismissed
items stay visible (dimmed) and can be hidden by a filter.

## 10. Roadmap

See [ROADMAP.md](ROADMAP.md) for the living TODO list. Summary:

| Phase | Scope | State |
| --- | --- | --- |
| 1 | Repository inspection, architecture, threat model | **done** |
| 2 | Auth, orgs, roles, jobs/rubrics, candidates, invitations, consolidated agreement, accommodations, audit | **done**; 2b: data-request fulfilment, retention jobs, password reset |
| 3 | Live room: P2P video, WebSocket hub, notes, end/withdraw, encrypted recording | **done**; 3b: TURN in compose, SFU for panels, identity check |
| 4 | On-device face/gaze/hands/posture/audio, transcription, rules, AI descriptions, synchronised timeline and replay | **done (first version)** |
| 5 | Setup checks: full screen, screen sharing, app check helper, phone companion | **done (first version)**; signed helper binaries next |
| 6 | Rubric scoring, competency evidence, reports, PDF export, comparisons | |
| 7 | Hardening: CSP nonces, pen test, load test, accessibility audit, deployment | ongoing |
