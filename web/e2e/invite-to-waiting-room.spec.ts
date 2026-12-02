import { expect, test, type Page } from "@playwright/test";

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;

test.skip(!PASSWORD, "set CANDOR_DEV_PASSWORD (see backend/.env) to run e2e tests");

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(HR_EMAIL);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Interviews" })).toBeVisible();
}

test("HR invites a candidate who consents, passes the device check and reaches the waiting room", async ({
  browser,
}) => {
  // --- HR: schedule and invite -------------------------------------------------------
  const hrContext = await browser.newContext();
  const hr = await hrContext.newPage();
  await signIn(hr);
  await hr.goto("/dashboard/interviews/new");
  const stamp = Date.now();
  await hr.getByLabel("Full name").fill(`E2E Candidate ${stamp}`);
  await hr.getByLabel("Email").fill(`e2e-${stamp}@example.com`);
  await hr.getByRole("button", { name: /Indra Interviewer/ }).click();
  await hr.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(hr.getByRole("heading", { name: `E2E Candidate ${stamp}` })).toBeVisible();
  await hr.getByRole("button", { name: "Create invitation link" }).click();
  const link = await hr.getByLabel("Invitation link").inputValue();
  expect(link).toMatch(/\/join#[\w-]{40,}$/);

  // --- Candidate: separate browser context (no staff cookie) --------------------------
  const candContext = await browser.newContext();
  const cand = await candContext.newPage();
  await cand.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await expect(cand.getByRole("heading", { name: "Hello E2E." })).toBeVisible();
  // The token is stripped from the address bar once exchanged for a cookie.
  expect(cand.url()).not.toContain("#");

  await cand.getByRole("button", { name: "Read the monitoring agreement" }).click();
  // One consolidated agreement: every category, its purpose, retention, access and rights,
  // with no per-item checkboxes to click through.
  await expect(cand.getByRole("heading", { name: "Interview monitoring agreement" })).toBeVisible();
  for (const category of ["Live camera video", "Speech-to-text transcript", "Visual observation", "AI-written summaries", "Session recording"]) {
    await expect(cand.getByText(category, { exact: true })).toBeVisible();
  }
  await expect(cand.getByText("How long it is kept", { exact: true })).toBeVisible();
  await expect(cand.getByText(/90 days after the interview/)).toBeVisible();
  await expect(cand.getByRole("heading", { name: "Your rights" })).toBeVisible();
  await expect(cand.getByRole("checkbox")).toHaveCount(0);
  await expect(cand.getByRole("link", { name: "Read the complete privacy notice" })).toHaveAttribute("href", "/privacy-notice");
  await cand.getByRole("button", { name: "I agree to this monitoring" }).click();

  await expect(cand.getByRole("heading", { name: "Check your setup" })).toBeVisible();
  await cand.getByRole("button", { name: "Start check" }).click();
  await expect(cand.getByRole("button", { name: "Save and continue" })).toBeVisible({
    timeout: 20_000,
  });
  await expect(cand.getByText("Camera: OK")).toBeAttached();
  await expect(cand.getByText("Microphone: OK")).toBeAttached();
  await cand.getByRole("button", { name: "Save and continue" }).click();

  await expect(cand.getByRole("heading", { name: "You’re all set." })).toBeVisible();
  await expect(cand.getByText("Your camera is off now.")).toBeVisible();

  // --- HR sees the measured result ------------------------------------------------------
  await hr.reload();
  await expect(hr.getByText("Ready to join")).toBeVisible();
  await expect(hr.getByRole("region", { name: "Monitoring agreement" }).getByText("Agreed", { exact: true })).toBeVisible();

  await hrContext.close();
  await candContext.close();
});

test("declining monitoring leads to an alternative, and the candidate can reconsider", async ({
  browser,
}) => {
  const hrContext = await browser.newContext();
  const hr = await hrContext.newPage();
  await signIn(hr);
  await hr.goto("/dashboard/interviews/new");
  const stamp = Date.now();
  await hr.getByLabel("Full name").fill(`Decline Path ${stamp}`);
  await hr.getByLabel("Email").fill(`decline-${stamp}@example.com`);
  await hr.getByRole("button", { name: "Schedule", exact: true }).click();
  await hr.getByRole("button", { name: "Create invitation link" }).click();
  const link = await hr.getByLabel("Invitation link").inputValue();

  const candContext = await browser.newContext();
  const cand = await candContext.newPage();
  await cand.goto(link.replace(/^https?:\/\/[^/]+/, ""));
  await cand.getByRole("button", { name: "Read the monitoring agreement" }).click();
  await cand.getByRole("button", { name: "I’d like an alternative interview" }).click();
  await expect(cand.getByRole("heading", { name: "Let’s find another way" })).toBeVisible();

  await cand.getByRole("button", { name: "Review the monitoring agreement again" }).click();
  await expect(cand.getByRole("heading", { name: "Interview monitoring agreement" })).toBeVisible();

  await hr.reload();
  await expect(hr.getByText("Alternative needed")).toBeVisible();
  await hrContext.close();
  await candContext.close();
});

test("the complete privacy notice is readable without an invitation", async ({ page }) => {
  await page.goto("/privacy-notice");
  await expect(page.getByRole("heading", { name: "Interview privacy notice" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Who is responsible" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your rights and how to use them" })).toBeVisible();
});

test("an invalid invitation link shows a clear, non-revealing message", async ({ page }) => {
  await page.goto("/join#this-is-not-a-real-invitation-token-000000");
  await expect(page.getByRole("heading", { name: "We couldn’t open this invitation" })).toBeVisible();
});
