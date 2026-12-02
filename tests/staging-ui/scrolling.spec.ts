import { test, expect } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

for (const size of [{ name: "short laptop", width: 1280, height: 560 }, { name: "phone", width: 390, height: 700 }]) {
  test(`the customer sign-up form can be scrolled down to its button (${size.name})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height } });
    const page = await context.newPage();
    await page.goto("/");
    await page.getByRole("button", { name: "Sign In" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Create account" }).click();
    const submit = dialog.getByRole("button", { name: /create (customer )?account|sign up|register/i }).last();
    await expect(submit).toBeAttached();
    // wheel over the form, like a person scrolling, until the button is on screen
    const box = await dialog.boundingBox();
    await page.mouse.move((box?.x ?? 100) + 80, (box?.y ?? 100) + 200);
    const onScreen = () => submit.evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
    for (let i = 0; i < 15 && !(await onScreen()); i++) { await page.mouse.wheel(0, 250); await page.waitForTimeout(80); }
    const inView = await onScreen();
    expect(inView, "the submit button can be scrolled into view").toBe(true);
    await context.close();
  });
}

for (const pageName of ["Home", "Marketplace"]) {
  test(`${pageName} does not jump back to the top while you scroll through products`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1360, height: 800 } });
    const page = await context.newPage();
    await signIn(page, "customer", creds().customer);
    await expect(page.getByText(/Nearby kitchens|Home Meals/).first()).toBeVisible({ timeout: 40_000 });
    await skipTour(page);
    await page.locator("header, nav").getByRole("button", { name: pageName, exact: true }).first().click();
    await page.waitForTimeout(1500);
    await page.mouse.move(600, 500);
    for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 400);
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => Math.round(window.scrollY));
    expect(before).toBeGreaterThan(100);
    await page.waitForTimeout(15_000); // long enough for any background refresh to run
    const after = await page.evaluate(() => Math.round(window.scrollY));
    expect(Math.abs(after - before), `scroll moved from ${before} to ${after}`).toBeLessThan(8);
    await context.close();
  });
}
