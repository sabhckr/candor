import { expect, test } from "@playwright/test";
import { drawnCamera } from "./drawn-camera";

/**
 * Warnings and the camera recording in a real browser: out of the picture and out of full
 * screen give a strict warning within five seconds, talking gives a reminder, the examiner is
 * alerted each time by name, and the report plays the recording with those times marked.
 *
 * Needs the same stack as exam-group-room.spec.ts, and ffmpeg.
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


test("out of view, out of the exam and talking: warned, alerted, recorded and marked", async ({ browser }) => {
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
  const job = await post("/api/jobs", { title: `E2E warnings role ${stamp}` });
  const q = await post("/api/questions", { topic: `warn-${stamp}`, stem: "Question?", options: ["Right", "Wrong"], correct_index: 0 });
  const exam = await post("/api/exams", {
    title: `E2E warnings ${stamp}`, job_id: job.id, duration_minutes: 15, question_ids: [q.id],
    safeguards: { email_approval: false, fullscreen: true, screen_share: true, group_room: true, look_away: true, camera_evidence: "video" },
  });
  const cand = await post("/api/candidates", { full_name: `Ada Warned ${stamp}`, email: `warn-${stamp}@example.com` });
  await post(`/api/exams/${exam.id}/assign`, { candidate_ids: [cand.id], send_invitations: false });
  const [row] = (await (await hr.request.get(`/api/exams/${exam.id}/sittings`)).json()) as { session_id: string }[];
  const link = (await post(`/api/exam-sittings/${row.session_id}/link`)).url as string;

  // The examiner is watching the live room.
  await hr.goto(`/dashboard/exams/${exam.id}/room`);
  await expect(hr.getByText("No warnings yet.")).toBeVisible();

  const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await ctx.newPage();
  await drawnCamera(page);
  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await page.getByRole("button", { name: "Read the conditions" }).click();
  await expect(page.getByText("Camera recording", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "AGREE & CONTINUE" }).click();
  await page.getByRole("button", { name: "Run the check" }).click();
  await page.getByRole("button", { name: "Share my screen" }).click();
  await page.getByRole("button", { name: "Start exam" }).click();
  await expect(page.getByText(/Your camera and microphone are recorded/)).toBeVisible({ timeout: 20_000 });
  const set = (look: string) => page.evaluate((l) => { (window as unknown as { look: string }).look = l; }, look);
  const sound = (on: boolean) => page.evaluate((v) => (window as unknown as { sound: (on: boolean) => void }).sound(v), on);
  const strict = page.getByRole("alertdialog", { name: "Strict warning" });
  const shot = async (p: typeof page, name: string) => {
    if (process.env.E2E_SCREENSHOTS) await p.screenshot({ path: `${process.env.E2E_SCREENSHOTS}/${name}.png` });
  };
  await page.waitForTimeout(8_000); // the face model loads
  await expect(strict).toBeHidden();

  // Out of the picture: warned within five seconds, and the examiner hears of it by name.
  let from = Date.now();
  await set("empty");
  await expect(strict).toContainText("could not see you", { timeout: 15_000 });
  console.log(`DBG out of view -> warning ${Date.now() - from} ms`);
  expect(Date.now() - from).toBeLessThan(5_000);
  await expect(hr.getByRole("alert").filter({ hasText: `Ada Warned ${stamp}` })).toContainText("not visible to the camera", { timeout: 5_000 });
  console.log(`DBG out of view -> examiner ${Date.now() - from} ms`);
  await shot(page, "strict");
  await shot(hr, "examiner-room");
  await page.waitForTimeout(3_000);
  await set("screen");
  await strict.getByRole("button", { name: "I understand, continue my exam" }).click();
  await expect(strict).toBeHidden();
  await page.getByText("Right", { exact: true }).click();

  // Out of full screen.
  await page.waitForTimeout(3_000);
  from = Date.now();
  await page.evaluate(() => document.exitFullscreen());
  await expect(strict).toContainText("You left the exam window", { timeout: 15_000 });
  console.log(`DBG left -> warning ${Date.now() - from} ms`);
  expect(Date.now() - from).toBeLessThan(5_000);
  await page.waitForTimeout(3_000);
  await strict.getByRole("button", { name: "I understand, continue my exam" }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);

  // Talking: only the reminder at the top.
  await sound(true);
  await expect(page.getByText(/Please do not talk during the exam/)).toBeVisible({ timeout: 15_000 });
  await expect(strict).toBeHidden();
  await shot(page, "reminder");
  await sound(false);
  await expect(page.getByText(/Please do not talk during the exam/)).toBeHidden({ timeout: 15_000 });

  await page.getByRole("button", { name: "Submit exam" }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Submit exam" }).click();
  type Rep = { recordings: { status: string; duration_ms: number }[]; periods: { group: string; strong: boolean }[] };
  const report = async () => (await (await hr.request.get(`/api/exam-sittings/${row.session_id}`)).json()) as Rep;
  await expect.poll(async () => (await report()).recordings.map((r) => r.status), { timeout: 30_000 }).toEqual(["ready"]);
  const rep = await report();
  console.log(`DBG recorded ${rep.recordings[0].duration_ms} ms; ${JSON.stringify(rep.periods)}`);
  expect(rep.periods.filter((p) => p.strong).map((p) => p.group).sort()).toEqual(["absent", "left"]);
  expect(rep.periods.some((p) => p.group === "talk")).toBe(true);

  // Review: the absences are bold, and clicking one plays from there.
  await hr.goto(`/dashboard/exams/sittings/${row.session_id}`);
  const video = hr.getByLabel("Exam recording");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThan(0);
  const line = hr.getByRole("listitem").filter({ hasText: "Not visible to the camera" }).filter({ hasText: "Play from here" });
  await expect(line).toHaveCSS("font-weight", "700");
  await line.getByRole("button", { name: "Play from here" }).click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(5);
  expect(await video.evaluate((v: HTMLVideoElement) => v.error)).toBeNull();
  await hr.getByRole("heading", { name: "Activity timeline" }).evaluate((h) => h.scrollIntoView({ block: "center" }));
  await shot(hr, "review");
  await ctx.close();
  await hrCtx.close();
});
