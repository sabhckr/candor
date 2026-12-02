"use client";

import { useEffect, useState } from "react";
import { ConsentStep, WelcomeStep } from "@/components/candidate/consent-step";
import { DeviceStep } from "@/components/candidate/device-step";
import { CandidateFrame } from "@/components/candidate/frame";
import { AccommodationStep, WaitingRoom } from "@/components/candidate/waiting-room";
import { useCandidatePortal } from "@/lib/candidate";
import type { Portal } from "@/lib/api";

type View = "auto" | "consent" | "device" | "accommodation";

/** Which step the server state implies, unless the candidate navigated elsewhere. */
function stepFor(p: Portal): "welcome" | "declined" | "device" | "waiting" | "closed" {
  if (p.status === "cancelled" || p.status === "completed") return "closed";
  if (p.mode === "alternative") return "waiting";
  if (!p.consent) return "welcome";
  if (p.status === "consent_declined") return "declined";
  if (p.status === "ready" || p.status === "in_progress") return "waiting";
  return "device";
}

export default function JoinPage() {
  const { state, refresh } = useCandidatePortal();
  const [view, setView] = useState<View>("auto");

  // Keep the waiting room current (e.g. HR resolves a request) without hammering the API.
  useEffect(() => {
    if (state.kind !== "ready") return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 15000);
    return () => clearInterval(t);
  }, [state.kind, refresh]);

  if (state.kind === "loading") {
    return (
      <CandidateFrame showPrivacyLink={false}>
        <p className="text-sm text-muted" aria-busy="true">Opening your invitation…</p>
      </CandidateFrame>
    );
  }
  if (state.kind === "invalid") {
    return (
      <CandidateFrame showPrivacyLink={false}>
        <h1 className="font-display text-3xl">We couldn’t open this invitation</h1>
        <p className="mt-3 max-w-prose text-ink-2">{state.message}</p>
      </CandidateFrame>
    );
  }

  const p = state.portal;
  const auto = stepFor(p);
  const after = async () => {
    await refresh();
    setView("auto");
  };

  if (auto === "closed") {
    return (
      <CandidateFrame org={p.org_name}>
        <h1 className="font-display text-3xl">This interview is closed</h1>
        <p className="mt-3 text-ink-2">
          {p.status === "cancelled"
            ? "The hiring team cancelled this interview. They’ll be in touch if anything changes."
            : "Thank you for interviewing. The hiring team will follow up with you."}
        </p>
      </CandidateFrame>
    );
  }

  if (view === "consent") {
    return (
      <CandidateFrame org={p.org_name} step={1}>
        <ConsentStep onDone={after} />
      </CandidateFrame>
    );
  }
  if (view === "accommodation" || (auto === "declined" && view === "auto")) {
    return (
      <CandidateFrame org={p.org_name} step={auto === "declined" ? 1 : undefined}>
        <AccommodationStep
          portal={p}
          declined={auto === "declined"}
          onBack={view === "accommodation" ? () => setView("auto") : undefined}
          onSubmitted={() => void refresh()}
          onReconsider={() => setView("consent")}
        />
      </CandidateFrame>
    );
  }

  if (auto === "welcome") {
    return (
      <CandidateFrame org={p.org_name} step={0}>
        <WelcomeStep portal={p} onNext={() => setView("consent")} />
      </CandidateFrame>
    );
  }
  if (auto === "device" || view === "device") {
    return (
      <CandidateFrame org={p.org_name} step={2}>
        <DeviceStep onDone={after} onAccommodation={() => setView("accommodation")} />
      </CandidateFrame>
    );
  }
  return (
    <CandidateFrame org={p.org_name} step={3}>
      <WaitingRoom portal={p} onRecheck={() => setView("device")} onAccommodation={() => setView("accommodation")} />
    </CandidateFrame>
  );
}
