# Privacy: what a written exam collects

The candidate-facing wording is the agreement itself (`backend/app/services/notice.py`,
version 2026-12.5) and the public privacy notice at `/privacy-notice`. This page is the
staff-side summary. If the two ever differ, the agreement is right and this page is wrong.

## Principles

- **Nothing before consent.** Until the candidate has agreed (and approved by email, where
  the exam uses it) the server refuses every photo, device result, event, heartbeat and
  snapshot. Between approval and Start only the one-off steps the agreement lists are
  accepted, each sent by the candidate's own click. Continuous recording runs only while
  the exam is running, and the server refuses all of it again the moment the exam ends.
- **Only what is switched on.** HR chooses safeguards per exam. The agreement lists exactly
  those, and the server refuses data for a safeguard that is off.
- **Declining is not a penalty.** "Decline & exit" ends this exam's setup and opens the
  existing alternative-arrangement request.
- **People decide.** A pass mark is a label. The decision field is empty until a person
  fills it.

## What is collected, per safeguard

| Safeguard | Collected | Why | Who can see it | Kept |
| --- | --- | --- | --- | --- |
| Always (activity record) | answers and when they were chosen or changed; when each question was open; start, submit, pauses; connection lost and restored | to mark the exam, keep answers safe, give reviewers a timeline | HR and admins of the organisation | not decided yet (see below) |
| Email approval | that a one-time link was sent and when it was used | to check the candidate can read the registered inbox | HR and admins | with the activity record |
| Identity photo | one still of the candidate holding photo ID | so a person can compare | HR and admins; every view audited | 7 days, then hard-deleted |
| Full screen | left full screen, tab hidden, window lost focus, with durations | to know when the exam page was not in front | HR and admins | with the activity record |
| Screen sharing | that sharing started, stopped, resumed, and the surface the browser reported | so an examiner can watch live | the picture: only an examiner watching at that moment, never stored | events with the activity record; no picture is kept |
| Copy blocking | a count and time of blocked attempts | to keep questions inside the exam | HR and admins | with the activity record |
| Watermark | nothing collected; name and session code are displayed | to make a photo traceable | – | – |
| Snapshots | a still at the agreed interval | so a person can check who was at the computer | HR and admins; every view audited | 7 days, then hard-deleted |

Never collected: clipboard contents, keystrokes, files, browsing history, other tabs or
apps, microphone audio, location, or any device data beyond what the device check lists
(browser features, connection status, and camera availability only when the exam uses it).

Interviewers cannot open exam data. The question bank and exams are for HR and admins.

## Retention

- **Snapshots and identity photos: 7 days** from capture, then the file and its database row
  are deleted by a daily job, which writes how many it deleted to the audit log
  (`CANDOR_EVIDENCE_RETENTION_DAYS`). See [LIMITATIONS.md](LIMITATIONS.md) for backups.
- **Answers, results, the activity record, consent records and the audit log:
  `TODO(company decision)`.** Nothing in these is deleted automatically yet. The company
  has to decide a period; until then the agreement's general retention sentence applies
  and a candidate's deletion request is handled by hand.
- Email bodies are not stored. Only the recipient, template, status and time are.

## Candidate rights

From "Your privacy" on any candidate page (the existing privacy centre): see what was
agreed to, withdraw agreement (before or during the exam; withdrawing during it ends the
exam and stops everything), ask for a copy of the data, ask for deletion, and ask for an
accessibility adjustment or another arrangement. Fulfilling copy and deletion requests is
still a manual step (roadmap Phase 2b).

## Third parties

None for exams. Email goes through the SMTP server the organisation configures. No exam
data is sent to an AI model, and there is no face recognition.
