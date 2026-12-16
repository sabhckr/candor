import Link from "next/link";
import type { ReactNode } from "react";
import { cx, Logo } from "@/components/ui";

export const STEPS = ["Welcome", "Monitoring agreement", "Device check", "Waiting room"] as const;

export function CandidateFrame({
  org,
  step,
  children,
  showPrivacyLink = true,
  wide = false,
  steps = STEPS,
}: {
  org?: string;
  step?: number;
  children: ReactNode;
  showPrivacyLink?: boolean;
  wide?: boolean;
  /** Step names for the progress bar (an exam has its own). */
  steps?: readonly string[];
}) {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-line bg-paper">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between px-5">
          <span className="flex items-center gap-3">
            <Logo />
            {org && <span className="border-l border-line pl-3 text-sm text-ink-2">for {org}</span>}
          </span>
          {showPrivacyLink && (
            <Link href="/join/privacy" className="text-sm text-accent hover:underline">
              Your privacy
            </Link>
          )}
        </div>
      </header>
      {step !== undefined && (
        <nav aria-label="Progress" className="mx-auto w-full max-w-3xl px-5 pt-6">
          <ol className="grid gap-2" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
            {steps.map((s, i) => (
              <li key={s} aria-current={i === step ? "step" : undefined}>
                <span className={cx("block h-1 rounded-full", i < step ? "bg-accent" : i === step ? "bg-accent/60" : "bg-line")} />
                <span className={cx("mt-1.5 block text-xs", i === step ? "font-medium text-ink" : "text-muted")}>
                  <span className="sr-only">{i < step ? "Completed: " : i === step ? "Current: " : ""}</span>
                  {s}
                </span>
              </li>
            ))}
          </ol>
        </nav>
      )}
      <main className={cx("mx-auto w-full flex-1 px-5 py-8", wide ? "max-w-5xl" : "max-w-3xl")}>{children}</main>
      <footer className="mx-auto w-full max-w-3xl px-5 pb-8 text-xs leading-relaxed text-muted">
        Candor presents observations to interviewers. It never makes hiring decisions, and
        nothing it measures is treated as proof of anything about you.
      </footer>
    </div>
  );
}
