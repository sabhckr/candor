import { expect, test, type Page } from "@playwright/test";

/**
 * The pages a person actually works in, at the widths they actually use: a phone, a
 * tablet, and a laptop. It checks the one thing a layout must never do, which is run off
 * the side of the window so part of it cannot be reached, and saves a picture of each
 * so a person can look at them.
 */

const HR_EMAIL = process.env.E2E_HR_EMAIL ?? "hr@sample.candor.test";
const PASSWORD = process.env.CANDOR_DEV_PASSWORD;

test.skip(!PASSWORD, "set CANDOR_DEV_PASSWORD (see backend/.env) to run e2e tests");

const SIZES = [
  { name: "phone", width: 375, height: 812 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "laptop", width: 1280, height: 800 },
];

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(HR_EMAIL);
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Interviews" })).toBeVisible();
}

/** Nothing may stick out past the right edge of the window. A wide table is allowed to
 * scroll sideways inside its own box; the page itself is not. */
async function fitsTheWindow(page: Page): Promise<{ over: number; worst: string }> {
  return page.evaluate(() => {
    const limit = document.documentElement.clientWidth;
    let worst = "";
    let over = Math.max(0, document.documentElement.scrollWidth - limit);
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      // Inside something that scrolls sideways on purpose: its own business.
      let p: HTMLElement | null = el.parentElement;
      let scrolls = false;
      while (p && p !== document.body) {
        const o = getComputedStyle(p).overflowX;
        if (o === "auto" || o === "scroll") { scrolls = true; break; }
        p = p.parentElement;
      }
      if (scrolls) continue;
      const right = el.getBoundingClientRect().right;
      if (right - limit > over) {
        over = right - limit;
        worst = `${el.tagName.toLowerCase()}.${el.className.toString().slice(0, 60)}`;
      }
    }
    return { over: Math.round(over), worst };
  });
}

// Every page a person works in, not only the lists. The forms were the ones left out, and
// the exam editor was running off the side of a narrow window because a fieldset will not
// shrink below its widest content unless it is told it may.
const PAGES = [
  ["dashboard", "/dashboard"],
  ["questions", "/dashboard/questions"],
  ["exams", "/dashboard/exams"],
  ["exam-editor", "/dashboard/exams/new"],
  ["interviews", "/dashboard/interviews"],
  ["interview-new", "/dashboard/interviews/new"],
  ["jobs", "/dashboard/jobs"],
  ["categories", "/dashboard/settings/categories"],
] as const;

// One sign-in for all three widths: signing in once per width trips the login rate limit
// when the whole suite runs, and the window size is nothing to do with signing in anyway.
test("the pages fit a phone, a tablet and a laptop", async ({ page }) => {
  await signIn(page);
  for (const size of SIZES) {
    await page.setViewportSize({ width: size.width, height: size.height });
    for (const [name, url] of PAGES) {
      await page.goto(url);
      await page.waitForLoadState("networkidle");
      await page.screenshot({ path: `e2e-screens/${name}-${size.name}.png`, fullPage: true });
      const { over, worst } = await fitsTheWindow(page);
      // A pixel or two is rounding; anything more is part of the page out of reach.
      expect(over, `${name} runs ${over}px past the edge at ${size.width}px: ${worst}`).toBeLessThan(4);
    }
  }
});

// The pages anyone can open without signing in. A candidate meets these on their own phone
// before they ever reach an exam, so they are held to the same rule.
const PUBLIC_PAGES = [
  ["login", "/login"],
  ["join", "/join"],
  ["join-privacy", "/join/privacy"],
  ["privacy-notice", "/privacy-notice"],
] as const;

test("the pages anyone can open fit a phone, a tablet and a laptop", async ({ page }) => {
  for (const size of SIZES) {
    await page.setViewportSize({ width: size.width, height: size.height });
    for (const [name, url] of PUBLIC_PAGES) {
      await page.goto(url);
      await page.waitForLoadState("networkidle");
      const { over, worst } = await fitsTheWindow(page);
      expect(over, `${name} runs ${over}px past the edge at ${size.width}px: ${worst}`).toBeLessThan(4);
    }
  }
});
