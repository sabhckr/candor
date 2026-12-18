/** Which candidates the live exam room shows, in what order. No network, no DOM. */

import type { SittingRow } from "@/lib/api";

export interface RoomTile {
  row: SittingRow;
  /** Connected to the media room right now. */
  inRoom: boolean;
}

const RUNNING = new Set(["active", "interrupted"]);

/** Everyone taking the exam right now, plus anyone still connected to the room (for a
 * moment after they finish), by name. The order never changes with a candidate's status, so
 * tiles do not jump around while examiners watch; status shows on the tile instead. */
export function roomTiles(rows: SittingRow[], connected: Set<string>): RoomTile[] {
  return rows
    .filter((r) => RUNNING.has(r.state) || connected.has(r.session_id))
    .map((row) => ({ row, inRoom: connected.has(row.session_id) }))
    .sort((a, b) => a.row.candidate_name.localeCompare(b.row.candidate_name) || a.row.code.localeCompare(b.row.code));
}
