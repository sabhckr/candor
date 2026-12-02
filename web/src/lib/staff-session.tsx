"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, setCsrf, type Session } from "./api";

const Ctx = createContext<Session | null>(null);

export function StaffSessionProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<Session>("/api/auth/me")
      .then((s) => {
        if (!live) return;
        setCsrf(s.csrf_token);
        setSession(s);
      })
      .catch((e: unknown) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) router.replace("/login");
        else setError(e instanceof Error ? e.message : "Could not load your session");
      });
    return () => {
      live = false;
    };
  }, [router]);

  if (error) {
    return (
      <div className="grid min-h-screen place-items-center p-8 text-center text-sm text-danger">
        {error}
      </div>
    );
  }
  if (!session) {
    return (
      <div className="grid min-h-screen place-items-center text-sm text-muted" aria-busy="true">
        Loading…
      </div>
    );
  }
  return <Ctx.Provider value={session}>{children}</Ctx.Provider>;
}

export function useStaffSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("useStaffSession outside StaffSessionProvider");
  return s;
}

export function canManageHiring(s: Session) {
  return s.user.role === "org_admin" || s.user.role === "hr_manager";
}
