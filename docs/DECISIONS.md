# Decisions

Decisions that the developer cannot make, with who made them and when. The working plan
("Candor: the one working plan") says each needs an owner and an answer recorded here.

## Answered

| # | Question | Answer | By | Date |
| --- | --- | --- | --- | --- |
| D1 | Deleting a candidate's data (plan Step 7): consent and audit records are locked against change and hold some personal data (a keyed IP hash, the browser string, free-text reasons typed by HR). | **Move those personal fields into separate records that a deletion request can clear.** A one-time database change briefly lifts the append-only protection, moves the values, and re-seals the audit chain. | John | 17 Dec 2026 |
| D2 | Browsers for exams with screen sharing (plan Step 5, decision 6.6): Firefox and Safari cannot confirm that the whole screen was shared. | **Exams that use screen sharing require Chrome or Edge; the device check tells the candidate before they start. Exams without screen sharing work in Chrome, Edge, Firefox and Safari.** | John | 17 Dec 2026 |
| D3 | How long audit records are kept (decision 6.1, audit part). | **For as long as the organisation uses Candor.** No audit retention purge and no checkpoint design are needed. | John | 17 Dec 2026 |
| D4 | Testing "Watch screen", which needs the video relay planned for Step 9. | **Keep the plan's order.** Step 5 checks it on a local network only; Step 9 checks it again on real networks once the relay is set up. | John | 17 Dec 2026 |

What each answer changes in the plan:

- **D1** is how Step 7's erasure is built. Not started.
- **D2** changes Step 5 and the final checklist: "a window or tab share is refused" is
  checked on Chrome and Edge; on Firefox and Safari the check is that a screen-share exam
  is stopped at the device check with a clear message. That device-check rule is **not
  built yet**; it belongs to Step 5.
- **D3** removes audit records from Step 7's retention work.
- **D4** leaves the `turn-credentials` branch for Step 9.

## Conditions set at the review of Steps 1 to 4 (17 Dec 2026)

Requests made when pull request 5 was reviewed. Each is binding on the step it names.

| # | Request | Where it lands | Status |
| --- | --- | --- | --- |
| R1 | Overlapping tests: a version of the double-start test where two requests really start at the same moment, and the same for submit versus the deadline sweep. | Step 2 | Done. `test_two_start_requests_at_the_same_moment_have_exactly_one_winner` and `test_a_submit_at_the_same_moment_as_the_deadline_sweep_ends_the_sitting_once`, 15 rounds each, separate threads and database connections released together. On the code before the fix both fail (two winners; two results). Both pass on SQLite and on PostgreSQL (CI runs both; also run locally on PostgreSQL five times in a row on 17 Dec 2026), and both fail on the code before the fix (two papers; two receipt emails). The reviewer's own PostgreSQL trial also gave one winner in 15 of 15 rounds. |
| R2 | Watch-screen notice: check "An examiner is watching your screen" and the "nothing to watch" message in a real browser during Step 5. Until then, do not call it verified. | Step 5 | Open. Both are **not verified**. The audit trail behind them is verified by API tests; the two messages are not. |
| R3 | Chrome/Edge rule (D2): the device check does not enforce it yet. Build it in Step 5. | Step 5 | Open. Not built. |
| R4 | Erasure change (D1): in Step 7, back up first and test the one-time database change on a copy before touching real data. | Step 7 | Open. Order to follow: (1) take a backup and confirm it restores; (2) run the change on a copy of the database; (3) run `candor verify-audit` and the test suite against the copy; (4) only then run it on real data. |

## Live exam room and the return rule (18 Dec 2026)

- **D5** The owner asked for every candidate in one live room, with camera, microphone and
  screen, watched by HR together and one at a time; and for a sitting to end when the
  candidate leaves the exam. Decided: a LiveKit media server (large rooms), examiners hear
  only the candidate they open, and a **10-second return rule** that ends the sitting if
  the candidate is not back in time. This is the one place where Candor ends something
  without a person: it is optional per exam, set out in the agreement before the candidate
  agrees, warned about again before Start, shows a countdown, keeps every saved answer and
  decides nothing about the candidate. A new sitting is given by HR on request.
- The agreement text changed (version `2026-12.6`), so every candidate agrees again on
  their next visit. Deploy when no exam is running.

## After the first real test (23 Dec 2026)

- **D6** One request sends one email. Sending took 13 to 33 s because the mail library
  looked up the computer's own name first (5 s or more each time), so people pressed "send"
  again, and the second email stopped the first link working. The lookup is gone, the button
  waits a minute, and the server refuses a second email within a minute.
- **D7** The owner asked for candidates using a phone to be noticed by their eyes. Decided:
  an optional **looking-away note** per exam. The candidate's browser estimates head and eye
  direction from the live room's camera; a look down for 4 s, or up or to a side for 6 s, or
  a face out of view for 5 s is noted with its length and puts a warning on the live board.
  It ends nothing, scores nothing and is in the agreement as its own item.
- The agreement text changed (version `2026-12.7`), so every candidate agrees again on
  their next visit. Deploy when no exam is running.

- **D8** The owner asked for a strict warning within five seconds when a candidate is out of
  view or leaves, a gentle one when they look away or talk, an alert to the examiner each
  time, and the absences marked on the recording. Decided: the looking-away switch now does
  all of this, and "Video recording" (camera and microphone, encrypted, deleted after 30
  days) works in exams. Warnings end nothing and score nothing.
- **D9** The owner also asked for facial expressions to be monitored. Not built: reading
  emotions from faces in recruitment is prohibited in the EU (AI Act, Article 5), and it does
  not show cheating. What is recorded is what happened: in view or not, where the head and
  eyes point, and whether there is talking.
- The agreement text changed (version `2026-12.8`), so every candidate agrees again on
  their next visit. Deploy when no exam is running; the release adds one database table.

## Still open (plan Step 6)

1. How long answers, results, activity events, interview recordings and transcripts are kept
   (audit records: answered, D3; exam recordings: D8).
2. Does the clock stop while an exam is paused, and for how long (today up to 300 s).
3. Do wrong answers lose marks? Is the score shown to the candidate?
4. Snapshot interval: 60, 120 or 300 seconds.
5. Who can view snapshots, ID photos and live screens: all HR or named reviewers.
6. Required browsers: answered for screen-share exams (D2).
7. Privacy notice and agreement wording approved; a contact for candidate requests.
8. Email service and sending address; hosting and who pays; how many candidates at once.
9. Restricted apps list; helper required or optional; identity check method.
