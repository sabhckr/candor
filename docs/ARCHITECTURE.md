# Candor architecture

> Observe behaviour. Present evidence. Let people decide.

Candor is an interview platform for HR teams. Candidates take part voluntarily after a
transparent, versioned monitoring notice. Interviewers get live video, environment and
integrity signals and AI assistance, each clearly labelled as **measured**, **AI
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
             Candidate browser                        Interviewer / HR browser
   ┌────────────────────────────────┐        ┌──────────────────────────────────┐
   │ Next.js candidate flow          │        │ Next.js staff workspace           │
   │  consent · device check · room  │        │  dashboard · interview · reports  │
   │  on-device CV/audio (Phase 4)   │        │                                   │
   └───────┬──────────────┬──────────┘        └──────────┬────────────┬──────────┘
           │ HTTPS /api   │ WebRTC media (Phase 3)       │ HTTPS /api │ WebSocket events
           ▼              ▼                              ▼            ▼
   ┌──────────────────────────────┐   ┌───────────────────────────────────────────┐
   │ Next.js server (same origin) │   │ SFU (LiveKit, self-hosted) + TURN (coturn) │
   │  proxies /api → FastAPI      │   └───────────────────────────────────────────┘
   └──────────────┬───────────────┘
                  ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ FastAPI (Python 3.12)                                                         │
   │  auth · orgs · hiring · invitations · consent · device checks · audit        │
   │  realtime signalling/tokens (P3) · event ingest (P4/5) · reports (P6)         │
   └──────┬──────────────────────┬───────────────────────────┬────────────────────┘
          ▼                      ▼                           ▼
     PostgreSQL 17          Redis (rate limits,         Analytics workers (P4+)
     (system of record)     pub/sub, job queue)         Whisper ASR · LLM · reports
                                                         → S3-compatible storage
                                                           (SSE-KMS, per-org keys)
```

**Why these boundaries**

* **Same-origin API.** The browser talks only to the Next.js origin; `/api/*` is rewritten
  to FastAPI. Session cookies stay first-party (`HttpOnly`, `SameSite=Lax`), and no CORS
  policy is needed.
* **FastAPI is the single authority** for authorisation, consent and audit. The Next.js
  server holds no secrets and makes no decisions.
* **Media never transits FastAPI.** WebRTC goes through an SFU. FastAPI issues short-lived,
  room-scoped SFU tokens only after checking consent.
* **Analytics are consent-gated workers**, not inline request handlers, so a slow model
  never blocks the interview and each module can be switched off per scope.

## 3. Directory structure

```
candor/
├── backend/                     FastAPI service
│   ├── app/
│   │   ├── core/                config, db, security (hashing/tokens), rate limiting
│   │   ├── models/              SQLAlchemy models + enums (one module per concern)
│   │   ├── schemas/             Pydantic request/response models (validated, bounded)
│   │   ├── services/            domain rules: notice, interviews (state machine), audit
│   │   ├── api/
│   │   │   ├── deps.py          sessions, CSRF/Origin checks, role guards, rate limits
│   │   │   └── routes/          auth · hiring · candidate   (realtime, analytics, reports →)
│   │   ├── cli.py               `candor bootstrap`, `candor verify-audit`
│   │   ├── devseed.py           labelled sample org for local development
│   │   └── main.py              app factory, security headers, JSON logging
│   ├── migrations/              Alembic (incl. append-only triggers)
│   └── tests/                   pytest; SQLite by default, PostgreSQL via env
├── web/                         Next.js 16 (App Router, Cache Components) + Tailwind 4
│   ├── src/app/
│   │   ├── login/               staff sign-in
│   │   ├── dashboard/           HR + interviewer workspace (thin server pages + view.tsx)
│   │   └── join/                candidate flow and privacy centre
│   ├── src/components/          ui primitives, candidate steps, staff shell
│   ├── src/lib/                 typed API client (generated types), device checks, sessions
│   └── e2e/                     Playwright, with Chrome's synthetic camera and microphone
├── scripts/gen-api-types.sh     OpenAPI → TypeScript types
├── docs/                        architecture, security, roadmap, testing, deployment
├── docker-compose.yml           postgres, redis, api, web
└── .github/workflows/ci.yml
```

Planned additions: `backend/app/realtime/` (SFU tokens, room state), `backend/app/analytics/`
(per-module workers), `backend/app/reports/`, `web/src/app/dashboard/interviews/[id]/room/`,
`agent/` (optional managed desktop agent, Phase 5).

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

### Planned

| Table | Phase | Notes |
| --- | --- | --- |
| `interview_sessions` | 3 | actual start/end, pauses (camera interruption pauses the timer), SFU room id |
| `connection_events` | 3 | join/leave, reconnects, frozen frame, bitrate drops |
| `signal_events` | 4–5 | `(interview_id, t_ms, source, kind, value JSONB, confidence, model_version)`; partitioned by month; source ∈ gaze, audio, browser, device; **only written if the matching consent scope is on** |
| `transcript_segments` | 4 | `t_start_ms`, `t_end_ms`, `speaker ∈ {candidate, interviewer}`, `text`, `asr_model`, `confidence` |
| `ai_outputs` | 4–6 | structured LLM output with `prompt_version`, `model`, input refs, `provenance='ai'`; never overwritten |
| `evaluations` / `evaluation_scores` | 6 | human scores per competency with evidence links; `provenance='human'` |
| `notes` | 3 | interviewer notes, timestamped against the interview clock |
| `reports` | 6 | immutable rendered report versions (PDF in object storage) + hash |
| `media_objects` | 3 | recordings: object key, KMS key id, size, retention deadline |
| `retention_jobs` | 2b | scheduled purge ledger (what was deleted, when, by which policy) |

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
| `POST /api/candidate/consent` | candidate | initial decisions; must quote notice version + SHA-256 |
| `PATCH /api/candidate/consent` · `POST …/consent/withdraw` | candidate | change / withdraw |
| `POST /api/candidate/device-check` | candidate | measured results; server computes `ready` |
| `POST /api/candidate/accommodations` · `POST …/data-requests` | candidate | requests |
| `GET /api/candidate/privacy` | candidate | privacy centre data |
| `GET /api/health` · `GET /api/health/probe` | public | liveness; bounded bandwidth probe |

### Planned

| Phase | Endpoints |
| --- | --- |
| 2b | `POST /api/data-requests/{id}/fulfil` (export bundle / erasure job), `PATCH /api/org/retention`, staff deactivation, password reset |
| 3 | `POST /api/interviews/{id}/room-token` (SFU JWT, consent-checked), `POST …/start`, `…/end`, `WS /api/ws/interviews/{id}` (presence, connection events, notes) |
| 4 | `POST /api/interviews/{id}/signals` (batched on-device measurements, scope-checked), `GET …/timeline`, `GET …/transcript` |
| 5 | `POST /api/interviews/{id}/integrity-events`, agent enrolment endpoints |
| 6 | `GET/POST …/evaluations`, `POST …/reports` (render), `GET /api/reports/{id}.pdf`, comparisons by job |

## 6. Real-time video architecture (Phase 3)

**Choice: self-hosted LiveKit SFU + coturn**, signalling authorised by FastAPI.

* *Why an SFU, not peer-to-peer:* multiple interviewers, server-side recording when
  consented, simulcast for poor connections, and a stable TURN path behind corporate NATs.
  LiveKit is open source (Apache-2.0), self-hostable (keeps media in the customer's
  jurisdiction), and has mature browser SDKs with adaptive stream and reconnection.
* *Token flow:* the browser asks FastAPI for a room token. FastAPI checks the session, role
  or assignment, interview state, and for candidates that `live_video`/`live_audio` are
  granted. It then signs a short-lived (10 min, refreshable) LiveKit JWT scoped to one room
  with publish/subscribe grants. Candidates may only publish camera and microphone. Screen
  share is a separate, opt-in grant.
* *Recording:* LiveKit Egress, started **only** if `session_recording` is granted. Output
  goes to S3-compatible storage with SSE-KMS and a lifecycle rule matching the org's
  retention.
* *Connection monitoring:* client SDK events (reconnecting, quality changes, track
  muted/ended) plus a frozen-frame detector (frame-diff on a downscaled canvas, the same
  method as the device check) are posted over the WebSocket. Camera loss pauses the
  interview clock and shows **neutral** notices to both sides ("Camera paused. Waiting to
  reconnect").
* *Unreliable networks:* simulcast (3 layers), adaptive stream, dynacast, audio priority
  (Opus with DTX/FEC); the UI degrades to audio-only before dropping.
* *Never secretly on:* tracks are created only inside the room page after an explicit
  "Join" click, and stopped on leave, hide (React Activity) and unload. `Permissions-Policy`
  restricts camera and microphone to the app origin.

## 7. AI processing architecture (Phases 4–6)

Principles: **consent-gated, on-device first, provenance on every output, humans decide.**

| Module | Where it runs | Input → output | Gate |
| --- | --- | --- | --- |
| Face presence & framing | candidate browser (MediaPipe Face Landmarker, WASM/GPU) | frames → `face_present`, bbox, landmarks confidence | `live_video` (framing only) |
| Gaze & head pose | candidate browser | 478 landmarks → iris-relative gaze vector (approx.), head yaw/pitch/roll, blink (EAR), 5-point calibration | `gaze_analytics` |
| Audio environment | candidate browser (WebAudio + WebRTC VAD / Silero VAD ONNX) | mic → dBFS level, speech activity, overlap estimate | `audio_environment` |
| Transcription | worker (faster-whisper, CTranslate2; or a Whisper-compatible API) | SFU audio tracks → timestamped segments | `transcription` |
| Answer analysis | worker (LLM with JSON-schema structured output) | transcript + job requirements + CV claims → evidence links, claims to verify, follow-up questions | `answer_analysis` |
| Reports | worker | all of the above + human evaluations → versioned PDF | n/a (staff) |

* **On-device vision:** raw video frames never leave the browser for analytics. Only
  derived numbers at 2–5 Hz, with confidence values, are sent. This minimises data and
  works on ordinary laptops (MediaPipe runs at 15–30 fps on integrated GPUs, and we
  sample less than that).
* **Calibration and limits:** gaze is reported in coarse regions (on-screen centre,
  on-screen edge, off-screen left/right/down) with confidence, never as precise points.
  The UI always shows the limitations text from the notice next to gaze data.
* **Prohibited inferences** (enforced in prompts, output schemas and code review): no
  deception, honesty, personality, emotion, intelligence or "AI-written text" scores.
  Output schemas have no fields for these, so the model cannot return them.
* **Structured outputs:** every LLM call has a versioned prompt, a JSON schema, and stores
  `model`, `prompt_version`, input references and output in `ai_outputs`. Statements cite
  transcript segment ids; uncited statements are dropped.
* **Timeline sync:** every signal carries `t_ms` on the interview clock (server-issued
  start time + client monotonic offset, corrected via WebSocket ping), so video, transcript,
  gaze and events align in replay.
* **Queue:** Redis-backed job queue (RQ/Arq) to begin with; workers are stateless and
  horizontally scalable. A model failure degrades the feature and never the interview.

## 8. Integrity signals (Phase 5) and what a web app can and cannot do

| Signal | Mechanism | Limits stated in product |
| --- | --- | --- |
| Focus / visibility loss | `visibilitychange`, `blur` | cannot see what the candidate switched to |
| Full-screen exit | Fullscreen API | some OSes and assistive tech exit full screen legitimately |
| Large paste into answer fields | `paste` event size on Candor inputs only | nothing outside Candor's own inputs |
| Screen-share interruption | `MediaStreamTrack.onended` on an authorised share | only for shares the candidate started in Candor |
| Extension interference | DOM mutation checks on Candor's own nodes | many extensions are undetectable; not reported as proof |
| USB / display / devices | **optional managed desktop agent** only, explicit OS permission, separate consent | a normal website cannot and will not scan devices or networks |

All integrity events are shown as a neutral timeline ("Interview page lost focus, 12 s").
None is labelled as cheating.

## 9. Provenance as the product's visual contract

Every displayed datum carries one of three marks, reserved for this purpose:

* ◆ **Measured** (blue): deterministic measurements (device check, sound level, focus
  events);
* ◇ **AI interpretation** (violet): model output, always with model and prompt version;
* ● **Human judgment** (amber): interviewer notes, scores, HR replies.

Reports group content by provenance, so a reader can always tell fact from inference from
opinion.

## 10. Roadmap

See [ROADMAP.md](ROADMAP.md) for the living TODO list. Summary:

| Phase | Scope | State |
| --- | --- | --- |
| 1 | Repository inspection, architecture, threat model | **done** |
| 2 | Auth, orgs, roles, jobs/rubrics, candidates, invitations, consent, accommodations, audit | **done (first slice)**; 2b: data-request fulfilment, retention jobs, password reset |
| 3 | LiveKit video, interviewer room, connection monitoring, notes | next |
| 4 | On-device face/gaze/audio, Whisper transcription, synchronised timeline | |
| 5 | Browser integrity events, optional desktop agent | |
| 6 | Rubric scoring, competency evidence, reports, PDF export, comparisons | |
| 7 | Hardening: CSP nonces, pen test, load test, accessibility audit, deployment | ongoing |
