import { test, expect } from "@playwright/test";

test("the footer Terms and Privacy links open real pages with text", async ({ page, context }) => {
  await page.goto("/");
  const terms = page.getByRole("link", { name: "Terms and Conditions" });
  await expect(terms).toHaveAttribute("href", "/terms");
  await terms.click();
  await expect(page).toHaveURL(/\/terms$/);
  await expect(page.getByTestId("legal-text")).toContainText(/Sheplates/i, { timeout: 20_000 });
  await expect(page.getByTestId("legal-text")).not.toContainText("Loading");
  await page.goto("/");
  await page.getByRole("link", { name: "Privacy Policy" }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByTestId("legal-text")).toContainText(/personal information/i, { timeout: 20_000 });
  void context;
});
