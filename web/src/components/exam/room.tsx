"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Button, cx, ErrorText } from "@/components/ui";
import { api, apiBlob, ApiError, type ExamPaper, type ExamPortal } from "@/lib/api";
import { SaveQueue, type SendResult } from "@/lib/exam/autosave";
import { Countdown, crossedMark, formatRemaining, spokenRemaining, type ServerClock } from "@/lib/exam/clock";
import { EventReporter } from "@/lib/exam/events";
import { enterFullscreen, installFocusMonitor, leaveFullscreen } from "@/lib/exam/focus";
import { installCopyBlock } from "@/lib/exam/guard";
import { startScreenShare, type ScreenShare } from "@/lib/exam/screen";
import { SnapshotTaker } from "@/lib/exam/snapshots";
import { ExamSocket, type ExamPush } from "@/lib/exam/socket";

interface Question {
  position: number;
  topic: string;
  stem: string;
  options: string[];
  marks: number;
}

type Beat = { state: string; clock: ServerClock };

function retryable(e: unknown): SendResult {
  if (e instanceof ApiError && (e.status === 0 || e.status >= 500 || e.status === 429)) return "retry";
  return "stop";
}

/** What is switched on for this exam, in the words of the always-visible monitoring bar. */
export function monitoringSummary(p: ExamPortal): string[] {
  const g = p.safeguards;
  const out = ["answers and timing"];
  if (g.fullscreen) out.push("full screen and page exits");
  if (g.screen_share) out.push("screen shared live (not recorded)");
  if (g.copy_block) out.push("copy and paste blocked");
  if (g.camera_evidence === "snapshots") {
    const every = (g.snapshot_interval_s ?? 120) / 60;
    out.push(`camera snapshot every ${every} ${every === 1 ? "minute" : "minutes"}`);
  }
  return out;
}

export function ExamRoom({
  portal,
  csrf,
  initialPaper,
  shareRef,
  onEnded,
}: {
  portal: ExamPortal;
  csrf: string;
  initialPaper: ExamPaper;
  /** Holds the screen share started during setup (empty if the page was reloaded). The room
   * replaces it when the candidate shares again and clears it when sharing ends. */
  shareRef: RefObject<ScreenShare | null>;
  onEnded: () => void;
}) {
  const g = portal.safeguards;
  const [questions, setQuestions] = useState<Question[]>(initialPaper.questions as unknown as Question[]);
  const [answers, setAnswers] = useState<Record<number, number | null>>(
    initialPaper.answers as Record<number, number | null>,
  );
  const [index, setIndex] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [spoken, setSpoken] = useState("");
  const [paused, setPaused] = useState(false);
  const [needsExaminer, setNeedsExaminer] = useState(false);
  const [saveTick, setSaveTick] = useState(0);
  const [outOfFullscreen, setOutOfFullscreen] = useState(
    () => Boolean(g.fullscreen) && typeof document !== "undefined" && document.fullscreenElement === null,
  );
  const [blockedNotice, setBlockedNotice] = useState(false);
  // How many examiners are watching the shared screen right now. Shown to the candidate
  // for as long as anyone is, and each watch is in the audit log.
  const [watchers, setWatchers] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const countdown = useRef(new Countdown());
  const stopAll = useRef<() => void>(() => undefined);
  const ended = useRef(false);
  const touched = useRef(new Set<number>());
  const area = useRef<HTMLDivElement>(null);
  const peers = useRef(new Map<string, RTCPeerConnection>());
  const socket = useRef<ExamSocket | null>(null);
  const lastShown = useRef(Number.POSITIVE_INFINITY);

  const applyClock = useCallback((clock: ServerClock) => {
    countdown.current.sync(clock);
    setRemaining(countdown.current.remainingMs());
    setPaused(clock.paused);
    setNeedsExaminer(Boolean(clock.needs_examiner));
  }, []);

  const finish = useCallback(() => {
    if (ended.current) return;
    ended.current = true;
    stopAll.current();
    onEnded();
  }, [onEnded]);

  const reporter = useMemo(
    () =>
      new EventReporter(async (events) => {
        try {
          await api("/api/candidate/exam/events", { method: "POST", body: { events } });
          return "ok";
        } catch (e) {
          return retryable(e);
        }
      }),
    [],
  );

  const queue = useMemo(
    () =>
      new SaveQueue(
        async (save) => {
          try {
            await api("/api/candidate/exam/answers", { method: "POST", body: save });
            return "ok";
          } catch (e) {
            return retryable(e);
          }
        },
        () => setSaveTick((n) => n + 1),
      ),
    [],
  );

  const reloadPaper = useCallback(async () => {
    try {
      const paper = await api<ExamPaper>("/api/candidate/exam/paper");
      applyClock(paper.clock as unknown as ServerClock);
      if (paper.questions.length > 0) {
        setQuestions(paper.questions as unknown as Question[]);
        setAnswers(paper.answers as Record<number, number | null>);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) finish();
    }
  }, [applyClock, finish]);

  const shareStopped = useCallback(async () => {
    shareRef.current = null;
    for (const pc of peers.current.values()) pc.close();
    peers.current.clear();
    setWatchers(0);
    setPaused(true);
    try {
      const p = await api<ExamPortal>("/api/candidate/exam/screen/stopped", { method: "POST" });
      if (p.clock) applyClock(p.clock as unknown as ServerClock);
    } catch {
      // The pause is shown either way; the server learns of it on the next heartbeat.
    }
  }, [applyClock, shareRef]);

  /** An examiner opened this candidate's row and asked to watch the shared screen, live. */
  async function onRtc(from: string, data: Record<string, unknown>) {
    const kind = data.kind;
    if (kind === "watch") {
      const stream = shareRef.current?.stream;
      if (!stream) return;
      peers.current.get(from)?.close();
      const pc = new RTCPeerConnection({ iceServers: (portal.ice_servers ?? []) as unknown as RTCIceServer[] });
      peers.current.set(from, pc);
      setWatchers(peers.current.size);
      for (const t of stream.getVideoTracks()) pc.addTrack(t, stream);
      pc.onicecandidate = (e) => {
        if (e.candidate) socket.current?.sendRtc(from, { kind: "ice", candidate: e.candidate.toJSON() });
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.current?.sendRtc(from, { kind: "offer", sdp: offer.sdp });
    } else if (kind === "answer" && typeof data.sdp === "string") {
      await peers.current.get(from)?.setRemoteDescription({ type: "answer", sdp: data.sdp });
    } else if (kind === "ice" && data.candidate) {
      await peers.current.get(from)?.addIceCandidate(data.candidate as RTCIceCandidateInit).catch(() => undefined);
    } else if (kind === "stop") {
      peers.current.get(from)?.close();
      peers.current.delete(from);
      setWatchers(peers.current.size);
    }
  }

  // Everything that runs for the length of the exam starts here and stops in `stopAll`.
  useEffect(() => {
    applyClock(initialPaper.clock as unknown as ServerClock);
    reporter.start();
    const tick = setInterval(() => {
      const now = countdown.current.remainingMs();
      if (crossedMark(lastShown.current, now) !== null) setSpoken(spokenRemaining(now));
      lastShown.current = now;
      setRemaining(now);
    }, 500);

    const onPush = (msg: ExamPush) => {
      if (msg.type === "clock") applyClock(msg.clock);
      else if (msg.type === "exam_ended") finish();
      else if (msg.type === "exam_clock_changed") void reloadPaper();
      else if (msg.type === "rtc") void onRtc(msg.from, msg.data);
    };
    const sock = new ExamSocket(csrf, portal.heartbeat_seconds, onPush, async () => {
      try {
        const beat = await api<Beat>("/api/candidate/exam/heartbeat", { method: "POST" });
        applyClock(beat.clock);
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) finish();
      }
    });
    socket.current = sock;
    sock.start();

    const cleanups: (() => void)[] = [];
    if (g.fullscreen) {
      cleanups.push(
        installFocusMonitor(
          (type, details) => reporter.report(type, details),
          (s) => setOutOfFullscreen(!s.fullscreen),
        ),
      );
    }
    if (g.copy_block && area.current) {
      let hide: ReturnType<typeof setTimeout> | null = null;
      cleanups.push(
        installCopyBlock(
          area.current,
          (type) => reporter.count(type),
          () => {
            setBlockedNotice(true);
            if (hide) clearTimeout(hide);
            hide = setTimeout(() => setBlockedNotice(false), 4000);
          },
        ),
      );
    }
    let snaps: SnapshotTaker | null = null;
    if (g.camera_evidence === "snapshots") {
      snaps = new SnapshotTaker(
        (blob) => apiBlob("/api/candidate/exam/snapshots", blob),
        (type, details) => reporter.report(type, details),
      );
      void snaps.start(g.snapshot_interval_s ?? 120);
    }
    // The page was reloaded: the browser dropped the share, so the exam pauses until the
    // candidate shares again.
    const reshare = g.screen_share && shareRef.current === null ? setTimeout(() => void shareStopped(), 0) : null;
    const online = () => queue.retryNow();
    window.addEventListener("online", online);
    // Closing or reloading the page while answers are still unsent would lose them.
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (queue.pending > 0) e.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);

    stopAll.current = () => {
      clearInterval(tick);
      if (reshare) clearTimeout(reshare);
      sock.stop();
      reporter.stop();
      queue.dispose();
      snaps?.stop();
      shareRef.current?.stop();
      shareRef.current = null;
      for (const pc of peers.current.values()) pc.close();
      peers.current.clear();
      for (const c of cleanups) c();
      window.removeEventListener("online", online);
      window.removeEventListener("beforeunload", beforeUnload);
      leaveFullscreen();
    };
    return () => stopAll.current();
    // Runs once for the exam; the values it reads are fixed for a sitting.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The activity record: which question is open.
  useEffect(() => {
    if (!paused && questions.length > 0) reporter.report("question_opened", { position: index });
  }, [index, paused, questions.length, reporter]);

  function choose(option: number) {
    if (paused) return;
    if (!touched.current.has(index)) {
      touched.current.add(index);
      reporter.report("first_interaction", { position: index });
    }
    const next = answers[index] === option ? null : option;
    setAnswers((a) => ({ ...a, [index]: next }));
    queue.set(index, next);
  }

  async function shareAgain() {
    setError("");
    setBusy(true);
    try {
      const s = await startScreenShare(() => void shareStopped());
      try {
        const p = await api<ExamPortal>("/api/candidate/exam/screen", { method: "POST", body: { surface: s.surface } });
        shareRef.current = s;
        if (p.clock) applyClock(p.clock as unknown as ServerClock);
        if (g.fullscreen) await enterFullscreen();
        await reloadPaper();
      } catch (e) {
        s.stop();
        setError(e instanceof Error ? e.message : "Could not resume");
        if (e instanceof ApiError && e.status === 409) await reloadPaper();
      }
    } catch {
      setError("Your browser did not start sharing. Press Share again and choose your entire screen.");
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      await queue.flush();
      await reporter.flush();
      await api("/api/candidate/exam/submit", { method: "POST" });
      finish();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) finish();
      else {
        setError(e instanceof Error ? e.message : "Could not submit. Your answers are saved; please try again.");
        setBusy(false);
      }
    }
  }

  const q = questions[index];
  const unanswered = questions.filter((x) => answers[x.position] == null).map((x) => x.position + 1);
  const saveState = queue.state();
  void saveTick;
  const low = remaining <= 5 * 60_000;

  return (
    <div className="space-y-4">
      <div className="sticky top-0 z-10 -mx-5 space-y-0 border-b border-line bg-paper">
        <div className="flex flex-wrap items-center gap-3 px-5 py-2">
          <h1 className="font-display text-xl">{portal.exam_title}</h1>
          <span className="ml-auto text-sm text-muted">Time left</span>
          <span
            role="timer"
            aria-label={`Time left: ${formatRemaining(remaining)}${paused ? ", paused" : ""}`}
            className={cx("tabular rounded-lg px-3 py-1 text-lg font-semibold", low ? "bg-warn-soft text-ink" : "bg-sunken text-ink")}
          >
            {formatRemaining(remaining)}
            {paused && <span className="ml-2 text-sm font-normal">paused</span>}
          </span>
        </div>
        <p className="bg-ok-soft px-5 py-1.5 text-xs font-medium text-ok">
          <span aria-hidden="true">● </span>Monitoring active: {monitoringSummary(portal).join(" · ")}
        </p>
        {watchers > 0 && (
          <p role="status" className="bg-accent px-5 py-1.5 text-xs font-medium text-white">
            <span aria-hidden="true">● </span>An examiner is watching your screen. It is live and not recorded.
          </p>
        )}
        <p className="sr-only" aria-live="polite">{spoken}</p>
      </div>

      <ErrorText>{error}</ErrorText>

      {paused ? (
        <section role="alert" className="card space-y-3 p-6">
          <h2 className="font-display text-2xl">Screen sharing stopped</h2>
          {needsExaminer ? (
            <p className="text-ink-2">
              Your exam is paused and your answers are saved. The pause time for this exam has been used up,
              so an examiner has to allow it to continue. They have been told. You can press Share again once
              they have; this page will let you know.
            </p>
          ) : (
            <p className="text-ink-2">
              Your exam is paused and your answers are saved. The clock is stopped while you fix this, for up
              to {Math.round(portal.pause_allowance_seconds / 60)} minutes in total. Press Share again and
              choose your entire screen to continue.
            </p>
          )}
          <Button busy={busy} onClick={() => void shareAgain()}>Share again</Button>
        </section>
      ) : q ? (
        <div className="grid gap-5 lg:grid-cols-[1fr_15rem]">
          <section aria-labelledby="q-title" className="card relative overflow-hidden p-6">
            {g.watermark && portal.code && <Watermark text={`${portal.candidate_name} · ${portal.code}`} />}
            <div ref={area} className={cx("relative", g.copy_block && "select-none")}>
              <p className="text-sm text-muted">
                Question {index + 1} of {questions.length} · {q.topic} · {q.marks} {q.marks === 1 ? "mark" : "marks"}
              </p>
              <h2 id="q-title" className="mt-2 whitespace-pre-wrap text-lg font-medium">{q.stem}</h2>
              <div role="radiogroup" aria-labelledby="q-title" className="mt-4 space-y-2">
                {q.options.map((o, i) => {
                  const on = answers[index] === i;
                  return (
                    <label key={i} className={cx("flex cursor-pointer items-start gap-3 rounded-xl border p-3", on ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50")}>
                      <input type="radio" name={`q-${index}`} className="mt-1 accent-[var(--color-accent)]" checked={on} onChange={() => choose(i)} onClick={() => on && choose(i)} />
                      <span className="whitespace-pre-wrap">{o}</span>
                    </label>
                  );
                })}
              </div>
              {blockedNotice && (
                <p role="status" className="mt-3 rounded-lg bg-sunken px-3 py-2 text-sm text-ink-2">
                  Copying, pasting and the right-click menu are switched off inside the exam page.
                </p>
              )}
            </div>
            <div className="relative mt-5 flex flex-wrap items-center gap-2">
              <Button variant="secondary" disabled={index === 0} onClick={() => setIndex(index - 1)}>Previous</Button>
              <Button variant="secondary" disabled={index === questions.length - 1} onClick={() => setIndex(index + 1)}>Next</Button>
              <p role="status" className={cx("ml-auto text-sm", saveState === "waiting" ? "text-warn" : "text-ok")}>
                {saveState === "saved" ? "✓ Saved" : saveState === "saving" ? "Saving…" : "Not saved yet. Your connection dropped; we keep trying."}
              </p>
            </div>
          </section>

          <nav aria-label="Questions" className="card h-fit p-4">
            <p className="eyebrow">Questions</p>
            <ol className="mt-2 grid grid-cols-5 gap-1.5">
              {questions.map((x) => {
                const answered = answers[x.position] != null;
                const current = x.position === index;
                return (
                  <li key={x.position}>
                    <button
                      type="button"
                      aria-current={current ? "true" : undefined}
                      aria-label={`Question ${x.position + 1}, ${answered ? "answered" : "not answered"}${current ? ", current" : ""}`}
                      onClick={() => setIndex(x.position)}
                      className={cx(
                        "tabular w-full rounded-md border py-1.5 text-xs",
                        current ? "border-accent bg-accent font-semibold text-white" : answered ? "border-ok-soft bg-ok-soft font-medium text-ok" : "border-line text-ink-2 hover:bg-sunken",
                      )}
                    >
                      {x.position + 1}
                    </button>
                  </li>
                );
              })}
            </ol>
            <p className="mt-3 text-xs text-muted">{questions.length - unanswered.length} answered · {unanswered.length} left</p>
            <Button className="mt-3 w-full" onClick={() => setConfirming(true)}>Submit exam</Button>
          </nav>
        </div>
      ) : (
        <p className="text-sm text-muted" aria-busy="true">Loading your questions…</p>
      )}

      {outOfFullscreen && !paused && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-warn-soft px-4 py-3 text-sm">
          <span>This exam runs in full screen. You have left full screen; it has been noted with the time.</span>
          <Button variant="secondary" onClick={() => void enterFullscreen()}>Return to full screen</Button>
        </div>
      )}

      {confirming && (
        <div role="dialog" aria-modal="true" aria-labelledby="submit-title" className="fixed inset-0 z-30 grid place-items-center bg-ink/40 p-5">
          <div className="card max-w-md space-y-4 p-6">
            <h2 id="submit-title" className="font-display text-2xl">Submit your exam?</h2>
            {unanswered.length === 0 ? (
              <p className="text-ink-2">You have answered every question. After submitting you cannot change your answers.</p>
            ) : (
              <p className="text-ink-2">
                You have not answered {unanswered.length === 1 ? "question" : "questions"} {unanswered.join(", ")}.
                After submitting you cannot change your answers.
              </p>
            )}
            <div className="flex gap-2">
              <Button busy={busy} onClick={() => void submit()}>Submit exam</Button>
              <Button variant="secondary" disabled={busy} autoFocus onClick={() => setConfirming(false)}>Go back</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** The candidate's name and session code, faint and repeated over the question. Decorative
 * for assistive technology, and it never takes clicks. */
function Watermark({ text }: { text: string }) {
  const line = `${text}   `.repeat(6);
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 select-none overflow-hidden opacity-[0.07]">
      {Array.from({ length: 9 }, (_, i) => (
        <p key={i} className="whitespace-nowrap text-base font-semibold tracking-wide text-ink" style={{ transform: "rotate(-18deg)", marginTop: i === 0 ? "-1rem" : "2.6rem", marginLeft: `${-8 + (i % 3) * 3}rem` }}>
          {line}
        </p>
      ))}
    </div>
  );
}
