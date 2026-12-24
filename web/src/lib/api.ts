/**
 * Typed client for the Candor API. Types are generated from the backend's OpenAPI
 * schema (scripts/gen-api-types.sh), so a backend change that breaks the UI fails
 * `npm run typecheck`.
 */
import type { components } from "./api-schema";

export type Schemas = components["schemas"];
export type Session = Schemas["SessionOut"];
export type Job = Schemas["JobOut"];
export type Candidate = Schemas["CandidateOut"];
export type Staff = Schemas["UserOut"];
export type InterviewSummary = Schemas["InterviewSummaryOut"];
export type InterviewDetail = Schemas["InterviewDetailOut"];
export type Portal = Schemas["CandidatePortalOut"];
export type Notice = Schemas["NoticeOut"];
export type Privacy = Schemas["PrivacyOut"];
export type DeviceCheckIn = Schemas["DeviceCheckIn"];
export type AuditEvent = Schemas["AuditEventOut"];
export type InterviewStatus = Schemas["InterviewStatus"];
export type InterviewMode = Schemas["InterviewMode"];

/** Shape of `NoticeOut.body` (stored as JSON, so not described by OpenAPI). */
export interface NoticeCategory {
  key: string;
  title: string;
  what: string;
  purpose: string;
  /** Off unless HR enables it for the interview; then it is part of the agreement. */
  setup_check?: boolean;
  /** A category of a written exam; never part of an interview's agreement. */
  exam?: boolean;
}

export type SetupCheck = Schemas["SetupChecksIn"]["setup_checks"][number];
export type Companions = Schemas["CompanionsOut"];
export type Question = Schemas["QuestionOut"];
export type QuestionIn = Schemas["QuestionIn"];
export type TopicCount = Schemas["TopicOut"];
export type QuestionImport = Schemas["QuestionImportOut"];
export type Exam = Schemas["ExamOut"];
export type ExamSummary = Schemas["ExamSummaryOut"];
export type ExamIn = Schemas["ExamIn"];
export type Safeguards = Schemas["Safeguards"];
export type Difficulty = Schemas["Difficulty"];
export type QuestionKind = Schemas["QuestionKind"];
export type ExamPortal = Schemas["ExamPortalOut"];
export type ExamPaper = Schemas["PaperOut"];
export type SittingRow = Schemas["SittingRowOut"];
export type ExamReport = Schemas["ReportOut"];
export type ExamEventRow = Schemas["EventOut"];
export type CandidateImport = Schemas["CandidateImportOut"];
export type CompanionStatus = Schemas["CompanionStatusOut"];

export interface PrivacySection {
  heading: string;
  body: string[];
}

export interface NoticeBody {
  format: "consolidated";
  title: string;
  summary: string;
  exam_title: string;
  exam_summary: string;
  exam_never: string[];
  exam_limits: string[];
  categories: NoticeCategory[];
  app_check_list?: { version: string; groups: { category: string; apps: string[] }[] };
  never: string[];
  limits: string[];
  access: string;
  retention: string;
  rights: string[];
  alternative: string;
  privacy_notice: PrivacySection[];
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

let csrfToken: string | null = null;

export function setCsrf(token: string | null) {
  csrfToken = token;
}

function messageFrom(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const d = (body as { detail: unknown }).detail;
    if (typeof d === "string") return d;
    if (Array.isArray(d) && d[0] && typeof d[0] === "object" && "msg" in d[0]) {
      const first = d[0] as { msg: string; loc?: unknown[] };
      const field = first.loc?.slice(1).join(".");
      return field ? `${field}: ${first.msg}` : first.msg;
    }
  }
  return status >= 500 ? "Something went wrong on our side. Please try again." : "Request failed";
}

export async function api<T>(
  path: string,
  init: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    /** Let the request finish even if the page is being hidden or closed. */
    keepalive?: boolean;
  } = {},
): Promise<T> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && csrfToken) headers["X-CSRF-Token"] = csrfToken;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: "same-origin",
      cache: "no-store",
      ...(init.keepalive ? { keepalive: true } : {}),
    });
  } catch {
    throw new ApiError(0, "Can't reach Candor. Check your connection and try again.");
  }
  if (res.status === 204) return undefined as T;
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, messageFrom(body, res.status));
  return body as T;
}

/** Send an image (the identity photo, a snapshot) as the raw request body. */
export async function apiBlob<T>(path: string, blob: Blob): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", "Content-Type": blob.type || "image/jpeg" };
  if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
  let res: Response;
  try {
    res = await fetch(path, { method: "POST", headers, body: blob, credentials: "same-origin", cache: "no-store" });
  } catch {
    throw new ApiError(0, "Can't reach Candor. Check your connection and try again.");
  }
  if (res.status === 204) return undefined as T;
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, messageFrom(body, res.status));
  return body as T;
}
