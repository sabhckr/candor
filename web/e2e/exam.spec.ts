import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

/**
 * The written-exam journey in a real browser: HR builds an exam and adds a candidate; the
 * candidate opens the link, agrees, passes the device check, starts, answers, is shown the
 * copy-block and full-screen notices, and submits; HR sees the marked report.
 *
 * It also checks the two promises that only a browser test can: nothing is sent to a
 * monitoring endpoint before Start, and nothing after the exam was received.
 *
 * STATUS: written with Phase 8 but NOT YET RUN. The machine it was written on could not
 * start a browser. Run it once (`npm run e2e -- exam`) and fix any selector that is off
 * before relying on it. Email approval, the identity photo and screen sharing are covered
 * at the API in backend/tests/test_exam_sittings.py and are not exercised here.
 */

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;
const MONITORING = /\/api\/candidate\/exam\/(events|heartbeat|snapshots|answers)|\/api\/ws\/exam/;

test.skip(!PASSWORD, "set CANDOR_DEV_PASSWORD (see backend/.env) to run e2e tests");

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(HR_EMAIL);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Interviews" })).toBeVisible();
}

/** Staff API calls from the signed-in page's cookie jar, with the CSRF header. */
async function staffApi(page: Page) {
  const request: APIRequestContext = page.request;
  const origin = new URL(page.url()).origin;
  const me = await (await request.get("/api/auth/me")).json();
  const headers = { "x-csrf-token": me.csrf_token as string, origin };
  const post = async (url: string, data?: unknown) => {
    const r = await request.post(url, { data, headers });
    expect(r.ok(), `${url} -> ${r.status()} ${await r.text()}`).toBeTruthy();
    return r.json();
  };
  return { post };
}

test("a candidate takes a written exam and HR sees the marked report", async ({ browser }) => {
  const stamp = Date.now();
  const hrContext = await browser.newContext();
  const hr = await hrContext.newPage();
  await signIn(hr);
  const api = await staffApi(hr);

  // --- HR: questions, exam, candidate, private link ----------------------------------
  const job = await api.post("/api/jobs", { title: `E2E exam role ${stamp}` });
  const questionIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const q = await api.post("/api/questions", {
      topic: `e2e-${stamp}`,
      stem: `E2E question ${i + 1}: which option is right?`,
      options: ["The right one", "A wrong one", "Another wrong one"],
      correct_index: 0,
    });
    questionIds.push(q.id);
  }
  const exam = await api.post("/api/exams", {
    title: `E2E exam ${stamp}`,
    job_id: job.id,
    duration_minutes: 10,
    question_ids: questionIds,
    safeguards: { email_approval: false, fullscreen: true, copy_block: true, watermark: true },
  });
  const cand = await api.post("/api/candidates", { full_name: `Exam Candidate ${stamp}`, email: `exam-${stamp}@example.com` });
  await api.post(`/api/exams/${exam.id}/assign`, { candidate_ids: [cand.id], send_invitations: false });

  await hr.goto(`/dashboard/exams/${exam.id}/board`);
  await expect(hr.getByText("Awaiting consent")).toBeVisible();
  await hr.getByRole("button", { name: "Copy a link" }).click();
  const link = await hr.getByLabel("Private link").inputValue();
  expect(link).toMatch(/\/join#[\w-]{40,}$/);

  // --- Candidate ----------------------------------------------------------------------
  const candContext = await browser.newContext();
  const page = await candContext.newPage();
  const monitoring: string[] = [];
  page.on("request", (r) => {
    if (MONITORING.test(r.url())) monitoring.push(new URL(r.url()).pathname);
  });
  // Only the exam's own socket. The dev server has its own for hot reload, which is not
  // monitoring and must not count.
  page.on("websocket", (ws) => {
    if (MONITORING.test(ws.url())) monitoring.push(new URL(ws.url()).pathname);
  });

  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await expect(page.getByRole("heading", { name: /^Hello Exam Candidate/ })).toBeVisible();
  expect(page.url()).not.toContain("#");
  await page.getByRole("button", { name: "Read the conditions" }).click();

  await expect(page.getByRole("heading", { name: "Exam monitoring agreement" })).toBeVisible();
  // Exactly the safeguards switched on, and none of the interview categories.
  for (const shown of ["Exam activity record", "Full-screen exam", "Copy and paste blocked in the exam", "Watermark"]) {
    await expect(page.getByText(shown, { exact: true })).toBeVisible();
  }
  for (const absent of ["Live camera video", "Camera snapshots", "Screen sharing during the exam", "Email approval", "Identity photo"]) {
    await expect(page.getByText(absent, { exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: "DECLINE & EXIT" })).toBeVisible();
  await page.getByRole("button", { name: "AGREE & CONTINUE" }).click();

  await expect(page.getByRole("heading", { name: "Device check" })).toBeVisible();
  await expect(page.getByText("Your camera and microphone are not used.")).toBeVisible();
  await page.getByRole("button", { name: "Run the check" }).click();

  await expect(page.getByRole("heading", { name: "Ready to start" })).toBeVisible();
  // Gate: agreed and checked, but Start not pressed. Nothing has gone to a monitoring endpoint.
  expect(monitoring).toEqual([]);

  await page.getByRole("button", { name: "Start exam" }).click();
  await expect(page.getByText(/Monitoring active:/)).toBeVisible();
  await expect(page.getByRole("timer")).toContainText(/0?9:\d\d|10:00/);
  await expect(page.getByText("Question 1 of 3")).toBeVisible();

  // Answer the first two; the third stays unanswered. Choosing an answer moves on by
  // itself, so there is no Next to press between them.
  await page.getByRole("radio", { name: "The right one" }).check();
  await expect(page.getByText("✓ Saved")).toBeVisible();
  await expect(page.getByText("Question 2 of 3")).toBeVisible();
  await page.getByRole("radio", { name: "A wrong one" }).check();
  await expect(page.getByText("✓ Saved")).toBeVisible();
  await expect(page.getByText("Question 3 of 3")).toBeVisible();

  // A refresh loses nothing.
  await page.reload();
  await expect(page.getByText("2 answered · 1 left")).toBeVisible();

  // Copying inside the exam page is blocked, with a gentle notice.
  await page.getByRole("heading", { level: 2 }).first().click({ button: "right" });
  await expect(page.getByText(/switched off inside the exam page/)).toBeVisible();

  // Submitting lists what is unanswered.
  await page.getByRole("button", { name: "Submit exam" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("You have not answered question");
  await dialog.getByRole("button", { name: "Submit exam" }).click();
  await expect(page.getByRole("heading", { name: "Your exam was received" })).toBeVisible();
  await expect(page.getByText(/All monitoring for this exam has stopped/)).toBeVisible();
  // The score is not shown to the candidate.
  await expect(page.getByText(/%|marks/)).toHaveCount(0);

  // After the end, nothing more goes to a monitoring endpoint.
  const before = monitoring.length;
  await page.waitForTimeout(15_000);
  expect(monitoring.length).toBe(before);

  // --- HR: the marked report ------------------------------------------------------------
  await hr.reload();
  await expect(hr.getByText("Completed")).toBeVisible();
  await hr.getByRole("link", { name: `Exam Candidate ${stamp}` }).click();
  await expect(hr.getByRole("heading", { name: "Overall result" })).toBeVisible();
  await expect(hr.getByRole("paragraph").filter({ hasText: "33.33%" })).toBeVisible();
  await expect(hr.getByText(/Below pass mark/).first()).toBeVisible();
  await expect(hr.getByText("Decision: Waiting for HR")).toBeVisible();
  await expect(hr.getByText("Right-click menu blocked")).toBeVisible();
  const text = (await hr.locator("main").innerText()).toLowerCase();
  for (const word of ["cheat", "suspicious", "failed", "rejected"]) expect(text).not.toContain(word);

  await hrContext.close();
  await candContext.close();
});
