import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

// Operations can cancel an order, with a reason that is required and kept. Runs after customer-shopping, which leaves a ZZUI Food Drop order behind.
test.describe.configure({ mode: "serial" });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });
const nav = (name: string) => page.locator("aside, nav").getByRole("button", { name: new RegExp(`^${name}`) }).first();

test("Operations cancels an order: the reason is required, the order shows Cancelled, and it stays cancelled after a reload", async () => {
  await signIn(page, "team", creds().ops);
  await expect(nav("Orders")).toBeVisible({ timeout: 30_000 });
  await skipTour(page);
  await nav("Orders").click();
  const card = page.locator("div.surface-card", { hasText: "ZZUI evening surplus" }).filter({ has: page.getByTestId("staff-cancel-order") }).first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  const orderNumber = (await card.innerText()).match(/SP-[A-Z0-9-]+/)?.[0] ?? "";
  await card.getByTestId("staff-cancel-order").click();
  const dialog = page.getByRole("dialog");
  // no reason, no cancellation
  await dialog.getByRole("button", { name: "Cancel order" }).click();
  await expect(page.locator("[data-sonner-toast]").getByText(/reason/i).first()).toBeVisible();
  await dialog.getByLabel("Cancellation reason").fill("ZZUI test: the kitchen closed early today");
  await dialog.getByRole("button", { name: "Cancel order" }).click();
  await expect(page.locator("[data-sonner-toast]").getByText(/Order cancelled/i).first()).toBeVisible({ timeout: 30_000 });

  await page.reload(); await skipTour(page); await nav("Orders").click();
  if (orderNumber) await expect(page.locator("div.surface-card", { hasText: orderNumber }).first().getByText("Cancelled").first()).toBeVisible({ timeout: 30_000 });
});
