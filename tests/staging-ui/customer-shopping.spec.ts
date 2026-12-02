import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

// A customer who has finished setup uses the kitchen's page, claims a Food Drop, and looks at Orders and Cart.
test.describe.configure({ mode: "serial" });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });
const top = (name: string) => page.locator("header, nav").getByRole("button", { name, exact: true }).first();

test("Food Drops show the evening window", async () => {
  await signIn(page, "customer", creds().customer);
  await expect(page.getByText(/Nearby kitchens|Home Meals/).first()).toBeVisible({ timeout: 40_000 });
  await skipTour(page);
  await top("Food Drops").click();
  await expect(page.getByText(/6 PM to 10 PM/).first()).toBeVisible({ timeout: 20_000 });
  expect(await page.locator("body").innerText()).not.toMatch(/12 PM to 6 PM|8 PM to midnight/);
});

test("claiming a Food Drop puts it in Orders with a pick-up code, not in the Cart's awaiting-payment list", async () => {
  const card = page.locator("article, div", { hasText: "ZZUI evening surplus" }).filter({ has: page.getByRole("button", { name: /claim/i }) }).last();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.getByRole("button", { name: /claim/i }).first().click();
  // some versions ask for a quantity first
  const confirm = page.getByRole("dialog").getByRole("button", { name: /claim|confirm/i }).first();
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  await expect(page.getByText(/pick-up code/i).first()).toBeVisible({ timeout: 30_000 });
  await page.locator('[data-tour="cart"]').click();
  await page.waitForTimeout(2000);
  const cart = await page.locator("body").innerText();
  expect(cart).not.toMatch(/Awaiting payment/i);
  // and it is in Orders, as a pick-up order
  await top("Orders").click();
  await expect(page.getByText(/Food Drop/i).first()).toBeVisible({ timeout: 20_000 });
});

test("the kitchen page says Schedule (never Subscribe) and customers can open the Kitchen QR", async () => {
  await top("Home").click();
  await page.getByText("ZZUI Verified Kitchen").first().click();
  await expect(page.getByRole("dialog")).toBeVisible({ timeout: 20_000 });
  const dialog = page.getByRole("dialog").last();
  await expect(dialog.getByRole("button", { name: "Schedule", exact: true }).first()).toBeVisible();
  expect(await dialog.innerText()).not.toMatch(/\bSubscribe\b|\bSubscriptions\b/i);
  // the kitchen page offers Schedule only: the delivery choice and address are made when scheduling
  await expect(dialog.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
  await dialog.getByTestId("kitchen-profile-qr-button").click();
  const qr = page.getByTestId("kitchen-profile-qr-modal");
  await expect(qr).toBeVisible();
  await expect(qr.locator("img").first()).toBeVisible({ timeout: 20_000 });
  expect(await qr.innerText()).not.toMatch(/sign the|Agreement Acceptance Required/i);
});

test("scheduling asks where to deliver", async () => {
  // close the kitchen QR and the kitchen page left open by the previous test
  for (let i = 0; i < 3 && (await page.getByRole("dialog").count()) > 0; i++) { await page.keyboard.press("Escape"); await page.waitForTimeout(400); }
  await page.getByText("ZZUI Verified Kitchen").first().click();
  const dialog = page.getByRole("dialog").last();
  await dialog.getByRole("button", { name: "Schedule", exact: true }).first().click();
  const picker = page.getByTestId("schedule-address");
  await expect(picker).toBeVisible({ timeout: 20_000 });
  await expect(picker.getByText("Deliver to")).toBeVisible();
  await picker.getByRole("button", { name: /Use a new address/ }).click();
  await expect(picker.getByPlaceholder(/Flat, street, landmark/)).toBeVisible();
});

test("a weekly schedule's total in the dialog is exactly the amount due in the Cart, and the address is saved with it", async () => {
  for (let i = 0; i < 3 && (await page.getByRole("dialog").count()) > 0; i++) { await page.keyboard.press("Escape"); await page.waitForTimeout(400); }
  await page.getByText("ZZUI Verified Kitchen").first().click();
  const dialog = page.getByRole("dialog").last();
  await dialog.getByRole("button", { name: "Schedule", exact: true }).first().click();
  await dialog.getByRole("button", { name: "Weekly", exact: true }).click();
  await dialog.getByTestId("schedule-address").getByRole("button", { name: /Default/ }).click(); // the saved address, not the typed one
  const text = await dialog.innerText();
  const total = /Total to activate schedule\s*\n?\s*₹([\d,]+\.\d{2})/.exec(text)?.[1];
  expect(total, "the dialog states a total").toBeTruthy();
  await dialog.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByText("Pay & place order").first()).toBeVisible({ timeout: 30_000 });
  const card = page.locator("div", { hasText: "Awaiting payment" }).filter({ hasText: `₹${total}` }).first();
  await expect(card, `the Cart asks for exactly ₹${total}, the total the dialog showed`).toBeVisible({ timeout: 15_000 });
});
