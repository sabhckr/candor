"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Logo } from "@/components/ui";

/** The phone companion: opened on the candidate's phone from the QR code in the interview
 * room, and left open on the desk. It reports only when this page is left (another app,
 * screen locked) and when the phone moves. No camera, microphone, location or other data.
 *
 * The link's token is in the URL fragment, so it never reaches server logs. It is moved
 * into this tab's session storage and removed from the address bar. */

type State =
  | { kind: "starting" }
  | { kind: "on"; org: string }
  | { kind: "gone"; why: string };

const KEY = "candor.companion";
const MOVE_THRESHOLD = 1.5; // m/s² without gravity: a pickup or a bump, not table vibration
const MOVE_SEND_EVERY_MS = 5000;

interface MotionPermission {
  requestPermission?: () => Promise<"granted" | "denied">;
}

async function send(token: string, event: string, motion?: number) {
  const r = await fetch("/api/companion/phone/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, event, ...(motion !== undefined ? { motion: Math.min(200, Math.round(motion * 10) / 10) } : {}) }),
    keepalive: true,
    cache: "no-store",
  });
  return r;
}

export default function CompanionPage() {
  const [state, setState] = useState<State>({ kind: "starting" });
  // "auto": no permission needed; "ask": iOS needs a tap first.
  const [motion, setMotion] = useState<"auto" | "granted" | "ask" | "unavailable">(() => {
    if (typeof window === "undefined") return "auto";
    const DM = (window as Window & { DeviceMotionEvent?: MotionPermission }).DeviceMotionEvent;
    if (!DM) return "unavailable";
    return typeof DM.requestPermission === "function" ? "ask" : "auto";
  });
  const [lastMove, setLastMove] = useState<number | null>(null);
  const token = useRef<string | null>(null);
  const every = useRef(5);

  useEffect(() => {
    const fromHash = window.location.hash.slice(1);
    if (fromHash) {
      sessionStorage.setItem(KEY, fromHash);
      history.replaceState(null, "", window.location.pathname);
    }
    token.current = sessionStorage.getItem(KEY);
    if (!token.current) {
      setState({ kind: "gone", why: "This page needs the link from your interview room. Scan the QR code there again." });
      return;
    }

    let stopped = false;
    let lock: { release: () => Promise<void> } | null = null;
    const wake = async () => {
      try {
        const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } };
        lock = (await nav.wakeLock?.request("screen")) ?? null;
      } catch {
        lock = null; // the screen may sleep; the page then counts as left
      }
    };

    const report = async (event: string) => {
      if (stopped || !token.current) return;
      try {
        const r = await send(token.current, event);
        if (r.status === 410) {
          stopped = true;
          sessionStorage.removeItem(KEY);
          setState({ kind: "gone", why: "The interview room closed or the link expired. You can close this page." });
          return;
        }
        if (r.ok) {
          const body = (await r.json()) as { org_name: string; heartbeat_every_s: number };
          every.current = body.heartbeat_every_s;
          setState({ kind: "on", org: body.org_name });
        }
      } catch {
        // offline for a moment: the next heartbeat tries again
      }
    };

    void report("open");
    void wake();
    const beat = window.setInterval(() => {
      if (document.visibilityState === "visible") void report("heartbeat");
    }, every.current * 1000);
    const onVis = () => {
      if (document.visibilityState === "visible") {
        void report("visible");
        void wake();
      } else {
        void report("hidden");
      }
    };
    document.addEventListener("visibilitychange", onVis);
    // Closing the tab or leaving the page. Not when the phone only keeps it in memory
    // (persisted): that comes back as "visible".
    const onHide = (e: PageTransitionEvent) => {
      if (!e.persisted) void report("closed");
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      stopped = true;
      clearInterval(beat);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", onHide);
      void lock?.release().catch(() => undefined);
    };
  }, []);

  // Motion: peak acceleration without gravity. Only "moved" with that peak is sent.
  useEffect(() => {
    if (state.kind !== "on" || (motion !== "auto" && motion !== "granted")) return;
    let sentAt = 0;
    let gravity: [number, number, number] | null = null;
    const onMotion = (e: DeviceMotionEvent) => {
      let mag: number | null = null;
      const a = e.acceleration;
      if (a && a.x !== null && a.y !== null && a.z !== null) mag = Math.hypot(a.x, a.y, a.z);
      else {
        const g = e.accelerationIncludingGravity;
        if (!g || g.x === null || g.y === null || g.z === null) return;
        // Low-pass estimate of gravity, removed to leave movement.
        gravity = gravity ? [gravity[0] * 0.9 + g.x * 0.1, gravity[1] * 0.9 + g.y * 0.1, gravity[2] * 0.9 + g.z * 0.1] : [g.x, g.y, g.z];
        mag = Math.hypot(g.x - gravity[0], g.y - gravity[1], g.z - gravity[2]);
      }
      const now = Date.now();
      if (mag !== null && mag >= MOVE_THRESHOLD && now - sentAt >= MOVE_SEND_EVERY_MS && token.current) {
        sentAt = now;
        setLastMove(now);
        void send(token.current, "moved", mag).catch(() => undefined);
      }
    };
    window.addEventListener("devicemotion", onMotion);
    return () => window.removeEventListener("devicemotion", onMotion);
  }, [state.kind, motion]);

  async function allowMotion() {
    const DM = (window as Window & { DeviceMotionEvent?: MotionPermission }).DeviceMotionEvent;
    try {
      const r = await DM?.requestPermission?.();
      setMotion(r === "granted" ? "granted" : "unavailable");
    } catch {
      setMotion("unavailable");
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col gap-6 p-6">
      <header className="flex items-center justify-between">
        <Logo />
        <span className="text-xs text-muted">Phone companion</span>
      </header>
      {state.kind === "starting" && <p className="text-muted">Connecting…</p>}
      {state.kind === "gone" && (
        <div className="card space-y-2 p-5" role="status">
          <h1 className="font-display text-2xl">Not connected</h1>
          <p className="text-sm text-ink-2">{state.why}</p>
        </div>
      )}
      {state.kind === "on" && (
        <>
          <div className="card space-y-3 p-5" role="status">
            <p className="inline-block rounded-2xl bg-ok-soft px-3 py-1 text-xs font-medium text-ok">Connected to your interview with {state.org}</p>
            <h1 className="font-display text-3xl leading-tight">Leave this page open and put your phone on the desk.</h1>
            <p className="text-sm text-ink-2">
              Your interviewers see when this page is left (another app opened or the screen
              locked) and when the phone moves, with times. Many things cause both; they are
              shown as facts, not judgements.
            </p>
          </div>
          <dl className="card divide-y divide-line text-sm">
            <div className="flex justify-between gap-4 p-4">
              <dt className="text-muted">Motion sensor</dt>
              <dd>
                {motion === "ask" ? <Button variant="secondary" onClick={() => void allowMotion()}>Allow motion sensing</Button> : motion === "unavailable" ? "not available" : "on"}
              </dd>
            </div>
            <div className="flex justify-between gap-4 p-4">
              <dt className="text-muted">Last movement sent</dt>
              <dd className="tabular-nums">{lastMove ? new Date(lastMove).toLocaleTimeString() : "none"}</dd>
            </div>
          </dl>
          <p className="text-xs text-muted">
            Not used: camera, microphone, location, contacts, photos or other apps. Closing this
            page stops it; your interviewers then see that it was closed.
          </p>
        </>
      )}
    </main>
  );
}
