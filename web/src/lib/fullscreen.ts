/** Full screen for the calibration and gaze-check overlays. If the interview is already in
 * full screen (the full-screen setup check), the overlays use it and leave it on afterwards,
 * so finishing a check never takes the interview out of full screen. */

let entered = false;

/** Must run from a click. */
export function borrowFullscreen() {
  if (document.fullscreenElement) {
    entered = false;
    return;
  }
  entered = true;
  void document.documentElement.requestFullscreen?.().catch(() => undefined);
}

export function returnFullscreen() {
  if (entered && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  entered = false;
}
