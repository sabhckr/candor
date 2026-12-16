import { spawn } from "node:child_process";
import path from "node:path";
import { devices, expect, test, type Page } from "@playwright/test";

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;
const HELPER = path.resolve(__dirname, "../../companion/app-check/candor_app_check.py");

test.skip(!PASSWORD, "set CANDOR_DEV_PASSWORD (see backend/.env) to run e2e tests");

// Screen sharing picks the synthetic "entire screen" without a dialog.
test.use({
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--auto-select-desktop-capture-source=Entire screen",
    ],
  },
});

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(HR_EMAIL);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Interviews" })).toBeVisible();
}

test("setup checks: full screen, screen sharing, app check helper and phone companion", async ({ browser, baseURL }) => {
  test.setTimeout(240_000);

  // --- HR schedules with every setup check ----------------------------------------------
  const hrContext = await browser.newContext();
  const hr = await hrContext.newPage();
  await signIn(hr);
  await hr.goto("/dashboard/interviews/new");
  const stamp = Date.now();
  const name = `Setup Candidate ${stamp}`;
  await hr.getByLabel("Full name").fill(name);
  await hr.getByLabel("Email").fill(`setup-${stamp}@example.com`);
  for (const label of ["Full-screen interview", "Screen sharing", "App check (desktop helper)", "Phone companion"]) {
    await hr.getByRole("checkbox", { name: new RegExp(label.replace(/[()]/g, "\\$&")) }).check();
  }
  await hr.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(hr.getByRole("heading", { name })).toBeVisible();
  await expect(hr.getByRole("region", { name: "Setup checks" })).toBeVisible();
  await hr.getByRole("button", { name: "Create invitation link" }).click();
  const link = await hr.getByLabel("Invitation link").inputValue();
  const detailUrl = hr.url();

  // --- The candidate sees the checks in the agreement and agrees ---------------------------
  const candContext = await browser.newContext();
  const cand = await candContext.newPage();
  await cand.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await cand.getByRole("button", { name: "Read the monitoring agreement" }).click();
  await expect(cand.getByText("Setup check for this interview")).toHaveCount(4);
  await expect(cand.getByText(/The published app list/)).toBeVisible();
  await cand.getByRole("button", { name: "I agree to this monitoring" }).click();
  await cand.getByRole("button", { name: "Start check" }).click();
  await cand.getByRole("button", { name: "Save and continue" }).click({ timeout: 20_000 });
  await expect(cand.getByRole("heading", { name: "You’re all set." })).toBeVisible();

  await hr.goto(detailUrl);
  await hr.getByRole("button", { name: "Open the interview room" }).click();
  await expect(hr).toHaveURL(/\/dashboard\/live\/[\w-]+$/, { timeout: 30_000 });
  await hr.getByRole("button", { name: "Join to observe only" }).click();
  const panel = hr.getByRole("region", { name: "Setup checks" });
  const feed = hr.getByRole("region", { name: "Observation feed" });
  await expect(panel).toBeVisible();

  // --- Join opens full screen; leaving it is noted with its duration ----------------------
  await expect(cand.getByRole("heading", { name: "Your interview room is open" })).toBeVisible({ timeout: 15_000 });
  await expect(cand.getByText("Full screen.", { exact: false }).first()).toBeVisible();
  await cand.getByRole("button", { name: "Join interview" }).click();
  await expect(cand.getByText("Monitoring active")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => cand.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  const card = cand.getByRole("region", { name: "Setup checks for this interview" });
  await expect(card.getByText("in full screen")).toBeVisible();

  await cand.evaluate(() => document.exitFullscreen());
  await expect(cand.getByText("This interview is set to run in full screen.")).toBeVisible();
  await cand.waitForTimeout(2500);
  await cand.getByRole("button", { name: "Return to full screen" }).first().click();
  await expect.poll(() => cand.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  await expect(feed.getByText(/^Left full screen for \d+ s$/)).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByText(/Left full screen 1 time/)).toBeVisible();

  // --- Screen sharing: live to HR, never recorded -------------------------------------------
  await card.getByRole("button", { name: "Share your screen" }).click();
  await expect(card.getByText(/sharing (your entire screen|one window|one browser tab|your screen)/)).toBeVisible({ timeout: 15_000 });
  await expect(feed.getByText(/^Screen sharing started: /)).toBeVisible({ timeout: 15_000 });
  const shared = hr.getByRole("region", { name: "Candidate’s shared screen" });
  await expect(shared).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => shared.locator("video").evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(shared.getByText("Live only, not recorded")).toBeVisible();
  const shots = process.env.E2E_SCREENSHOTS;
  if (shots) {
    await hr.setViewportSize({ width: 1600, height: 1000 });
    await hr.waitForTimeout(1500);
    await hr.screenshot({ path: `${shots}/hr-setup-checks.png`, fullPage: true });
    await cand.screenshot({ path: `${shots}/candidate-setup-checks.png`, fullPage: true });
  }
  await card.getByRole("button", { name: "Stop sharing" }).click();
  await expect(feed.getByText("Screen sharing stopped")).toBeVisible({ timeout: 15_000 });
  await expect(shared).toHaveCount(0, { timeout: 15_000 });

  // --- App check: the real helper, run as a candidate would -------------------------------
  await card.getByRole("button", { name: "Get a pairing code" }).click();
  const code = (await card.locator("strong.font-mono").textContent())!.trim();
  expect(code).toMatch(/^\d{4}-\d{4}$/);
  const out: string[] = [];
  const helper = spawn("python3", [HELPER, "--server", baseURL!, "--code", code]);
  helper.stdout.on("data", (d: Buffer) => out.push(d.toString()));
  helper.stderr.on("data", (d: Buffer) => out.push(d.toString()));
  await expect(feed.getByText(/^App check connected \((macOS|Linux|Windows)\)$/)).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByText(/^Reporting from /)).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText("reporting")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => out.join(""), { timeout: 15_000 }).toContain("sending ");
  helper.kill("SIGINT");
  await new Promise((r) => helper.once("exit", r));
  await expect(feed.getByText("App check stopped by the candidate")).toBeVisible({ timeout: 15_000 });

  // --- Phone companion: opened from the link on a phone -------------------------------------
  await card.getByRole("button", { name: "Link your phone" }).click();
  await expect(card.getByRole("img", { name: "QR code for the phone companion link" })).toBeVisible();
  const phoneLink = (await card.locator("p.break-all").textContent())!.trim();
  expect(phoneLink).toContain("/companion#");
  const phoneContext = await browser.newContext({ ...devices["iPhone 13"] });
  const phone = await phoneContext.newPage();
  await phone.goto(phoneLink);
  await expect(phone.getByText(/Connected to your interview with/)).toBeVisible({ timeout: 15_000 });
  expect(phone.url()).not.toContain("#"); // token moved out of the address bar
  await expect(feed.getByText("Phone companion connected")).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText("open on your phone")).toBeVisible({ timeout: 15_000 });
  const setVisibility = (state: "hidden" | "visible") =>
    phone.evaluate((s) => {
      Object.defineProperty(document, "visibilityState", { value: s, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  await setVisibility("hidden");
  await phone.waitForTimeout(2500);
  await setVisibility("visible");
  await expect(feed.getByText(/^Phone companion page left for \d+ s$/)).toBeVisible({ timeout: 15_000 });
  // Reloading closes the page (reported as closed) and opens it again from the same tab.
  await phone.reload();
  await expect(feed.getByText("Phone companion closed")).toBeVisible({ timeout: 15_000 });
  await expect(phone.getByText(/Connected to your interview with/)).toBeVisible({ timeout: 15_000 });
  await expect(feed.getByText("Phone companion connected")).toHaveCount(2, { timeout: 15_000 });
  if (shots) {
    await phone.screenshot({ path: `${shots}/phone-companion.png` });
    await hr.screenshot({ path: `${shots}/hr-setup-panel-after.png`, fullPage: true });
  }

  // Nothing in the feed or the panel draws a conclusion about the candidate.
  const text = (await feed.textContent()) + " " + (await panel.textContent());
  expect(text).not.toMatch(/cheat|suspic|dishonest|integrity|distract|nervous/i);

  // --- End and replay ------------------------------------------------------------------------
  await hr.getByRole("button", { name: "End interview" }).click();
  await hr.getByRole("button", { name: "End interview" }).last().click();
  await expect(hr.getByRole("heading", { name: "The interview has ended" })).toBeVisible({ timeout: 15_000 });
  await expect(phone.getByText(/room closed or the link expired/)).toBeVisible({ timeout: 20_000 });
  await hr.getByRole("link", { name: "Open replay" }).click();
  await expect(hr.getByRole("heading", { name: `Replay: ${name}` })).toBeVisible({ timeout: 30_000 });
  await expect(hr.getByRole("region", { name: "Setup checks" })).toBeVisible();

  await phoneContext.close();
  await candContext.close();
  await hrContext.close();
});
