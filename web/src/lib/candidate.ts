"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, setCsrf, type Portal } from "./api";

let pendingExchange: Promise<unknown> | null = null;

export type PortalState =
  | { kind: "loading" }
  | { kind: "invalid"; message: string }
  | { kind: "ready"; portal: Portal };

/**
 * Exchanges the invitation token (carried in the URL fragment, which browsers never send
 * to servers or in Referer headers) for an HttpOnly session cookie, then strips it from
 * the address bar and history.
 */
export function useCandidatePortal() {
  const [state, setState] = useState<PortalState>({ kind: "loading" });

  const refresh = useCallback(async () => {
    try {
      const portal = await api<Portal>("/api/candidate/me");
      setCsrf(portal.csrf_token);
      setState({ kind: "ready", portal });
      return portal;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setState({
          kind: "invalid",
          message:
            "This page needs the private link from your interview invitation. If you used it already, it may have expired or the interview may have been changed.",
        });
      } else {
        // A temporary failure (server busy, network blip) must not throw the candidate out
        // of a page that was working: keep what they have and let the next poll retry.
        setState((s) =>
          s.kind === "ready" ? s : { kind: "invalid", message: e instanceof Error ? e.message : "Something went wrong" },
        );
      }
      return null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const token = window.location.hash.slice(1);
      if (token) {
        window.history.replaceState(null, "", window.location.pathname);
        // Shared across effect re-runs (React dev double-invokes effects), so the second
        // run waits for the exchange the first one started instead of racing it.
        pendingExchange = api("/api/candidate/session", { method: "POST", body: { token } });
      }
      if (pendingExchange) {
        try {
          await pendingExchange;
        } catch (e) {
          if (!cancelled) {
            setState({
              kind: "invalid",
              message:
                e instanceof ApiError && e.status === 404
                  ? "This invitation link isn’t valid any more. It may have expired or been replaced by a newer link. Please contact the person who invited you."
                  : e instanceof Error
                    ? e.message
                    : "Something went wrong",
            });
          }
          return;
        }
      }
      if (!cancelled) await refresh();
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  return { state, refresh };
}
