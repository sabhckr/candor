/** Full screen, tab visibility and window focus of the exam page, with how long each
 * lasted. Nothing about what the candidate switched to is seen or sent. */

export type Report = (type: string, details?: Record<string, number>) => void;

export function installFocusMonitor(report: Report, onChange: (state: FocusState) => void): () => void {
  let hiddenAt: number | null = null;
  let blurAt: number | null = null;
  let leftAt: number | null = null;
  const since = (t: number | null): Record<string, number> => (t === null ? {} : { duration_ms: Math.round(performance.now() - t) });
  const emit = () =>
    onChange({ fullscreen: document.fullscreenElement !== null, visible: document.visibilityState === "visible" });

  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = performance.now();
      report("page_hidden");
    } else if (hiddenAt !== null) {
      report("page_visible", since(hiddenAt));
      hiddenAt = null;
    }
    emit();
  };
  const onBlur = () => {
    if (blurAt === null) {
      blurAt = performance.now();
      report("focus_lost");
    }
  };
  const onFocus = () => {
    if (blurAt !== null) {
      report("focus_regained", since(blurAt));
      blurAt = null;
    }
  };
  const onFullscreen = () => {
    if (document.fullscreenElement === null) {
      leftAt = performance.now();
      report("fullscreen_left");
    } else if (leftAt !== null) {
      report("fullscreen_entered", since(leftAt));
      leftAt = null;
    }
    emit();
  };
  document.addEventListener("visibilitychange", onVisibility);
  document.addEventListener("fullscreenchange", onFullscreen);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("fullscreenchange", onFullscreen);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
  };
}

export interface FocusState {
  fullscreen: boolean;
  visible: boolean;
}

/** Must run from a click. Resolves to whether the page is now in full screen. */
export async function enterFullscreen(): Promise<boolean> {
  if (document.fullscreenElement) return true;
  try {
    await document.documentElement.requestFullscreen?.();
  } catch {
    return false;
  }
  return document.fullscreenElement !== null;
}

export function leaveFullscreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
}
