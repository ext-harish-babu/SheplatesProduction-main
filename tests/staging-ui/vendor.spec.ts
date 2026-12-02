import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

test.describe.configure({ mode: "serial" });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });
const go = (name: string) => page.locator("aside, nav").getByRole("button", { name, exact: true }).first().click();

test("a vendor sees no AI credits anywhere", async () => {
  await signIn(page, "team", creds().vendor);
  await expect(page.getByText(/Verified Kitchen/).first()).toBeVisible({ timeout: 30_000 });
  await skipTour(page);
  const everything = async () => (await page.locator("body").innerText()).toLowerCase();
  expect(await everything()).not.toMatch(/credit/);
  await go("AI insights");
  await expect(page.getByText(/Store intelligence/i)).toBeVisible();
  expect(await everything()).not.toMatch(/credit/);
  await expect(page.getByRole("button", { name: /buy credits/i })).toHaveCount(0);
});

test("the catalogue shows the Edit and Delete buttons without scrolling sideways, and several products can be picked at once", async () => {
  await go("Catalog");
  await expect(page.getByText("ZZUI Idli plate")).toBeVisible({ timeout: 20_000 });
  const edit = page.getByRole("button", { name: "Edit ZZUI Idli plate" });
  const box = await edit.boundingBox();
  expect(box && box.x + box.width <= 1360, "the Edit button is inside the visible page").toBe(true);

  await page.getByLabel("Select ZZUI Temp A").check();
  await page.getByLabel("Select ZZUI Temp B").check();
  const bar = page.getByTestId("catalog-bulk-bar");
  await expect(bar).toContainText("2 selected");
  await bar.getByRole("button", { name: "Switch off" }).click();
  await expect(page.getByLabel("ZZUI Temp A active")).not.toBeChecked({ timeout: 15_000 });
  await expect(page.getByLabel("ZZUI Temp B active")).not.toBeChecked();
  await expect(page.getByLabel("ZZUI Temp C active")).toBeChecked();
  await page.getByLabel("Select ZZUI Temp A").check().catch(() => undefined);
  await page.getByLabel("Select ZZUI Temp B").check().catch(() => undefined);
  await bar.getByRole("button", { name: "Switch on" }).click();
  await expect(page.getByLabel("ZZUI Temp A active")).toBeChecked({ timeout: 15_000 });
});

test("several products can be deleted together, after a confirmation", async () => {
  for (const n of ["A", "B", "C"]) { const box = page.getByLabel(`Select ZZUI Temp ${n}`); if (!(await box.isChecked())) await box.check(); }
  await page.getByRole("button", { name: "Delete selected" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("Delete 3 products?");
  await confirm.getByRole("button", { name: "Delete products" }).click();
  await expect(page.getByText("ZZUI Temp A")).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByText("ZZUI Idli plate")).toBeVisible();
  await page.reload();
  await skipTour(page);
  await go("Catalog");
  await expect(page.getByText("ZZUI Idli plate")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("ZZUI Temp B")).toHaveCount(0);
});
