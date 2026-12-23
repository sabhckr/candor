import { expect, test } from "@playwright/test";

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

const FACES: Record<string, string> = {
  screen: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><defs><radialGradient id="s" cx=".5" cy=".42" r=".62"><stop offset="0" stop-color="#f1c7a6"/><stop offset=".65" stop-color="#dca680"/><stop offset="1" stop-color="#a86f4c"/></radialGradient><linearGradient id="n" x1="0" x2="1"><stop offset="0" stop-color="#b57a57" stop-opacity=".75"/><stop offset=".45" stop-color="#f8d8bd" stop-opacity=".9"/><stop offset="1" stop-color="#b57a57" stop-opacity=".75"/></linearGradient><filter id="b"><feGaussianBlur stdDeviation="3"/></filter></defs><rect width="640" height="360" fill="#8d9aa3"/><path d="M190 360 Q210 312 285 300 L355 300 Q430 312 450 360Z" fill="#2f4a68"/><rect x="286" y="255" width="68" height="62" fill="#c08a66"/><ellipse cx="320" cy="150" rx="98" ry="112" fill="#2c1b12"/><path d="M238 165 Q236 80 320 78 Q404 80 402 165 Q400 235 362 268 Q320 298 278 268 Q240 235 238 165Z" fill="url(#s)"/><ellipse cx="234" cy="182" rx="10" ry="22" fill="#c98f6a"/><ellipse cx="406" cy="182" rx="10" ry="22" fill="#c98f6a"/><path d="M236 140 Q250 70 320 72 Q390 70 404 140 Q380 98 320 100 Q262 98 236 140Z" fill="#2c1b12"/><ellipse cx="280" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="360" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="280" cy="172" rx="21" ry="11" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c280"><ellipse cx="280" cy="172" rx="20" ry="10"/></clipPath><g clip-path="url(#c280)"><circle cx="280" cy="167" r="9.5" fill="#4a2f1c"/><circle cx="280" cy="167" r="4.5" fill="#0c0805"/><circle cx="283" cy="164" r="2" fill="#fff"/></g><path d="M257 170 Q280 155.0 303 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M256 148 Q280 136 304 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><ellipse cx="360" cy="172" rx="21" ry="11" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c360"><ellipse cx="360" cy="172" rx="20" ry="10"/></clipPath><g clip-path="url(#c360)"><circle cx="360" cy="167" r="9.5" fill="#4a2f1c"/><circle cx="360" cy="167" r="4.5" fill="#0c0805"/><circle cx="363" cy="164" r="2" fill="#fff"/></g><path d="M337 170 Q360 155.0 383 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M336 148 Q360 136 384 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><path d="M312 160 L305 205 Q320 222 335 205 L328 160Z" fill="url(#n)" filter="url(#b)"/><path d="M303 209 Q309 216 315 212 M325 212 Q331 216 337 209" fill="none" stroke="#7c4a32" stroke-width="3.5" stroke-linecap="round"/><path d="M291 240 Q308 231 320 236 Q332 231 349 240 Q320 246 291 240Z" fill="#b4574f"/><path d="M291 240 Q320 246 349 240 Q320 262 291 240Z" fill="#c76a60"/><path d="M291 240 Q320 246 349 240" stroke="#6e2f2a" stroke-width="2" fill="none"/></svg>`,
  down: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><defs><radialGradient id="s" cx=".5" cy=".42" r=".62"><stop offset="0" stop-color="#f1c7a6"/><stop offset=".65" stop-color="#dca680"/><stop offset="1" stop-color="#a86f4c"/></radialGradient><linearGradient id="n" x1="0" x2="1"><stop offset="0" stop-color="#b57a57" stop-opacity=".75"/><stop offset=".45" stop-color="#f8d8bd" stop-opacity=".9"/><stop offset="1" stop-color="#b57a57" stop-opacity=".75"/></linearGradient><filter id="b"><feGaussianBlur stdDeviation="3"/></filter></defs><rect width="640" height="360" fill="#8d9aa3"/><path d="M190 360 Q210 312 285 300 L355 300 Q430 312 450 360Z" fill="#2f4a68"/><rect x="286" y="255" width="68" height="62" fill="#c08a66"/><ellipse cx="320" cy="150" rx="98" ry="112" fill="#2c1b12"/><path d="M238 165 Q236 80 320 78 Q404 80 402 165 Q400 235 362 268 Q320 298 278 268 Q240 235 238 165Z" fill="url(#s)"/><ellipse cx="234" cy="182" rx="10" ry="22" fill="#c98f6a"/><ellipse cx="406" cy="182" rx="10" ry="22" fill="#c98f6a"/><path d="M236 140 Q250 70 320 72 Q390 70 404 140 Q380 98 320 100 Q262 98 236 140Z" fill="#2c1b12"/><g transform="translate(0 36) translate(0 170) scale(1 0.673) translate(0 -170)"><ellipse cx="280" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="360" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="280" cy="172" rx="21" ry="6" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c280"><ellipse cx="280" cy="172" rx="20" ry="5"/></clipPath><g clip-path="url(#c280)"><circle cx="280" cy="182" r="9.5" fill="#4a2f1c"/><circle cx="280" cy="182" r="4.5" fill="#0c0805"/><circle cx="283" cy="179" r="2" fill="#fff"/></g><path d="M257 170 Q280 161.5 303 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M256 148 Q280 136 304 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><ellipse cx="360" cy="172" rx="21" ry="6" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c360"><ellipse cx="360" cy="172" rx="20" ry="5"/></clipPath><g clip-path="url(#c360)"><circle cx="360" cy="182" r="9.5" fill="#4a2f1c"/><circle cx="360" cy="182" r="4.5" fill="#0c0805"/><circle cx="363" cy="179" r="2" fill="#fff"/></g><path d="M337 170 Q360 161.5 383 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M336 148 Q360 136 384 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><path d="M312 160 L305 205 Q320 222 335 205 L328 160Z" fill="url(#n)" filter="url(#b)"/><path d="M303 209 Q309 216 315 212 M325 212 Q331 216 337 209" fill="none" stroke="#7c4a32" stroke-width="3.5" stroke-linecap="round"/><path d="M291 240 Q308 231 320 236 Q332 231 349 240 Q320 246 291 240Z" fill="#b4574f"/><path d="M291 240 Q320 246 349 240 Q320 262 291 240Z" fill="#c76a60"/><path d="M291 240 Q320 246 349 240" stroke="#6e2f2a" stroke-width="2" fill="none"/></g></svg>`,
};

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
  // The camera becomes a canvas showing the drawn face; the microphone stays synthetic.
  await page.addInitScript((faces) => {
    const w = window as unknown as { look: string };
    w.look = "screen";
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      const s = await real(c);
      if (!c?.video) return s;
      for (const t of s.getVideoTracks()) { t.stop(); s.removeTrack(t); }
      const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 360 });
      const g = canvas.getContext("2d")!;
      const img = Object.fromEntries(Object.entries(faces).map(([k, svg]) => [k, Object.assign(new Image(), { src: `data:image/svg+xml,${encodeURIComponent(svg)}` })]));
      await Promise.all(Object.values(img).map((i) => i.decode()));
      let n = 0;
      setInterval(() => { g.drawImage(img[w.look] ?? img.screen, Math.sin(n++ / 20), 0); }, 50);
      s.addTrack(canvas.captureStream(20).getVideoTracks()[0]);
      return s;
    };
  }, FACES);
  await page.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await page.getByRole("button", { name: "Read the conditions" }).click();
  await expect(page.getByText("Looking away from the screen", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "AGREE & CONTINUE" }).click();
  await page.getByRole("button", { name: "Run the check" }).click();
  await page.getByRole("button", { name: "Share my screen" }).click();
  await page.getByRole("button", { name: "Start exam" }).click();
  await expect(page.getByText(/^Live in the exam room/)).toBeVisible({ timeout: 20_000 });

  const events = async () => ((await (await hr.request.get(`/api/exam-sittings/${row.session_id}/timeline`)).json()) as { label: string }[]).map((e) => e.label);
  // Looking at the screen: the model loads, learns this position and notes nothing.
  await page.waitForTimeout(25_000);
  const quiet = await events();
  expect(quiet.filter((l) => /Looked|Face|Looking/.test(l))).toEqual([]);
  // Down at a phone, then back.
  await page.evaluate(() => { (window as unknown as { look: string }).look = "down"; });
  await expect.poll(events, { timeout: 20_000 }).toContain("Looked down for several seconds");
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
