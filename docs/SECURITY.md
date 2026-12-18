# Security and privacy threat model

Candor processes video, audio and behavioural measurements of people applying for jobs.
The harms that matter most are **privacy harms to candidates** and **unfair decisions**,
not only classic breaches. This model covers both.

## Assets

| Asset | Sensitivity |
| --- | --- |
| Candidate identity, CV, contact details | personal data |
| Live and recorded video/audio | biometric-adjacent personal data |
| Gaze, sound and setup-check measurements | behavioural data, easy to misinterpret |
| Accommodation requests | may reveal health or disability (special category) |
| Consent records and audit log | legal evidence; integrity matters more than secrecy |
| Staff credentials and sessions | account takeover → access to all of the above |
| Invitation links | bearer credentials for a candidate's session |

## Actors

* **External attacker**: credential stuffing, link guessing, XSS/CSRF, API probing.
* **Curious or malicious insider**: an interviewer browsing interviews they aren't
  assigned to; HR in one org trying to reach another org's data.
* **Over-reaching operator**: an organisation using Candor to infer things it shouldn't
  (honesty, personality) or to monitor beyond the interview.
* **Candidate-side tampering**: forged device-check or setup-check results.
* **Supply chain / infrastructure**: compromised dependency, leaked backups.

## Threats and controls

Status: ✅ implemented and tested · 🟡 partial · 🔜 planned (phase).

### Authentication and sessions

| Threat | Control | Status |
| --- | --- | --- |
| Password database leak | argon2id hashes; minimum length 12 | ✅ |
| Session token theft from DB | only SHA-256 digests of session and invitation tokens stored | ✅ `test_session_token_is_stored_hashed` |
| User enumeration via login | identical response; dummy-hash verification for unknown users | ✅ `test_wrong_password_and_unknown_user_look_identical` |
| Credential stuffing | per-IP rate limit (Redis; in-process fallback single-worker only) | ✅ `test_login_is_rate_limited` |
| XSS stealing session | `HttpOnly` cookies; React escaping; no `dangerouslySetInnerHTML` | ✅ / 🔜 nonce-based CSP (P7) |
| CSRF | `SameSite=Lax` + per-session CSRF header + Origin allow-list | ✅ `test_unsafe_requests_require_csrf_and_allowed_origin` |
| Session fixation / long-lived sessions | new token at login; 12 h staff, 6 h candidate expiry; logout revokes | ✅ |
| MFA / SSO | TOTP and OIDC/SAML for staff | 🔜 P7 |

### Authorisation and tenancy

| Threat | Control | Status |
| --- | --- | --- |
| Cross-organisation access | every query filtered by `org_id`; foreign IDs return 404, not 403 | ✅ `test_organisations_are_isolated` |
| Interviewer browsing unassigned interviews | assignment check on list and detail | ✅ `test_interviewers_see_only_assigned_interviews` |
| Privilege escalation | role guards per route; only admins create staff | ✅ `test_only_admin_creates_staff` |
| Candidate cookie used on staff API | separate cookie names and session tables | ✅ `test_candidate_cookie_cannot_reach_staff_api` |
| Postgres row-level security as defence in depth | RLS policies keyed on `app.org_id` | 🔜 P7 |

### Candidate access links

| Threat | Control | Status |
| --- | --- | --- |
| Link guessing | 256-bit random tokens; rate-limited exchange; one error for every failure | ✅ |
| Link leaking via Referer, logs or proxies | token in the URL **fragment** (never sent to servers); exchanged by POST; stripped from history; `Referrer-Policy: no-referrer` | ✅ |
| Old links reused | new link revokes old; cancel revokes all; links expire (7 days) | ✅ `test_invalid_and_revoked_links_are_rejected` |
| Forwarded link used by someone else | 🟡 a link is a bearer credential. Plan: email one-time code on first open, identity confirmation by interviewer at start | 🔜 P3 |

### Consent and privacy

| Threat | Control | Status |
| --- | --- | --- |
| Consent obtained on outdated text | client must quote notice version + SHA-256; mismatch → 409 | ✅ `test_stale_notice_is_rejected` |
| Consent records edited after the fact | append-only table; PostgreSQL trigger rejects UPDATE/DELETE | ✅ `test_consent_records_are_append_only` |
| Monitoring without an informed agreement | one consolidated agreement describing every category, purpose, retention, access and rights; all-or-nothing (partial agreements refused); nothing runs before it; an alternative format is always offered | ✅ `test_notice_is_one_agreement_covering_every_category`, `test_partial_consent_is_not_accepted` |
| Declining monitoring penalised | decline routes to alternative-arrangement flow; status label is neutral ("Alternative needed"); no automated decision exists | ✅ |
| Health data spreading through logs | accommodation details are never copied into the audit log or request logs | ✅ `test_accommodation_details_are_not_copied_into_audit` |
| IP addresses retained | stored only as HMAC (`ip_hash`) | ✅ |
| Analytics running without consent | every socket message is checked against the agreement in force (and the interview format) before it is stored or forwarded; refused messages get `rejected`; video-only interviews store no observation data | ✅ `test_scope_gate_follows_mode_and_agreement`, `test_video_only_interview_stores_no_observation_data` |
| Monitoring continuing after withdrawal | withdrawal ends the room, pushes `session_ended`, closes sockets and finalises recordings; the candidate's browser stops every track first | ✅ `test_withdrawal_mid_interview_stops_everything`, e2e `live-room.spec.ts` |
| Camera on outside the session | camera requested only after *Join interview*; visible "Monitoring active" bar; tracks stopped on leave, end, withdrawal, disconnect, page hide and unmount; `Permissions-Policy` limits camera to the app origin | ✅ e2e asserts no live tracks before Join and after withdrawal |
| Socket hijacking | Origin allow-list, cookie auth, CSRF token required as the first message, assignment checked, closed rooms refused | ✅ `test_socket_*` |
| Characterising the candidate | one guardrail over rule text, AI output (discarded), category labels and interviewer notes; AI sees numbers and transcript only | ✅ `test_every_rule_text_passes_the_guardrail`, `test_ai_text_with_characterisations_is_discarded`, `test_human_notes_and_reviews`, `test_custom_categories_and_guardrail` |
| Recordings readable at rest | AES-GCM with a per-recording key wrapped by `CANDOR_RECORDING_KEY` (required in production); playback audited | ✅ `test_recording_is_encrypted_at_rest_and_seekable`, `test_recording_refused_without_agreement` |
| Raw video sent to third parties | vision runs in the browser; MediaPipe runtime and models are served by Candor; the AI provider receives numbers and transcript text only | ✅ design + `test_ai_input_is_numbers_and_transcript_only` |
| Landmark data retained | overlay frames are validated against a strict schema, relayed to staff only, rate-capped (15/s) and never written to the database | ✅ `test_overlay_is_relayed_to_staff_and_never_stored`, `test_overlay_needs_visual_observation_agreement` |
| Measurements turned into judgements | eye, blink, gaze, sound-direction and turn measurements produce no observations about the person (only "eye measurement unavailable"); guardrail covers attention, fatigue and outside-help words; pupil size is not in the schema | ✅ `test_eye_and_sound_measurements_never_become_conclusions`, `test_gaze_events_need_visual_observation_agreement`, `test_gaze_check_result_is_stored_and_never_an_observation`, `test_gaze_check_needs_visual_observation_agreement`, `test_guardrail_covers_attention_fatigue_and_outside_help`, `test_eye_and_direction_measurements_are_stored` |
| Interviewer spoofing candidate timing | turn events take the speaker from the connection's role, never from the message; staff may send nothing else | ✅ `test_turns_are_stored_with_the_real_speaker` |
| Background people recorded | audio measurement reports levels and speech activity only; transcription covers the candidate's microphone; nothing identifies speakers | ✅ design constraint |
| Over-retention | per-org `retention_days`; purge jobs; S3 lifecycle rules | 🟡 field exists; 🔜 jobs (2b) |
| Unfulfilled access/erasure requests | requests recorded and shown to HR | 🟡 fulfilment tooling 🔜 2b |

### Setup checks and companion devices

| Threat | Control | Status |
| --- | --- | --- |
| Monitoring beyond what was agreed | each check is an agreement category; enabling one after agreement makes it out of date; endpoints answer 403 without the scope | ✅ `test_setup_checks.py` |
| Helper collecting more than app names | matches locally against the published list and sends ids only; unknown ids refused (422); `--preview` | ✅ `test_app_check_helper.py` |
| Stolen pairing code or phone link | 8-digit code, single use, 10 min, rate-limited; phone link 30 min; tokens stored as digests; a new pairing unpairs the old device | ✅ |
| Phone token in logs or history | token in the URL fragment, moved into session storage and removed from the address bar | ✅ e2e |
| Candidate forging app/phone events over the WebSocket | those kinds are server-only | ✅ |
| Devices reporting after the interview | room end or withdrawal answers 410; the helper exits | ✅ |
| Helper talking to a fake server in clear text | https required except localhost | ✅ |

### Integrity of evidence

| Threat | Control | Status |
| --- | --- | --- |
| Audit log tampering | HMAC hash chain per org (`candor verify-audit`), plus DB trigger | ✅ `test_audit_chain_verifies_and_detects_tampering` |
| Forged client measurements | device-check `ready` recomputed server-side from validated, bounded fields; client signals are always labelled as client-reported measurements and never as proof | ✅ / design rule |
| Misleading AI output | structured outputs, citations to transcript segments, provenance labels, no fields for prohibited inferences | 🔜 P4–6 |

### Transport, infrastructure and secrets

| Threat | Control | Status |
| --- | --- | --- |
| Insecure production config | app refuses to start in production without a strong `CANDOR_SECRET_KEY` and `CANDOR_COOKIE_SECURE=true` | ✅ `test_production_settings_refuse_insecure_defaults` |
| Hardcoded credentials | none in code; bootstrap password read from TTY/env, never argv; dev seed refuses production | ✅ |
| Clickjacking | `X-Frame-Options: DENY`, `frame-ancestors 'none'` | ✅ |
| Data at rest | Postgres volume encryption; S3 SSE-KMS with per-org keys for media | 🔜 deploy guide / P3 |
| TLS | terminate at the proxy, with HSTS; TURN over TLS (443) | 🔜 deploy guide |
| PII in logs | request logs record method, path, status and latency only; no bodies or query strings | ✅ |
| Dependency compromise | lockfiles, CI with `pip-audit` and `npm audit` | 🟡 lockfiles; 🔜 audit steps |

## Residual risks we accept and state openly

* Webcam gaze estimation is approximate and biased by hardware, glasses, lighting and
  individual differences. It is presented with confidence values and limitation text and is
  never a decision input on its own. Gaze direction changes are stored as plain directions
  (no "looked away" or "attention" wording), produce no observations, and a screen point is
  shown only from a calibration good enough to support it.
* A determined candidate can defeat any setup check (rename a process, use a second
  computer, leave the phone page open in a drawer). Candor surfaces events for
  conversation, not verdicts.
* The app check helper is offered as a Python script until signed binaries exist (CI builds
  unsigned ones); candidates must trust the download. It is short, stdlib-only and readable, and `--preview` shows exactly
  what it would send.
* Invitation links are bearer tokens until identity verification lands (Phase 3b).
* Measurements are computed in the candidate's browser and can be altered by a determined
  candidate. They are labelled as approximate client measurements, never proof.
* Without a TURN server, media between some networks fails; with a third-party TURN
  service (e.g. Cloudflare), encrypted media (DTLS-SRTP) transits that service, which can't
  decrypt it. Cloudflare TURN credentials are short-lived, issued per participant only after
  the room socket is authenticated, and the key secret never reaches browsers.
* The AI description provider (Anthropic) receives per-minute numbers and transcript text
  when `ai_descriptions` is agreed and an API key is configured.

## Written exams (Phase 8)

Plain summary of the controls added with exams. Limits are in
[LIMITATIONS.md](LIMITATIONS.md); what is collected is in [PRIVACY.md](PRIVACY.md).

### Tokens
- Invitation links, candidate session cookies and email-approval links are 256 random bits.
  Only their SHA-256 digest is stored, so a database leak yields no usable link.
- An invitation link expires (7 days by default), can be revoked, and issuing a new one
  revokes the old. One sitting exists per candidate and exam (a unique constraint), so no
  link can create a second sitting.
- An approval link expires after 30 minutes, works once, and stops working when a newer one
  is sent. It is bound to one candidate and one sitting: opened in a browser signed in to a
  different invitation it is refused, and used anywhere it only moves its own sitting on.
- Links are created by the email job at the moment of sending and exist only in the
  outgoing message. Email bodies are not stored. The file and console email backends write
  bodies to disk or the log, so production refuses to start unless email goes through SMTP.

### Roles and tenancy
- Every exam route checks the role on the server: question bank, exams, candidates, the
  board, evidence, reports and exports are for HR and admins; interviewers get 403.
- Every query is scoped to the caller's organisation; another organisation's ids answer
  404, the same as ids that do not exist.
- Candidate routes work only on the sitting behind the candidate's own cookie. There is no
  candidate route that takes a sitting id.
- The two WebSockets (candidate, board) use the interview room's handshake: allowed
  Origin, cookie, then the CSRF token as the first message.

### One start, one end
- Starting and ending a sitting are each a single conditional database update ("only while
  still ready", "only while still running"). Two requests arriving together cannot both
  succeed, so a sitting has one paper, one start time, one result and one receipt email.

### Staff notes
- HR notes and the identity-check note on a sitting pass the same wording guardrail as
  interview notes: a note that characterises the person is refused and nothing is saved.

### Correct answers
- Marking happens on the server. Correct answers, question-version ids and original option
  positions are not in any candidate response; a test walks the OpenAPI schema of every
  candidate and public route to check.
- Question and option order is drawn with the system's secure random source, stored on the
  sitting, and shown again in the report.

### Evidence
- Snapshots and identity photos are AES-GCM encrypted, each with its own key wrapped by
  `CANDOR_RECORDING_KEY`, exactly like recordings. Files live under `CANDOR_MEDIA_DIR`,
  outside any public path, and are served only by an authorised endpoint that writes an
  audit event before returning the image.
- Uploads are size-limited (1.5 MB) and must be a real JPEG, PNG or WebP by content, not by
  the declared type. CSV imports are limited to 1 MB and 500 rows.

### Audit
- Written to the existing hash-chained log: every state change of a sitting, assignments,
  exceptions (with the reason), allow-continue, added time, revocations, identity reviews,
  decisions, report views, evidence views, exports, emails sent or bounced, evidence
  deletions, and every start and stop of an examiner watching a shared screen. `candor verify-audit` covers them.
- The activity record (`session_events`) is append-only by database trigger on PostgreSQL.

### Rate limits
Per address: login, invitation-token exchange, approval-link checks, CSV imports. Per
sitting: approval emails (5 an hour), answer saves, event ingestion, device checks, identity
photos, and snapshots (one per agreed interval).

### Session expiry
Candidate cookies last 6 hours. A running sitting ends at its server deadline, enforced on
every request and by a sweep every few seconds. A sitting never started is closed when the
exam closes or its link lapses.

### Live exam room
- Room tokens are short-lived (15 minutes by default) HS256 tokens signed on the server
  with `CANDOR_LIVEKIT_API_SECRET` (at least 32 characters; never sent to a browser or
  logged). A candidate token is bound to its exam's room, may publish only camera,
  microphone and screen, and may not subscribe or send data, so a candidate cannot see,
  hear or message anyone. It is issued only to a running sitting whose agreement includes
  the live room. Identities are opaque (`c-<sitting id>`, `x-<user id>-<random>`); no names
  or emails travel to the media server.
- Examiner tokens are for HR and admins of the exam's organisation only, receive only and
  are hidden. Joining the room and opening a candidate are written to the audit log.
- When a sitting ends, the API removes the candidate from the room (LiveKit
  `RemoveParticipant`, after the database commit, in the background). An examiner whose
  role is removed keeps an open room page until they leave it; new tokens are refused.
- The media server sees the media in transit (it is an SFU). Choose a provider you trust
  with it; nothing is recorded by Candor.

### The return rule and re-sits
- Leaving and coming back are reported by the page; every change of state is recorded
  under a server id, so a reused client id cannot hide one. A hand-in sent after the 10
  seconds ran out ends the sitting by the rule; the countdown and the end are decided on the server, by a conditional update, so a
  return and the end arriving together resolve one way only (tested on PostgreSQL). A
  return is refused while the screen share is still stopped. While away, the paper and
  answer saves are refused.
- A new sitting can be given once per ended sitting, by HR of the same organisation, with a
  reason that passes the wording guardrail; a conditional update makes a double grant give
  one sitting (tested on PostgreSQL). It is refused for archived or closed exams and erased
  candidates, and audited.

### Not done yet
- The nonce-based content security policy (Phase 7). Phase 8 did not change the policy.
- Spreadsheet exports prefix cells that start with `=`, `+`, `-` or `@` so they are not run
  as formulas; PDF text is escaped.
- A PostgreSQL run of the Phase 8 migrations and tests, real-browser checks and a
  production deployment are all still to do; see the milestone report in ROADMAP.md.
