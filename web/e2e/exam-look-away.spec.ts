import { expect, test } from "@playwright/test";
import { drawnCamera } from "./drawn-camera";

/**
 * Looking-away notes with the real face model in a real browser. The camera shows a drawn
 * face whose eyes the test moves, so it proves the chain (model loads, look is noted, live
 * board warns, report lists it, exam carries on), not accuracy on real people.
 *
 * Needs the same stack as exam-group-room.spec.ts: the API with CANDOR_LIVEKIT_* set.
 */

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;
test.skip(!PASSWORD || !process.env.CANDOR_LIVEKIT_API_KEY, "needs CANDOR_DEV_PASSWORD and a LiveKit server");
test.setTimeout(180_000);
test.use({
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--auto-select-desktop-capture-source=Entire screen"],
  },
  permissions: ["camera", "microphone"],
});


test("a long look down is noted, warns the examiner and does not stop the exam", async ({ browser }) => {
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
  const job = await post("/api/jobs", { title: `E2E look role ${stamp}` });
  const q = await post("/api/questions", { topic: `look-${stamp}`, stem: "Question?", options: ["Right", "Wrong"], correct_index: 0 });
  const exam = await post("/api/exams", {
    title: `E2E looking away ${stamp}`, job_id: job.id, duration_minutes: 15, question_ids: [q.id],
    safeguards: { email_approval: false, fullscreen: true, screen_share: true, group_room: true, look_away: true },
  });
  const cand = await post("/api/candidates", { full_name: `Ada Look ${stamp}`, email: `look-${stamp}@example.com` });
  await post(`/api/exams/${exam.id}/assign`, { candidate_ids: [cand.id], send_invitations: false });
  const [row] = (await (await hr.request.get(`/api/exams/${exam.id}/sittings`)).json()) as { session_id: string }[];
  const link = (await post(`/api/exam-sittings/${row.session_id}/link`)).url as string;

  const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await ctx.newPage();
  const models: string[] = [];
  page.on("request", (r) => r.url().endsWith(".task") && models.push(new URL(r.url()).pathname));
  await drawnCamera(page);
  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await page.getByRole("button", { name: "Read the conditions" }).click();
  await expect(page.getByText("Warnings during the exam", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "AGREE & CONTINUE" }).click();
  await page.getByRole("button", { name: "Run the check" }).click();
  await page.getByRole("button", { name: "Share my screen" }).click();
  await page.getByRole("button", { name: "Start exam" }).click();
  await expect(page.getByText(/^Live in the exam room/)).toBeVisible({ timeout: 20_000 });

  const events = async () => ((await (await hr.request.get(`/api/exam-sittings/${row.session_id}/timeline`)).json()) as { label: string }[]).map((e) => e.label);
  // Looking at the screen: the model loads, learns this position and notes nothing.
  await page.waitForTimeout(25_000);
  const quiet = await events();
  expect(quiet.filter((l) => /Looked|Face|Looking|Talking|warning/i.test(l))).toEqual([]);
  // Down at a phone, then back.
  await page.evaluate(() => { (window as unknown as { look: string }).look = "down"; });
  await expect.poll(events, { timeout: 20_000 }).toContain("Looked down for several seconds");
  // A reminder at the top; the question stays open to answer.
  await expect(page.getByText("Please stay focused while the exam is ongoing.")).toBeVisible();
  await expect(page.getByText("Strict warning")).toBeHidden();
  await hr.goto(`/dashboard/exams/${exam.id}/board`);
  await expect(hr.getByText("Warning").first()).toBeVisible();
  await page.evaluate(() => { (window as unknown as { look: string }).look = "screen"; });
  await expect.poll(async () => (await events()).join("|"), { timeout: 20_000 }).toMatch(/Looked back at the screen; looked down for \d+ s/);
  // Only the face model was fetched, and the exam carries on to a normal hand-in.
  expect([...new Set(models)]).toEqual(["/models/face_landmarker.task"]);
  await expect(page.getByText("Question?")).toBeVisible();
  if (process.env.E2E_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.E2E_SCREENSHOTS}/candidate.png` });
    await hr.screenshot({ path: `${process.env.E2E_SCREENSHOTS}/board.png` });
  }
  await ctx.close();
  await hrCtx.close();
});
