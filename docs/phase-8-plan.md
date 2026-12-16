# Phase 8 plan: written exams and consent-based safeguards

Status: **approved 16 December 2026 with the recommended option in every decision of
section 1** (identity after email approval; two gates before Start; one assessment row with
a `kind`; PostgreSQL job table; screen sent only while an examiner watches; the defaults in
1.5). All ten milestones are built; see [ROADMAP.md](ROADMAP.md) for what is and is not
verified, and [LIMITATIONS.md](LIMITATIONS.md) for what was dropped or deferred (helper and
video evidence in exams, capture protection, per-organisation settings). Deviations from
this plan: two migrations instead of one per milestone; the work is uncommitted, not one
PR per milestone.

Written against `main` at `cbf138e`, from a read of the code, migrations, tests and docs.

---

## 1. Decisions needed before Milestone 1

### 1.1 Three places where the prompt disagrees with itself or with the code

**A. Where the identity step sits.** The 10-step journey puts identity at step 2, before
the candidate has read or agreed to anything. The state machine puts it after email
approval, and rule 3 forbids any camera use before agreement and approval. A photo of an
ID is camera use.
*Plan:* follow the state machine and rule 3. Order becomes: open link → read conditions →
agree or decline → approve by email → identity → device check → full screen and share →
exam → submit → monitoring ends. Still ten steps; the update report's step 2 moves to
step 5.

**B. What "nothing before Start" covers.** Rule 3 says no camera or screen share before
agree + approve + **Start**. But the identity photo, the device check and the screen-share
prompt all happen before Start by design.
*Plan:* two gates.
1. Before agreement and email approval: no camera, no screen share, no events, no
   heartbeat. Tested end to end.
2. Between approval and Start: only the one-off steps the agreement lists, each started by
   the candidate's own click (take ID photo, run device check, choose screen). Nothing
   continuous.
3. Continuous monitoring (snapshots, video, activity events, heartbeat, helper session)
   starts only on **Start**.

**C. Document file names.** The prompt asks for `docs/security.md`. `docs/SECURITY.md`
already exists, and macOS treats the two names as the same file.
*Plan:* extend `docs/SECURITY.md`, add `docs/PRIVACY.md` and `docs/LIMITATIONS.md` in the
existing upper-case style.

### 1.2 How an exam attaches to the existing invitation and consent code

Today every candidate-side table hangs off `interviews`: `invitations`,
`candidate_sessions`, `consent_records`, `device_checks`, `accommodation_requests`,
`data_requests`. The candidate cookie check in `api/deps.py` reads `sess.interview`
directly. An exam needs all of these.

| Option | What changes | Risk |
| --- | --- | --- |
| **1. One assessment row, two kinds (recommended)** | `interviews` gains `kind` (`interview` / `exam`) and `exam_id`. A new 1:1 `exam_sessions` table holds the exam state machine, clock and order. Invitations, cookies, consent, device check, accommodations, data requests, privacy centre and audit targets work unchanged. | Low. Table name is a misnomer for exam rows (documented; a rename to `assessments` can follow separately). Interview-only routes must reject `kind = exam`. |
| 2. Parallel foreign keys | Six tables get a nullable `exam_session_id`, `interview_id` becomes nullable, with a CHECK that exactly one is set. | Medium to high. Every `sess.interview` read (28 places) needs a branch; easy to miss one. |
| 3. Rename `interviews` to `assessments` now | Cleanest model. | High. Touches every route, schema, test and the generated API types in one PR. |

Either way `required_scopes_for()` must branch by kind, because the interview base
categories (live audio, transcript, AI summaries) do not apply to an exam.

### 1.3 Background job runner

The prompt says to reuse Redis. Two facts from the repo argue against putting the queue
itself in Redis:

- `docker-compose.yml` runs Redis with persistence off (`--save "" --appendonly no`). A
  Redis restart would silently drop queued invitation emails and the 7-day deletion job.
- Redis is optional today. Tests run with `CANDOR_REDIS_URL=""` and the rate limiter falls
  back to memory.

| Option | New dependency | Notes |
| --- | --- | --- |
| **1. PostgreSQL `jobs` table (recommended)** | none | Job is inserted in the same transaction as the change that needs it (an invitation and its email commit together). Worker claims rows with `FOR UPDATE SKIP LOCKED`, retries with backoff, runs as a thread inside the API process (so it can publish to the in-memory live bus) or as `candor worker`. Redis stays for rate limits. |
| 2. RQ on Redis | `rq` | Small and synchronous, fits the code. Needs Redis persistence turned on, a separate worker process (which cannot reach the in-memory bus), and its worker does not run on Windows. |

### 1.4 Who sees a shared screen in an exam

In interviews the shared screen travels peer to peer to the interviewers in the room. An
exam may have 50 candidates and one examiner, and sharing stays live-only, never recorded.
*Plan:* the candidate's browser holds the screen track for the whole exam, which is what
lets Candor verify "entire screen", detect a stop and pause. Pixels are sent only while an
examiner has that candidate's row open and presses **Watch screen**, over the existing
WebRTC code. The agreement says exactly this: "an examiner may watch your screen live at
any time during the exam; it is not recorded." Production needs the TURN server that is
already on the roadmap.

### 1.5 Smaller defaults I will build unless you say otherwise

| Topic | Default |
| --- | --- |
| Identity check blocking? | Not blocking. Photo is taken, exam proceeds, HR marks it matches / does not match / unclear afterwards. Per-exam switch "HR must confirm before start". |
| What the ID photo shows | One still with the candidate's face and the ID in the same frame, so a person can compare them even when camera evidence is `none`. Candidate is told they may cover the ID number. |
| Clock during a connection drop | Keeps running (otherwise unplugging the network buys time). HR can add time back with a mandatory, audited reason. Only a screen-share stop pauses the clock, within the 5-minute allowance. |
| `video` camera evidence in exams | Camera only, no microphone. |
| "N per topic" question selection | Total marks are computed per session, since two candidates can draw questions with different marks. Reports show marks and percentage. |
| Approval and identity for interviews | Built as assessment-level switches, so HR can turn them on for interviews too. Copy blocking and watermark are exam-only. |
| Agreement version | New notice `2026-12.5`. As today, candidates who agreed to `2026-12.4` and have not finished are asked to agree again. |

### 1.6 Two things in the update report that may not be deliverable

To be settled by research in Milestone 7, but you should know now:

- **"Capture protection in the signed helper."** `SetWindowDisplayAffinity` protects only
  windows owned by the calling program. The helper is a console program; the exam is in
  the browser. I do not expect the helper to be able to hide the exam from screenshots.
- **Screenshot detection.** Browsers do not report screenshots. I expect the honest result
  to be: listed recording and streaming apps detected by process name (already the app
  list's job), no screenshot detection, nothing recorded for it.

---

## 2. What is reused and what is extended

| Existing module | Use in Phase 8 |
| --- | --- |
| `core/security.py` (`new_token`, `token_digest`) | Approval tokens. Invitation and session tokens are **already** stored only as SHA-256 digests of 256-bit values, so no fix migration is needed. |
| `services/interviews.py` (`issue_invitation`, consent state) | Reused as is for exam assessments under option 1. `refresh_status` learns the exam kind. |
| `services/notice.py` | New version with exam categories: `exam_activity`, `copy_block`, `watermark`, `camera_snapshots`, `camera_video`, `identity_photo`, `email_approval`, plus exam wording for full screen, screen sharing and app check. `required_scopes_for` takes the assessment, not a list. |
| `api/routes/candidate.py` | Consent, decline, accommodations, device check, privacy centre reused. Consent record `decisions` already stores the exact categories agreed to. |
| `services/audit.py` | Every state transition, exception, evidence view, export and decision. |
| `services/guardrails.py` | New test: every Phase 8 event label, status chip, email template and candidate-facing string is run through `prohibited_terms`. |
| `services/recordings.py` | Key wrapping and AES-GCM split into a shared `services/evidence_store.py`; recordings keep their format. Snapshots and ID photos are single encrypted blobs, one wrapped key each. |
| `realtime/bus.py` | Topics are already plain UUIDs. Board subscribes on the exam id, the candidate on the assessment id. All publishing goes through one `publish_exam()` function so the planned Redis bus replaces one call site. |
| `realtime/hub.py` | Its cookie + Origin + CSRF-hello handshake is extracted and reused by a new, small `realtime/exam_hub.py`. The interview hub itself is not modified beyond that extraction. |
| `core/ratelimit.py` | New scopes: approval resend, token checks, answer saves, event ingest, CSV import. |
| `api/routes/companion.py`, `services/app_list.py`, `companion/app-check` | Pairing reused. Devices attach to an assessment as well as a live room. List gains optional system-monitor entries; pairing returns the ids enabled for that exam and the helper matches only those. |
| Web: `components/candidate/*`, `components/ui.tsx`, `lib/api.ts`, `lib/live/rtc.ts`, `lib/live/setup.ts` | Frame and step indicator, agreement, device step, Button/Badge, API client, WebRTC, away-time tallies. No new UI kit. |

## 3. New tables and migrations

One migration per milestone, each reversible, each run under PostgreSQL in CI.

| Milestone | Tables and columns |
| --- | --- |
| 1 | `questions` (org, topic tag, difficulty, archived_at), `question_versions` (immutable: stem, options, correct option, marks), `exams` (org, job, title, duration, window, pass mark, marking rules, selection, shuffle flags, safeguards JSON), `exam_questions` (exam, pinned question version, position). `organizations.exam_settings` JSON for the per-organisation defaults in the prompt's table. |
| 2 | `interviews.kind`, `interviews.exam_id`; `exam_sessions` (1:1 with the assessment, unique, so a link cannot create a second session); `jobs_queue`; `email_messages` (template, recipient, status sent / failed / bounced, attempts). |
| 3 | `exam_sessions.state` and timestamps; `approval_tokens` (digest, assessment, expires, used_at); `identity_checks` (evidence id, result, note, reviewer); `exceptions` (check, reason, staff). |
| 4 | `exam_sessions.started_at`, `deadline_at`, `pause_used_ms`, served question and option order; `exam_answers` (session, question version, option, client event id unique). |
| 6 | `session_events` (session, type, server time, client time, details, client event id unique per session). Append-only trigger on PostgreSQL like `audit_events`, with a guarded path for the future retention purge. |
| 7 | `evidence_items` (kind snapshot / id_photo, wrapped key, storage key, captured_at); `retention_log`. `recordings` and `companion_devices` gain an assessment link. |
| 9 | `exam_results` (counts, marks, percentage, per-topic JSON), `reviews` (notes, decision, decided_by; decision is null until a person sets it). |

Retention of answers, results, events and audit is left as a marked
`TODO(company decision)`; nothing in those tables is purged.

## 4. New API endpoints

Staff, all organisation-scoped and role-checked on the server:

- `/api/questions` CRUD, archive, `/api/questions/import` (preview, then confirm)
- `/api/exams` CRUD, `/api/exams/{id}/assign`, `/api/exams/{id}/sessions`, `/api/exams/{id}/results`
- `/api/candidates/import` (preview, then confirm)
- `/api/exam-sessions/{id}`: timeline, report, `allow-exception`, `allow-continue`, `add-time`, `revoke`, `identity-review`, `review` (notes and decision)
- `/api/exam-sessions/{id}/evidence/{eid}` (audited view), `/export.pdf`, `/export.xlsx` (audited)
- `/api/ws/exam-board/{exam_id}`

Candidate, cookie-authenticated, limited to their own session:

- `/api/candidate/exam` (state, conditions, clock)
- `/api/candidate/exam/approval/send`, `/api/public/approval` (token check and approve)
- `/api/candidate/exam/identity`, `/start`, `/answers`, `/events`, `/heartbeat`, `/snapshots`, `/submit`
- `/api/ws/exam/{session_id}` (heartbeat, pause and resume, screen signalling)

Correct answers are never in any candidate response schema; a test walks the OpenAPI
schema to prove it.

## 5. New pages

- Staff: `/dashboard/exams`, `/dashboard/exams/new`, `/dashboard/exams/[id]` (settings,
  candidates, results), `/dashboard/exams/[id]/board`, `/dashboard/exams/sessions/[sid]`
  (timeline and report), `/dashboard/questions`, `/dashboard/candidates/import`.
- Candidate: `/join` gains the exam branch with a ten-step indicator; `/join/approve`
  (from the email link); the exam page; the "received" page.

## 6. New dependencies

| Dependency | Where | Why | Alternative considered |
| --- | --- | --- | --- |
| `openpyxl` | backend, optional extra `reports` | `.xlsx` export | Hand-written zip and XML: more code to maintain for no gain. |
| `reportlab` | backend, optional extra `reports` | Server-side, audited PDF export. Pure Python, no system libraries. A Unicode font is bundled so Bangla and other non-Latin names render. | WeasyPrint (needs system libraries on all three OSes); browser print (not a server-side audited export). |

Nothing else. Email uses the standard library (`smtplib`, `email`). CSV uses `csv`. The
job runner under option 1 needs no package. Charts are plain SVG and CSS. The load test
is a script on `httpx`, already a dev dependency. No new web packages.

## 7. Milestones as PRs

Unchanged from the prompt, one PR each, stopping for your go-ahead after each:

1. Question bank and exam settings
2. Candidates, invitations, job runner, email
3. Session state machine, consent, email approval, identity, HR exceptions
4. Exam page, server clock, autosave, submit, expiry
5. Screen sharing, copy protection, watermark
6. Activity record, heartbeat, recovery
7. Camera evidence, retention job, helper changes, capture research
8. Live board
9. Marking and reports (components shared with roadmap Phase 6)
10. Cross-browser tests, load test, documents, README and roadmap

Roadmap items this closes along the way: Phase 2b email delivery and retention purge
(for snapshots and ID photos), Phase 3 "reconnect without losing the room" (started in
M6), Phase 3 identity confirmation, Phase 6 report components.

## 8. Risks

| Risk | Mitigation |
| --- | --- |
| The new notice version makes pending interview candidates agree again. | Existing, intended behaviour. Called out in the M3 PR so the live test site is not surprised. |
| End-to-end tests are not in CI today; they run locally against a seeded stack in Chrome only. "Green on three operating systems" currently covers only the helper jobs. | M10 adds an e2e CI job. Until then each PR reports local e2e results separately from CI. |
| Firefox and Safari cannot fake a screen share in automation, and Safari does not report the chosen surface. | Automated where possible; the rest listed as manual checks and stated in `LIMITATIONS.md`. Whole-screen verification is "where the browser reports it". |
| I cannot test on Windows or Linux desktops with a real display, or on real Safari, Edge or phones. | Reported after each milestone under "not verified on real hardware". No claim ships without a check. |
| Deleted snapshots surviving in backups. | Nothing in the app can guarantee this. M7 documents the required backup and storage lifecycle settings; the hosting decision is still open. |
| One API process, in-memory bus. | Job worker runs in-process by default so expiry and pause events reach the board within 2 s. One publish function isolates the future Redis bus. |
| An append-only `session_events` table blocks a later retention purge. | Trigger allows deletion only inside an explicit, audited purge transaction. |
| Guardrail word list rejects some ordinary words ("integrity", "assisted", "stress"). | All Phase 8 strings live in one catalogue that the guardrail test reads, so a rejected word fails a test, not a candidate's screen. |
| Clock and deadline correctness with a sweeper that runs every few seconds. | The deadline is also enforced on every read and write, so a late sweep cannot accept a late answer. |
| ID photos are sensitive. | Encrypted like recordings, viewable only by HR roles with every view audited, deleted on the 7-day schedule, never sent to any third party, no face matching. |

## 9. Working rules I will follow

- Feature branch per milestone off `main`, one PR each. Nothing is committed or pushed
  until you ask.
- `~/.candor-live`, real secrets and the live test site are not touched.
- Tests are written with each milestone. Existing tests stay green.
- After each milestone: what was built, PR link, test results per suite and per OS, what
  could not be verified, and any decision not covered here.
