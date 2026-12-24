"use client";

import { useEffect } from "react";
import { Button, ErrorText } from "@/components/ui";
import type { FocusReason, StrictReason } from "@/lib/exam/warnings";

const STRICT: Record<StrictReason, string> = {
  not_visible: "We could not see you on your camera. Sit in front of it with your face in view and enough light.",
  left: "You left the exam window. Stay on this page until you submit.",
  camera: "Your camera or microphone stopped. Turn it on again to go on.",
  looking_away: "Your eyes have left the exam more than once. Keep them on this screen until you submit. Each time has been noted with the time.",
  fullscreen: "You left full screen. This exam runs in full screen and leaving it has been noted with the time. Your exam has not ended and your answers are saved.",
};
const FOCUS: Record<FocusReason, string> = {
  looking: "Keep your eyes on the exam.",
  talking: "Please do not talk during the exam.",
};

/** Two short tones, so a candidate who is not looking at the page notices the warning. */
function chime() {
  try {
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.gain.value = 0.15;
    gain.connect(ctx.destination);
    for (const at of [0, 0.3]) {
      const osc = ctx.createOscillator();
      osc.frequency.value = 660;
      osc.connect(gain);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + 0.18);
    }
    setTimeout(() => void ctx.close(), 1000);
  } catch {
    // No sound available: the warning on the page is what counts.
  }
}

/** Covers the page until the candidate presses the button. It never ends the exam, and a
 * wrong detection costs one click. */
export function StrictWarning({
  reason,
  onContinue,
  busy = false,
  error = "",
}: {
  reason: StrictReason;
  onContinue: () => void;
  busy?: boolean;
  error?: string;
}) {
  useEffect(chime, [reason]);
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="strict-title" aria-describedby="strict-body" className="fade-in fixed inset-0 z-[35] grid place-items-center bg-ink/85 p-5 backdrop-blur-sm">
      <div className="pop-in card w-full max-w-lg space-y-4 border-4 border-danger p-7 text-center">
        <p aria-hidden="true" className="mx-auto grid size-16 place-items-center rounded-full bg-danger text-4xl font-bold text-white">!</p>
        <h2 id="strict-title" className="font-display text-3xl font-bold text-danger">Strict warning</h2>
        <p id="strict-body" className="text-lg text-ink">{STRICT[reason]}</p>
        <p className="text-sm text-ink-2">The examiner has been told, with the time. Your exam clock is still running and your answers are saved.</p>
        <Button autoFocus className="w-full" busy={busy} onClick={onContinue}>I understand, continue my exam</Button>
        <ErrorText>{error}</ErrorText>
      </div>
    </div>
  );
}

/** Someone else, or something that does not belong, is in the camera picture: the exam is
 * covered until it is gone. There is no button. The candidate removes the thing or the
 * person and the questions come back on their own, so nothing can be clicked past. */
export function OthersWarning({ people, objects }: { people: number; objects: number }) {
  useEffect(chime, []);
  const what =
    people > 0 && objects > 0
      ? "Please remove the object and ask the other person to leave"
      : people > 0
        ? "Please ask the other person to leave"
        : "Please remove the object";
  return (
    <div role="alertdialog" aria-modal="true" aria-labelledby="others-title" aria-describedby="others-body" className="fade-in fixed inset-0 z-[38] grid place-items-center bg-ink/90 p-5 backdrop-blur-lg">
      <div className="pop-in card w-full max-w-lg space-y-4 border-4 border-danger p-7 text-center">
        <p aria-hidden="true" className="mx-auto grid size-16 place-items-center rounded-full bg-danger text-4xl font-bold text-white">!</p>
        <h2 id="others-title" className="font-display text-3xl font-bold text-danger">{what}</h2>
        <p id="others-body" className="text-lg text-ink">
          Your exam is covered while {people > 0 ? "someone else is" : "it is"} in view of your
          camera. It has been noted with the time.
        </p>
        <p className="text-sm text-ink-2">
          Your exam clock is still running and your answers are saved. The questions come
          back on their own once your camera sees only you.
        </p>
      </div>
    </div>
  );
}

/** The reminder at the top of the page. The exam carries on underneath. */
export function FocusReminder({ reason }: { reason: FocusReason }) {
  return (
    <p role="status" className="fade-in bg-warn px-5 py-2 text-center text-sm font-medium text-white">
      Please stay focused while the exam is ongoing. {FOCUS[reason]}
    </p>
  );
}
