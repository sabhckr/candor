import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

/**
 * Written-answer questions in a real browser: HR builds an exam with one choice question
 * and one written question; the candidate types an answer, sees the word count and the
 * limit, and hands in; HR finds the sitting "Awaiting marking", reads the answer with its
 * mark scheme, awards the marks, and only then does a pass label appear.
 *
 * The promise this checks, which only a browser test can: a written answer survives a
 * refresh, and the mark scheme never reaches the candidate's page.
 *
 * STATUS: written with the feature but NOT YET RUN — the machine it was written on had no
 * dev password set, so no stack to run against. Run it once
 * (`CANDOR_DEV_PASSWORD=… npm run e2e -- exam-written`) and fix any selector that is off
 * before relying on it. The same caveat as exam.spec.ts.
 */

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;
const MARK_SCHEME = "Look for: the query and the data are sent to the database apart.";

test.skip(!PASSWORD, "set CANDOR_DEV_PASSWORD (see backend/.env) to run e2e tests");

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(HR_EMAIL);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Interviews" })).toBeVisible();
}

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

test("a candidate writes an answer and a person marks it", async ({ browser }) => {
  const stamp = Date.now();
  const hrContext = await browser.newContext();
  const hr = await hrContext.newPage();
  await signIn(hr);
  const api = await staffApi(hr);

  // --- HR: one choice question and one written one -------------------------------------
  const job = await api.post("/api/jobs", { title: `E2E written role ${stamp}` });
  const choice = await api.post("/api/questions", {
    topic: `e2e-written-${stamp}`,
    stem: "E2E: which option is right?",
    options: ["The right one", "A wrong one"],
    correct_index: 0,
    marks: 2,
  });
  const written = await api.post("/api/questions", {
    topic: `e2e-written-${stamp}`,
    kind: "written",
    stem: "E2E: explain, in your own words, what a prepared statement does.",
    guidance: MARK_SCHEME,
    max_words: 40,
    marks: 5,
  });
  const exam = await api.post("/api/exams", {
    title: `E2E written exam ${stamp}`,
    job_id: job.id,
    duration_minutes: 10,
    question_ids: [choice.id, written.id],
    shuffle_questions: false,
    pass_mark_percent: 50,
    safeguards: { email_approval: false, fullscreen: false, copy_block: false, watermark: false },
  });
  const cand = await api.post("/api/candidates", {
    full_name: `Written Candidate ${stamp}`,
    email: `written-${stamp}@example.com`,
  });
  await api.post(`/api/exams/${exam.id}/assign`, {
    candidate_ids: [cand.id],
    send_invitations: false,
  });

  await hr.goto(`/dashboard/exams/${exam.id}/board`);
  await hr.getByRole("button", { name: "Copy a link" }).click();
  const link = await hr.getByLabel("Private link").inputValue();

  // --- Candidate -----------------------------------------------------------------------
  const candContext = await browser.newContext();
  const page = await candContext.newPage();
  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await page.getByRole("button", { name: "Read the conditions" }).click();
  await page.getByRole("button", { name: "AGREE & CONTINUE" }).click();
  await page.getByRole("button", { name: "Run the check" }).click();
  await page.getByRole("button", { name: "Start exam" }).click();

  // Choosing an answer moves on by itself, so the written question comes up next.
  await page.getByRole("radio", { name: "The right one" }).check();
  await expect(page.getByText("✓ Saved")).toBeVisible();
  await expect(page.getByText("Question 2 of 2")).toBeVisible();

  // The written question: a box, a word count and the limit, and no mark scheme anywhere.
  const box = page.getByLabel("Your answer");
  await expect(box).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByText("0 of 40 words")).toBeVisible();
  await expect(page.getByText("A person marks this answer.")).toBeVisible();
  expect(await page.locator("body").innerText()).not.toContain("Look for:");

  await box.fill("The query and the data are sent to the database separately.");
  await expect(page.getByText("11 of 40 words")).toBeVisible();
  await expect(page.getByText("✓ Saved")).toBeVisible();

  // Over the limit: the page says so, and the server would refuse it.
  await box.fill("word ".repeat(45).trim());
  await expect(page.getByText(/over the 40-word limit/)).toBeVisible();
  // Typing is held briefly before it is sent, so wait for it to land before reloading.
  const saved = page.waitForResponse(
    (r) => r.url().includes("/api/candidate/exam/answers") && r.request().method() === "POST",
  );
  await box.fill("The query and the data are sent to the database separately.");
  await saved;

  // A refresh loses nothing. It opens on the first question again, as a fresh page does.
  await page.reload();
  await page.getByRole("button", { name: /^Question 2,/ }).click();
  await expect(page.getByLabel("Your answer")).toHaveValue(
    "The query and the data are sent to the database separately.",
  );
  await expect(page.getByText("2 answered · 0 left")).toBeVisible();

  await page.getByRole("button", { name: "Submit exam" }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Submit exam" }).click();
  await expect(page.getByRole("heading", { name: "Your exam was received" })).toBeVisible();

  // --- HR: awaiting marking, then marked ------------------------------------------------
  await hr.reload();
  await expect(hr.getByText("Awaiting marking").first()).toBeVisible();
  await hr.getByRole("link", { name: `Written Candidate ${stamp}` }).click();

  await expect(hr.getByRole("heading", { name: "Written answers" })).toBeVisible();
  await expect(hr.getByText("Not marked yet")).toBeVisible();
  await expect(hr.getByText(/written answer has not been marked yet/)).toBeVisible();
  await expect(hr.getByText(/Awaiting marking/).first()).toBeVisible();
  // The marks it does report are the choice question's: 2 of 7.
  await expect(hr.getByText("2 of 7 marks")).toBeVisible();

  // The mark scheme is here, for the person marking it.
  await hr.getByText("Mark scheme").first().click();
  await expect(hr.getByText(MARK_SCHEME)).toBeVisible();
  await expect(
    hr.getByText("The query and the data are sent to the database separately."),
  ).toBeVisible();

  // A judgemental note is refused.
  await hr.getByLabel("Marks awarded").fill("4");
  await hr.getByLabel("Note (optional)").fill("Clearly dishonest");
  await hr.getByRole("button", { name: "Save marks" }).click();
  await expect(hr.getByText(/Remove: dishonest/)).toBeVisible();

  // With a plain note, the marks are recorded and the result completes.
  await hr.getByLabel("Note (optional)").fill("Covered the separation of query and data.");
  await hr.getByRole("button", { name: "Save marks" }).click();
  await expect(hr.getByText("4 of 5 marks")).toBeVisible();
  await expect(hr.getByText(/written answer has not been marked yet/)).toHaveCount(0);
  await expect(hr.getByText(/Above pass mark/).first()).toBeVisible();
  await expect(hr.getByText("Decision: Waiting for HR")).toBeVisible();

  const text = (await hr.locator("main").innerText()).toLowerCase();
  for (const word of ["cheat", "suspicious", "failed", "rejected"]) expect(text).not.toContain(word);

  await hrContext.close();
  await candContext.close();
});
