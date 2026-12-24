# What Candor's exam safeguards can and cannot do

Candidates take exams on their own computers, in an ordinary web browser. That sets hard
limits. This page states them plainly. Nothing in the product, its emails or its documents
should claim more than is written here.

"Verified" means checked by an automated test or on real hardware, and says which. Anything
else is marked **not verified**.

## The short version

| Candor can | Candor cannot |
| --- | --- |
| Run the same timed exam for every candidate, with the clock kept by the server | Lock the computer, or see other apps, tabs or windows |
| Save each answer as it is chosen or typed, and restore it after a refresh or a dropped connection | Stop screenshots, screen recorders, or a phone pointed at the screen |
| Record when the exam page was hidden, lost focus or left full screen, and for how long | See what the candidate switched to, or why |
| Switch off copy, cut, paste, drag-and-drop and the right-click menu inside the exam page, and count attempts | Read or control the computer's own clipboard, or anything outside the exam page |
| Pause the exam when screen sharing stops, and resume it | Force a screen share, choose the screen, or skip the browser's permission prompt |
| Put the candidate's name and a session code faintly over each question | Prevent a watermarked photo being taken; it only makes one traceable |
| Take a still from the camera at the agreed interval, if the exam uses snapshots | See anything between snapshots or outside the camera's view |
| Keep correct answers on the server and mark choice questions there | Tell whether a second device, another person or an AI tool was used |
| Count faces in the camera picture, and recognise a short list of everyday objects (a phone, a book, a tablet, a remote), and cover the questions while one is there | Know who the other person is, whose the object is, or why either is there. A reflection, a poster, a photograph or someone walking past behind can all read as a person, and the detector misses as well as over-calls |
| Warn whenever the eyes leave the screen, and hold the exam after it keeps happening | Say where the eyes actually went, or why. Tight limits mean more wrong calls: a glance at the keyboard, bifocals, a second monitor or an eye condition can all read as a look away |
| Give a question its own time to answer, counted on the server from when the candidate first opened it | Stop a candidate thinking about a question before they open it, or after its time has run out |
| Show a written answer to a person with the mark scheme beside it, and record the marks they award | Mark a written answer itself, or judge how good one is. There is nothing to compare it against, so a person marks every one |
| Keep a tamper-evident record of what happened and who looked at it | Prove misconduct. Every event is a reason to look, never proof |

No event is turned into a judgement, no score of a candidate's conduct exists, and nothing
rejects a candidate automatically. One rule ends a sitting by itself: the optional
**10-second return rule** (below). It ends the sitting; it does not decide anything about
the candidate, and HR can give a new sitting.

Leaving full screen is deliberately not one of those: it is a red flag on the record and a
strict warning the candidate has to confirm, and the exam carries on. Ending the exam
punished a slip of the hand as hard as anything else. Hiding the page, losing focus and
stopping a shared screen still run the return rule.

The two strictest safeguards, warning on any look away and covering the screen when the
camera sees anyone or anything else, are tuned tight on purpose and will therefore be
wrong sometimes. Both only warn and record; neither concludes anything, and an examiner
sees what was counted and when, never a verdict. The numbers that decide how strict they
are sit in one block each, in `web/src/lib/exam/look-away.ts` and the watched-object list
in `web/src/lib/live/vision-engine.ts`.

## By safeguard

### Server clock and autosave
- The server stores the start and the deadline and ends the exam itself. The page only
  displays the time, counting down from the server's last answer using elapsed time, so
  changing the computer's clock changes nothing. *Verified by API tests (a deadline moved
  into the past ends the sitting and refuses a late answer) and by unit tests of the
  countdown.*
- Answers are saved one at a time, each with an id, so a retried save is stored once.
  Saves made offline wait **in the page's memory** and are sent when the connection
  returns. If the page is closed or reloaded while offline, those unsent choices are lost;
  the page warns before closing in that case. Everything already saved is restored.

### Full screen, tab and focus
- Uses the browser's Fullscreen API, `visibilitychange`, `blur` and `focus`. A candidate
  can leave full screen at any time (Esc); Candor records it and shows a button to return.
- A system dialog, a notification, a second monitor or an accidental key press produce the
  same events as deliberately switching away. The events cannot tell these apart.
- **Not verified in a browser** for the exam page (the same mechanism is end-to-end tested
  for interviews in Chrome).

### Screen sharing
- Only the browser can start sharing, through its own permission window, and the candidate
  chooses what to share. Candor asks for the entire screen as a hint and then reads back
  what was chosen.
- **Chrome and Edge** report the chosen surface, so a window or a tab is refused with an
  explanation and the candidate is asked again.
- **Firefox and Safari** do not reliably report the surface
  ([MDN: `MediaTrackSettings.displaySurface`, limited availability](https://developer.mozilla.org/en-US/docs/Web/API/MediaTrackSettings/displaySurface)).
  There Candor records the surface as "unknown" and accepts the share: it cannot confirm
  that the whole screen was shared. **Decided 17 Dec 2026 (DECISIONS.md, D2): exams that
  use screen sharing require Chrome or Edge.** The device check does not enforce this yet;
  until it does, Firefox and Safari are still accepted with the surface "unknown".
- What the browser reports is taken on trust. A modified browser could report anything.
- Sharing is live only and never recorded. The picture leaves the candidate's computer only
  while an examiner has pressed **Watch screen** for that candidate. Each watch is written
  to the audit log when it starts and when it stops (who, which candidate, when). A watch
  is refused, and nothing is logged, when the exam is not running or the candidate is not
  sharing at that moment. If the start cannot be logged the watch does not happen. The
  candidate's page shows "An examiner is watching your screen" for as long as anyone is.
  *The audit trail is verified by API tests. The notice on the candidate's page and the
  examiner's "nothing to watch" message are **not verified**: neither has been seen in a
  real browser. That check is owed in Step 5.* When nobody is
  watching, nothing is sent; the share still has to stay on, which is what lets Candor
  notice it stopping.
- Watching uses a direct WebRTC connection. On networks that block direct connections it
  needs a TURN server (`CANDOR_ICE_SERVERS`), which is not set up yet.
- A second monitor is not captured when one screen is shared.
- A page reload ends the share (browsers do not keep it), so the exam pauses and the
  candidate shares again.
- **Not verified in any browser.** Pausing, the clock, the allowance and resuming are
  verified by API tests.

### Copy and paste blocking
- Blocks the `copy`, `cut`, `paste`, `contextmenu`, `dragstart` and `drop` events and the
  usual Ctrl/Cmd shortcuts on the question area, and makes the question text unselectable.
- It does not stop: a screenshot, a photo, retyping, browser developer tools, a browser
  extension, or "view source". It discourages casual copying; it is not protection.
- Clipboard contents are never read. Only a count and a time are recorded.
- **Not verified in a browser.**

### Watermark
- Faint text over the questions, not part of the picture's data. It can be removed by
  editing an image. It is decorative for screen readers and does not take clicks.
- Contrast with the question text was designed (7% opacity) but **not measured**; check it
  against WCAG 2.2 AA in the accessibility audit.

### Camera snapshots
- One still at the agreed interval (60, 120 or 300 seconds). The server refuses more than
  one per interval. A covered or redirected camera still produces pictures.
- "Camera interrupted" is recorded when the browser reports the camera stopped or muted.
- Stills are encrypted at rest and hard-deleted after 7 days (file, then row). *Deletion is
  verified by a test that checks the files are gone from disk.* See "Backups" below.

### Identity photo
- One still of the candidate holding photo ID. A person compares it. There is no face
  matching, and Candor cannot tell whether an ID is real.

### Email approval
- Shows that the person starting the exam can open the registered inbox at that moment.
  It does not show who they are. Candor never asks for an email password or mailbox access.
- Delivery status is "sent" when the mail server accepts the message and "bounced" only
  when it refuses the address during sending. A bounce reported later by the receiving
  server is not seen; that needs the email provider's webhook, which is not built.

### Screenshot and screen-recording detection
- **Not built, and nothing is recorded for it.** Browsers do not tell a page that a
  screenshot was taken or that the screen is being recorded.
- The desktop helper cannot hide the exam either. On Windows, the capture-exclusion call
  works only on a window that belongs to the calling program
  ([Microsoft: `SetWindowDisplayAffinity`](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)),
  and the exam is in the browser, not in the helper.
- The earlier update report mentioned "capture protection in the signed helper". That is
  withdrawn: it cannot be delivered honestly.
- What remains possible is what the app check already does: noticing a **listed** recording
  or streaming program by its name. That is not available in exams yet (next section).

### Live exam room
- Every candidate's camera, microphone and shared screen go to a LiveKit media server, and
  examiners watch them all on one page. Candidates cannot see or hear each other or the
  examiners: their room token lets them send and never receive, and the examiners are
  hidden. *Verified end to end with a local LiveKit server and three candidates in Chrome
  (`e2e/exam-group-room.spec.ts`), which also asks the media server what each participant
  is allowed.*
- The room needs a media server that the candidates' and examiners' browsers can reach over
  WebRTC. A Cloudflare quick tunnel carries the web page but **not** the media; use LiveKit
  Cloud or a server with open UDP ports. Without one, the safeguard cannot be switched on.
- Video is kept small (360p camera, the screen at what the network allows) so a room of
  many candidates stays usable; the examiner's page receives low-resolution tiles and the
  full picture only for the candidate opened. Room sizes beyond a few candidates are
  **not verified**: they depend on the media server plan and the examiner's connection.
- The room itself is live only. "Video recording" is separate: the candidate's own browser
  records the camera and microphone and uploads it encrypted in 4-second parts. A lost
  connection is caught up afterwards; closing the page loses the last seconds and anything
  not yet sent. The shared screen is not recorded. About 0.15 GB an hour for each candidate, over the
  same connection as the exam. No recording starts with less than 5 GB of disk free: the exam
  runs on without one, and the examiner sees that it could not run.
- Recordings are files in the media folder. The hourly database backup does not include them.
- Sound: examiners hear only the candidate they opened, or the ones they choose to listen
  to, so a room of many microphones is not played at once. Opening a candidate and
  switching on their sound are audited; the media server would deliver any microphone to
  an examiner's page, so the audit relies on Candor's own page reporting it.
- Candidates' browsers are told by the media server who else is connected: a count and
  opaque sitting ids, never a name or any media.
- When a sitting ends (handed in, time up, ended by the return rule or revoked), the server
  removes the candidate from the room. An examiner whose access is taken away stays
  connected until they leave the page (the media server renews a connected participant's
  token); new joins are refused at once.

### 10-second return rule
- When the exam page goes into the background, leaves full screen, loses focus, or the
  screen share, camera or microphone stops, the questions are hidden and a countdown
  starts. Coming back within 10 seconds (fixed: it is the time the agreement states)
  carries on with nothing lost. Otherwise the sitting ends and the candidate sees why; answers already saved are
  kept and marked.
- **The server decides**, from the page's reports and its own clock: a page that stops
  reporting (closed, crashed, offline) is ended by the sweep once the time plus 3 seconds
  of network slack has passed. A page that never reports leaving cannot be caught: the
  browser APIs are the only signal (see "Full screen, tab and focus").
- The same events come from a system dialog, a notification or a second monitor as from
  deliberately switching away. The countdown, the warning before Start and the re-sit
  request exist because of that: an ended sitting is a reason to look, never proof.
- Looking-away notes cannot see a phone. Reading notes, thinking, the keyboard and a second
  monitor look the same, and a phone held near the screen is not noticed. Each candidate's
  normal position is learned in the first 15 seconds, so looking away then weakens it.
  The limits (12 degrees down, 28 to a side, 25 up from normal) were set on 20 minutes of
  ordinary development sessions, where they gave 4 notes. They have not been measured on
  people using a phone, or across people, glasses and lighting. Expect misses and false notes.
- Warnings: out of view for about 3 to 5 seconds, or away from the exam for 3, gives the
  strict one. The face model can fail to find a face that is there (dark rooms, face
  coverings, strong side light), so the strict warning needs one click to go on, comes once
  per absence, and never ends an exam. A photo of a face held to the camera counts as in view.
- The five seconds hold on a normally working computer (measured: 4.3 to 4.8 s out of view,
  3.8 s for leaving). On an overloaded one the face model slows down: 7.4 s was measured with
  four test browsers running at once on an 8 GB Mac.
- Talking is measured from loudness and voice-like sound, not from words: a television,
  people nearby or loud typing can set it off, and whispering can be missed.
- Marked times on a recording are accurate to a few seconds. If the page was closed, the
  absence is counted from the last contact with the server.
- A candidate whose sitting ended can ask HR for a new sitting once. HR decides, with a
  reason, and the new sitting is separate; the ended one and its record stay as they were.

## Not in this build

This is saved as an exam setting but cannot be used yet. An exam with it switched on
cannot be given to candidates, and the exam page says so.

- **Desktop app-check helper in exams** (including the optional Task Manager, Activity
  Monitor and Linux system-monitor entries, which are on the published list). The helper
  still works in interviews. Pairing it to an exam sitting is not built.

## By browser and operating system

Nothing below has been run on real hardware for the exam pages. The automated checks so far
are: backend API tests, web unit tests, type checking, lint and a production build. The
browser test `web/e2e/exam.spec.ts` is written but has not been run.

| | Chrome / Edge (Windows, macOS, Linux) | Firefox | Safari (macOS) | Phones and tablets |
| --- | --- | --- | --- | --- |
| Exam page, clock, autosave | expected to work; not verified | expected; not verified | expected; not verified | not designed for; not verified |
| Full screen | expected; not verified | expected; not verified | expected; not verified | iPhone Safari has no page full screen |
| Screen share | expected; surface is reported | works, surface **not** reported | works, surface **not** reported | not available |
| Copy blocking | expected; not verified | expected; not verified | expected; not verified | not verified |
| Snapshots | expected; not verified | expected; not verified | expected; not verified | not verified |

## PDF export

The built-in PDF font covers Latin text only. Names in other scripts (for example Bangla)
need a Unicode font file set in `CANDOR_PDF_FONT_PATH`; without it they print as boxes. The
Excel export has no such limit.

## Backups

The deletion job removes snapshot and identity-photo files and their database rows. It
cannot reach copies made by backups or storage snapshots. For "deleted after 7 days" to be
true of the whole system:

- keep the media directory (`CANDOR_MEDIA_DIR/evidence`) **out of** long-lived backups, or
  give those backups a lifecycle of 7 days or less;
- if the files live in object storage, turn object versioning off for that path or add a
  lifecycle rule that expires old versions within 7 days;
- database backups hold only the rows (id, time, size, the wrapped key), never the images.
  A wrapped key without its file decrypts nothing.

Hosting is not chosen yet, so none of this is configured. It is a launch condition.

## Scale

Candor runs as one API process with an in-memory event bus. A load run of 50 simultaneous
candidates (20 questions each, one snapshot each) completed with no failed requests on a
4-core virtual machine using SQLite, which is not the production database. Repeat it with
`backend/scripts/load_exam.py` against PostgreSQL on the real host before launch.
