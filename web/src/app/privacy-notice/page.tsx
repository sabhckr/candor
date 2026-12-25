"use client";

import { useEffect, useState } from "react";
import { AgreementText, PrivacyNoticeSections } from "@/components/candidate/agreement";
import { CandidateFrame } from "@/components/candidate/frame";
import { ErrorText } from "@/components/ui";
import { api, ApiError, type Notice, type NoticeBody } from "@/lib/api";

/** The complete privacy notice. Readable by anyone; with a candidate session it also shows
 * the hiring organisation's name and retention period. */
export default function PrivacyNoticePage() {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<Notice>("/api/candidate/notice")
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) return api<Notice>("/api/public/privacy-notice");
        throw e;
      })
      .then(setNotice)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load the notice"));
  }, []);

  if (!notice) {
    return (
      <CandidateFrame showPrivacyLink={false}>
        {error ? <ErrorText>{error}</ErrorText> : <p className="text-sm text-muted">Loading…</p>}
      </CandidateFrame>
    );
  }
  const body = notice.body as unknown as NoticeBody;
  return (
    <CandidateFrame org={notice.org_name ?? undefined} showPrivacyLink={false}>
      <p className="eyebrow">Privacy notice · version {notice.version}</p>
      <h1 className="mt-2 font-display text-4xl leading-tight">Interview privacy notice</h1>
      <p className="mt-3 text-lg text-ink-2">
        How your data is handled when you interview{notice.org_name ? ` with ${notice.org_name}` : ""} using
        Candor. The first part is the monitoring agreement exactly as candidates see it; the
        second part gives the full detail.
      </p>
      <nav aria-label="On this page" className="mt-5 flex gap-4 text-sm">
        <a href="#agreement" className="text-accent underline">The agreement</a>
        <a href="#details" className="text-accent underline">Full details</a>
      </nav>

      <section id="agreement" className="mt-10 space-y-4" aria-labelledby="agreement-h">
        <h2 id="agreement-h" className="font-display text-3xl">{body.title}</h2>
        <p className="text-ink-2">{body.summary}</p>
        <AgreementText body={body} orgName={notice.org_name} retentionDays={notice.retention_days} headingLevel={3} linkToFullNotice={false} />
      </section>

      <section id="details" className="mt-12 space-y-6 border-t border-line pt-10" aria-labelledby="details-h">
        <h2 id="details-h" className="font-display text-3xl">Full details</h2>
        <PrivacyNoticeSections body={body} />
      </section>

      {/* The checksum is one unbroken run of 64 characters, which is wider than a phone and
          pushes the whole page sideways unless it is allowed to break anywhere. */}
      <p className="mt-10 break-all text-xs text-muted tabular">
        Version {notice.version} · SHA-256 {notice.sha256}
      </p>
    </CandidateFrame>
  );
}
