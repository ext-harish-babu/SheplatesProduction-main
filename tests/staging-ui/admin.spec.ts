import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

test.describe.configure({ mode: "serial" });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });
const menu = () => page.locator("aside, nav");

test("Super Admin has every Operations page, and no credits screen", async () => {
  await signIn(page, "team", creds().admin);
  await expect(menu().getByRole("button", { name: "Executive view", exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await skipTour(page);
  for (const name of ["Vendor verification", "Vendor onboarding", "Store & radius", "Cancellations", "RFQ desk", "Vendor payments", "Reports", "Users"]) {
    // some pages show a waiting count beside the name ("Vendor verification 17"), so match on the start of the name
    await expect(menu().getByRole("button", { name: new RegExp(`^${name}`) }).first(), name).toBeVisible();
  }
  await expect(menu().getByRole("button", { name: /credits/i })).toHaveCount(0);
});

test("the Vendors page has no 'Paused' tab", async () => {
  await menu().getByRole("button", { name: "Vendors", exact: true }).first().click();
  const tabs = page.getByRole("tablist", { name: "Vendor status" });
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole("tab", { name: /^All/ })).toBeVisible();
  await expect(tabs.getByRole("tab", { name: /Paused/ })).toHaveCount(0);
});

test("Operations onboarding has no 'Assigned login' column and no demo testing box", async () => {
  await menu().getByRole("button", { name: "Vendor onboarding", exact: true }).first().click();
  await expect(page.getByText("ASSISTED ONBOARDING", { exact: false })).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(/Assigned login|Testing rule|vendor@sheplates\.demo/);
});

test("Super Admin can approve a vendor, and the commission saved for it is still there after a reload", async () => {
  await menu().getByRole("button", { name: /^Vendor verification/ }).first().click();
  await page.getByText("ZZUI Pending Kitchen").first().click();
  await expect(page.getByText("PARTNERSHIP AGREEMENT")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Signed online").first()).toBeVisible();

  // commission: save, reload, read it back
  const commission = page.locator('input[placeholder*="Default"], input[aria-label*="Commission" i]').first();
  await commission.fill("12");
  await page.getByRole("button", { name: "Save commercial terms" }).click();
  await expect(page.getByText(/saved|updated/i).first()).toBeVisible({ timeout: 15_000 });
  await page.reload();
  await skipTour(page);
  await menu().getByRole("button", { name: /^Vendor verification/ }).first().click();
  await page.getByText("ZZUI Pending Kitchen").first().click();
  await expect(page.locator('input[placeholder*="Default"], input[aria-label*="Commission" i]').first()).toHaveValue("12", { timeout: 20_000 });

  // tick the documents, then approve
  const boxes = page.locator("input[type=checkbox]");
  for (let i = 0; i < (await boxes.count()); i++) { const b = boxes.nth(i); if (await b.isVisible() && !(await b.isChecked())) await b.check().catch(() => undefined); }
  const row = page.locator("button", { hasText: "ZZUI Pending Kitchen" }).first();
  await expect(row).toContainText("Submitted");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(row).toContainText("Verified", { timeout: 20_000 });
  await page.reload();
  await skipTour(page);
  await menu().getByRole("button", { name: /^Vendor verification/ }).first().click();
  await expect(page.locator("button", { hasText: "ZZUI Pending Kitchen" }).first()).toContainText("Verified", { timeout: 20_000 });
});

test("Operations has no credits screen either, and still has its pages", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const opsPage = await context.newPage();
  await signIn(opsPage, "team", creds().ops);
  const nav = opsPage.locator("aside, nav");
  await expect(nav.getByRole("button", { name: /^Vendor verification/ }).first()).toBeVisible({ timeout: 30_000 });
  await expect(nav.getByRole("button", { name: /credits/i })).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "Vendor onboarding", exact: true }).first()).toBeVisible();
  await context.close();
});
