"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, ErrorText, Logo } from "@/components/ui";
import { api, setCsrf, type Session } from "@/lib/api";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const s = await api<Session>("/api/auth/login", {
        method: "POST",
        body: { email, password },
      });
      setCsrf(s.csrf_token);
      router.replace("/dashboard");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-screen lg:grid-cols-[1.1fr_1fr]">
      <section className="relative hidden overflow-hidden bg-ink p-12 text-paper lg:flex lg:flex-col lg:justify-between">
        <Logo className="text-paper" />
        <div className="max-w-md">
          <p className="font-display text-4xl leading-tight">
            Observe behaviour.
            <br />
            Present evidence.
            <br />
            <em className="text-[#9cc7c2]">Let people decide.</em>
          </p>
          <p className="mt-6 text-sm leading-relaxed text-paper/70">
            Every signal in Candor is labelled as measured, AI-interpreted or human-judged.
            Nothing here rejects a candidate on its own.
          </p>
        </div>
        <ul className="flex gap-3 text-[0.6875rem] font-semibold uppercase tracking-wider">
          <li className="rounded bg-measured px-2 py-1">◆ Measured</li>
          <li className="rounded bg-ai px-2 py-1">◇ AI interpretation</li>
          <li className="rounded bg-human px-2 py-1">● Human judgment</li>
        </ul>
      </section>

      <section className="flex items-center justify-center p-6">
        <form onSubmit={submit} className="w-full max-w-sm space-y-5" noValidate>
          <Logo className="lg:hidden" />
          <div>
            <h1 className="font-display text-3xl">Sign in</h1>
            <p className="mt-1 text-sm text-muted">For HR teams and interviewers.</p>
          </div>
          <div>
            <label className="label" htmlFor="email">
              Work email
            </label>
            <input
              id="email"
              className="field"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div>
            <label className="label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              className="field"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <ErrorText>{error}</ErrorText>
          <Button type="submit" busy={busy} className="w-full">
            Sign in
          </Button>
          <p className="text-xs leading-relaxed text-muted">
            Candidates don’t need an account. They join from the private link in their
            invitation.
          </p>
        </form>
      </section>
    </main>
  );
}
