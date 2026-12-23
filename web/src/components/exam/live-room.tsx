"use client";

/**
 * The examiners' live exam room: every candidate at once, like a video call. Click one to see
 * them large and hear them; Esc (or "Back to all") returns to everyone. Sound is off for
 * everyone else unless an examiner turns it on, one candidate at a time.
 *
 * Receive-only and hidden: candidates do not see the examiners. This view records nothing; an
 * exam that records the camera does so from the candidate's own browser.
 * Joining the room and opening a candidate are both written to the audit log.
 */

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
  RoomEvent,
  Track,
} from "livekit-client";
import { AlertFeed } from "@/components/exam/alerts";
import { ExamTabs } from "@/components/exam/exam-tabs";
import { Badge, Button, cx, ErrorText, formatClock } from "@/components/ui";
import { api, type Exam, type ExamEventRow, type SittingRow } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";
import { roomTiles, type RoomTile } from "@/lib/exam/room-grid";

type Tone = "neutral" | "ok" | "warn" | "danger" | "accent" | "info";
const CHIP_TONE: Record<string, Tone> = {
  active: "ok",
  warning: "warn",
  away: "danger",
  interrupted: "danger",
  ready: "info",
  left_exam: "danger",
  completed: "neutral",
};

export function LiveRoom() {
  const session = useStaffSession();
  const { id } = useParams<{ id: string }>();
  const allowed = canManageHiring(session);
  const [exam, setExam] = useState<Exam | null>(null);
  const [rows, setRows] = useState<SittingRow[]>([]);
  const [status, setStatus] = useState<"connecting" | "live" | "reconnecting" | "offline">("connecting");
  const [error, setError] = useState("");
  const [focus, setFocus] = useState<string | null>(null); // session id
  const [listening, setListening] = useState<Set<string>>(new Set()); // session ids heard in the grid
  const [, setTick] = useState(0);
  // The connected media room (null while joining) and the prefix candidate identities carry.
  const [lk, setLk] = useState<Room | null>(null);
  const [prefix, setPrefix] = useState("c-");
  const bump = useCallback(() => setTick((n) => n + 1), []);

  // The candidates: the board's rows, pushed as they change, with a slow poll as a fallback.
  const load = useCallback(() => {
    api<SittingRow[]>(`/api/exams/${id}/sittings`).then(setRows).catch((e: Error) => setError(e.message));
  }, [id]);
  useEffect(() => {
    if (!allowed) return;
    api<Exam>(`/api/exams/${id}`).then(setExam).catch((e: Error) => setError(e.message));
    load();
    const poll = setInterval(load, 10_000);
    let closed = false;
    let ws: WebSocket | null = null;
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(`${proto}//${location.host}/api/ws/exam-board/${id}`);
      ws.onopen = () => ws?.send(JSON.stringify({ csrf: session.csrf_token }));
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data as string) as { type: string; row?: SittingRow };
        if (msg.type === "row" && msg.row) {
          const row = msg.row;
          setRows((prev) =>
            prev.some((r) => r.session_id === row.session_id) ? prev.map((r) => (r.session_id === row.session_id ? row : r)) : [...prev, row],
          );
        }
      };
      ws.onclose = () => {
        if (!closed) setTimeout(connect, 3000);
      };
    };
    connect();
    return () => {
      closed = true;
      clearInterval(poll);
      ws?.close();
    };
  }, [allowed, id, load, session.csrf_token]);

  // The media room. Video is received for everyone (the server sends small layers to small
  // tiles); sound only for the candidates an examiner chose to hear.
  useEffect(() => {
    if (!allowed) return;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let current: Room | null = null;
    const join = async () => {
      if (stopped) return;
      let grant: { url: string; token: string; candidate_prefix: string };
      try {
        grant = await api(`/api/exams/${id}/room-token`, { method: "POST" });
      } catch (e) {
        setStatus("offline");
        setError(e instanceof Error ? e.message : "Could not join the live room");
        return;
      }
      setPrefix(grant.candidate_prefix || "c-");
      const r = new Room({ adaptiveStream: true, dynacast: true });
      const subscribeVideo = (pub: RemoteTrackPublication) => {
        if (pub.kind === Track.Kind.Video) pub.setSubscribed(true);
        bump();
      };
      r.on(RoomEvent.TrackPublished, (pub) => subscribeVideo(pub))
        .on(RoomEvent.ParticipantConnected, (p) => {
          p.trackPublications.forEach((pub) => subscribeVideo(pub));
          bump();
        })
        .on(RoomEvent.ParticipantDisconnected, bump)
        .on(RoomEvent.TrackSubscribed, bump)
        .on(RoomEvent.TrackUnsubscribed, bump)
        .on(RoomEvent.TrackUnpublished, bump)
        .on(RoomEvent.TrackMuted, bump)
        .on(RoomEvent.TrackUnmuted, bump)
        .on(RoomEvent.ActiveSpeakersChanged, bump)
        .on(RoomEvent.Reconnecting, () => setStatus("reconnecting"))
        .on(RoomEvent.Reconnected, () => setStatus("live"))
        .on(RoomEvent.Disconnected, () => {
          if (current !== r) return;
          current = null;
          setLk(null);
          setStatus("offline");
          if (!stopped) retry = setTimeout(() => void join(), 3000);
        });
      try {
        await r.connect(grant.url, grant.token, { autoSubscribe: false });
      } catch {
        setStatus("offline");
        if (!stopped) retry = setTimeout(() => void join(), 4000);
        return;
      }
      if (stopped) {
        void r.disconnect();
        return;
      }
      current = r;
      setLk(r);
      r.remoteParticipants.forEach((p) => p.trackPublications.forEach((pub) => subscribeVideo(pub)));
      setStatus("live");
      setError("");
      bump();
    };
    void join();
    // Sound levels change faster than tracks: refresh the meters a few times a second.
    const meters = setInterval(bump, 250);
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      clearInterval(meters);
      void current?.disconnect();
      current = null;
    };
  }, [allowed, id, bump]);

  const participants = new Map<string, RemoteParticipant>();
  lk?.remoteParticipants.forEach((p) => {
    if (p.identity.startsWith(prefix)) participants.set(p.identity.slice(prefix.length), p);
  });
  const tiles = roomTiles(rows, new Set(participants.keys()));

  // Sound follows the spotlight and the per-tile "Listen" switches.
  useEffect(() => {
    participants.forEach((p, sid) => {
      const pub = p.getTrackPublication(Track.Source.Microphone);
      const want = sid === focus || listening.has(sid);
      if (pub && pub.isDesired !== want) pub.setSubscribed(want);
    });
  });

  const open = useCallback(
    (sid: string) => {
      setFocus(sid);
      void lk?.startAudio();
      api(`/api/exams/${id}/room/focus`, { method: "POST", body: { session_id: sid } }).catch(() => undefined);
    },
    [id, lk],
  );
  const backToAll = useCallback(() => setFocus(null), []);

  // Esc returns to everyone; the arrow keys move between candidates while one is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;
      if (e.key === "Escape") backToAll();
      if (!focus || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
      const i = tiles.findIndex((t) => t.row.session_id === focus);
      const next = tiles[(i + (e.key === "ArrowRight" ? 1 : tiles.length - 1)) % tiles.length];
      if (next) open(next.row.session_id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focus, tiles, open, backToAll]);

  if (!allowed) return <p className="text-sm text-muted">The live exam room is available to HR and admins.</p>;

  const focused = focus ? tiles.find((t) => t.row.session_id === focus) : undefined;
  const inRoom = tiles.filter((t) => t.inRoom).length;

  return (
    <div className="page-in space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <Link href="/dashboard/exams" className="text-sm text-ink-2 hover:underline">← Exams</Link>
          <h1 className="mt-2 font-display text-4xl">{exam?.title ?? "Live exam room"}</h1>
          <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-ink-2">
            <Badge tone={status === "live" ? "ok" : status === "offline" ? "danger" : "neutral"}>
              {status === "live" ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="live-dot inline-block size-1.5 rounded-full bg-ok" aria-hidden="true" />
                  Live
                </span>
              ) : status === "offline" ? (
                "Not connected"
              ) : (
                "Connecting…"
              )}
            </Badge>
            {inRoom} of {tiles.length} {tiles.length === 1 ? "candidate" : "candidates"} connected. Candidates cannot see you or each other. {exam?.safeguards.camera_evidence === "video" ? "Their cameras and microphones are recorded." : "Nothing is recorded."}
          </p>
        </div>
        {focused && (
          <Button variant="secondary" onClick={backToAll} aria-keyshortcuts="Escape">
            ← Back to all <kbd className="ml-1 rounded border border-line px-1 text-[0.7rem] text-muted">Esc</kbd>
          </Button>
        )}
      </div>
      <ExamTabs id={id} groupRoom />
      <ErrorText>{error}</ErrorText>
      <AlertFeed rows={rows} onOpen={open} />

      {focused ? (
        <Spotlight tile={focused} participant={participants.get(focused.row.session_id)} />
      ) : tiles.length === 0 ? (
        <div className="card p-10 text-center text-sm text-muted">
          No candidate is taking this exam right now. Candidates appear here when they start.
        </div>
      ) : (
        <ul className="stagger grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4" aria-label="Candidates in the room">
          {tiles.map((t) => (
            <Tile
              key={t.row.session_id}
              tile={t}
              participant={participants.get(t.row.session_id)}
              listening={listening.has(t.row.session_id)}
              onOpen={() => open(t.row.session_id)}
              onListen={(on) => {
                void lk?.startAudio();
                // Hearing a candidate is written to the audit log, like opening one.
                if (on) {
                  api(`/api/exams/${id}/room/focus`, { method: "POST", body: { session_id: t.row.session_id, listen: true } }).catch(() => undefined);
                }
                setListening((prev) => {
                  const next = new Set(prev);
                  if (on) next.add(t.row.session_id);
                  else next.delete(t.row.session_id);
                  return next;
                });
              }}
            />
          ))}
        </ul>
      )}
      <p className="text-xs text-muted">
        Click a candidate to see them large and hear them. Esc returns to everyone; ← → move between candidates.
        Every event is a reason to look, never proof. Nothing here decides anything.
      </p>
    </div>
  );
}

function trackOf(p: RemoteParticipant | undefined, source: Track.Source): RemoteTrack | undefined {
  const pub = p?.getTrackPublication(source);
  return pub && pub.isSubscribed && !pub.isMuted ? pub.track : undefined;
}

/** Attaches a received track to a video or audio element for as long as it is shown. */
function TrackView({ track, className, label }: { track: RemoteTrack | undefined; className?: string; label: string }) {
  const el = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  useEffect(() => {
    const node = el.current;
    if (!track || !node) return;
    track.attach(node);
    return () => {
      track.detach(node);
    };
  }, [track]);
  if (!track) return null;
  if (track.kind === Track.Kind.Audio) return <audio ref={el} autoPlay aria-label={label} />;
  return <video ref={el} autoPlay muted playsInline aria-label={label} className={className} />;
}

function Level({ p }: { p: RemoteParticipant | undefined }) {
  const level = Math.min(1, (p?.audioLevel ?? 0) * 2.5);
  const mic = p?.getTrackPublication(Track.Source.Microphone);
  const off = !mic || mic.isMuted;
  return (
    <span className="flex items-center gap-1.5" title={off ? "Microphone off" : "Sound level"}>
      <span className="sr-only">{off ? "Microphone off" : `Sound level ${Math.round(level * 100)} percent`}</span>
      <span aria-hidden="true" className="flex h-3 items-end gap-0.5">
        {[0.15, 0.35, 0.6, 0.85].map((step) => (
          <span key={step} className={cx("w-1 rounded-sm transition-[height,background-color] duration-150", off ? "bg-white/30" : level >= step ? "bg-ok" : "bg-white/40")} style={{ height: `${4 + step * 8}px` }} />
        ))}
      </span>
    </span>
  );
}

function Tile({
  tile,
  participant,
  listening,
  onOpen,
  onListen,
}: {
  tile: RoomTile;
  participant: RemoteParticipant | undefined;
  listening: boolean;
  onOpen: () => void;
  onListen: (on: boolean) => void;
}) {
  const r = tile.row;
  const screen = trackOf(participant, Track.Source.ScreenShare);
  const camera = trackOf(participant, Track.Source.Camera);
  const audio = listening ? trackOf(participant, Track.Source.Microphone) : undefined;
  const speaking = Boolean(participant?.isSpeaking);
  return (
    <li className={cx("lift card overflow-hidden", speaking && "ring-2 ring-ok", r.chip === "away" && "ring-2 ring-danger")}>
      <button type="button" onClick={onOpen} className="group relative block aspect-video w-full bg-ink text-left" aria-label={`Open ${r.candidate_name}: see them large and hear them`}>
        {screen ? (
          <TrackView track={screen} label={`${r.candidate_name}'s screen`} className="absolute inset-0 size-full object-contain" />
        ) : (
          <span className="absolute inset-0 grid place-items-center text-xs text-white/60">
            {tile.inRoom ? "Screen not shared" : "Not connected to the room"}
          </span>
        )}
        {camera && (
          <TrackView track={camera} label={`${r.candidate_name}'s camera`} className="absolute bottom-2 right-2 h-[30%] rounded-md border border-white/30 bg-black object-cover shadow-lg" />
        )}
        <span className="absolute inset-x-0 top-0 flex items-center gap-2 bg-gradient-to-b from-black/70 to-transparent px-3 py-2 text-xs text-white">
          <Level p={participant} />
          <span className="truncate font-medium">{r.candidate_name}</span>
          <span className="ml-auto tabular opacity-70">{r.code}</span>
        </span>
        <span className="absolute inset-0 grid place-items-center bg-black/0 text-sm font-medium text-white opacity-0 transition group-hover:bg-black/30 group-hover:opacity-100 group-focus-visible:bg-black/30 group-focus-visible:opacity-100">
          Open
        </span>
      </button>
      {audio && <TrackView track={audio} label={`${r.candidate_name}'s microphone`} />}
      <div className="flex items-center gap-2 px-3 py-2 text-xs">
        <Badge tone={CHIP_TONE[r.chip] ?? "neutral"}>{r.chip_label}</Badge>
        {r.away_until && <AwayCount until={r.away_until} />}
        {(r.strict_warnings ?? 0) > 0 && <span className="font-medium text-danger">{r.strict_warnings} strict</span>}
        <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-ink-2">
          <input type="checkbox" className="accent-[var(--color-accent)]" checked={listening} disabled={!tile.inRoom} onChange={(e) => onListen(e.target.checked)} />
          Listen
        </label>
      </div>
    </li>
  );
}

function AwayCount({ until }: { until: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.ceil((new Date(until).getTime() - now) / 1000));
  return <span className="tabular font-medium text-danger" role="timer" aria-label={`${s} seconds left to return`}>{s} s</span>;
}

/** Everything recorded for the opened candidate, newest first, while the exam runs. */
function LiveRecord({ row }: { row: SittingRow }) {
  const [events, setEvents] = useState<ExamEventRow[]>([]);
  const sid = row.session_id;
  useEffect(() => {
    let stale = false;
    const load = () =>
      api<ExamEventRow[]>(`/api/exam-sittings/${sid}/timeline`)
        .then((all) => !stale && setEvents(all.slice(-40).reverse()))
        .catch(() => undefined); // tried again in a moment
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => {
      stale = true;
      clearInterval(t);
    };
  }, [sid]);
  return (
    <div>
      <p className="font-medium">Live activity record</p>
      <ol className="mt-1 max-h-72 space-y-1 overflow-y-auto text-xs">
        {events.map((e) => (
          <li key={e.id} className={cx("flex gap-2", e.notable ? "font-semibold text-ink" : "text-ink-2")}>
            <time className="shrink-0 tabular text-muted" dateTime={e.at}>{formatClock(e.at)}</time>
            {e.label}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Spotlight({ tile, participant }: { tile: RoomTile; participant: RemoteParticipant | undefined }) {
  const r = tile.row;
  const screen = trackOf(participant, Track.Source.ScreenShare);
  const camera = trackOf(participant, Track.Source.Camera);
  const audio = trackOf(participant, Track.Source.Microphone);
  return (
    <section aria-label={`${r.candidate_name}, opened`} className="pop-in grid gap-4 lg:grid-cols-[1fr_20rem]">
      <div className="card relative aspect-video overflow-hidden bg-ink">
        {screen ? (
          <TrackView track={screen} label={`${r.candidate_name}'s screen`} className="absolute inset-0 size-full object-contain" />
        ) : (
          <p className="absolute inset-0 grid place-items-center text-sm text-white/60">{tile.inRoom ? "Screen not shared right now" : "Not connected to the room"}</p>
        )}
      </div>
      <aside className="space-y-3">
        <div className="card overflow-hidden">
          <div className="relative aspect-[4/3] bg-ink">
            {camera ? (
              <TrackView track={camera} label={`${r.candidate_name}'s camera`} className="absolute inset-0 size-full object-cover" />
            ) : (
              <p className="absolute inset-0 grid place-items-center text-xs text-white/60">Camera off</p>
            )}
          </div>
          {audio && <TrackView track={audio} label={`${r.candidate_name}'s microphone`} />}
          <div className="flex items-center gap-2 bg-ink px-3 py-2 text-xs text-white">
            <Level p={participant} />
            <span>{audio ? "You can hear this candidate" : "No sound"}</span>
          </div>
        </div>
        <div className="card space-y-2 p-4 text-sm">
          <p className="font-display text-xl">{r.candidate_name}</p>
          <p className="text-muted">{r.candidate_email} · <span className="tabular">{r.code}</span></p>
          <p className="flex items-center gap-2">
            <Badge tone={CHIP_TONE[r.chip] ?? "neutral"}>{r.chip_label}</Badge>
            {r.away_until && <AwayCount until={r.away_until} />}
          </p>
          <p className="text-ink-2">Screen: {r.screen_share} · Full screen: {r.fullscreen} · Room: {tile.inRoom ? "connected" : "not connected"}</p>
          <LiveRecord row={r} />
          <Link href={`/dashboard/exams/sittings/${r.session_id}`} className="inline-block text-accent hover:underline">Open the full record →</Link>
        </div>
      </aside>
    </section>
  );
}
