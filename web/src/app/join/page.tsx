"use client";

import { useEffect, useState } from "react";
import { ConsentStep, WelcomeStep } from "@/components/candidate/consent-step";
import { DeviceStep } from "@/components/candidate/device-step";
import { CandidateFrame } from "@/components/candidate/frame";
import { InterviewRoom } from "@/components/candidate/interview-room";
import { ExamJourney } from "@/components/exam/journey";
import { AccommodationStep, WaitingRoom } from "@/components/candidate/waiting-room";
import { useCandidatePortal } from "@/lib/candidate";
import type { Portal } from "@/lib/api";

type View = "auto" | "consent" | "device" | "accommodation";

/** Which step the server state implies, unless the candidate navigated elsewhere. */
function stepFor(p: Portal): "welcome" | "renew" | "declined" | "device" | "waiting" | "closed" {
  if (p.status === "cancelled" || p.status === "completed") return "closed";
  if (p.mode === "alternative") return "waiting";
  if (!p.consent) return "welcome";
  // Agreed to an older version: the current one must be read and agreed to again.
  if (!p.consent.is_current) return "renew";
  if (p.status === "consent_declined") return "declined";
  if (p.status === "ready" || p.status === "in_progress") return "waiting";
  return "device";
}

export default function JoinPage() {
  const { state, refresh } = useCandidatePortal();
  const [view, setView] = useState<View>("auto");
  // Once joined, the room stays on screen (even through its own ending) until dismissed.
  const [inRoom, setInRoom] = useState(false);

  // Keep the waiting room current (the room opening, HR replying to a request) without
  // hammering the API.
  useEffect(() => {
    if (state.kind !== "ready" || inRoom) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 5000);
    return () => clearInterval(t);
  }, [state.kind, inRoom, refresh]);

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
  // A written exam has its own steps; everything below is the interview journey.
  if (p.kind === "exam") return <ExamJourney portal={p} refreshMe={refresh} />;
  const auto = stepFor(p);
  const after = async () => {
    await refresh();
    setView("auto");
  };

  if (inRoom) {
    return (
      <CandidateFrame org={p.org_name} wide>
        <InterviewRoom portal={p} onDone={() => { setInRoom(false); void after(); }} />
      </CandidateFrame>
    );
  }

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

  if (view === "consent" || (auto === "renew" && view === "auto")) {
    return (
      <CandidateFrame org={p.org_name} step={1}>
        <ConsentStep onDone={after} renewal={auto === "renew"} />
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
      <WaitingRoom portal={p} onRecheck={() => setView("device")} onAccommodation={() => setView("accommodation")} onJoin={() => setInRoom(true)} />
    </CandidateFrame>
  );
}
