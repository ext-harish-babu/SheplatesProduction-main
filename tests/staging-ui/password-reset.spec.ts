import { test, expect } from "@playwright/test";
import { creds, isSignedOut } from "./helpers";

// RECOVERY_LINK is a one-time password-reset link made for a throwaway vendor account by the provisioning script.
// After the new password is saved, nobody may be left signed in: the person signs in themselves with the new password.
test("after changing the password, the person is signed out and must sign in with the new password", async ({ browser }) => {
  test.skip(!process.env.RECOVERY_LINK, "needs RECOVERY_LINK");
  const c = creds();
  const context = await browser.newContext();
  const other = await context.newPage();      // an ordinary tab of the same browser, already open on the site
  await other.goto("/");
  const reset = await context.newPage();
  await reset.goto(process.env.RECOVERY_LINK!);
  const newPassword = "New-Pass-" + Date.now() + "!a";
  await expect(reset.getByRole("heading", { name: /password/i }).first()).toBeVisible({ timeout: 30_000 });
  const fields = reset.locator("input[type=password]");
  await fields.nth(0).fill(newPassword);
  await fields.nth(1).fill(newPassword);
  await reset.getByRole("button", { name: /update|reset|save|change/i }).first().click();
  await expect(reset.getByText(/All set|changed successfully/i).first()).toBeVisible({ timeout: 30_000 });

  // not signed in on the page that did the reset, nor on the other tab
  await reset.getByRole("button", { name: /sign in/i }).first().click();
  await reset.waitForLoadState("networkidle");
  await expect(reset.getByRole("dialog")).toBeVisible();
  await other.reload();
  expect(await isSignedOut(other)).toBe(true);
  await reset.reload();
  expect(await isSignedOut(reset)).toBe(true);

  // the old password no longer works; the new one does
  await reset.goto("/?login=team");
  const dialog = reset.getByRole("dialog");
  await dialog.locator("input[type=email]").fill(c.resetVendor.email);
  await dialog.locator("input[type=password]").fill(c.resetVendor.password);
  await dialog.getByRole("button", { name: "Sign in" }).last().click();
  await expect(dialog).toContainText(/invalid|incorrect|could not/i, { timeout: 15_000 });
  await dialog.locator("input[type=password]").fill(newPassword);
  await dialog.getByRole("button", { name: "Sign in" }).last().click();
  await expect(reset.getByText(/Vendor onboarding|Verified Kitchen|Dashboard/).first()).toBeVisible({ timeout: 30_000 });
  await context.close();
});
