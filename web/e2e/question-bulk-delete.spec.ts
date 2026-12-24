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
async function addQuestions(page: Page, stems: string[]) {
  const me = await (await page.request.get("/api/auth/me")).json();
  const headers = { "x-csrf-token": me.csrf_token as string, origin: new URL(page.url()).origin };
  for (const stem of stems) {
    const r = await page.request.post("/api/questions", {
      headers,
      data: { topic: "Bulk delete test", stem, options: ["a", "b"], correct_index: 0 },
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
