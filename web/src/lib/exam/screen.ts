/** Screen sharing for an exam, through the browser's own permission window. Live only:
 * the track is held in this page and sent to an examiner only while they watch. It is never
 * recorded. Candor cannot choose the screen for the candidate or skip the browser's prompt. */

export type Surface = "monitor" | "window" | "browser" | "unknown";

export interface ScreenShare {
  stream: MediaStream;
  surface: Surface;
  stop: () => void;
  /** Whether sharing has ended (stopped from the browser's own bar, or the screen went away). */
  ended: () => boolean;
  /** Who is told when sharing ends from outside this page. The setup steps hand the share
   * on to the exam page, which then takes over this handler. */
  setOnEnded: (fn: () => void) => void;
}

export function screenShareSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia;
}

/** Ask the browser to share. Throws if the candidate cancels or the browser refuses. */
export async function startScreenShare(onEnded: () => void): Promise<ScreenShare> {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    // A hint only: the candidate still chooses, and some browsers ignore it.
    video: { displaySurface: "monitor" } as MediaTrackConstraints,
    audio: false,
  });
  const track = stream.getVideoTracks()[0];
  // Chrome and Edge report what was chosen; Firefox and Safari may not ("unknown").
  const raw = (track.getSettings() as MediaTrackSettings & { displaySurface?: string }).displaySurface;
  const surface: Surface = raw === "monitor" || raw === "window" || raw === "browser" ? raw : "unknown";
  let stopped = false;
  let handler = onEnded;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const t of stream.getTracks()) t.stop();
  };
  track.addEventListener("ended", () => {
    if (!stopped) {
      stopped = true;
      handler();
    }
  });
  return {
    stream,
    surface,
    stop,
    ended: () => stopped || track.readyState === "ended",
    setOnEnded: (fn) => {
      handler = fn;
    },
  };
}
