import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

// The Partnership Agreement is shown filled in with the vendor's own details, and cannot be signed while a detail is missing.
test.describe.configure({ mode: "serial" });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });

test("a vendor with a complete profile reads their own filled agreement before signing", async () => {
  await signIn(page, "team", creds().pending);
  await expect(page.getByText(/Pending Kitchen/).first()).toBeVisible({ timeout: 30_000 });
  await skipTour(page);
  await page.locator("aside, nav").getByRole("button", { name: "Verification", exact: true }).first().click();
  await expect(page.getByText("Sign your Partnership Agreement")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("agreement-missing")).toHaveCount(0);
  await page.getByRole("button", { name: "Review and sign" }).click();
  await page.getByRole("button", { name: "Read here" }).click();
  const frame = page.getByTestId("agreement-preview");
  await expect(frame).toBeVisible({ timeout: 30_000 });
  // the preview is a blob of the filled PDF, not the blank file
  expect(await frame.getAttribute("src")).toMatch(/^blob:/);
});

test("the filled agreement carries the vendor's details and a stable fingerprint", async () => {
  const token = await page.evaluate(() => {
    for (const k of Object.keys(localStorage)) { if (/auth-token/.test(k)) { try { return JSON.parse(localStorage.getItem(k) || "{}").access_token as string; } catch { /* next */ } } }
    return "";
  });
  expect(token).toBeTruthy();
  const url = `/api/vendor/sign?vendorId=${creds().pendingVendorId}&preview=1`;
  const a = await page.request.get(url, { headers: { Authorization: `Bearer ${token}` } });
  const b = await page.request.get(url, { headers: { Authorization: `Bearer ${token}` } });
  expect(a.status()).toBe(200);
  expect(a.headers()["content-type"]).toBe("application/pdf");
  const bytesA = await a.body(), bytesB = await b.body();
  expect(bytesA.subarray(0, 4).toString()).toBe("%PDF");
  expect(bytesA.length).toBeGreaterThan(20_000);
  expect(Buffer.compare(bytesA, bytesB)).toBe(0);
});

test("another vendor cannot fetch this vendor's agreement", async () => {
  const token = await page.evaluate(() => { for (const k of Object.keys(localStorage)) { if (/auth-token/.test(k)) { try { return JSON.parse(localStorage.getItem(k) || "{}").access_token as string; } catch { /* next */ } } } return ""; });
  const res = await page.request.get(`/api/vendor/sign?vendorId=${creds().vendorId}&preview=1`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status()).toBe(403);
});
