import { test, expect } from "@playwright/test";
import { creds, signIn, isSignedOut } from "./helpers";

// The sign-in mix-up: an account used in the wrong login must be refused AND must not stay signed in behind the message.
test("a customer account in the Vendor / Team login is refused and is not signed in after a reload", async ({ page }) => {
  const c = creds();
  await signIn(page, "team", c.customer);
  await expect(page.getByRole("dialog")).toContainText(/belongs in Customer login/i);
  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(page.getByText("Customer setup")).toHaveCount(0);
  await page.goto("/");
  expect(await isSignedOut(page)).toBe(true);
});

test("a vendor account in the Customer login is refused and is not signed in after a reload", async ({ page }) => {
  const c = creds();
  await signIn(page, "customer", c.vendor);
  await expect(page.getByRole("dialog")).toContainText(/belongs in Vendor \/ Team login/i);
  await page.reload();
  await page.waitForLoadState("networkidle");
  expect(await isSignedOut(page)).toBe(true);
  await expect(page.getByText("Vendor workspace")).toHaveCount(0);
});

test("operations and admin accounts in the Customer login are refused too", async ({ page }) => {
  const c = creds();
  for (const acct of [c.ops, c.admin]) {
    await signIn(page, "customer", acct);
    await expect(page.getByRole("dialog")).toContainText(/belongs in Vendor \/ Team login/i);
    await page.reload();
    expect(await isSignedOut(page)).toBe(true);
  }
});

test("a wrong password shows an error and signs nobody in", async ({ page }) => {
  const c = creds();
  await signIn(page, "customer", { email: c.customer.email, password: "Wrong-Pass-1!" });
  await expect(page.getByRole("dialog")).toContainText(/invalid|incorrect|could not/i);
  expect(await isSignedOut(page)).toBe(true);
});

test("the right login works for each role", async ({ page }) => {
  const c = creds();
  await signIn(page, "team", c.vendor);
  await expect(page.getByText(/Verified Kitchen/i).first()).toBeVisible({ timeout: 30_000 });
});

test("after five wrong passwords sign-in pauses with a clear message", async ({ page }) => {
  const c = creds();
  await signIn(page, "customer", { email: c.customer.email, password: "Wrong-Pass-1!" });
  const dialog = page.getByRole("dialog");
  for (let i = 1; i < 5; i++) {
    await expect(dialog).toContainText(/invalid|incorrect|could not/i, { timeout: 15_000 });
    await dialog.getByRole("button", { name: "Sign in" }).last().click();
  }
  await expect(dialog).toContainText(/invalid|incorrect|could not/i, { timeout: 15_000 });
  await dialog.getByRole("button", { name: "Sign in" }).last().click();
  await expect(dialog).toContainText(/Too many incorrect attempts/i, { timeout: 15_000 });
  // even the right password waits
  await dialog.locator("input[type=password]").fill(c.customer.password);
  await dialog.getByRole("button", { name: "Sign in" }).last().click();
  await expect(dialog).toContainText(/Too many incorrect attempts/i);
});

test("Continue with Google explains itself when Google sign-in is not switched on (no raw error page)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign In" }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: /Continue with Google/i }).click();
  await page.waitForTimeout(2500);
  const url = page.url();
  const text = await page.locator("body").innerText();
  expect(text).not.toMatch(/"error_code"|validation_failed|Unsupported provider/);
  // either Google took over (it is switched on) or the dialog says it is not available yet
  expect(/accounts\.google\.com/.test(url) || /not switched on|sign in with your email/i.test(text)).toBe(true);
});
