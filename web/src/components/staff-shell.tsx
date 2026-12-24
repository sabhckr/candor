"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { cx, Logo } from "@/components/ui";
import { api, setCsrf } from "@/lib/api";
import { canManageHiring, StaffSessionProvider, useStaffSession } from "@/lib/staff-session";

const ROLE_LABEL = { org_admin: "Admin", hr_manager: "HR", interviewer: "Interviewer" } as const;

function Shell({ children }: { children: ReactNode }) {
  const s = useStaffSession();
  const path = usePathname();
  const router = useRouter();
  const nav = [
    { href: "/dashboard", label: "Interviews", match: (p: string) => p === "/dashboard" || p.startsWith("/dashboard/interviews") || p.startsWith("/dashboard/live") },
    // The question bank holds correct answers, so only HR and admins get these two.
    ...(canManageHiring(s)
      ? [
          { href: "/dashboard/exams", label: "Exams", match: (p: string) => p.startsWith("/dashboard/exams") },
          { href: "/dashboard/questions", label: "Question bank", match: (p: string) => p.startsWith("/dashboard/questions") },
        ]
      : []),
    { href: "/dashboard/jobs", label: "Roles & rubrics", match: (p: string) => p.startsWith("/dashboard/jobs") },
    { href: "/dashboard/settings/categories", label: "Observation categories", match: (p: string) => p.startsWith("/dashboard/settings") },
  ];

  async function signOut() {
    await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setCsrf(null);
    router.replace("/login");
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-20 border-b border-line bg-paper/90 backdrop-blur">
        {/* One row on a laptop. On a narrow window it wraps rather than running off the
            side, and the links scroll sideways if even the wrapped row is too tight, so
            every one of them stays reachable. */}
        <div className="mx-auto flex min-h-14 max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-5 py-2 sm:h-14 sm:flex-nowrap sm:gap-8 sm:py-0">
          <Link href="/dashboard" aria-label="Candor home">
            <Logo />
          </Link>
          <nav aria-label="Main" className="order-last -mx-5 flex w-screen max-w-[calc(100%+2.5rem)] gap-1 overflow-x-auto px-5 sm:order-none sm:mx-0 sm:w-auto sm:max-w-none sm:overflow-visible sm:px-0">
            {nav.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                aria-current={n.match(path) ? "page" : undefined}
                className={cx(
                  "shrink-0 rounded-lg px-3 py-1.5 text-sm",
                  n.match(path) ? "bg-surface font-medium text-ink shadow-[var(--shadow-card)]" : "text-ink-2 hover:bg-sunken",
                )}
              >
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3 text-sm">
            <span className="hidden text-right leading-tight sm:block">
              <span className="block font-medium">{s.user.full_name}</span>
              <span className="block text-xs text-muted">
                {ROLE_LABEL[s.user.role]} · {s.org.name}
              </span>
            </span>
            <button onClick={signOut} className="rounded-lg px-2.5 py-1.5 text-ink-2 hover:bg-sunken">
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className={cx("mx-auto w-full flex-1 px-5 py-8", path.startsWith("/dashboard/live") ? "max-w-[100rem]" : "max-w-6xl")}>{children}</main>
    </div>
  );
}

export function StaffShell({ children }: { children: ReactNode }) {
  return (
    <StaffSessionProvider>
      <Shell>{children}</Shell>
    </StaffSessionProvider>
  );
}
