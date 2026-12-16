"use client";

import { useEffect, useMemo, useState } from "react";
import { Badge, Button, ErrorText } from "@/components/ui";
import { api, type Companions } from "@/lib/api";
import type { RoomSnapshot } from "@/lib/live/candidate-room";
import { qrMatrix, qrPath } from "@/lib/qr";

const HELPER = "/downloads/candor_app_check.py";

/** Neutral prompt while the interview is out of full screen. Never an accusation: the
 * candidate is told what is noted (in the agreement) and offered the way back. */
export function FullscreenPrompt({ onReturn }: { onReturn: () => void }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-line-strong bg-sunken px-4 py-3 text-sm">
      <span>This interview is set to run in full screen.</span>
      <Button variant="secondary" onClick={onReturn}>Return to full screen</Button>
    </div>
  );
}

const SURFACE: Record<string, string> = {
  monitor: "your entire screen",
  window: "one window",
  browser: "one browser tab",
  unknown: "your screen",
};

interface Controls {
  enterFullscreen: () => void;
  shareScreen: () => void;
  stopScreen: () => void;
}

/** The setup checks this interview uses, with what each one is doing right now. */
export function SetupChecksCard({ snap, room }: { snap: RoomSnapshot; room: Controls }) {
  const s = snap.scopes;
  const companions = useCompanions(!!(s.app_check || s.phone_companion));
  if (!s.fullscreen && !s.screen_share && !s.app_check && !s.phone_companion) return null;
  const screen = snap.setup.screen;
  return (
    <section aria-labelledby="setup-checks" className="card space-y-4 p-4">
      <div>
        <h2 id="setup-checks" className="text-sm font-medium">Setup checks for this interview</h2>
        <p className="mt-1 text-xs text-muted">
          These are listed in the agreement you accepted. Your interviewers see the same
          status shown here, as facts with times. Nothing here is a judgement about you.
        </p>
      </div>

      {s.fullscreen && (
        <Check title="Full screen" status={snap.setup.fullscreen === null ? <Badge tone="neutral">not available in this browser</Badge> : snap.setup.fullscreen ? <Badge tone="ok">in full screen</Badge> : <Badge tone="neutral">not in full screen</Badge>}>
          {snap.setup.fullscreen === false && <Button variant="secondary" onClick={room.enterFullscreen}>Return to full screen</Button>}
        </Check>
      )}

      {s.screen_share && (
        <Check
          title="Screen sharing"
          status={
            screen.state === "sharing" ? (
              <Badge tone={screen.surface === "monitor" ? "ok" : "neutral"}>sharing {SURFACE[screen.surface ?? "unknown"]}</Badge>
            ) : screen.state === "unsupported" ? (
              <Badge tone="neutral">not available in this browser</Badge>
            ) : (
              <Badge tone="neutral">not sharing</Badge>
            )
          }
        >
          {screen.state === "sharing" ? (
            <>
              {screen.surface !== "monitor" && (
                <p className="text-xs text-ink-2">This interview asks for your entire screen. You can share again and pick “Entire screen”.</p>
              )}
              <div className="flex flex-wrap gap-2">
                {screen.surface !== "monitor" && <Button variant="secondary" onClick={room.shareScreen}>Share entire screen</Button>}
                <Button variant="secondary" onClick={room.stopScreen}>Stop sharing</Button>
              </div>
            </>
          ) : screen.state !== "unsupported" ? (
            <>
              <p className="text-xs text-ink-2">
                Your interviewers see your screen live; it is not recorded. In the dialog, choose
                “Entire screen”.
                {screen.state === "declined" && " The last attempt was cancelled; some systems need screen recording allowed in their privacy settings first."}
              </p>
              <Button variant="secondary" disabled={snap.status !== "live"} onClick={room.shareScreen}>Share your screen</Button>
            </>
          ) : null}
        </Check>
      )}

      {s.app_check && <AppCheck status={companions?.app_check ?? null} live={snap.status === "live"} />}
      {s.phone_companion && <PhoneCheck status={companions?.phone ?? null} live={snap.status === "live"} />}
    </section>
  );
}

function Check({ title, status, children }: { title: string; status: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="space-y-2 border-t border-line pt-3">
      <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
        {title} {status}
      </p>
      {children}
    </div>
  );
}

function useCompanions(enabled: boolean): Companions | null {
  const [c, setC] = useState<Companions | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const load = () => api<Companions>("/api/candidate/live/companions").then((x) => !stop && setC(x), () => undefined);
    load();
    const t = window.setInterval(load, 4000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [enabled]);
  return c;
}

function AppCheck({ status, live }: { status: Companions["app_check"] | null; live: boolean }) {
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const origin = typeof window === "undefined" ? "" : window.location.origin;

  async function newCode() {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ code: string }>("/api/candidate/live/app-check/pair", { method: "POST" });
      setCode(r.code);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create a code");
    } finally {
      setBusy(false);
    }
  }

  const paired = !!status?.paired;
  return (
    <Check
      title="App check"
      status={
        !status ? <Badge tone="neutral">not started</Badge> : !paired ? <Badge tone="neutral">waiting for the helper</Badge> : status.connected ? <Badge tone="ok">reporting</Badge> : <Badge tone="neutral">not reporting</Badge>
      }
    >
      <p className="text-xs text-ink-2">
        A small helper on your computer sends only which apps on the published list are
        running. It never sends other program names, files, your screen or keystrokes, and it
        prints everything it sends.
      </p>
      {paired && status?.connected && (
        <p className="text-xs text-ink-2">
          {status.running?.length
            ? `Listed apps running now: ${(status.running ?? []).map((a) => a.name).join(", ")}.`
            : "No listed apps running."}
        </p>
      )}
      {(!paired || !status?.connected) && (
        <ol className="list-decimal space-y-1.5 pl-5 text-xs text-ink-2">
          <li>
            <a href={HELPER} download className="text-accent underline">Download the helper</a> (one Python file, readable, nothing to install; needs Python 3.10 or newer).
          </li>
          <li>
            {code ? (
              <>
                Run it in a terminal and enter the code <strong className="font-mono text-sm text-ink tabular-nums">{code}</strong> (valid for 10 minutes):
                <pre className="mt-1 overflow-x-auto rounded bg-ink px-2 py-1.5 text-[0.6875rem] text-paper">python3 candor_app_check.py --server {origin} --code {code}</pre>
                <span className="text-muted">On Windows, use <code>py</code> instead of <code>python3</code>.</span>
              </>
            ) : (
              <Button variant="secondary" busy={busy} disabled={!live} onClick={() => void newCode()}>Get a pairing code</Button>
            )}
          </li>
        </ol>
      )}
      {paired && <p className="text-xs text-muted">To stop it, press Ctrl+C in its window. Your interviewers then see that it stopped.</p>}
      <ErrorText>{error}</ErrorText>
    </Check>
  );
}

function PhoneCheck({ status, live }: { status: Companions["phone"] | null; live: boolean }) {
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const path = useMemo(() => (link ? qrPath(qrMatrix(link)) : null), [link]);
  const size = link ? qrMatrix(link).length + 8 : 0;

  async function newLink() {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ path: string }>("/api/candidate/live/phone/link", { method: "POST" });
      setLink(window.location.origin + r.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create a link");
    } finally {
      setBusy(false);
    }
  }

  const paired = !!status?.paired;
  return (
    <Check
      title="Phone companion"
      status={
        !status ? <Badge tone="neutral">not linked</Badge> : !paired ? <Badge tone="neutral">waiting for your phone</Badge> : !status.connected ? <Badge tone="neutral">{status.closed ? "page closed on your phone" : "not responding"}</Badge> : status.visible === false ? <Badge tone="neutral">page not open on the phone</Badge> : <Badge tone="ok">open on your phone</Badge>
      }
    >
      <p className="text-xs text-ink-2">
        Open a Candor page on your phone and leave it on the desk. It notes when the page is
        left and when the phone moves. It doesn’t use the phone’s camera, microphone or location.
      </p>
      {!paired &&
        (link && path ? (
          <div className="flex flex-wrap items-start gap-4">
            <svg viewBox={`0 0 ${size} ${size}`} className="size-40 shrink-0 rounded bg-white" role="img" aria-label="QR code for the phone companion link" shapeRendering="crispEdges">
              <path d={path} fill="#000" />
            </svg>
            <div className="min-w-0 space-y-1 text-xs text-ink-2">
              <p>Scan this with your phone’s camera, or open this link on the phone:</p>
              <p className="break-all font-mono text-[0.6875rem] text-ink">{link}</p>
              <p className="text-muted">The link works once and expires in 30 minutes.</p>
            </div>
          </div>
        ) : (
          <Button variant="secondary" busy={busy} disabled={!live} onClick={() => void newLink()}>Link your phone</Button>
        ))}
      <ErrorText>{error}</ErrorText>
    </Check>
  );
}
