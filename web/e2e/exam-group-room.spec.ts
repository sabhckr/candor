import { createHmac } from "node:crypto";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * The live exam room and the 10-second return rule, in real browsers against a real LiveKit
 * media server: several candidates publish camera, microphone and screen into one room; an
 * examiner sees them all, opens one with sound and returns to everyone; a candidate who
 * leaves full screen and comes back in time carries on; one who does not is ended, sees why,
 * asks for a new sitting, and HR gives one.
 *
 * Needs, besides the usual stack: a LiveKit server and the API's CANDOR_LIVEKIT_* settings,
 * repeated here as E2E_LIVEKIT_HTTP (e.g. http://127.0.0.1:7880), CANDOR_LIVEKIT_API_KEY and
 * CANDOR_LIVEKIT_API_SECRET, so the test can ask the media server what each participant may
 * do. Uses Chromium's synthetic camera, microphone and screen.
 */

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;
const LK_HTTP = process.env.E2E_LIVEKIT_HTTP;
const LK_KEY = process.env.CANDOR_LIVEKIT_API_KEY;
const LK_SECRET = process.env.CANDOR_LIVEKIT_API_SECRET;

test.skip(!PASSWORD || !LK_HTTP || !LK_KEY || !LK_SECRET, "needs CANDOR_DEV_PASSWORD and a LiveKit server (see the header)");
test.setTimeout(240_000);
test.use({
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--auto-select-desktop-capture-source=Entire screen",
      "--autoplay-policy=no-user-gesture-required",
    ],
  },
  permissions: ["camera", "microphone"],
});

function b64(s: string | Buffer) {
  return Buffer.from(s).toString("base64url");
}

/** An admin token for the media server's API, to read what each participant is allowed. */
function adminToken(room: string) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ iss: LK_KEY, sub: "e2e-admin", nbf: now - 5, exp: now + 300, video: { roomAdmin: true, room } }));
  const sig = createHmac("sha256", LK_SECRET!).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

async function participants(room: string) {
  const r = await fetch(`${LK_HTTP}/twirp/livekit.RoomService/ListParticipants`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken(room)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ room }),
  });
  expect(r.ok, `ListParticipants ${r.status}`).toBeTruthy();
  const j = (await r.json()) as { participants?: { identity: string; permission?: Record<string, unknown>; tracks?: { source?: string | number }[] }[] };
  return j.participants ?? [];
}

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(HR_EMAIL);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Interviews" })).toBeVisible();
}

async function staffApi(page: Page) {
  const origin = new URL(page.url()).origin;
  const me = await (await page.request.get("/api/auth/me")).json();
  const headers = { "x-csrf-token": me.csrf_token as string, origin };
  return async (url: string, data?: unknown) => {
    const r = await page.request.post(url, { data, headers });
    expect(r.ok(), `${url} -> ${r.status()} ${await r.text()}`).toBeTruthy();
    return r.json();
  };
}

async function joinAsCandidate(browser: Browser, link: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await ctx.newPage();
  if (process.env.E2E_DEBUG) page.on("console", (m) => (m.type() === "warning" || m.type() === "error") && console.log("[cand]", m.text().slice(0, 300)));
  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await page.getByRole("button", { name: "Read the conditions" }).click();
  await expect(page.getByText("Live exam room", { exact: true })).toBeVisible();
  await expect(page.getByText("10-second return rule", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "AGREE & CONTINUE" }).click();
  await expect(page.getByText("and that your camera and microphone work")).toBeVisible();
  await page.getByRole("button", { name: "Run the check" }).click();
  await page.getByRole("button", { name: "Share my screen" }).click();
  await expect(page.getByRole("heading", { name: "Ready to start" })).toBeVisible();
  await expect(page.getByText("The 10-second return rule applies.")).toBeVisible();
  await page.getByRole("button", { name: "Start exam" }).click();
  await expect(page.getByText(/^Live in the exam room/)).toBeVisible({ timeout: 20_000 });
  return { ctx, page };
}

test("candidates in one live room; examiner sees all; the return rule and a re-sit", async ({ browser }) => {
  const stamp = Date.now();
  const hrCtx = await browser.newContext({ permissions: ["camera", "microphone"] });
  const hr = await hrCtx.newPage();
  await signIn(hr);
  const post = await staffApi(hr);

  const job = await post("/api/jobs", { title: `E2E room role ${stamp}` });
  const qs: string[] = [];
  for (let i = 0; i < 3; i++) {
    const q = await post("/api/questions", { topic: `room-${stamp}`, stem: `Room question ${i + 1}?`, options: ["Right", "Wrong"], correct_index: 0 });
    qs.push(q.id);
  }
  const exam = await post("/api/exams", {
    title: `E2E live room ${stamp}`,
    job_id: job.id,
    duration_minutes: 15,
    question_ids: qs,
    safeguards: { email_approval: false, fullscreen: true, screen_share: true, group_room: true, exit_rule: true, copy_block: true, watermark: true },
  });
  const names = ["Ada", "Ben", "Cleo"].map((n) => `${n} Room ${stamp}`);
  const ids: string[] = [];
  for (const [i, n] of names.entries()) ids.push((await post("/api/candidates", { full_name: n, email: `room-${i}-${stamp}@example.com` })).id);
  await post(`/api/exams/${exam.id}/assign`, { candidate_ids: ids, send_invitations: false });
  const rows = (await (await hr.request.get(`/api/exams/${exam.id}/sittings`)).json()) as { session_id: string; candidate_name: string }[];
  const links: Record<string, string> = {};
  for (const r of rows) links[r.candidate_name] = (await post(`/api/exam-sittings/${r.session_id}/link`)).url;

  // --- three candidates join the room ---------------------------------------------------
  const cands = [];
  for (const n of names) cands.push(await joinAsCandidate(browser, links[n]));
  const [ada, ben, cleo] = cands;

  // --- what the media server enforces -------------------------------------------------
  const room = `candor-exam-${exam.id}`;
  await expect.poll(async () => (await participants(room)).filter((p) => p.identity.startsWith("c-")).length, { timeout: 20_000 }).toBe(3);
  for (const p of await participants(room)) {
    const perm = p.permission ?? {};
    // A candidate publishes and never receives; no names travel with the identity.
    expect(perm.canSubscribe ?? perm.can_subscribe ?? false).toBe(false);
    expect(perm.canPublishData ?? perm.can_publish_data ?? false).toBe(false);
    expect(p.identity).not.toMatch(/Ada|Ben|Cleo/);
  }
  if (process.env.E2E_DEBUG) console.log(JSON.stringify(await participants(room)).slice(0, 3000));
  const sources = async () => (await participants(room)).flatMap((p) => (p.tracks ?? []).map((t) => String(t.source)));
  await expect.poll(async () => (await sources()).filter((s) => s === "SCREEN_SHARE").length, { timeout: 20_000 }).toBe(3);
  await expect.poll(async () => (await sources()).filter((s) => s === "CAMERA").length).toBe(3);
  await expect.poll(async () => (await sources()).filter((s) => s === "MICROPHONE").length).toBe(3);

  // --- the examiner's room: everyone at once, open one, back to all -------------------
  await hr.goto(`/dashboard/exams/${exam.id}/room`);
  await expect(hr.getByText("3 of 3 candidates connected")).toBeVisible({ timeout: 20_000 });
  const tiles = hr.getByRole("list", { name: "Candidates in the room" }).getByRole("listitem");
  await expect(tiles).toHaveCount(3);
  // Every tile plays video (screen and camera).
  await expect
    .poll(async () => hr.evaluate(() => [...document.querySelectorAll("video")].filter((v) => v.videoWidth > 0).length), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(6);
  // The examiner is hidden from the room.
  const examiners = (await participants(room)).filter((p) => p.identity.startsWith("x-"));
  expect(examiners.length).toBeGreaterThanOrEqual(1);
  for (const x of examiners) expect(x.permission?.hidden).toBe(true);

  await hr.getByRole("button", { name: `Open ${names[0]}: see them large and hear them` }).click();
  await expect(hr.getByRole("region", { name: `${names[0]}, opened` })).toBeVisible();
  await expect(hr.getByText("You can hear this candidate")).toBeVisible({ timeout: 15_000 });
  await hr.keyboard.press("Escape");
  await expect(tiles).toHaveCount(3);

  // --- Ada leaves full screen: a strict warning, and the exam carries on --------------
  // Leaving full screen is a red flag and a warning the candidate has to confirm; it never
  // ends the sitting, however long they are out, because ending it punished a slip of the
  // hand as hard as anything else. There is no countdown to show.
  await ada.page.evaluate(() => document.exitFullscreen());
  const adaWarning = ada.page.getByRole("alertdialog", { name: "Strict warning" });
  await expect(adaWarning).toBeVisible();
  await expect(adaWarning).toContainText("You left full screen");
  await expect(adaWarning).toContainText("Your exam has not ended");
  await expect(ada.page.getByRole("alertdialog", { name: "Come back to your exam" })).toHaveCount(0);
  // Long enough that the old 10-second rule would have ended it by now.
  await ada.page.waitForTimeout(13_000);
  await expect(adaWarning).toBeVisible();
  await expect(ada.page.getByRole("heading", { name: "Your exam has ended" })).toHaveCount(0);
  await adaWarning.getByRole("button", { name: "I understand, continue my exam" }).click();
  await expect(ada.page.getByRole("alertdialog")).toHaveCount(0);
  await expect(ada.page.getByText("Question 1 of 3")).toBeVisible();
  await expect(ada.page.getByRole("radio", { name: "Right" })).toBeEnabled();

  // --- Ben hides the exam and does not come back: the sitting ends ---------------------
  // Hiding the page still runs the 10-second return rule, as do losing focus and stopping
  // a shared screen. Only full screen was taken out of it.
  await ben.page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(ben.page.getByRole("alertdialog", { name: "Come back to your exam" })).toBeVisible();
  await expect(hr.getByText("Away: 10-second countdown")).toBeVisible({ timeout: 10_000 });
  await expect(ben.page.getByRole("heading", { name: "Your exam has ended" })).toBeVisible({ timeout: 30_000 });
  await expect(ben.page.getByText("Exam ended · re-entry blocked")).toBeVisible();
  await expect(ben.page.getByText(/the exam was hidden or minimised, and you did not return within 10 seconds/)).toBeVisible();
  await ben.page.getByLabel("What happened (optional)").fill("A system dialog took over the screen.");
  await ben.page.getByRole("button", { name: "Send my request" }).click();
  await expect(ben.page.getByText(/Your request for a new sitting was sent/)).toBeVisible();
  // Ben has left the media room.
  await expect.poll(async () => (await participants(room)).filter((p) => p.identity.startsWith("c-")).length, { timeout: 20_000 }).toBe(2);

  // --- HR gives Ben a new sitting -----------------------------------------------------
  await hr.goto(`/dashboard/exams/${exam.id}/board`);
  await expect(hr.getByText("Ended: left the exam")).toBeVisible();
  // Ada's full-screen exit is a red flag the examiner can see, on a sitting still running.
  await expect(hr.getByText("1 strict warning")).toBeVisible();
  await expect(hr.getByText(/Asked for a new sitting: “A system dialog took over the screen\.”/)).toBeVisible();
  await hr.getByRole("button", { name: "Give a new sitting" }).click();
  await hr.getByLabel(/Reason/).fill("A system dialog; the candidate asked.");
  await hr.getByRole("button", { name: "Confirm" }).click();
  await expect(hr.getByText(/A new sitting was given to Ben Room/)).toBeVisible();
  await expect(hr.getByText("New sitting given")).toBeVisible();
  await expect(hr.getByText("New sitting (re-sit)")).toBeVisible();
  const text = (await hr.locator("main").innerText()).toLowerCase();
  for (const word of ["cheat", "suspicious", "dishonest", "rejected"]) expect(text).not.toContain(word);

  // --- Cleo submits normally; the room empties ----------------------------------------
  await cleo.page.getByRole("button", { name: "Submit exam" }).first().click();
  await cleo.page.getByRole("dialog").getByRole("button", { name: "Submit exam" }).click();
  await expect(cleo.page.getByRole("heading", { name: "Your exam was received" })).toBeVisible();
  await ada.page.getByRole("button", { name: "Submit exam" }).first().click();
  await ada.page.getByRole("dialog").getByRole("button", { name: "Submit exam" }).click();
  await expect(ada.page.getByRole("heading", { name: "Your exam was received" })).toBeVisible();
  await expect.poll(async () => (await participants(room)).filter((p) => p.identity.startsWith("c-")).length, { timeout: 20_000 }).toBe(0);

  for (const c of cands) await c.ctx.close();
  await hrCtx.close();
});
