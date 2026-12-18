/** What to show over a peer's video while the connection is not working, or null when it is
 * (or when there is nothing to say yet). Shown on both sides, so nobody mistakes a network
 * problem for a camera that is off. */
export function connectionNotice(state: RTCPeerConnectionState): string | null {
  if (state === "new" || state === "connecting") return "Connecting the video…";
  if (state === "disconnected") return "The video connection dropped. Reconnecting…";
  if (state === "failed") {
    return "The video could not connect. Trying again… If this continues, the network may block video calls: try another network, such as a phone hotspot.";
  }
  return null;
}
