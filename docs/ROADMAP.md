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
- ✅ Versioned, hashed monitoring notice; granular opt-in consent; append-only records
- ✅ Candidate onboarding: welcome → notice & consent → device check → waiting room
- ✅ Real browser device check: camera resolution, lighting (luma), frozen frame, mic level
  and noise floor, RTT and throughput, WebRTC/fullscreen/secure-context support
- ✅ Decline → alternative-arrangement flow; accommodation requests; HR resolution with
  format change; replies shown to the candidate
- ✅ Candidate privacy centre: change or withdraw consent, request a copy or deletion, history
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

## Phase 3: interview MVP 🔜

- ⬜ LiveKit + coturn in docker-compose; FastAPI room-token endpoint (consent-checked)
- ⬜ Interviewer room: live candidate video, mic/camera status, connection quality, notes
- ⬜ Candidate room: join after explicit click, neutral interruption notices, reconnection
- ⬜ Interview clock with pause on camera loss; `interview_sessions`, `connection_events`
- ⬜ WebSocket channel for presence and events (Redis pub/sub fan-out)
- ⬜ Identity confirmation at start (one-time code or interviewer check)
- ⬜ Recording via Egress, only with `session_recording` consent, to encrypted storage

## Phase 4: intelligence ⬜

- ⬜ On-device MediaPipe face presence/framing, approximate gaze regions, head pose,
  blinks; calibration; confidence values
- ⬜ On-device audio environment: level, speech activity, overlap estimate
- ⬜ Signal ingest endpoint with server-side scope checks; `signal_events` table
- ⬜ Whisper-compatible transcription worker; timestamped transcript
- ⬜ Synchronised timeline (video ↔ transcript ↔ signals) and attention timeline UI

## Phase 5: integrity ⬜

- ⬜ Focus/visibility, fullscreen, large-paste events from Candor's own pages
- ⬜ Authorised screen-share interruption detection
- ⬜ Optional managed desktop agent (separate consent, OS permission prompts, signed builds)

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
- ⬜ Verified production deployment (the docker-compose file has not been run yet; Docker
  was not available on the development machine)
