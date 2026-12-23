import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { InterviewMode, InterviewStatus } from "@/lib/api";

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(" ");
}

/** The Candor mark: an open lens with an off-centre point, "observe, don't conclude". */
export function Logo({ className = "", withWord = true }: { className?: string; withWord?: boolean }) {
  return (
    <span className={cx("inline-flex items-center gap-2 text-ink", className)}>
      <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="14.5" cy="10" r="3" fill="var(--color-accent)" />
      </svg>
      {withWord && (
        <span className="font-display text-[1.35rem] leading-none tracking-tight">Candor</span>
      )}
    </span>
  );
}

type Variant = "primary" | "secondary" | "ghost" | "danger";

export function Button({
  variant = "primary",
  busy = false,
  className,
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  const styles: Record<Variant, string> = {
    primary: "bg-accent text-white hover:bg-accent-strong border border-accent",
    secondary: "bg-surface text-ink border border-line-strong hover:bg-sunken",
    ghost: "bg-transparent text-ink-2 border border-transparent hover:bg-sunken",
    danger: "bg-surface text-danger border border-line-strong hover:bg-danger-soft",
  };
  return (
    <button
      {...rest}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cx(
        "inline-flex items-center justify-center gap-2 rounded-[10px] px-4 py-2 text-sm font-medium",
        "transition-colors disabled:cursor-not-allowed disabled:opacity-55",
        styles[variant],
        className,
      )}
    >
      {busy && <Spinner />}
      {children}
    </button>
  );
}

export function Spinner({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        "inline-block size-3.5 animate-spin rounded-full border-[1.5px] border-current border-r-transparent",
        className,
      )}
    />
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
      {children}
    </p>
  );
}

type Tone = "neutral" | "ok" | "warn" | "danger" | "accent" | "info";

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  const tones: Record<Tone, string> = {
    neutral: "bg-sunken text-ink-2",
    ok: "bg-ok-soft text-ok",
    warn: "bg-warn-soft text-warn",
    danger: "bg-danger-soft text-danger",
    accent: "bg-accent-soft text-accent-strong",
    info: "bg-measured-soft text-measured",
  };
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

const STATUS: Record<InterviewStatus, { label: string; tone: Tone }> = {
  scheduled: { label: "Not invited yet", tone: "neutral" },
  invited: { label: "Invited", tone: "info" },
  consent_declined: { label: "Alternative needed", tone: "warn" },
  ready: { label: "Ready", tone: "ok" },
  in_progress: { label: "In progress", tone: "accent" },
  completed: { label: "Completed", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

export function StatusBadge({ status }: { status: InterviewStatus }) {
  const s = STATUS[status];
  return (
    <Badge tone={s.tone}>
      <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
      {s.label}
    </Badge>
  );
}

export const MODE_LABEL: Record<InterviewMode, string> = {
  monitored: "Monitored video",
  standard: "Video only",
  alternative: "Alternative arrangement",
};

/**
 * Provenance marks every piece of evidence with where it came from.
 * This is the product's core visual contract (see docs/ARCHITECTURE.md §9).
 */
export function Provenance({ kind }: { kind: "measured" | "ai" | "human" }) {
  const map = {
    measured: { label: "Measured", cls: "bg-measured-soft text-measured", glyph: "◆" },
    ai: { label: "AI interpretation", cls: "bg-ai-soft text-ai", glyph: "◇" },
    human: { label: "Human judgment", cls: "bg-human-soft text-human", glyph: "●" },
  }[kind];
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded px-1.5 py-px text-[0.6875rem] font-semibold uppercase tracking-wide",
        map.cls,
      )}
    >
      <span aria-hidden="true">{map.glyph}</span>
      {map.label}
    </span>
  );
}

/** Marks functionality that is not implemented in this build. Never hide this. */
export function NotYetBuilt({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-line-strong bg-sunken/60 px-4 py-3 text-sm">
      <p className="font-medium text-ink-2">
        <span className="mr-2 rounded bg-ink px-1.5 py-px text-[0.625rem] font-semibold uppercase tracking-wider text-paper">
          Not in this build
        </span>
        {title}
      </p>
      <p className="mt-1 text-muted">{children}</p>
    </div>
  );
}

export function formatWhen(iso: string, opts: Intl.DateTimeFormatOptions = {}) {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    ...opts,
  }).format(new Date(iso));
}

/** Only the time, with seconds: for lists of events within one day. */
export function formatClock(iso: string) {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(iso));
}

export function relativeFromNow(iso: string) {
  const diff = new Date(iso).getTime() - Date.now();
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const mins = Math.round(diff / 60000);
  if (Math.abs(mins) < 60) return rtf.format(mins, "minute");
  const hours = Math.round(mins / 60);
  if (Math.abs(hours) < 48) return rtf.format(hours, "hour");
  return rtf.format(Math.round(hours / 24), "day");
}
