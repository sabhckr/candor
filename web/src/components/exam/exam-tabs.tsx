"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "@/components/ui";

/** One row of tabs on every page of an exam, so settings, the board and the live room are
 * always one click apart. The live room appears only for exams that use it. */
export function ExamTabs({ id, groupRoom }: { id: string; groupRoom: boolean }) {
  const path = usePathname();
  const tabs = [
    { href: `/dashboard/exams/${id}`, label: "Settings", on: path === `/dashboard/exams/${id}` },
    { href: `/dashboard/exams/${id}/board`, label: "Candidates and live board", on: path.endsWith("/board") },
    ...(groupRoom ? [{ href: `/dashboard/exams/${id}/room`, label: "Live exam room", on: path.endsWith("/room") }] : []),
  ];
  return (
    <nav aria-label="This exam" className="-mb-px flex flex-wrap gap-1 border-b border-line">
      {tabs.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={t.on ? "page" : undefined}
          className={cx(
            "relative rounded-t-lg px-3 py-2 text-sm transition-colors",
            t.on ? "font-medium text-ink after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-accent" : "text-ink-2 hover:bg-sunken hover:text-ink",
          )}
        >
          {t.label === "Live exam room" && <span className="live-dot mr-1.5 inline-block size-1.5 rounded-full bg-danger align-middle" aria-hidden="true" />}
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
