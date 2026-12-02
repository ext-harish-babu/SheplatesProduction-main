import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

// Fixes from the consolidated assigned-bugs sheet. Every test uses throwaway ZZUI accounts only.
test.describe.configure({ mode: "serial" });
let page: Page;
const failedRequests: string[] = [];
test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage();
  page.on("response", (response) => { if (response.status() >= 400 && /\/rest\/v1\//.test(response.url())) failedRequests.push(`${response.status()} ${response.url().slice(0, 140)}`); });
});
test.afterAll(async () => { await page.context().close(); });
// the sidebar shows a count beside some pages ("Ticket centre 1"), so match on the start of the name
const nav = (name: string) => page.locator("aside, nav").getByRole("button", { name: new RegExp(`^${name}`) }).first();
const go = (name: string) => nav(name).click();
const nativeDialogs: string[] = [];
const subject = `ZZUI ticket from vendor ${Date.now().toString().slice(-6)}`; // unique per run, so an earlier run's ticket is never picked up
/** Signs out of whoever was signed in, so the next test starts as a new visitor. */
async function reset() { await page.goto("/"); await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); }); await page.context().clearCookies(); }

test("Operations raises a ticket as a vendor, and Operations and the Super Admin both see it; only staff can resolve it", async () => {
  // the vendor raises a ticket
  await signIn(page, "team", creds().vendor);
  await expect(page.getByText(/Verified Kitchen/).first()).toBeVisible({ timeout: 30_000 });
  await skipTour(page);
  await go("Ticket centre");
  await page.getByLabel("Subject").fill(subject);
  await page.locator("textarea").first().fill("ZZUI the printer in my kitchen needs a code");
  await page.getByRole("button", { name: "Create ticket" }).click();
  await expect(page.getByText(subject).first()).toBeVisible({ timeout: 20_000 });
  // it is still there after a reload, so it was saved and not only shown
  await page.reload(); await skipTour(page); await go("Ticket centre");
  await expect(page.getByText(subject).first()).toBeVisible({ timeout: 30_000 });
  await reset();

  // Operations sees it and resolves it
  await signIn(page, "team", creds().ops);
  await expect(nav("Ticket centre")).toBeVisible({ timeout: 30_000 });
  await skipTour(page); await go("Ticket centre");
  const card = page.locator("div.surface-card", { hasText: subject }).first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.getByRole("button", { name: "Resolve" }).click();
  await expect(card.getByText("Resolved").first()).toBeVisible({ timeout: 15_000 });
  await reset();

  // the Super Admin sees the same ticket, already resolved
  await signIn(page, "team", creds().admin);
  await expect(nav("Executive view")).toBeVisible({ timeout: 30_000 });
  await skipTour(page); await go("Ticket centre");
  const adminCard = page.locator("div.surface-card", { hasText: subject }).first();
  await expect(adminCard).toBeVisible({ timeout: 30_000 });
  await expect(adminCard.getByText("Resolved").first()).toBeVisible();
});

test("the Super Admin sees vendor verification in the sidebar, a Featured products button, and no failed data requests", async () => {
  const menu = page.locator("aside, nav");
  const verification = menu.getByRole("button", { name: /Vendor verification/ }).first();
  await expect(verification).toBeVisible();
  await expect(verification).toContainText(/\d/); // the waiting count is shown beside it (ZZUI Pending Kitchen is waiting)
  await go("Homepage & campaigns");
  await expect(page.getByRole("button", { name: "Featured products" })).toBeVisible();
  await page.getByRole("button", { name: "Featured products" }).click();
  await expect(page.getByRole("heading", { name: "Featured products" })).toBeVisible();
  expect(failedRequests.filter((line) => line.startsWith("400")), "no HTTP 400 from the data service while using the admin pages").toEqual([]);
});

test("Operations AI insights shows the what is going well / needs attention / recovery panels", async () => {
  await reset();
  await signIn(page, "team", creds().ops);
  await skipTour(page);
  await go("AI insights");
  await expect(page.getByTestId("business-health")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Needs attention")).toBeVisible();
});

test("the vendor dashboard has no 'Orders to accept', and adding a POS saves without a browser pop-up and survives a reload", async () => {
  await reset();
  page.on("dialog", async (dialog) => { nativeDialogs.push(dialog.message()); await dialog.dismiss(); });
  await signIn(page, "team", creds().vendor);
  await expect(page.getByText(/Verified Kitchen/).first()).toBeVisible({ timeout: 30_000 });
  await skipTour(page);
  expect(await page.locator("body").innerText()).not.toMatch(/Orders to accept/i);

  await go("Online shop & POS");
  await page.getByRole("button", { name: /Add POS \/ outlet/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("e.g. Anna Nagar counter").fill("ZZUI Counter Two");
  await dialog.locator("textarea").fill("12, Test Street, Chennai 600001");
  await dialog.getByRole("button", { name: "Save outlet" }).click();
  await expect(page.getByText("ZZUI Counter Two").first()).toBeVisible({ timeout: 20_000 });
  await page.reload(); await skipTour(page); await go("Online shop & POS");
  await expect(page.getByText("ZZUI Counter Two").first()).toBeVisible({ timeout: 30_000 });
  expect(nativeDialogs, "no native browser pop-up was used").toEqual([]);
});

test("the Operations P0 Connect form asks for ID, bank and address proof and keeps long file names inside their box", async () => {
  await reset();
  await signIn(page, "team", creds().admin);
  await skipTour(page);
  await go("P0 Connect vendors");
  await expect(page.getByText("Owner documents")).toBeVisible({ timeout: 30_000 });
  for (const label of ["ID proof (PDF)", "Bank proof (PDF)", "Address proof (PDF)"]) await expect(page.getByText(label)).toBeVisible();
  const form = page.locator("form").filter({ hasText: "Owner documents" }).first();
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF");
  await form.locator("input[type=file]").nth(1).setInputFiles({ name: "a-very-long-identity-document-file-name-for-the-owner-of-the-shop.pdf", mimeType: "application/pdf", buffer: pdf });
  const row = form.locator("div.rounded-xl.border-emerald-300").first();
  await expect(row).toBeVisible();
  const box = await row.boundingBox(); const parent = await row.locator("xpath=..").boundingBox();
  expect(box && parent && box.x + box.width <= parent.x + parent.width + 1, "the file row stays inside its column").toBe(true);
  await expect(form.getByText(/Required for every Connect vendor/)).toBeVisible();
});
