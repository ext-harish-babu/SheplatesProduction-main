import fs from "node:fs";
import { expect, type Page } from "@playwright/test";

export type Account = { id: string; email: string; password: string };
export type Creds = { customer: Account; vendor: Account; ops: Account; admin: Account; pending: Account; fresh: Account; freshVendor: Account; resetVendor: Account; vendorId: string; pendingVendorId: string; items: string[] };

export function creds(): Creds {
  const file = process.env.STAGING_CREDS;
  if (!file) throw new Error("Set STAGING_CREDS to the JSON written by the provisioning script.");
  return JSON.parse(fs.readFileSync(file, "utf8")) as Creds;
}

/** Opens the sign-in dialog for customers ("customer") or for vendors and staff ("team"), and submits the form. Returns once the dialog has answered. */
export async function signIn(page: Page, who: "customer" | "team", account: { email: string; password: string }) {
  await page.goto(who === "team" ? "/?login=team" : "/");
  await page.waitForLoadState("networkidle");
  const dialog = page.getByRole("dialog");
  if (who === "customer") {
    // the page can still be starting up when the button first appears, so click until the dialog is really open
    await expect(async () => {
      if (!(await dialog.locator("input[type=email]").isVisible())) await page.getByRole("button", { name: "Sign In" }).first().click({ timeout: 3_000 });
      await expect(dialog.locator("input[type=email]")).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 30_000 });
  }
  await expect(dialog.locator("input[type=email]")).toBeVisible();
  await dialog.locator("input[type=email]").fill(account.email);
  await dialog.locator("input[type=password]").fill(account.password);
  await dialog.getByRole("button", { name: "Sign in" }).last().click();
}

export const dialogError = (page: Page) => page.getByRole("dialog").locator("[role=alert], .text-red-600, .text-\\[\\#b42332\\]").first();

/** True when the landing page's "Sign In" button is shown, which means nobody is signed in. */
export async function isSignedOut(page: Page) {
  await page.waitForLoadState("networkidle");
  return (await page.getByRole("button", { name: "Sign In" }).count()) > 0;
}

/** The first-visit product tour sits on top of the page until it is skipped. Waits a moment for it to appear, then skips it. */
export async function skipTour(page: Page) {
  const tour = page.getByRole("dialog", { name: "Product tour" });
  try { await tour.waitFor({ state: "visible", timeout: 8_000 }); } catch { return; }
  await tour.getByRole("button", { name: "Skip" }).click();
  await expect(tour).toHaveCount(0);
}
