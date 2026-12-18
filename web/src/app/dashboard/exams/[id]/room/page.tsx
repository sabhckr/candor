import { LiveRoom } from "@/components/exam/live-room";

// Client-rendered behind the staff session check; see app/dashboard/layout.tsx.
export const instant = false;

export default function Page() {
  return <LiveRoom />;
}
