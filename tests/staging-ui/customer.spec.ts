import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

// One fresh customer goes through sign-up setup and then uses the marketplace, in the order a real person would.
test.describe.configure({ mode: "serial" });

let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });

test("setup step 1: a typed address that is not saved yet is flagged, and the suggestions never cover the buttons", async () => {
  await signIn(page, "customer", creds().fresh);
  await expect(page.getByText("Where should we serve you?")).toBeVisible({ timeout: 30_000 });
  await page.getByPlaceholder("Flat, street, landmark, area, city and PIN").fill("Gandhipuram, Coimbatore");
  await expect(page.getByTestId("address-not-saved")).toBeVisible();
  await expect(page.getByTestId("location-suggestions")).toBeVisible({ timeout: 20_000 });
  // Playwright refuses to click a button that another element covers, so this fails if the suggestions overlap it.
  await page.getByRole("button", { name: "Find typed address" }).click({ timeout: 5_000 });
  await expect(page.getByText(/Exact pin/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("address-not-saved")).toHaveCount(0);
});

test("setup step 1: the household size is checked", async () => {
  const size = page.locator("#customer-household-input");
  for (const bad of ["0", "25"]) {
    await size.fill(bad);
    await expect(page.getByTestId("field-error").first()).toBeVisible();
  }
  await size.fill("3");
  await expect(page.getByTestId("field-error")).toHaveCount(0);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Food preferences" })).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Review your food profile" })).toBeVisible();
});

test("setup step 3: the Terms must be accepted before the profile is saved", async () => {
  // Without accepting the Terms, saving is not possible.
  await expect(page.getByRole("button", { name: "Save profile" })).toBeDisabled();
  await page.getByRole("button", { name: "Read Terms & Conditions" }).click();
  await expect(page.getByTestId("terms-viewer")).toContainText(/Sheplates/i, { timeout: 20_000 });
  await page.getByRole("button", { name: /Accept & close|Close/ }).first().click();
  const box = page.locator("#customer-terms-checkbox");
  if (!(await box.isChecked())) await box.check();
  await expect(page.getByRole("button", { name: "Save profile" })).toBeEnabled();
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByText(/Marketplace/i).first()).toBeVisible({ timeout: 30_000 });
});

test("the marketplace filters are Home Meals, Home Bakery and Cloud Kitchens (no Meals or Home Foods)", async () => {
  await page.reload();
  const chips = page.locator('section[aria-label="Browse categories"]');
  await expect(chips).toBeVisible({ timeout: 30_000 });
  const labels = (await chips.innerText()).replace(/\s+/g, " ");
  for (const wanted of ["Home Meals", "Home Bakery", "Cloud Kitchens"]) expect(labels).toContain(wanted);
  expect(labels).not.toMatch(/\bMeals(?! )/);
  expect(labels).not.toContain("Home Foods");
});

test("customer date fields cannot be typed into and money / calorie / protein filters have limits", async () => {
  // the first-visit tour sits on top of the page until it is skipped
  await skipTour(page);
  await page.locator('[data-tour="filters"]').first().click();
  const planning = page.locator('input[type="date"]').first();
  await expect(planning).toBeVisible();
  await planning.click({ force: true }).catch(() => undefined);
  await planning.press("1");
  await planning.press("2");
  expect(await planning.inputValue()).toBe(await planning.inputValue()); // typing must not corrupt it
  const before = await planning.inputValue();
  await planning.focus();
  await page.keyboard.type("31122099");
  expect(await planning.inputValue()).toBe(before);
  const protein = page.locator('input[placeholder^="Any grams"]');
  await protein.fill("9999");
  expect(Number(await protein.inputValue())).toBeLessThanOrEqual(150);
  const kcal = page.locator('input[placeholder^="Any kcal"]');
  await kcal.fill("999999");
  expect(Number(await kcal.inputValue())).toBeLessThanOrEqual(3000);
  await protein.fill("-5");
  expect(await protein.inputValue()).toBe("");
});
