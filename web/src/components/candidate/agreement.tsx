import Link from "next/link";
import type { NoticeBody } from "@/lib/api";

/** The consolidated monitoring agreement. Rendered identically to candidates (before they
 * decide) and on the public privacy-notice page, so there is one source of wording. */
export function AgreementText({
  body,
  orgName,
  retentionDays,
  headingLevel = 2,
  linkToFullNotice = true,
  required,
  exam = false,
}: {
  body: NoticeBody;
  /** The categories this interview needs. Without it (the public notice) every category is
   * listed and setup checks are marked as used only when an interview lists them. */
  required?: string[];
  orgName?: string | null;
  retentionDays?: number | null;
  headingLevel?: 2 | 3;
  linkToFullNotice?: boolean;
  /** A written exam: its own "never" and "limits" lists replace the interview ones. */
  exam?: boolean;
}) {
  const H = `h${headingLevel}` as "h2" | "h3";
  const hClass = "font-display text-2xl";
  const shown = required ? body.categories.filter((c) => required.includes(c.key)) : body.categories;
  return (
    <div className="space-y-8">
      <section aria-labelledby="ag-what" className="space-y-3">
        <H id="ag-what" className={hClass}>{exam ? "What is recorded, and why" : "What is monitored, and why"}</H>
        <ol className="card divide-y divide-line">
          {shown.map((c, i) => (
            <li key={c.key} className="grid gap-1 p-4 sm:grid-cols-[1.5rem_1fr]">
              <span aria-hidden="true" className="text-sm text-muted tabular">{i + 1}.</span>
              <div>
                <p className="font-medium">
                  {c.title}
                  {c.exam && !required && (
                    <span className="ml-2 rounded-full border border-line-strong px-2 py-0.5 align-middle text-xs font-normal text-muted">
                      Written exams only, when the exam lists it
                    </span>
                  )}
                  {c.setup_check && (
                    <span className="ml-2 rounded-full border border-line-strong px-2 py-0.5 align-middle text-xs font-normal text-muted">
                      {required ? "Setup check for this interview" : "Only when an interview lists it"}
                    </span>
                  )}
                </p>
                <p className="mt-1 text-sm text-ink-2">{c.what}</p>
                <p className="mt-1 text-sm text-ink-2">
                  <span className="text-muted">Why: </span>
                  {c.purpose}
                </p>
                {c.key === "app_check" && body.app_check_list && <AppList list={body.app_check_list} />}
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="ag-never" className="rounded-xl bg-accent-soft/60 p-5 text-accent-strong">
        <H id="ag-never" className="font-display text-xl">What Candor never does</H>
        <ul className="mt-3 space-y-2 text-sm">
          {(exam ? body.exam_never : body.never).map((p) => (
            <li key={p} className="flex gap-2">
              <span aria-hidden="true">—</span>
              <span>{p}</span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="ag-limits" className="space-y-2">
        <H id="ag-limits" className="font-display text-xl">Limits of the measurements</H>
        <ul className="space-y-1 text-sm text-ink-2">
          {(exam ? body.exam_limits : body.limits).map((l) => <li key={l}>• {l}</li>)}
        </ul>
      </section>

      <dl className="grid gap-5 sm:grid-cols-2">
        <div>
          <dt className="eyebrow">Who can see it</dt>
          <dd className="mt-1.5 text-sm text-ink-2">{body.access}</dd>
        </div>
        <div>
          <dt className="eyebrow">How long it is kept</dt>
          <dd className="mt-1.5 text-sm text-ink-2">
            {retentionDays != null && (
              <strong className="font-semibold text-ink">
                {retentionDays} days after the interview{orgName ? ` (${orgName}’s retention period)` : ""}.{" "}
              </strong>
            )}
            {body.retention}
          </dd>
        </div>
      </dl>

      <section aria-labelledby="ag-rights" className="space-y-2">
        <H id="ag-rights" className="font-display text-xl">Your rights</H>
        <ul className="space-y-1 text-sm text-ink-2">
          {body.rights.map((r) => <li key={r}>• {r}</li>)}
        </ul>
        {linkToFullNotice && <p className="text-sm">
          <Link href="/privacy-notice" target="_blank" className="text-accent underline underline-offset-2">
            Read the complete privacy notice
          </Link>
          <span className="text-muted"> (opens in a new tab)</span>
        </p>}
      </section>

      <section aria-labelledby="ag-alt" className="space-y-2">
        <H id="ag-alt" className="font-display text-xl">If you’d rather not be monitored</H>
        <p className="text-sm text-ink-2">{body.alternative}</p>
      </section>
    </div>
  );
}

export function PrivacyNoticeSections({ body }: { body: NoticeBody }) {
  return (
    <div className="space-y-6">
      {body.privacy_notice.map((s) => (
        <section key={s.heading} className="space-y-2">
          <h3 className="font-display text-xl">{s.heading}</h3>
          {s.body.map((p) => (
            <p key={p} className="text-sm leading-relaxed text-ink-2">{p}</p>
          ))}
        </section>
      ))}
    </div>
  );
}

function AppList({ list }: { list: NonNullable<NoticeBody["app_check_list"]> }) {
  return (
    <details className="mt-2 rounded-lg border border-line bg-sunken/40 p-3 text-sm">
      <summary className="cursor-pointer font-medium">The published app list (version {list.version})</summary>
      <dl className="mt-2 space-y-2">
        {list.groups.map((g) => (
          <div key={g.category}>
            <dt className="text-muted">{g.category}</dt>
            <dd className="text-ink-2">{g.apps.join(", ")}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-muted">
        Matched by program name only. Many people run these for ordinary reasons; a match is
        shown to interviewers as a fact, never a judgement.
      </p>
    </details>
  );
}
