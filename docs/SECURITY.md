# Security and privacy threat model

Candor processes video, audio and behavioural measurements of people applying for jobs.
The harms that matter most are **privacy harms to candidates** and **unfair decisions**,
not only classic breaches. This model covers both.

## Assets

| Asset | Sensitivity |
| --- | --- |
| Candidate identity, CV, contact details | personal data |
| Live and recorded video/audio | biometric-adjacent personal data |
| Gaze, sound and integrity measurements | behavioural data, easy to misinterpret |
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
* **Candidate-side tampering**: forged device-check or integrity results.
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
| Default-on monitoring | every scope defaults to off; unknown scopes rejected | ✅ `test_full_happy_path_reaches_ready`, `test_unknown_scope_is_rejected` |
| Declining monitoring penalised | decline routes to alternative-arrangement flow; status label is neutral ("Alternative needed"); no automated decision exists | ✅ |
| Health data spreading through logs | accommodation details are never copied into the audit log or request logs | ✅ `test_accommodation_details_are_not_copied_into_audit` |
| IP addresses retained | stored only as HMAC (`ip_hash`) | ✅ |
| Analytics running without consent | every signal-ingest endpoint will check the matching scope server-side; `standard` mode disables analytics regardless of consent | 🔜 P4 (rule documented and tested at the consent layer) |
| Camera on outside the session | camera requested only on explicit click; tracks stopped on effect cleanup, leave and unload; `Permissions-Policy` limits camera to the app origin | ✅ device check / 🔜 room |
| Background people recorded | audio-environment module reports levels and overlap only; never transcribes or identifies background speakers | 🔜 P4 (design constraint) |
| Over-retention | per-org `retention_days`; purge jobs; S3 lifecycle rules | 🟡 field exists; 🔜 jobs (2b) |
| Unfulfilled access/erasure requests | requests recorded and shown to HR | 🟡 fulfilment tooling 🔜 2b |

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
  never a decision input on its own.
* A determined candidate can defeat any browser-based integrity signal. Candor surfaces
  events for conversation, not verdicts.
* Invitation links are bearer tokens until identity verification lands in Phase 3.
