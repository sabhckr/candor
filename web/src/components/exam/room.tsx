"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type SyntheticEvent as ReactSyntheticEvent,
} from "react";
import { FocusReminder, OthersWarning, StrictWarning } from "@/components/exam/warnings";
import { Button, cx, ErrorText } from "@/components/ui";
import { api, apiBlob, ApiError, type ExamPaper, type ExamPortal } from "@/lib/api";
import { SaveQueue, Typing, countWords, type SendResult } from "@/lib/exam/autosave";
import { Countdown, crossedMark, formatRemaining, spokenRemaining, type ServerClock } from "@/lib/exam/clock";
import { EventReporter } from "@/lib/exam/events";
import { enterFullscreen, installFocusMonitor, leaveFullscreen } from "@/lib/exam/focus";
import { installCopyBlock } from "@/lib/exam/guard";
import { AWAY_TEXT, awayReason, readPresence, secondsLeft, type AwayReason, type Needs } from "@/lib/exam/presence";
import { LookAwayWatcher } from "@/lib/exam/look-away";
import { OthersWatcher, type OthersView } from "@/lib/exam/others";
import { ExamRecorder } from "@/lib/exam/recorder";
import { TalkWatcher, WarningDesk, type WarningView } from "@/lib/exam/warnings";
import { CandidateRoom, type RoomStatus } from "@/lib/exam/room-media";
import { startScreenShare, type ScreenShare } from "@/lib/exam/screen";
import { SnapshotTaker } from "@/lib/exam/snapshots";
import { ExamSocket, type ExamPush } from "@/lib/exam/socket";
import { AudioMeter } from "@/lib/live/audio";
import { VisionTracker } from "@/lib/live/vision";

interface Question {
  position: number;
  topic: string;
  /** "choice": pick an option. "written": type an answer, which a person marks. */
  kind: "choice" | "written";
  stem: string;
  options: string[];
  max_words: number | null;
  /** This question's own time to answer, in seconds, or null for no limit of its own. */
  time_limit_seconds: number | null;
  marks: number;
}

type Beat = { state: string; clock: ServerClock | null };

function eventId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function retryable(e: unknown): SendResult {
  if (e instanceof ApiError && (e.status === 0 || e.status >= 500 || e.status === 429)) return "retry";
  return "stop";
}

/** What is switched on for this exam, in the words of the always-visible monitoring bar. */
export function monitoringSummary(p: ExamPortal): string[] {
  const g = p.safeguards;
  const out = ["answers and timing"];
  if (g.fullscreen) out.push("full screen and page exits");
  const recorded = g.camera_evidence === "video";
  if (g.group_room) out.push(`camera, microphone and screen live to examiners${recorded ? "" : " (not recorded)"}`);
  else if (g.screen_share) out.push("screen shared live (not recorded)");
  if (recorded) out.push("camera and microphone recorded");
  if (g.look_away) out.push("being out of view, long looks away and talking");
  if (g.exit_rule) out.push("10-second return rule");
  if (g.copy_block) out.push("copy and paste blocked");
  if (g.camera_evidence === "snapshots") {
    const every = (g.snapshot_interval_s ?? 120) / 60;
    out.push(`camera snapshot every ${every} ${every === 1 ? "minute" : "minutes"}`);
  }
  return out;
}

/** Long enough for the candidate to see their own choice land, short enough not to feel
 * like waiting. */
const ADVANCE_MS = 450;

/** Whether a written answer is over the word limit its question sets, counted the way the
 * server counts it. A question with no limit is never over. */
function overLimit(q: Question | undefined, text: string): boolean {
  return q?.max_words != null && countWords(text) > q.max_words;
}

/** Start the clock on one question, if it has a time of its own and has not started yet.
 * Opening a question again never gives more time. */
function startedOn(
  due: Record<number, number>,
  questions: readonly unknown[],
  position: number,
): Record<number, number> {
  const limit = (questions[position] as Question | undefined)?.time_limit_seconds;
  if (limit == null || due[position] !== undefined) return due;
  return { ...due, [position]: Date.now() + limit * 1000 };
}

/** Turn the server's "milliseconds left on each open question" into times on this page's
 * clock. The server is the one that decides; this only drives what is drawn. */
function dueFrom(left: Record<string, number> | undefined): Record<number, number> {
  const now = Date.now();
  const out: Record<number, number> = {};
  for (const [position, ms] of Object.entries(left ?? {})) out[Number(position)] = now + ms;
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
  const [written, setWritten] = useState<Record<number, string>>(
    (initialPaper.written_answers ?? {}) as Record<number, string>,
  );
  // Typing is held briefly so a burst of keystrokes costs one save, not one each. It is
  // sent at once when the candidate leaves the box, changes question or hands in.
  const typing = useMemo(() => new Typing(800), []);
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
  // Someone else, or something that does not belong, in the camera picture. While this is
  // set the questions are covered.
  const [others, setOthers] = useState<OthersView>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advance = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Questions whose own time has already been reported as up and acted on.
  const timedOut = useRef<Set<number>>(new Set());
  // How many examiners are watching the shared screen right now. Shown to the candidate
  // for as long as anyone is, and each watch is in the audit log.
  const [watchers, setWatchers] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The 10-second return rule. The server keeps the countdown; `until` is when it ends on
  // this computer's clock, worked out from the time left the server reported.
  const rule = Boolean(g.exit_rule);
  const group = Boolean(g.group_room);
  const waived = portal.waived ?? [];
  const needs: Needs = {
    fullscreen: Boolean(g.fullscreen),
    screen: Boolean(g.screen_share) && !waived.includes("screen_share"),
    camera: group && !waived.includes("device_check"),
    microphone: group && !waived.includes("device_check"),
  };
  const [away, setAway] = useState<{ reason: AwayReason; until: number; warningOnly: boolean } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // When each opened question's own time runs out, on this page's clock. Seeded from the
  // server, so a reload or a second tab cannot hand out a fresh allowance, and extended as
  // the candidate reaches questions they have not opened before. The server decides
  // whether an answer was in time; this only drives what is drawn.
  const [questionDue, setQuestionDue] = useState<Record<number, number>>(() =>
    startedOn(dueFrom(initialPaper.question_time_left_ms), initialPaper.questions, 0),
  );
  const [roomStatus, setRoomStatus] = useState<RoomStatus>("connecting");
  const [devices, setDevices] = useState({ camera: true, microphone: true });
  const awayRef = useRef<{ reason: AwayReason; until: number; warningOnly: boolean } | null>(null);
  // What the page holds right now. The screen is filled in when the exam starts below.
  const media = useRef({ screen: false, camera: !needs.camera, microphone: !needs.microphone });
  // The camera and microphone count only once the room has opened them (or given up), so
  // the first check after Start does not report "camera stopped" while the browser is
  // still turning them on or asking for permission.
  const devicesKnown = useRef(!needs.camera && !needs.microphone);
  const inflight = useRef(false);
  const lastPoke = useRef(0);
  const checkTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const check = useRef<() => void>(() => undefined);
  const liveRoom = useRef<CandidateRoom | null>(null);
  const selfView = useRef<HTMLVideoElement>(null);

  const countdown = useRef(new Countdown());
  const stopAll = useRef<() => void>(() => undefined);
  const ended = useRef(false);
  const [warning, setWarning] = useState<WarningView>({ strict: null, focus: null });
  const desk = useRef<WarningDesk | null>(null);
  const endLooks = useRef<() => void>(() => undefined);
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
    // A warn-only absence (leaving full screen) has no countdown: there is a strict warning
    // to confirm instead, and `away_until` is null.
    const warningOnly = Boolean(clock.away_warning_only);
    const next = clock.away_reason
      ? {
          reason: clock.away_reason as AwayReason,
          until: typeof clock.away_remaining_ms === "number" ? Date.now() + clock.away_remaining_ms : 0,
          warningOnly,
        }
      : null;
    awayRef.current = next;
    setAway(next);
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
        setWritten((paper.written_answers ?? {}) as Record<number, string>);
        setQuestionDue((was) => startedOn({ ...was, ...dueFrom(paper.question_time_left_ms) }, paper.questions, index));
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) finish();
    }
  }, [applyClock, finish, index]);

  const shareStopped = useCallback(async () => {
    shareRef.current = null;
    media.current.screen = false;
    void liveRoom.current?.setScreen(null);
    for (const pc of peers.current.values()) pc.close();
    peers.current.clear();
    setWatchers(0);
    // Under the 10-second return rule the exam does not pause: the countdown starts.
    if (!rule) setPaused(true);
    try {
      const p = await api<ExamPortal>("/api/candidate/exam/screen/stopped", { method: "POST" });
      if (p.clock) applyClock(p.clock as unknown as ServerClock);
    } catch {
      // The pause is shown either way; the server learns of it on the next heartbeat.
    }
  }, [applyClock, shareRef, rule]);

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

  // Compare what the page can see with what the server last said, and report the
  // difference: leaving starts the countdown, coming back stops it.
  useEffect(() => {
    check.current = () => {
      if (!rule || ended.current || inflight.current) return;
      const reason = awayReason(readPresence(media.current), devicesKnown.current ? needs : { ...needs, camera: false, microphone: false });
      const isAway = awayRef.current !== null;
      if (reason && !isAway) {
        inflight.current = true;
        api<Beat>("/api/candidate/exam/away", {
          method: "POST",
          body: { reason, event_id: eventId() },
          keepalive: reason === "hidden",
        })
          .then((b) => (b.clock ? applyClock(b.clock) : finish()))
          .catch((e) => {
            if (e instanceof ApiError && e.status === 409) finish();
          })
          .finally(() => {
            inflight.current = false;
          });
      } else if (!reason && isAway && !awayRef.current?.warningOnly) {
        inflight.current = true;
        api<Beat>("/api/candidate/exam/back", { method: "POST", body: { event_id: eventId() } })
          .then(async (b) => {
            if (!b.clock) return finish();
            applyClock(b.clock);
            if (questions.length === 0) await reloadPaper();
          })
          .catch(() => undefined) // still away (e.g. the screen is not shared yet)
          .finally(() => {
            inflight.current = false;
          });
      }
    };
  });

  /** One button that does whatever is needed to return: share the screen, full screen, or
   * turn the camera and microphone on again. Runs from the candidate's click. */
  async function returnToExam() {
    setError("");
    const reason = awayReason(readPresence(media.current), needs);
    if (reason === "screen_share") return shareAgain();
    if (reason === "camera" || reason === "microphone") {
      await liveRoom.current?.openDevices();
    }
    if (needs.fullscreen && document.fullscreenElement === null) await enterFullscreen();
    window.focus();
    check.current();
  }

  /** Confirming the strict warning that leaving full screen raised: put back what is
   * missing, then tell the server the warning was read. The exam carries on; it was never
   * going to end. */
  async function confirmAbsenceWarning() {
    setError("");
    setBusy(true);
    try {
      // Full screen first: the browser allows it only straight after the click.
      if (needs.fullscreen && document.fullscreenElement === null) await enterFullscreen();
      window.focus();
      const b = await api<Beat>("/api/candidate/exam/back", {
        method: "POST",
        body: { event_id: eventId(), acknowledged: true },
      });
      if (!b.clock) return finish();
      applyClock(b.clock);
      if (questions.length === 0) await reloadPaper();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) finish();
      else setError(e instanceof Error ? e.message : "Could not carry on. Try again.");
    } finally {
      setBusy(false);
    }
  }

  /** The strict warning's button: do what is missing, then carry on. */
  async function answerWarning() {
    desk.current?.acknowledge();
    // Full screen first: the browser allows it only straight after the click.
    if (needs.fullscreen && document.fullscreenElement === null) await enterFullscreen();
    if (!devices.camera || !devices.microphone) await liveRoom.current?.openDevices();
  }

  // Everything that runs for the length of the exam starts here and stops in `stopAll`.
  useEffect(() => {
    applyClock(initialPaper.clock as unknown as ServerClock);
    // The share started during setup: from now on, this page is told when it ends (the
    // browser's "Stop sharing"), so the exam pauses or the return countdown starts. If it
    // already ended between setup and now, it counts as not shared.
    if (shareRef.current?.ended()) shareRef.current = null;
    shareRef.current?.setOnEnded(() => void shareStopped());
    media.current.screen = shareRef.current !== null;
    reporter.start();
    const tick = setInterval(() => {
      const now = countdown.current.remainingMs();
      if (crossedMark(lastShown.current, now) !== null) setSpoken(spokenRemaining(now));
      lastShown.current = now;
      setRemaining(now);
      const t = Date.now();
      setNowMs(t);
      // The 10 seconds are up: ask the server, which ends the sitting; the reply says so.
      const a = awayRef.current;
      if (a && t > a.until + 500 && t - lastPoke.current > 2000) {
        lastPoke.current = t;
        api<Beat>("/api/candidate/exam/heartbeat", { method: "POST" })
          .then((b) => (b.clock ? applyClock(b.clock) : finish()))
          .catch((e) => {
            if (e instanceof ApiError && e.status === 409) finish();
          });
      }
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
        if (beat.clock) applyClock(beat.clock);
        else finish();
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
    // The page was reloaded: the browser dropped the share, so the exam pauses (or, under
    // the return rule, the countdown starts) until the candidate shares again. Not when the
    // hiring team allowed this sitting to go without a shared screen.
    const reshare = needs.screen && shareRef.current === null ? setTimeout(() => void shareStopped(), 0) : null;

    // The 10-second return rule: watch everything that can take the exam out of view, and
    // tell the server at once. Hiding the page is reported straight away, as the page may
    // stop running; the rest after a short settle, so a flicker is not reported.
    const schedule = (delay = 300) => {
      if (!rule) return;
      if (checkTimer.current) clearTimeout(checkTimer.current);
      checkTimer.current = setTimeout(() => check.current(), delay);
    };
    const onHide = () => (document.visibilityState === "hidden" ? check.current() : schedule());
    const onAny = () => schedule();
    if (rule) {
      document.addEventListener("visibilitychange", onHide);
      document.addEventListener("fullscreenchange", onAny);
      window.addEventListener("blur", onAny);
      window.addEventListener("focus", onAny);
      window.addEventListener("pagehide", onHide);
    }
    const watch = rule ? setInterval(() => check.current(), 1000) : null;
    if (rule) schedule(0);

    // Looking-away notes: measured here from the camera that is already on. If it cannot run
    // on this computer the exam carries on, and the record says so.
    let tracker: VisionTracker | null = null;
    let trackerStopped = false;
    // Warnings are sent at once rather than with the next batch, so the examiner sees them.
    const warnings = g.look_away
      ? new WarningDesk((type, details) => {
          reporter.report(type, details);
          void reporter.flush();
        }, setWarning)
      : null;
    desk.current = warnings;
    const looks = new LookAwayWatcher((type, details) => {
      reporter.report(type, details);
      warnings?.look(type, performance.now());
    });
    // Reported at once, not with the next batch: the examiner should see it while it is
    // still happening, and the candidate's screen is covered meanwhile.
    const others = new OthersWatcher((type, details) => {
      reporter.report(type, details);
      void reporter.flush();
    }, setOthers);
    const talk = new TalkWatcher((type, details) => {
      reporter.report(type, details);
      warnings?.talk(type === "talking_started", performance.now());
    });
    endLooks.current = () => {
      const now = performance.now();
      looks.end(now);
      others.end();
      talk.end(now);
      warnings?.end(now);
    };
    const warnTick = warnings
      ? setInterval(() => {
          // Under the 10-second return rule, leaving has its own countdown.
          const cam = liveRoom.current?.cameraTrack?.mediaStreamTrack;
          const now = readPresence({ ...media.current, camera: media.current.camera && !cam?.muted });
          const known = devicesKnown.current ? needs : { ...needs, camera: false, microphone: false };
          warnings.tick(rule ? null : awayReason(now, known), performance.now());
        }, 500)
      : null;

    let meter: AudioMeter | null = null;
    let meterOn: MediaStreamTrack | null = null;
    const listen = (track: MediaStreamTrack | null) => {
      if (!g.look_away || track === meterOn) return;
      talk.end(performance.now());
      meter?.stop();
      meter = null;
      meterOn = track;
      if (!track) return;
      const m = new AudioMeter(new MediaStream([track]), { now: () => performance.now(), onSample: (s) => talk.update(s, performance.now()) });
      meter = m;
      m.start().catch(() => m.stop()); // no sound measurement here: the exam carries on
    };

    // After a reload the browser holds sound measurement back until the first click.
    const wake = () => meter?.resume();
    window.addEventListener("pointerdown", wake);

    // The camera recording, only when the agreement lists it. A camera that was unplugged and
    // turned on again starts a new one.
    let recorder: ExamRecorder | null = null;
    let recorded = "";
    const record = (tracks: MediaStreamTrack[]) => {
      if (g.camera_evidence !== "video") return;
      const key = tracks.map((t) => t.id).join();
      if (key === recorded) return;
      recorded = key;
      void recorder?.stop();
      recorder = null;
      if (!tracks.some((t) => t.kind === "video")) return;
      recorder = new ExamRecorder(tracks, csrf, () => reporter.report("recording_unavailable"));
      void recorder.start();
    };
    const watchLooks = (track: MediaStreamTrack | null) => {
      if (!g.look_away || trackerStopped) return;
      if (!track) return looks.end(performance.now());
      if (tracker) return tracker.setTrack(track);
      const t = new VisionTracker(
        track,
        {
          onSample: (s) => {
            looks.update(s, performance.now());
            others.update(s, performance.now());
          },
          onTracking: () => undefined,
        },
        true,
        // Face only for hands and pose, but the exam does want to know whether someone
        // else, or something that does not belong, is in the picture.
        true,
      );
      tracker = t;
      t.start().catch(() => {
        t.stop();
        if (!trackerStopped) reporter.report("look_away_unavailable");
      });
    };

    // The live exam room: camera, microphone and the shared screen go to the examiners.
    if (group) {
      const r = new CandidateRoom({
        token: () => api<{ url: string; token: string }>("/api/candidate/exam/room-token", { method: "POST" }),
        onStatus: setRoomStatus,
        onDevices: (d) => {
          devicesKnown.current = true;
          media.current.camera = d.camera || !needs.camera;
          media.current.microphone = d.microphone || !needs.microphone;
          setDevices(d);
          const cam = liveRoom.current?.cameraTrack;
          if (cam && selfView.current) cam.attach(selfView.current);
          watchLooks(d.camera && cam ? cam.mediaStreamTrack : null);
          const mic = d.microphone ? (liveRoom.current?.microphoneTrack?.mediaStreamTrack ?? null) : null;
          listen(mic);
          record([d.camera && cam ? cam.mediaStreamTrack : null, mic].filter((t) => t !== null));
          schedule(0);
        },
        onEvent: (type) => reporter.report(type),
      });
      liveRoom.current = r;
      void r.start().then(() => r.setScreen(shareRef.current?.stream.getVideoTracks()[0] ?? null));
    }
    // If the browser never answers (a permission prompt left open), the camera and
    // microphone count anyway after a minute.
    const devicesDeadline = needs.camera || needs.microphone
      ? setTimeout(() => {
          devicesKnown.current = true;
          schedule(0);
        }, 60_000)
      : null;
    const online = () => queue.retryNow();
    window.addEventListener("online", online);
    // Closing or reloading the page while answers are still unsent would lose them.
    const beforeUnload = (e: BeforeUnloadEvent) => {
      // Send what is still being typed before deciding whether anything is outstanding.
      // Without this, a written answer typed in the last moment before a reload is lost,
      // and the candidate is not even warned, because it never reached the queue.
      typing.flush();
      if (queue.pending > 0) {
        queue.sendPendingNow();
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);

    stopAll.current = () => {
      // Anything still being typed goes now, for the same reason as in `beforeUnload`, and
      // then everything queued is actually sent: `queue.dispose()` below empties the queue,
      // so a save that `flush` was holding back would otherwise be thrown away unsent.
      typing.flush();
      queue.sendPendingNow();
      // The page is going away while the exam still runs (not by Submit or the server
      // ending it): under the return rule this is leaving the exam, so the server is told
      // at once and its countdown starts, as when the tab is hidden.
      if (rule && !ended.current) {
        void api("/api/candidate/exam/away", {
          method: "POST",
          body: { reason: "hidden", event_id: eventId() },
          keepalive: true,
        }).catch(() => undefined);
      }
      clearInterval(tick);
      if (reshare) clearTimeout(reshare);
      if (devicesDeadline) clearTimeout(devicesDeadline);
      if (watch) clearInterval(watch);
      if (checkTimer.current) clearTimeout(checkTimer.current);
      document.removeEventListener("visibilitychange", onHide);
      document.removeEventListener("fullscreenchange", onAny);
      window.removeEventListener("blur", onAny);
      window.removeEventListener("focus", onAny);
      window.removeEventListener("pagehide", onHide);
      trackerStopped = true;
      tracker?.stop();
      if (warnTick) clearInterval(warnTick);
      window.removeEventListener("pointerdown", wake);
      meter?.stop();
      void recorder?.stop(); // before the camera is switched off below; it sends what is left
      liveRoom.current?.stop();
      liveRoom.current = null;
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

  // The activity record: which question is open. The server reads the same event to start
  // this question's own clock, so the two agree on when it began.
  useEffect(() => {
    if (!paused && questions.length > 0) reporter.report("question_opened", { position: index });
  }, [index, paused, questions.length, reporter]);

  // A move that is already on its way is dropped if anything else changes the question
  // first, so a hand-picked question is never overtaken.
  useEffect(
    () => () => {
      if (advance.current) clearTimeout(advance.current);
      if (noticeTimer.current) {
        // Clearing the timer without this would leave the notice up for the rest of the
        // exam, because nothing else takes it down.
        clearTimeout(noticeTimer.current);
        noticeTimer.current = null;
        setBlockedNotice(false);
      }
    },
    [index],
  );

  // Moving to another question sends whatever was being typed, rather than holding it.
  useEffect(() => () => typing.flush(), [index, typing]);
  useEffect(() => () => typing.dispose(), [typing]);

  function write(text: string) {
    if (paused || questionClosed) return;
    const at = index;
    if (!touched.current.has(at)) {
      touched.current.add(at);
      reporter.report("first_interaction", { position: at });
    }
    setWritten((w) => ({ ...w, [at]: text }));
    // An answer over the word limit is refused by the server, and a refused save stops the
    // queue as though the exam had stopped taking answers, which would then hide a
    // genuinely unsaved answer from the check in `submit`. So nothing is sent while it is
    // over: the candidate is told under the box, and Submit will not go until it is back
    // inside the limit. What is already saved is the last version that was.
    if (overLimit(questions[at], text)) return;
    typing.push(() => queue.setText(at, text.trim() === "" ? null : text));
  }

  // This question's own time, if it has one and its clock has started.
  const dueAt = questionDue[index];
  const questionLeftMs = dueAt === undefined ? null : Math.max(0, dueAt - nowMs);
  const questionClosed = questionLeftMs === 0;

  // Its time is up: the question is closed and the exam moves on by itself, once. The last
  // question stays put, so the candidate can still read it and submit.
  //
  // Only the first time for each question. Without that, coming back to read a question
  // whose time has gone would report it as running out again and push the candidate
  // forward again after `ADVANCE_MS`, so an expired question could never be re-read and
  // the record would show the same question running out several times over.
  useEffect(() => {
    if (!questionClosed || paused || timedOut.current.has(index)) return;
    timedOut.current.add(index);
    reporter.report("question_time_up", { position: index });
    if (index < questions.length - 1) {
      const id = setTimeout(() => {
        setIndex((i) => (i === index ? i + 1 : i));
        setQuestionDue((was) => startedOn(was, questions, index + 1));
      }, ADVANCE_MS);
      return () => clearTimeout(id);
    }
  }, [questionClosed, paused, index, questions, reporter]);

  /** Go to a question. Reaching one for the first time starts its own clock, if it has
   * one; coming back to it later never restarts it. */
  function goTo(next: number) {
    if (next < 0 || next >= questions.length) return;
    setIndex(next);
    setQuestionDue((was) => startedOn(was, questions, next));
  }

  /** A written answer is typed, never pasted, and never copied out: on the answer box this
   * holds whether or not the exam blocks copying everywhere else. Nothing on the clipboard
   * is read; the attempt is counted and the candidate is told why nothing happened. */
  function blockClipboard(e: ReactSyntheticEvent, type: string) {
    e.preventDefault();
    // Blocked whatever the exam records: a written answer is typed, full stop. Counted only
    // where the exam says it records blocked copying, because the agreement the candidate
    // read is what decides whether an attempt is kept, and an event this exam does not
    // record is not stored anyway.
    if (g.copy_block) reporter.count(type);
    setBlockedNotice(true);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setBlockedNotice(false), 4000);
  }

  function choose(option: number) {
    if (paused || questionClosed) return;
    if (!touched.current.has(index)) {
      touched.current.add(index);
      reporter.report("first_interaction", { position: index });
    }
    const next = answers[index] === option ? null : option;
    setAnswers((a) => ({ ...a, [index]: next }));
    queue.set(index, next);
    // Choosing an answer moves on to the next question; clearing one does not. The short
    // pause is so the candidate sees their own choice land before the question changes,
    // and they can still go back with Previous to change it.
    if (next !== null && index < questions.length - 1) {
      if (advance.current) clearTimeout(advance.current);
      advance.current = setTimeout(() => goTo(index + 1), ADVANCE_MS);
    }
  }

  async function shareAgain() {
    setError("");
    setBusy(true);
    try {
      const s = await startScreenShare(() => void shareStopped());
      try {
        const p = await api<ExamPortal>("/api/candidate/exam/screen", { method: "POST", body: { surface: s.surface } });
        shareRef.current = s;
        media.current.screen = true;
        void liveRoom.current?.setScreen(s.stream.getVideoTracks()[0] ?? null);
        if (p.clock) applyClock(p.clock as unknown as ServerClock);
        if (g.fullscreen) await enterFullscreen();
        await reloadPaper();
        check.current();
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
      // An answer over its word limit was never saved, so handing in now would quietly
      // submit the last version that was inside the limit instead of what is on screen.
      if (tooLong.length > 0) {
        setError(
          `Shorten your answer to question ${tooLong.join(", ")} to within its word limit before you submit. ` +
            "An answer over the limit has not been saved.",
        );
        setBusy(false);
        setConfirming(false);
        return;
      }
      // Every answer must reach the server before handing in, including a line still being
      // typed and one on its way or waiting to retry after a network blip.
      typing.flush();
      const saved = await queue.drain();
      if (!saved && !queue.halted) {
        setError("Some answers have not reached the server yet. Check your connection, then press Submit again.");
        setBusy(false);
        return;
      }
      endLooks.current();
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
  const isAnswered = (x: Question) =>
    x.kind === "written" ? (written[x.position] ?? "").trim() !== "" : answers[x.position] != null;
  const unanswered = questions.filter((x) => !isAnswered(x)).map((x) => x.position + 1);
  // Written answers that are over their word limit, so they have not been saved.
  const tooLong = questions
    .filter((x) => x.kind === "written" && overLimit(x, written[x.position] ?? ""))
    .map((x) => x.position + 1);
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
        {warning.focus && <FocusReminder reason={warning.focus} />}
        <p className="bg-ok-soft px-5 py-1.5 text-xs font-medium text-ok">
          <span aria-hidden="true">● </span>Monitoring active: {monitoringSummary(portal).join(" · ")}
        </p>
        {group && (
          <div role="status" className="flex items-center gap-3 bg-ink px-5 py-1.5 text-xs font-medium text-white">
            <video ref={selfView} muted playsInline aria-label="Your camera, as the examiners see it" className="h-9 w-12 rounded bg-black object-cover" />
            <span className={cx("inline-block size-2 rounded-full", roomStatus === "live" ? "live-dot bg-danger" : "bg-white/50")} aria-hidden="true" />
            <span>
              {roomStatus === "live"
                ? `Live in the exam room: examiners can see your camera and screen and hear your microphone. ${g.camera_evidence === "video" ? "Your camera and microphone are recorded." : "Nothing is recorded."}`
                : roomStatus === "offline"
                  ? "Not connected to the exam room. Trying again…"
                  : roomStatus === "reconnecting"
                    ? "Reconnecting to the exam room…"
                    : "Joining the exam room…"}
            </span>
            {(!devices.camera || !devices.microphone) && (
              <button type="button" className="ml-auto rounded-md bg-white/15 px-2 py-1 hover:bg-white/25" onClick={() => void liveRoom.current?.openDevices()}>
                Turn {!devices.camera && !devices.microphone ? "camera and microphone" : !devices.camera ? "camera" : "microphone"} on again
              </button>
            )}
          </div>
        )}
        {watchers > 0 && (
          <p role="status" className="bg-accent px-5 py-1.5 text-xs font-medium text-white">
            <span aria-hidden="true">● </span>An examiner is watching your screen. It is live and not recorded.
          </p>
        )}
        <p className="sr-only" aria-live="polite">{spoken}</p>
      </div>

      <ErrorText>{error}</ErrorText>

      {rule && away ? (
        <section className="card p-6 text-sm text-muted" aria-hidden="true">
          The questions are hidden until you return to the exam.
        </section>
      ) : paused ? (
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
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p className="text-sm text-muted">
                  Question {index + 1} of {questions.length} · {q.topic} · {q.marks} {q.marks === 1 ? "mark" : "marks"}
                </p>
                {questionLeftMs !== null && (
                  <p
                    role="timer"
                    // A timer is not named by its own text, so it is named here, as the
                    // exam's own clock is, or a screen reader announces an unnamed timer.
                    aria-label={
                      questionClosed
                        ? "Time up for this question"
                        : `${formatRemaining(questionLeftMs)} left on this question`
                    }
                    aria-live={questionLeftMs <= 10_000 ? "assertive" : "off"}
                    className={cx(
                      "shrink-0 rounded-lg px-2.5 py-1 text-sm font-medium tabular-nums",
                      questionClosed
                        ? "bg-danger-soft text-danger"
                        : questionLeftMs <= 10_000
                          ? "bg-warn-soft text-warn"
                          : "bg-sunken text-ink-2",
                    )}
                  >
                    {questionClosed
                      ? "Time up for this question"
                      : `${formatRemaining(questionLeftMs)} left on this question`}
                  </p>
                )}
              </div>
              <h2 id="q-title" className="mt-2 whitespace-pre-wrap text-lg font-medium">{q.stem}</h2>
              {q.kind === "written" ? (
                <div className="mt-4">
                  <label className="label" htmlFor={`q-written-${index}`}>Your answer</label>
                  <textarea
                    id={`q-written-${index}`}
                    className="field min-h-56"
                    value={written[index] ?? ""}
                    disabled={paused || questionClosed}
                    onChange={(e) => write(e.target.value)}
                    onBlur={() => typing.flush()}
                    onPaste={(e) => blockClipboard(e, "paste_blocked")}
                    onCopy={(e) => blockClipboard(e, "copy_blocked")}
                    onCut={(e) => blockClipboard(e, "cut_blocked")}
                    onDrop={(e) => blockClipboard(e, "drop_blocked")}
                    onContextMenu={(e) => blockClipboard(e, "context_menu_blocked")}
                    placeholder="Write your answer here. Copying and pasting are switched off."
                  />
                  <p className="mt-2 flex flex-wrap gap-x-3 text-sm text-muted">
                    <span>
                      {countWords(written[index] ?? "")}
                      {q.max_words === null ? " words" : ` of ${q.max_words} words`}
                    </span>
                    <span>A person marks this answer.</span>
                  </p>
                  {q.max_words !== null && countWords(written[index] ?? "") > q.max_words && (
                    <p role="status" className="mt-1 text-sm text-warn">
                      This answer is over the {q.max_words}-word limit. Shorten it so it can be saved.
                    </p>
                  )}
                </div>
              ) : (
              <div role="radiogroup" aria-labelledby="q-title" className="mt-4 space-y-2">
                {q.options.map((o, i) => {
                  const on = answers[index] === i;
                  return (
                    <label key={i} className={cx("flex items-start gap-3 rounded-xl border p-3", paused || questionClosed ? "cursor-not-allowed opacity-60" : "cursor-pointer", on ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50")}>
                      {/* Answering stops when the question's own time is up, as it does for
                          a written answer: `choose` refuses it either way, and this says so
                          rather than leaving options that look answerable. */}
                      <input type="radio" name={`q-${index}`} className="mt-1 accent-[var(--color-accent)]" checked={on} disabled={paused || questionClosed} onChange={() => choose(i)} onClick={() => on && choose(i)} />
                      <span className="whitespace-pre-wrap">{o}</span>
                    </label>
                  );
                })}
              </div>
              )}
              {blockedNotice && (
                <p role="status" className="mt-3 rounded-lg bg-sunken px-3 py-2 text-sm text-ink-2">
                  Copying, pasting and the right-click menu are switched off inside the exam page.
                </p>
              )}
            </div>
            <div className="relative mt-5 flex flex-wrap items-center gap-2">
              <Button variant="secondary" disabled={index === 0} onClick={() => goTo(index - 1)}>Previous</Button>
              <Button variant="secondary" disabled={index === questions.length - 1} onClick={() => goTo(index + 1)}>Next</Button>
              <p role="status" className={cx("ml-auto text-sm", saveState === "waiting" ? "text-warn" : "text-ok")}>
                {saveState === "saved" ? "✓ Saved" : saveState === "saving" ? "Saving…" : "Not saved yet. Your connection dropped; we keep trying."}
              </p>
            </div>
          </section>

          <nav aria-label="Questions" className="card h-fit p-4">
            <p className="eyebrow">Questions</p>
            <ol className="mt-2 grid grid-cols-5 gap-1.5">
              {questions.map((x) => {
                const answered = isAnswered(x);
                const current = x.position === index;
                return (
                  <li key={x.position}>
                    <button
                      type="button"
                      aria-current={current ? "true" : undefined}
                      aria-label={`Question ${x.position + 1}, ${answered ? "answered" : "not answered"}${current ? ", current" : ""}`}
                      onClick={() => goTo(x.position)}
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

      {warning.strict && !paused && <StrictWarning reason={warning.strict} onContinue={() => void answerWarning()} />}

      {others && !paused && <OthersWarning people={others.people} objects={others.objects} />}

      {away?.warningOnly && !paused && (
        <StrictWarning reason="fullscreen" busy={busy} error={error} onContinue={() => void confirmAbsenceWarning()} />
      )}

      {rule && away && !away.warningOnly && (
        <AwayOverlay
          reason={away.reason}
          seconds={secondsLeft(away.until, nowMs)}
          total={portal.exit_grace_seconds ?? 10}
          busy={busy}
          onReturn={() => void returnToExam()}
          error={error}
        />
      )}

      {outOfFullscreen && !paused && !rule && (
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

/** The 10-second return rule's countdown. It covers the page, says what happened and offers
 * the one button that fixes it. The server ends the sitting when the time is up. */
function AwayOverlay({
  reason,
  seconds,
  total,
  busy,
  onReturn,
  error,
}: {
  reason: AwayReason;
  seconds: number;
  total: number;
  busy: boolean;
  onReturn: () => void;
  error: string;
}) {
  const t = AWAY_TEXT[reason];
  const r = 44;
  const c = 2 * Math.PI * r;
  const frac = total > 0 ? Math.min(1, seconds / total) : 0;
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="away-title" aria-describedby="away-body" className="fade-in fixed inset-0 z-40 grid place-items-center bg-ink/80 p-5 backdrop-blur-sm">
      <div className="pop-in card w-full max-w-md space-y-4 p-7 text-center">
        <svg viewBox="0 0 100 100" className="mx-auto size-28" aria-hidden="true">
          <circle cx="50" cy="50" r={r} className="fill-none stroke-sunken" strokeWidth="8" />
          <circle
            cx="50"
            cy="50"
            r={r}
            className="countdown-ring fill-none stroke-danger"
            strokeWidth="8"
            strokeLinecap="round"
            strokeDasharray={c}
            strokeDashoffset={c * (1 - frac)}
            transform="rotate(-90 50 50)"
          />
          <text x="50" y="58" textAnchor="middle" className="fill-ink font-display text-[28px] font-semibold tabular">
            {seconds}
          </text>
        </svg>
        <h2 id="away-title" className="font-display text-2xl">Come back to your exam</h2>
        <p id="away-body" className="text-ink-2">
          {t.what} The questions are hidden.{" "}
          {seconds > 0
            ? `You have ${seconds} ${seconds === 1 ? "second" : "seconds"} to return, or your exam ends and you cannot restart it yourself.`
            : "Time is up. Ending your exam…"}
        </p>
        <p className="sr-only" aria-live="assertive">{seconds > 0 && seconds % 5 === 0 ? `${seconds} seconds left` : ""}</p>
        <ErrorText>{error}</ErrorText>
        {seconds > 0 && (
          <Button busy={busy} autoFocus className="w-full" onClick={onReturn}>
            {t.fix}
          </Button>
        )}
      </div>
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
