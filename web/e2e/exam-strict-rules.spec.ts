import { expect, test } from "@playwright/test";
import { drawnCamera } from "./drawn-camera";

/**
 * The strict exam rules, in a real browser, one at a time:
 *
 * - choosing an answer moves on to the next question by itself;
 * - a question with its own time counts down, and when it runs out the question closes and
 *   the exam moves on;
 * - a written answer cannot be pasted into;
 * - someone else in front of the camera covers the questions until they are gone.
 *
 * Needs the same stack as exam-group-room.spec.ts: the API with CANDOR_LIVEKIT_* set.
 */

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;
test.skip(!PASSWORD || !process.env.CANDOR_LIVEKIT_API_KEY, "needs CANDOR_DEV_PASSWORD and a LiveKit server");
test.setTimeout(240_000);
test.use({
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--auto-select-desktop-capture-source=Entire screen"],
  },
  permissions: ["camera", "microphone"],
});

const SECONDS = 15;

test("auto-advance, a question's own time, no pasting, and someone else in view", async ({ browser }) => {
  const stamp = Date.now();
  const hrCtx = await browser.newContext();
  const hr = await hrCtx.newPage();
  await hr.goto("/login");
  await hr.getByLabel("Work email").fill(HR_EMAIL);
  await hr.getByLabel("Password").fill(PASSWORD!);
  await hr.getByRole("button", { name: "Sign in" }).click();
  await expect(hr.getByRole("heading", { name: "Interviews" })).toBeVisible();
  const me = await (await hr.request.get("/api/auth/me")).json();
  const headers = { "x-csrf-token": me.csrf_token as string, origin: new URL(hr.url()).origin };
  const post = async (url: string, data?: unknown) => {
    const r = await hr.request.post(url, { data, headers });
    expect(r.ok(), `${url} -> ${r.status()} ${await r.text()}`).toBeTruthy();
    return r.json();
  };

  const job = await post("/api/jobs", { title: `E2E strict role ${stamp}` });
  const topic = `strict-${stamp}`;
  const q1 = await post("/api/questions", { topic, stem: "Pick one to move on?", options: ["Right", "Wrong"], correct_index: 0 });
  const q2 = await post("/api/questions", { topic, kind: "written", stem: "Write this one by hand?", guidance: "Any answer.", max_words: 200 });
  const q3 = await post("/api/questions", { topic, stem: "This one is timed?", options: ["Right", "Wrong"], correct_index: 0, time_limit_seconds: SECONDS });
  const q4 = await post("/api/questions", { topic, stem: "The one after the timed one?", options: ["Right", "Wrong"], correct_index: 0 });
  const exam = await post("/api/exams", {
    title: `E2E strict rules ${stamp}`,
    job_id: job.id,
    duration_minutes: 30,
    question_ids: [q1.id, q2.id, q3.id, q4.id],
    shuffle_questions: false,
    safeguards: { email_approval: false, fullscreen: true, screen_share: true, group_room: true, look_away: true, copy_block: true },
  });
  const cand = await post("/api/candidates", { full_name: `Ada Strict ${stamp}`, email: `strict-${stamp}@example.com` });
  await post(`/api/exams/${exam.id}/assign`, { candidate_ids: [cand.id], send_invitations: false });
  const [row] = (await (await hr.request.get(`/api/exams/${exam.id}/sittings`)).json()) as { session_id: string }[];
  const link = (await post(`/api/exam-sittings/${row.session_id}/link`)).url as string;

  const ctx = await browser.newContext({ permissions: ["camera", "microphone", "clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await drawnCamera(page);
  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await page.getByRole("button", { name: "Read the conditions" }).click();
  await page.getByRole("button", { name: "AGREE & CONTINUE" }).click();
  await page.getByRole("button", { name: "Run the check" }).click();
  await page.getByRole("button", { name: "Share my screen" }).click();
  await page.getByRole("button", { name: "Start exam" }).click();
  await expect(page.getByText(/^Live in the exam room/)).toBeVisible({ timeout: 20_000 });

  const events = async () =>
    ((await (await hr.request.get(`/api/exam-sittings/${row.session_id}/timeline`)).json()) as { label: string }[]).map((e) => e.label);

  // --- Choosing an answer moves on by itself -------------------------------------------
  await expect(page.getByText("Question 1 of 4")).toBeVisible();
  await expect(page.getByText("Pick one to move on?")).toBeVisible();
  await page.getByRole("radio", { name: "Right" }).click();
  await expect(page.getByText("Question 2 of 4")).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText("Write this one by hand?")).toBeVisible();

  // --- A written answer is typed, never pasted -----------------------------------------
  const box = page.getByRole("textbox", { name: "Your answer" });
  await box.fill("Mine, typed.");
  // A paste carrying somebody else's answer, as the browser delivers one. (A key press is
  // not enough: Chromium only pastes from the real clipboard for a trusted key event.)
  const tried = await page.evaluate(() => {
    const el = document.querySelector("textarea")!;
    const paste = (kind: string, text: string) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      const ev = new ClipboardEvent(kind, { bubbles: true, cancelable: true, clipboardData: data });
      el.focus();
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    el.dispatchEvent(menu);
    return {
      paste: paste("paste", "SOMEBODY ELSE'S ANSWER"),
      again: paste("paste", "AND AGAIN"),
      copy: paste("copy", ""),
      menu: menu.defaultPrevented,
    };
  });
  expect(tried).toEqual({ paste: true, again: true, copy: true, menu: true });
  await expect(box).toHaveValue("Mine, typed.");
  // And the candidate is told why nothing happened.
  await expect(page.getByText(/Copying, pasting and the right-click menu are switched off/)).toBeVisible();
  // Repeated attempts are counted into one event, not one request each.
  await expect.poll(events, { timeout: 30_000 }).toContainEqual(expect.stringMatching(/^Paste blocked/));
  expect((await events()).filter((l) => /^Paste blocked/.test(l))).toHaveLength(1);
  // What was typed is still saved, so blocking the clipboard did not block the answer.
  await expect(page.getByText("Saved")).toBeVisible({ timeout: 20_000 });

  // --- Someone else in front of the camera covers the questions -------------------------
  await page.waitForTimeout(20_000); // the face model learns this position first
  await page.evaluate(() => { (window as unknown as { look: string }).look = "two"; });
  const covered = page.getByRole("alertdialog", { name: /Please (remove|ask)/ });
  await expect(covered).toBeVisible({ timeout: 30_000 });
  await expect(covered).toContainText("Please ask the other person to leave");
  await expect(covered).toContainText("The questions come back on their own");
  // No button: it cannot be clicked past.
  await expect(covered.getByRole("button")).toHaveCount(0);
  await expect.poll(events, { timeout: 15_000 }).toContainEqual(
    expect.stringMatching(/Someone or something else came into view/),
  );
  // Alone again: the questions come back on their own.
  await page.evaluate(() => { (window as unknown as { look: string }).look = "screen"; });
  await expect(covered).toBeHidden({ timeout: 30_000 });
  await expect(page.getByText("Write this one by hand?")).toBeVisible();

  // --- A question with its own time ------------------------------------------------------
  await page.getByRole("button", { name: /^Question 3,/ }).click();
  await expect(page.getByText("Question 3 of 4")).toBeVisible();
  await expect(page.getByText("This one is timed?")).toBeVisible();
  await expect(page.getByRole("timer", { name: /left on this question/ })).toBeVisible();
  await page.waitForTimeout((SECONDS + 4) * 1000);
  // Its time is up: it closes and the exam moves on to the next question by itself.
  await expect(page.getByText("Question 4 of 4")).toBeVisible({ timeout: 10_000 });
  await expect.poll(events, { timeout: 15_000 }).toContain("Time ran out on question 3");
  // Going back to read it does not start it again or move the candidate on a second time.
  await page.getByRole("button", { name: /^Question 3,/ }).click();
  await expect(page.getByText("Question 3 of 4")).toBeVisible();
  await expect(page.getByRole("timer", { name: "Time up for this question" })).toBeVisible();
  await page.waitForTimeout(3_000);
  await expect(page.getByText("Question 3 of 4")).toBeVisible();
  expect((await events()).filter((l) => l === "Time ran out on question 3")).toHaveLength(1);
  // And it cannot be answered any more. (That the server refuses a late answer whatever the
  // page does is checked in backend/tests/test_question_time.py.)
  await expect(page.getByRole("radio", { name: "Right" })).toBeDisabled();
  await expect(page.getByRole("radio", { name: "Wrong" })).toBeDisabled();

  await ctx.close();
  await hrCtx.close();
});
