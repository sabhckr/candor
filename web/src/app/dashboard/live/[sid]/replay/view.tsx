"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DevicePanel, EyesPanel, GazeCheckPanel, GazeDirectionPanel, SoundDirectionPanel, TurnTakingPanel } from "@/components/live/advanced";
import { ApproximateBanner } from "@/components/live/badges";
import { ObservationFeed } from "@/components/live/feed";
import { SetupChecksPanel } from "@/components/live/setup-panel";
import { AudioPanel, HandsPanel, HeadPosturePanel, TranscriptPanel, Unavailable, VisibilityPanel, type SignalView } from "@/components/live/panels";
import { Timeline } from "@/components/live/timeline";
import { Badge, ErrorText, formatWhen } from "@/components/ui";
import { api } from "@/lib/api";
import type { AppsEvent, AudioSample, DeviceReport, FocusEvent, GazeCheck, GazeEvent, Observation, PhoneEvent, ScreenEvent, TrackingEvent, TurnEvent, VisualSample } from "@/lib/live/protocol";
import { SCOPE_LABEL } from "@/lib/live/protocol";
import { clock, type Timed } from "@/lib/live/series";
import type { Replay } from "@/lib/live/staff-room";

const END_LABEL: Record<string, string> = {
  completed: "Ended by the interviewer",
  consent_withdrawn: "Ended because the candidate withdrew their agreement",
  abandoned: "Closed without finishing",
};

export function ReplayPage() {
  const { sid } = useParams<{ sid: string }>();
  const [data, setData] = useState<Replay | null>(null);
  const [error, setError] = useState("");
  const [cursor, setCursor] = useState(0);
  const [recIndex, setRecIndex] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<number | null>(null);

  useEffect(() => {
    api<Replay>(`/api/live/${sid}/replay`).then(setData, (e: Error) => setError(e.message));
  }, [sid]);

  const series = useMemo(() => {
    const visual: Timed<VisualSample>[] = [];
    const audio: Timed<AudioSample>[] = [];
    const tracking: Timed<TrackingEvent>[] = [];
    const devices: Timed<DeviceReport>[] = [];
    const turns: Timed<TurnEvent>[] = [];
    const gaze: Timed<GazeEvent>[] = [];
    const gazeChecks: Timed<GazeCheck>[] = [];
    const focus: Timed<FocusEvent>[] = [];
    const screen: Timed<ScreenEvent>[] = [];
    const apps: Timed<AppsEvent>[] = [];
    const phone: Timed<PhoneEvent>[] = [];
    for (const s of data?.signals ?? []) {
      const item = { t: s.t_ms, d: s.data };
      if (s.kind === "visual") visual.push(item as unknown as Timed<VisualSample>);
      else if (s.kind === "audio") audio.push(item as unknown as Timed<AudioSample>);
      else if (s.kind === "device") devices.push(item as unknown as Timed<DeviceReport>);
      else if (s.kind === "turn") turns.push(item as unknown as Timed<TurnEvent>);
      else if (s.kind === "gaze") gaze.push(item as unknown as Timed<GazeEvent>);
      else if (s.kind === "gaze_check") gazeChecks.push(item as unknown as Timed<GazeCheck>);
      else if (s.kind === "focus") focus.push(item as unknown as Timed<FocusEvent>);
      else if (s.kind === "screen") screen.push(item as unknown as Timed<ScreenEvent>);
      else if (s.kind === "apps") apps.push(item as unknown as Timed<AppsEvent>);
      else if (s.kind === "phone") phone.push(item as unknown as Timed<PhoneEvent>);
      else tracking.push(item as unknown as Timed<TrackingEvent>);
    }
    return { visual, audio, tracking, devices, turns, gaze, gazeChecks, focus, screen, apps, phone };
  }, [data]);

  const recordings = useMemo(() => (data?.recordings ?? []).filter((r) => r.status === "ready").sort((a, b) => a.offset_ms - b.offset_ms), [data]);
  const rec = recordings[recIndex] ?? null;

  const end = useMemo(() => {
    if (!data) return 60_000;
    const s = data.session;
    const wall = s.ended_at ? new Date(s.ended_at).getTime() - new Date(s.started_at).getTime() : 0;
    return Math.max(
      wall,
      series.visual.at(-1)?.t ?? 0,
      series.audio.at(-1)?.t ?? 0,
      data.transcript.at(-1)?.end_ms ?? 0,
      ...data.observations.map((o) => o.end_ms ?? o.t_ms),
      ...recordings.map((r) => r.offset_ms + (r.duration_ms ?? 0)),
      1000,
    );
  }, [data, series, recordings]);

  const seek = useCallback(
    (t: number) => {
      const target = Math.max(0, Math.min(end, t));
      setCursor(target);
      const i = recordings.findIndex((r) => target >= r.offset_ms && target <= r.offset_ms + (r.duration_ms ?? 0));
      if (i >= 0 && i !== recIndex) {
        pendingSeek.current = (target - recordings[i].offset_ms) / 1000;
        setRecIndex(i);
        return;
      }
      const v = videoRef.current;
      if (v && rec) v.currentTime = Math.max(0, (target - rec.offset_ms) / 1000);
    },
    [end, recordings, recIndex, rec],
  );

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data) return <p className="text-sm text-muted" aria-busy="true">Loading the session…</p>;

  const view: SignalView = { scopes: data.scopes, visual: series.visual, audio: series.audio, tracking: series.tracking, at: cursor, live: false };
  const s = data.session;
  const agreed = Object.entries(data.scopes).filter(([, v]) => v).map(([k]) => SCOPE_LABEL[k] ?? k);
  const categories = data.categories;

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Link href={`/dashboard/interviews/${s.interview_id}`} className="text-sm text-accent hover:underline">← Interview</Link>
        <h1 className="font-display text-2xl">Replay: {data.candidate_name}</h1>
        <Badge tone={s.status === "open" ? "accent" : "neutral"}>{s.status === "open" ? "Still open" : END_LABEL[s.end_reason ?? ""] ?? "Ended"}</Badge>
        <span className="text-xs text-muted">{formatWhen(s.started_at)} · {clock(end)} · Agreed: {agreed.join(" · ") || "nothing"}</span>
        {s.status === "open" && <Link href={`/dashboard/live/${sid}`} className="ml-auto text-sm text-accent hover:underline">Go to the live room →</Link>}
      </header>
      <ApproximateBanner />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-4">
          <div className="overflow-hidden rounded-2xl bg-ink">
            {rec ? (
              <video
                key={rec.id}
                ref={videoRef}
                src={`/api/recordings/${rec.id}/media`}
                controls
                preload="metadata"
                className="aspect-video w-full bg-ink"
                aria-label="Session recording"
                onLoadedMetadata={(e) => {
                  if (pendingSeek.current !== null) {
                    e.currentTarget.currentTime = pendingSeek.current;
                    pendingSeek.current = null;
                  }
                }}
                onTimeUpdate={(e) => setCursor(rec.offset_ms + Math.round(e.currentTarget.currentTime * 1000))}
              />
            ) : (
              <div className="flex aspect-video items-center justify-center p-6">
                <div className="max-w-md">
                  <Unavailable>
                    {!data.scopes.session_recording
                      ? "There is no recording: the candidate’s agreement didn’t cover recording, or this was a video-only interview."
                      : data.recordings.some((r) => r.status === "finalising" || r.status === "recording")
                        ? "The recording is still being processed. Reload in a minute."
                        : data.recordings.some((r) => r.status === "failed")
                          ? "The recording could not be processed."
                          : "No recording was made for this session."}{" "}
                    Click the timeline to move through the measurements.
                  </Unavailable>
                </div>
              </div>
            )}
          </div>
          {recordings.length > 1 && (
            <p className="text-xs text-muted">
              Recording {recIndex + 1} of {recordings.length} (a new recording starts each time the candidate rejoins).
            </p>
          )}

          <section className="card p-4" aria-labelledby="tl">
            <h2 id="tl" className="mb-3 text-sm font-semibold">Synchronized timeline <span className="font-normal text-muted">· at {clock(cursor)} · click to jump, arrow keys to step</span></h2>
            <Timeline visual={series.visual} audio={series.audio} transcript={data.transcript} observations={data.observations} turns={series.turns} gaze={series.gaze} start={0} end={end} cursor={cursor} onSeek={seek} />
          </section>

          <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
            <SetupChecksPanel v={{ scopes: data.scopes, focus: series.focus, screen: series.screen, apps: series.apps, phone: series.phone, companions: null, at: cursor, live: false }} />
            <VisibilityPanel v={view} />
            <GazeDirectionPanel v={view} events={series.gaze} startedAt={new Date(s.started_at).getTime()} />
            <GazeCheckPanel checks={series.gazeChecks} />
            <HeadPosturePanel v={view} />
            <HandsPanel v={view} />
            <EyesPanel
              v={view}
              closeups={<p className="text-[0.6875rem] text-muted">Eye close-ups and the landmark overlay are live only: landmark positions are never stored.</p>}
            />
            <AudioPanel v={view} />
            <SoundDirectionPanel v={view} />
            <TurnTakingPanel turns={series.turns} at={cursor} scopes={data.scopes} live={false} />
            <DevicePanel devices={series.devices} visual={series.visual} at={cursor} />
            <TranscriptPanel segments={data.transcript} scopes={data.scopes} at={cursor} live={false} onSeek={seek} />
          </div>
        </div>

        <aside className="xl:sticky xl:top-4 xl:self-start">
          <section className="card flex max-h-[calc(100vh-2rem)] flex-col p-4" aria-labelledby="feed">
            <h2 id="feed" className="text-sm font-semibold">Observations</h2>
            <p className="mb-3 text-[0.6875rem] text-muted">In order. Click a time to jump there. Mark each one Noted or Dismiss after checking it against the video.</p>
            <div className="flex min-h-0 flex-1 flex-col">
              <ObservationFeed
                observations={data.observations}
                categories={categories}
                cursor={cursor}
                newestFirst={false}
                onSeek={seek}
                onReview={async (o, status) => {
                  const updated = await api<Observation>(`/api/observations/${o.id}/review`, { method: "POST", body: { status } });
                  setData((d) => (d ? { ...d, observations: d.observations.map((x) => (x.id === updated.id ? updated : x)) } : d));
                }}
              />
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
