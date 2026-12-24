import { expect, test, type Page } from "@playwright/test";

/**
 * Selecting questions in the bank and deleting them, in a real browser: individually, with
 * Select all, and the difference between a question nobody has sat (gone) and one an exam
 * uses (archived, so the exam and its report keep what they asked).
 */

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

/** Questions made straight through the API, so the test is about deleting, not authoring. */
async function addQuestions(page: Page, stems: string[], topic = "Bulk delete test") {
  const me = await (await page.request.get("/api/auth/me")).json();
  const headers = { "x-csrf-token": me.csrf_token as string, origin: new URL(page.url()).origin };
  for (const stem of stems) {
    const r = await page.request.post("/api/questions", {
      headers,
      data: { topic, stem, options: ["a", "b"], correct_index: 0 },
    });
    expect(r.ok(), await r.text()).toBeTruthy();
  }
}

async function openBank(page: Page) {
  await page.goto("/dashboard/questions");
  await expect(page.getByRole("heading", { name: "Question bank" })).toBeVisible();
}

test("select all, then delete, empties the bank", async ({ page }) => {
  await signIn(page);
  const stems = ["Bulk one?", "Bulk two?", "Bulk three?"];
  await addQuestions(page, stems);
  await openBank(page);
  await page.getByRole("combobox").first().selectOption("Bulk delete test");
  for (const s of stems) await expect(page.getByText(s)).toBeVisible();

  await page.getByLabel("Select all").check();
  await page.getByRole("button", { name: /Delete 3 selected/ }).click();
  await expect(page.getByRole("alertdialog")).toContainText("cannot be brought back");
  await page.getByRole("button", { name: "Delete", exact: true }).click();

  await expect(page.getByRole("status")).toContainText("3 questions were deleted");
  for (const s of stems) await expect(page.getByText(s)).toHaveCount(0);
});

test("one question can be picked out and deleted on its own", async ({ page }) => {
  await signIn(page);
  await addQuestions(page, ["Keep me?", "Remove me?"]);
  await openBank(page);
  await page.getByRole("combobox").first().selectOption("Bulk delete test");

  await page.getByRole("checkbox", { name: "Select: Remove me?" }).check();
  await page.getByRole("button", { name: /Delete 1 selected/ }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();

  await expect(page.getByRole("status")).toContainText("1 question was deleted");
  await expect(page.getByText("Remove me?")).toHaveCount(0);
  await expect(page.getByText("Keep me?")).toBeVisible();

  // Tidy up after itself.
  await page.getByLabel("Select all").check();
  await page.getByRole("button", { name: /Delete 1 selected/ }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("status")).toBeVisible();
});

test("a tick the topic filter is hiding is not deleted with the ones on screen", async ({ page }) => {
  // Found in review: the request carried every ticked id, while every count the user was
  // shown came from the questions the topic filter was letting through. Ticking under one
  // topic and then deleting under another silently deleted the first lot as well, for good.
  await signIn(page);
  // The question that survives is deliberately left in the bank, so each run needs its own
  // stems or the next one finds two of them.
  const run = Date.now().toString(36);
  const hidden = `Hidden by the filter ${run}?`;
  const going = `On screen, to go ${run}?`;
  await addQuestions(page, [hidden], "Bulk delete A");
  await addQuestions(page, [going], "Bulk delete B");
  await openBank(page);

  const topics = page.getByRole("combobox").first();
  await topics.selectOption("Bulk delete A");
  await page.getByRole("checkbox", { name: `Select: ${hidden}` }).check();

  // Switch topic: the tick above is now off screen and out of the count.
  await topics.selectOption("Bulk delete B");
  await page.getByRole("checkbox", { name: `Select: ${going}` }).check();
  await expect(page.getByRole("button", { name: "Delete 1 selected" })).toBeVisible();

  await page.getByRole("button", { name: "Delete 1 selected" }).click();
  await expect(page.getByRole("heading", { name: "Delete 1 question?" })).toBeVisible();
  await page.getByRole("button", { name: /^Delete/ }).last().click();
  await expect(page.getByRole("status")).toContainText("1 question was deleted");

  // The one it said it would delete is gone; the one it never mentioned is still there.
  await topics.selectOption("Bulk delete A");
  await expect(page.getByText(hidden)).toBeVisible();
  await topics.selectOption("Bulk delete B");
  await expect(page.getByText(going)).toHaveCount(0);
});
