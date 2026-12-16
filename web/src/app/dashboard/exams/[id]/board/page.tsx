import { ExamBoard } from "@/components/exam/board";

// Client-rendered behind the staff session check; see app/dashboard/layout.tsx.
export const instant = false;

export default function Page() {
  return <ExamBoard />;
}
