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

## Still open (plan Step 6)

1. How long answers, results, activity events, recordings and transcripts are kept (audit
   records: answered, D3).
2. Does the clock stop while an exam is paused, and for how long (today up to 300 s).
3. Do wrong answers lose marks? Is the score shown to the candidate?
4. Snapshot interval: 60, 120 or 300 seconds.
5. Who can view snapshots, ID photos and live screens: all HR or named reviewers.
6. Required browsers: answered for screen-share exams (D2).
7. Privacy notice and agreement wording approved; a contact for candidate requests.
8. Email service and sending address; hosting and who pays; how many candidates at once.
9. Restricted apps list; helper required or optional; identity check method.
