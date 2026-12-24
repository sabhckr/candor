import { expect, test, type Page } from "@playwright/test";

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;

test.skip(
  !PASSWORD || !process.env.CANDOR_LIVEKIT_API_KEY,
  "needs CANDOR_DEV_PASSWORD and a LiveKit server (as the other live specs do)",
);

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(HR_EMAIL);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Interviews" })).toBeVisible();
}

/** True if any <video> on the page is still fed by a live camera or microphone track. */
async function liveTracks(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("video")].some((v) =>
      ((v.srcObject as MediaStream | null)?.getTracks() ?? []).some((t) => t.readyState === "live"),
    ),
  );
}

test("live room: HR sees the candidate's video and observations; withdrawing stops everything", async ({ browser }) => {
  test.setTimeout(270_000);

  // --- HR schedules and invites; the candidate agrees and reaches the waiting room -------
  const hrContext = await browser.newContext();
  const hr = await hrContext.newPage();
  await signIn(hr);
  await hr.goto("/dashboard/interviews/new");
  const stamp = Date.now();
  const name = `Live Candidate ${stamp}`;
  await hr.getByLabel("Full name").fill(name);
  await hr.getByLabel("Email").fill(`live-${stamp}@example.com`);
  await hr.getByRole("button", { name: /Indra Interviewer/ }).click();
  await hr.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(hr.getByRole("heading", { name })).toBeVisible();
  await hr.getByRole("button", { name: "Create invitation link" }).click();
  const link = await hr.getByLabel("Invitation link").inputValue();
  const detailUrl = hr.url();

  const candContext = await browser.newContext();
  const cand = await candContext.newPage();
  const consoleErrors: string[] = [];
  for (const [who, page] of [["hr", hr], ["candidate", cand]] as const) {
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(`${who}: ${m.text()}`);
    });
  }
  await cand.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await cand.getByRole("button", { name: "Read the monitoring agreement" }).click();
  await cand.getByRole("button", { name: "I agree to this monitoring" }).click();
  await cand.getByRole("button", { name: "Start check" }).click();
  await cand.getByRole("button", { name: "Save and continue" }).click({ timeout: 20_000 });
  await expect(cand.getByRole("heading", { name: "You’re all set." })).toBeVisible();
  await expect(cand.getByRole("button", { name: "Join interview" })).toHaveCount(0);
  expect(await liveTracks(cand)).toBe(false);

  // --- HR opens the room and joins to observe ----------------------------------------------
  await hr.goto(detailUrl);
  await hr.getByRole("button", { name: "Open the interview room" }).click();
  await expect(hr).toHaveURL(/\/dashboard\/live\/[\w-]+$/, { timeout: 30_000 });
  const liveUrl = hr.url();
  await hr.getByRole("button", { name: "Join to observe only" }).click();
  await expect(hr.getByText("Approximate signals, not evidence.")).toBeVisible();
  await expect(hr.getByText("Candidate not connected")).toBeVisible();

  // --- The candidate sees the room open, reads what switches on, and joins ---------------
  await expect(cand.getByRole("heading", { name: "Your interview room is open" })).toBeVisible({ timeout: 15_000 });
  await expect(cand.getByText("When you join, these switch on")).toBeVisible();
  expect(await liveTracks(cand)).toBe(false); // still nothing on before Join
  await cand.getByRole("button", { name: "Join interview" }).click();
  await expect(cand.getByText("Monitoring active")).toBeVisible({ timeout: 15_000 });
  expect(await liveTracks(cand)).toBe(true);

  // --- HR: video plus live measurements ---------------------------------------------------
  await expect(hr.getByText("Candidate in the room")).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => hr.evaluate(() => [...document.querySelectorAll("video")].some((v) => v.readyState >= 2 && v.videoWidth > 0)), { timeout: 30_000 })
    .toBe(true);
  const visibility = hr.getByRole("region", { name: "Face and body visibility" });
  await expect(visibility.getByText("Faces detected")).toBeVisible({ timeout: 60_000 });
  await expect(hr.getByRole("region", { name: "Audio" }).getByRole("meter", { name: "Microphone level" })).toBeVisible({ timeout: 20_000 });

  // Eyes, sound direction, answer timing and hardware: measurements or an honest reason.
  // (The synthetic camera shows no face, so eye measurement reports why it can't measure.)
  const eyes = hr.getByRole("region", { name: "Eyes", exact: true });
  await expect(eyes.getByText(/not measurable|no face/i).first()).toBeVisible({ timeout: 30_000 });
  await expect(eyes.getByText(/pupil size is not measured/)).toBeVisible();
  const direction = hr.getByRole("region", { name: "Sound direction" });
  // One channel: unavailable with the reason. Two (Chrome's fake device): side only, with why.
  await expect(direction.getByText(/channel|spacing/).first()).toBeVisible({ timeout: 20_000 });
  await expect(hr.getByRole("region", { name: "Question → answer timing" }).getByText(/interviewer’s microphone|Waiting for an interviewer/)).toBeVisible();
  const hardware = hr.getByRole("region", { name: "Measurement hardware" });
  await expect(hardware.getByRole("table", { name: "Measurement pipelines" })).toBeVisible({ timeout: 30_000 });
  await expect(hardware.getByText(/pupil size/)).toBeVisible();
  // Rates are counted on the candidate's device: the camera row shows a measured rate.
  await expect(hardware.getByRole("row").filter({ hasText: /^camera/i })).toContainText(/\d+(\.\d)? \/s\s*—?$/, { timeout: 20_000 });
  await expect(hardware.getByText(/frames actually processed per second/)).toBeVisible();
  // Frames reach the vision worker straight from the camera track: no second <video>.
  await expect(cand.locator("video[data-candor-processing]")).toHaveCount(0);
  await expect(hr.getByRole("status").filter({ hasText: /Synced to video|Landmarks not current|No landmarks yet/ })).toBeVisible();
  await expect(cand.getByText(/^Eyes: /)).toBeVisible();
  // Gaze direction: with no face in the synthetic video it is unknown, with the reason,
  // never a guess; the overlay layer is on by default and the boundary is stated.
  const gaze = hr.getByRole("region", { name: "Gaze direction" });
  await expect(gaze.getByText(/UNKNOWN|not measurable|Waiting for eye measurements/).first()).toBeVisible({ timeout: 30_000 });
  await expect(gaze.getByText(/It is not attention/)).toBeVisible();
  await expect(hr.getByRole("checkbox", { name: "Gaze direction" })).toBeChecked();

  // Guided gaze check: optional, run by the candidate, about the measurement only. With no
  // face in the synthetic video every test reports "not enough data", never a pass or fail.
  const check = hr.getByRole("region", { name: "Gaze tracking check" });
  await expect(check.getByText(/has not run the gaze tracking check/)).toBeVisible();
  await cand.getByRole("button", { name: "Check gaze tracking (optional)" }).click();
  await expect(cand.getByRole("heading", { name: "Check gaze tracking" })).toBeVisible();
  await cand.getByRole("button", { name: "Start" }).click();
  const overlay = cand.getByTestId("gaze-check");
  await expect(overlay).toHaveAttribute("data-step", "ref");
  await expect(overlay).toHaveAttribute("data-step", "eyes-left", { timeout: 10_000 });
  await expect(cand.getByText("Move only your eyes to the dot.")).toBeVisible();
  await expect(cand.getByTestId("gaze-check-summary")).toBeVisible({ timeout: 90_000 });
  await expect(cand.getByText(/not enough data/).first()).toBeVisible();
  await cand.getByRole("button", { name: "Done" }).click();
  for (const t of ["A", "B", "C", "D"]) await expect(check.getByTestId(`gaze-check-${t}`)).toHaveAttribute("data-pass", "none", { timeout: 15_000 });
  await expect(check.getByTestId("gaze-check-gain")).toContainText("No eye-angle correction");

  // A direct detection reaches the feed straight away.
  await cand.getByRole("button", { name: "Turn camera off" }).click();
  const feed = hr.getByRole("region", { name: "Observation feed" });
  await expect(feed.getByText("Camera switched off by the candidate")).toBeVisible({ timeout: 15_000 });
  await expect(visibility.getByText(/switched their camera off/)).toBeVisible();
  await cand.getByRole("button", { name: "Turn camera on" }).click();
  await expect(feed.getByText("Camera switched back on")).toBeVisible({ timeout: 15_000 });

  // An interviewer note, and a judgmental one that is refused.
  await hr.getByLabel("Your note").fill("Asked to repeat question two");
  await hr.getByRole("button", { name: "Add", exact: true }).click();
  await expect(feed.getByText("Asked to repeat question two")).toBeVisible();
  await expect(feed.getByText("Interviewer note").first()).toBeVisible();
  await hr.getByLabel("Your note").fill("Seemed nervous");
  await hr.getByRole("button", { name: "Add", exact: true }).click();
  await expect(feed.getByRole("alert")).toBeVisible();

  // Optional screenshots for a visual check (E2E_SCREENSHOTS=dir).
  const shots = process.env.E2E_SCREENSHOTS;
  if (shots) {
    await hr.waitForTimeout(8000);
    await hr.setViewportSize({ width: 1600, height: 1000 });
    await hr.screenshot({ path: `${shots}/hr-live-room.png`, fullPage: true });
    await cand.screenshot({ path: `${shots}/candidate-room.png`, fullPage: true });
    console.log(`console errors so far:\n${consoleErrors.join("\n")}`);
  }

  // Review a detected observation.
  await feed.getByRole("button", { name: "Noted" }).first().click();
  await expect(feed.getByText("Noted by reviewer").first()).toBeVisible();

  // --- The candidate withdraws mid-interview: everything stops on both sides ------------
  await cand.getByRole("button", { name: "Withdraw agreement" }).click();
  await cand.getByRole("button", { name: "Withdraw", exact: true }).click();
  await expect(cand.getByRole("heading", { name: "You withdrew your agreement" })).toBeVisible({ timeout: 15_000 });
  expect(await liveTracks(cand)).toBe(false);
  await expect(cand.locator('video[aria-hidden="true"]')).toHaveCount(0); // processing video removed
  await expect(hr.getByRole("heading", { name: "The candidate withdrew their agreement" })).toBeVisible({ timeout: 15_000 });

  // --- Replay ------------------------------------------------------------------------------
  await hr.getByRole("link", { name: "Open replay" }).click();
  await expect(hr.getByRole("heading", { name: `Replay: ${name}` })).toBeVisible({ timeout: 30_000 });
  await expect(hr.getByText("Ended because the candidate withdrew their agreement")).toBeVisible();
  await expect(hr.getByText("Asked to repeat question two", { exact: true })).toBeVisible();
  await expect(hr.getByRole("slider", { name: /Timeline/ })).toBeVisible();
  await expect(hr.getByText(/landmark positions are never stored/)).toBeVisible();
  expect(liveUrl).toContain("/dashboard/live/");

  await hrContext.close();
  await candContext.close();
});
