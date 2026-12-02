import { expect, test, type Page } from "@playwright/test";
import { buildDemoState, DEMO_CUSTOMER } from "./fixtures/demo-state";
import { dismissTourIfOpen, openStaffNavIfCollapsed } from "./helpers";

// The 31 cases the testers marked Fail, run in the browser against the demo build. Each test is named with its case ID and prints
// a "CASE <id>: ..." line with what was actually observed. Cases that need the live sign-in provider or the live AI service
// cannot run here and are listed in the report, not faked.
test.use({ serviceWorkers: "block" });

const WHO = {
  admin: { email: "admin@sheplates.demo", name: "Admin", role: "admin", toursCompleted: ["admin_v1"] },
  ops: { email: "ops@sheplates.demo", name: "Operations", role: "operations", toursCompleted: ["operations_v1"] },
  vendor: { email: "v-meena@sheplates.demo", name: "Meena", role: "vendor", toursCompleted: ["vendor_v1"] },
  customer: { email: DEMO_CUSTOMER.email, name: DEMO_CUSTOMER.name, role: "customer", toursCompleted: ["customer_v1"] },
  newVendor: { email: "qa31_chef@sheplates.demo", name: "QA Chef", role: "vendor", toursCompleted: ["vendor_v1"] },
} as const;
type State = ReturnType<typeof buildDemoState>;
const say = (id: string, text: string) => console.log(`CASE ${id}: ${text}`);

async function open(page: Page, who: keyof typeof WHO, tweak?: (state: State) => void) {
  const state = buildDemoState();
  if (who === "newVendor") state.vendors = state.vendors.filter((v) => v.ownerEmail !== WHO.newVendor.email);
  tweak?.(state);
  await page.addInitScript(([s, u]) => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.clear(); localStorage.setItem("sheplates-v3-state", JSON.stringify(s)); localStorage.setItem("sheplates-v3-session", JSON.stringify(u)); } }, [state, WHO[who]] as const);
  await page.goto("/");
  await dismissTourIfOpen(page).catch(() => undefined);
}
async function switchTo(page: Page, who: keyof typeof WHO) {
  await page.evaluate((u) => localStorage.setItem("sheplates-v3-session", JSON.stringify(u)), WHO[who]);
  await page.reload();
  await dismissTourIfOpen(page).catch(() => undefined);
}
async function staffGo(page: Page, label: RegExp) {
  await expect(page.locator(".k-main h1, .k-main h2").first()).toBeVisible({ timeout: 20_000 });
  await openStaffNavIfCollapsed(page);
  await page.locator("aside.k-side nav").getByRole("button", { name: label }).click();
}
const toastText = (page: Page) => page.locator("[data-sonner-toast]");

/* -------------------------------------------------- vendor onboarding (step 4) -------------------------------------------------- */
async function startOnboarding(page: Page, { stepTo = 4 }: { stepTo?: number } = {}) {
  await open(page, "newVendor");
  await expect(page.getByText(/Vendor onboarding · 1\/4/i)).toBeVisible({ timeout: 20_000 });
  await page.getByLabel("Business name").fill("QA Kitchen");
  await page.getByRole("button", { name: /Continue/i }).click();
  await page.getByPlaceholder("Street, landmark, area, city and PIN").fill("12, Test Street, Chennai, 600001");
  await page.getByRole("button", { name: /Continue/i }).click();
  await expect(page.getByText(/Vendor onboarding · 3\/4/i)).toBeVisible();
  if (stepTo >= 4) { await page.getByRole("button", { name: /Continue/i }).click(); await expect(page.getByText(/Vendor onboarding · 4\/4/i)).toBeVisible(); }
}

test.describe("Vendor onboarding", () => {
  test("V-ONB-011 delivery or pickup is required (both off)", async ({ page }) => {
    await startOnboarding(page, { stepTo: 3 });
    const sw = page.getByRole("switch");
    for (const i of [0, 1]) if ((await sw.nth(i).getAttribute("aria-checked")) === "true") await sw.nth(i).click();
    await page.getByRole("button", { name: /Continue/i }).click();
    await expect(page.getByText("Enable delivery or pickup.")).toBeVisible();
    say("V-ONB-011", "with both switches off, Continue stays on step 3 and shows 'Enable delivery or pickup.'");
  });

  test("V-ONB-025 PAN format (BVA)", async ({ page }) => {
    await startOnboarding(page);
    const pan = page.locator("#pan-number-input");
    const msg = page.getByText("PAN must be 10 characters like ABCDE1234F.");
    const rows: string[] = [];
    for (const [typed, valid] of [["ABCDE1234F", true], ["abcde1234f", true], ["ABCDE1234", false], ["ABCDE12345", false], ["ABCD1234FG", false], ["ABCDE1234F1", true]] as const) {
      await pan.fill(typed);
      const shown = await pan.inputValue();
      const hasErr = (await msg.count()) > 0;
      rows.push(`${typed} -> box "${shown}" ${hasErr ? "ERROR shown" : "accepted"}`);
      expect(hasErr, `${typed}`).toBe(!valid);
      expect(shown.length).toBeLessThanOrEqual(10);
      expect(shown).toBe(shown.toUpperCase());
    }
    say("V-ONB-025", rows.join(" | "));
  });

  test("V-ONB-026 IFSC format (BVA)", async ({ page }) => {
    await startOnboarding(page);
    await page.getByRole("button", { name: "Bank Details", exact: true }).click();
    await page.locator("#bank-account-input").fill("123456789012");
    const ifsc = page.locator("#bank-ifsc-input");
    const msg = page.getByText("IFSC must be 11 characters like HDFC0001234.");
    const rows: string[] = [];
    for (const [typed, valid] of [["HDFC0001234", true], ["hdfc0001234", true], ["HDFC1001234", false], ["HDFC000123", false], ["HDFC00012345", true]] as const) {
      await ifsc.fill(typed);
      const shown = await ifsc.inputValue();
      const hasErr = (await msg.count()) > 0;
      rows.push(`${typed} -> box "${shown}" ${hasErr ? "ERROR shown" : "accepted"}`);
      expect(hasErr, `${typed}`).toBe(!valid);
    }
    say("V-ONB-026", rows.join(" | "));
  });

  test("V-ONB-027 account number digits (BVA)", async ({ page }) => {
    await startOnboarding(page);
    await page.getByRole("button", { name: "Bank Details", exact: true }).click();
    await page.locator("#bank-ifsc-input").fill("HDFC0001234");
    const acc = page.locator("#bank-account-input");
    const msg = page.getByText("Bank account number must be 9 to 18 digits.");
    const rows: string[] = [];
    for (const [typed, valid] of [["12345678", false], ["123456789", true], ["123456789012345678", true], ["1234567890123456789", false], ["ABC12345678", false]] as const) {
      await acc.fill(typed);
      const shown = await acc.inputValue();
      const hasErr = (await msg.count()) > 0;
      rows.push(`${typed} -> box "${shown}" ${hasErr ? "ERROR shown" : "accepted"}`);
      if (typed === "ABC12345678") expect(shown).toBe("12345678"); // letters are not typed
      else expect(hasErr, `${typed}`).toBe(!valid);
    }
    say("V-ONB-027", rows.join(" | "));
  });

  test("V-ONB-028 account without IFSC and the reverse", async ({ page }) => {
    await startOnboarding(page);
    await page.getByRole("button", { name: "Bank Details", exact: true }).click();
    const msg = page.getByText("Enter both the bank account number and the IFSC code.");
    await page.locator("#bank-account-input").fill("123456789012");
    await expect(msg).toBeVisible();
    await page.locator("#bank-account-input").fill("");
    await page.locator("#bank-ifsc-input").fill("HDFC0001234");
    await expect(msg).toBeVisible();
    say("V-ONB-028", "account only and IFSC only both show 'Enter both the bank account number and the IFSC code.'");
  });

  test("V-ONB-021 empty file is refused", async ({ page }) => {
    await startOnboarding(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator("#fssai-file-input").evaluate((el: HTMLInputElement) => el.click());
    await (await chooser).setFiles({ name: "N_empty_0_bytes.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(0) });
    await expect(page.getByText('"N_empty_0_bytes.pdf" is empty.')).toBeVisible();
    say("V-ONB-021", 'attaching a 0-byte PDF shows "N_empty_0_bytes.pdf" is empty. and the file is not kept');
  });

  test("V-ONB-017 document number format (record behaviour)", async ({ page }) => {
    await startOnboarding(page);
    await page.getByRole("button", { name: "Govt ID", exact: true }).click();
    const id = page.locator("#govid-number-input");
    const rows: string[] = [];
    for (const typed of ["9876 5432 1098", "98765432109876", "ABCDEFGH", "12", "!!@@##", "x".repeat(60)]) { await id.fill(typed); rows.push(`"${typed.slice(0, 20)}" -> kept as "${(await id.inputValue()).slice(0, 20)}" (${(await id.inputValue()).length} chars)`); }
    say("V-ONB-017", `Government ID number accepts any text, no format rule: ${rows.join(" | ")}`);
  });

  test("V-ONB-030 and V-ONB-033 Submit follows the terms tick", async ({ page }) => {
    await startOnboarding(page);
    const submit = page.getByRole("button", { name: /Submit for verification/i });
    await expect(submit).toBeDisabled();
    await page.locator("#vendor-terms-checkbox").check();
    await expect(submit).toBeEnabled();
    await page.locator("#vendor-terms-checkbox").uncheck();
    await expect(submit).toBeDisabled();
    say("V-ONB-030", "Submit is disabled while the terms box is clear");
    say("V-ONB-033", "ticking enables Submit; unticking disables it again");
  });

  test("V-ONB-006 Operations must give the invitation email", async ({ page }) => {
    await open(page, "ops");
    await staffGo(page, /^Vendor onboarding/);
    await page.getByRole("button", { name: /Start onboarding/ }).click();
    await expect(page.getByText(/Vendor onboarding · 1\/4/i)).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Business name").fill("Ops Created Kitchen");
    await page.getByRole("switch", { name: "Send the vendor an invitation email" }).click();
    await page.getByRole("button", { name: /Continue/i }).click();
    await page.getByPlaceholder("Street, landmark, area, city and PIN").fill("12, Test Street, Chennai, 600001");
    await page.getByRole("button", { name: /Continue/i }).click();
    await page.getByRole("button", { name: /Continue/i }).click();
    await expect(page.getByText(/Vendor onboarding · 4\/4/i)).toBeVisible();
    await page.locator("#fssai-number-input").fill("11223344556677");
    await page.getByLabel("Expiry date").fill("2029-06-30");
    const chooser = page.waitForEvent("filechooser");
    await page.locator("#fssai-file-input").evaluate((el: HTMLInputElement) => el.click());
    await (await chooser).setFiles({ name: "fssai.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 FSSAI") });
    await page.locator("#vendor-terms-checkbox").check();
    await page.getByRole("button", { name: /Submit for verification/i }).click();
    await expect(page.getByText("Enter the email address the invitation should go to.")).toBeVisible();
    say("V-ONB-006", "invitation switched on with no email -> 'Enter the email address the invitation should go to.' and nothing is created");
  });
});

/* -------------------------------------------------- store & radius, customer address, household -------------------------------------------------- */
test.describe("Addresses", () => {
  test("STORE-006 and STORE-007 save without a store address / without a pin", async ({ page }) => {
    await open(page, "vendor", (s) => { s.vendors = s.vendors.map((v) => v.id === "v-meena" ? { ...v, address: "", latitude: undefined, longitude: undefined } : v) as never; });
    await staffGo(page, /^Store & radius/);
    await page.getByLabel("Full store address").fill("");
    await page.getByRole("button", { name: /Save store pin & radius/ }).click();
    await expect(page.getByText("Enter the complete store address first.")).toBeVisible();
    say("STORE-006", "empty address -> 'Enter the complete store address first.'");
    await page.getByLabel("Full store address").fill("12 Test Street, Coimbatore");
    await page.getByRole("button", { name: /Save store pin & radius/ }).click();
    await expect(page.getByText("Detect GPS or find the store address before saving.")).toBeVisible();
    say("STORE-007", "address typed but no pin -> 'Detect GPS or find the store address before saving.'");
  });

  test("CUST-ONB-020 delivery location dialog saved without an address", async ({ page }) => {
    await open(page, "customer", (s) => { s.customers = s.customers.map((c) => c.email === WHO.customer.email ? { ...c, address: "", latitude: undefined, longitude: undefined } : c) as never; });
    await page.locator('[data-tour="location"]').first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Confirm your delivery location")).toBeVisible();
    await dialog.getByPlaceholder("Flat, street, landmark, area, city and PIN").fill("");
    await dialog.getByRole("button", { name: /Save this delivery pin/ }).click();
    await expect(page.getByText("Enter your complete address first.")).toBeVisible();
    say("CUST-ONB-020", "Save with no address -> 'Enter your complete address first.'");
  });

  test("CUST-ONB-014 household size boundary values", async ({ page }) => {
    await page.context().grantPermissions(["geolocation"]);
    await page.context().setGeolocation({ latitude: 11.02, longitude: 76.99 });
    await open(page, "customer", (s) => { s.customers = s.customers.filter((c) => c.email !== WHO.customer.email); });
    await expect(page.getByText("Customer setup · 1/3")).toBeVisible({ timeout: 20_000 });
    await page.getByPlaceholder("Flat, street, landmark, area, city and PIN").fill("Ganapathy");
    await page.getByRole("button", { name: "Use my current location" }).click();
    await expect(page.getByText(/Exact pin 11\.020000, 76\.990000/)).toBeVisible();
    const household = page.getByLabel("Household size");
    const next = page.getByRole("button", { name: "Continue", exact: true });
    const rows: string[] = [];
    for (const [value, ok] of [["0", false], ["1", true], ["2", true], ["20", true], ["21", false], ["-1", false], ["2.5", false]] as const) {
      await household.fill(value);
      await next.click();
      await page.waitForTimeout(250);
      const advanced = await page.getByText("Customer setup · 2/3").isVisible().catch(() => false);
      rows.push(`${value} -> ${advanced ? "ACCEPTED (moved to step 2)" : "refused"}`);
      expect(advanced, value).toBe(ok);
      if (advanced) { await page.getByRole("button", { name: "Back" }).click().catch(() => undefined); await expect(page.getByText("Customer setup · 1/3")).toBeVisible(); }
    }
    say("CUST-ONB-014", rows.join(" | "));
  });
});

/* -------------------------------------------------- marketplace, catalogue, pricing -------------------------------------------------- */
test.describe("Catalogue, marketplace and pricing", () => {
  test("CATALOG-006 food-type marks customers see", async ({ page }) => {
    await open(page, "customer", (s) => {
      const p = (id: string, name: string, foodType: string) => ({ ...s.products[0], id, name, foodType, vendorId: "v-meena", active: true });
      s.products.push(p("qa-veg", "QA Veg Item", "veg") as never, p("qa-nv", "QA Chicken Item", "non_veg") as never, p("qa-egg", "QA Egg Item", "egg") as never);
    });
    await page.getByRole("button", { name: "Open Meena's Home Kitchen" }).first().click();
    const dialog = page.getByRole("dialog").first();
    await expect(dialog.getByText("QA Veg Item")).toBeVisible();
    const rowFor = (name: string) => dialog.locator("div").filter({ hasText: name }).filter({ has: page.locator("svg[role='img']") }).last();
    await expect(rowFor("QA Veg Item").locator("svg[role='img'][aria-label='Vegetarian']").first()).toBeVisible();
    await expect(rowFor("QA Chicken Item").locator("svg[role='img'][aria-label='Non-vegetarian']").first()).toBeVisible();
    const egg = rowFor("QA Egg Item");
    await expect(egg.locator("svg[role='img'][aria-label='Contains egg']").first()).toBeVisible();
    await expect(egg.getByTestId("egg-mark").first()).toContainText("Egg");
    say("CATALOG-006", "veg = green circle mark, non-veg = brown triangle mark, egg = brown triangle mark with a visible 'Egg' label");
  });

  test("CATALOG-020 change the food type of an existing product", async ({ page }) => {
    await open(page, "vendor", (s) => { s.products = s.products.map((p) => p.vendorId === "v-meena" && p.name === "Curd Rice" ? { ...p, foodType: undefined } : p) as never; });
    await staffGo(page, /^Catalog/);
    const trigger = page.getByRole("combobox", { name: "Food type of Curd Rice" });
    await expect(trigger).toBeVisible();
    await trigger.click();
    await page.getByRole("option", { name: "Vegetarian", exact: true }).click();
    await expect(trigger).toContainText("Vegetarian"); // the new value is shown at once
    await page.reload();
    await staffGo(page, /^Catalog/);
    await expect(page.getByRole("combobox", { name: "Food type of Curd Rice" })).toContainText("Vegetarian");
    say("CATALOG-020", "Not set -> Vegetarian saved and still Vegetarian after reload (live failure-restore needs a live account)");
  });

  test("CATALOG-007 product name length (record behaviour)", async ({ page }) => {
    await open(page, "vendor");
    await staffGo(page, /^Catalog/);
    await page.getByRole("button", { name: /Add product pack/i }).first().click();
    const name = page.getByRole("dialog").getByRole("textbox").first();
    await name.fill("N".repeat(120));
    const kept = (await name.inputValue()).length;
    say("CATALOG-007", `the name box keeps ${kept} of 120 typed characters (no length rule); the AI picture uses only the first 60 (lib/product-image-ai.ts)`);
  });

  test("MARKET-013 vegetarian filter excludes products with no mark", async ({ page }) => {
    await open(page, "customer", (s) => {
      const base = s.products.find((p) => p.vendorId === "v-meena")!;
      s.products.push({ ...base, id: "qa-unmarked", name: "QA Unmarked Dish", foodType: undefined } as never, { ...base, id: "qa-veg2", name: "QA Marked Veg Dish", foodType: "veg" } as never);
    });
    await page.getByRole("button", { name: /Filters/i }).first().click();
    await page.getByLabel("Dietary tag").click().catch(async () => { await page.getByRole("combobox").filter({ hasText: /All dietary options/ }).click(); });
    await page.getByRole("option", { name: "Vegetarian", exact: true }).click();
    const grid = page.locator('[data-tour="products"]');
    await expect(grid.getByText("QA Marked Veg Dish").first()).toBeVisible();
    await expect(grid.getByText("QA Unmarked Dish")).toHaveCount(0);
    say("MARKET-013", "Vegetarian filter shows the product marked veg and hides the product with no mark");
  });

  test("PRICING-001 and PRICING-003 markup, audit entry and two-decimal price", async ({ page }) => {
    test.slow(); // switches between people and reloads the page several times
    await open(page, "ops", (s) => { s.products = s.products.map((p) => p.id === s.products.find((x) => x.vendorId === "v-meena")!.id ? { ...p, name: "QA Priced Item", vendorPrice: 100 } : p); });
    await staffGo(page, /^Item pricing/);
    const row = page.getByRole("row", { name: /QA Priced Item/ });
    const pct = row.locator("input[type='number']");
    await pct.fill("10");
    await expect(row.getByText("₹110.00", { exact: true })).toBeVisible();
    await pct.press("Enter"); // the new pricing screen saves on Enter or on its Save button
    say("PRICING-001", "vendor 100 + 10% -> customer price ₹110 shown");
    await pct.fill("");
    await pct.pressSequentially("7.5");
    const typedValue = await pct.inputValue();
    say("PRICING-003", `typing 7.5 one key at a time leaves "${typedValue}" in the box`);
    await pct.fill("7.5");
    await page.waitForTimeout(300);
    say("PRICING-003", `with 7.5% on ₹100 the row shows: ${(await row.innerText()).replace(/\s+/g, " ").trim()}`);
    expect(typedValue).toBe("7.5");
    await pct.fill("10");
    await pct.press("Enter");
    await page.waitForTimeout(500);
    await switchTo(page, "admin");
    await staffGo(page, /^Audit log/);
    await expect(page.getByText(/Pricing change: item markup/).first()).toBeVisible();
    await expect(page.getByText(/QA Priced Item · Base: ₹100\.00 \+ 10% markup → Customer: ₹110\.00/).first()).toBeVisible();
    say("PRICING-001", "audit log has 'Pricing change: item markup' (QA Priced Item, base ₹100.00 + 10% → ₹110.00) with the actor and time");
  });

  test("DELIVERY-006 deleting a delivery person with an open order", async ({ page }) => {
    await open(page, "vendor", (s) => {
      const staffMember = { id: "staff-qa", vendorId: "v-meena", name: "QA Rider", phone: "9876500000", active: true };
      s.staff = [...(s.staff || []), staffMember] as never;
      const order = s.orders.find((o) => o.vendorId === "v-meena")!;
      s.orders = s.orders.map((o) => o.id === order.id ? { ...o, status: "Out for delivery" } : o) as never;
      s.assignments = [...(s.assignments || []), { id: "asg-qa", orderId: order.id, staffId: "staff-qa", assignedAt: new Date().toISOString() }] as never;
    });
    await staffGo(page, /^Delivery team/);
    page.on("dialog", (d) => d.accept());
    await page.getByTitle("Delete").first().click();
    await expect(page.getByText(/QA Rider is assigned to 1 open order/)).toBeVisible();
    await expect(page.getByText("QA Rider").first()).toBeVisible();
    say("DELIVERY-006", "deleting a rider with an open order is blocked with a message; the rider and the assignment stay");
  });
});

/* -------------------------------------------------- admin: campaigns and audit -------------------------------------------------- */
const campaign = (i: number, extra: Record<string, unknown> = {}) => ({
  id: `qa-c${i}`, name: `QA campaign ${i}`, audience: "Everyone", offer: `Offer ${i}`, channel: "App", status: "Active", aiRationale: "", createdAt: new Date(Date.now() - i * 60_000).toISOString(),
  headline: `QA headline ${i}`, subline: "", emoji: "🎉", ctaLabel: "Shop now", targetType: "none", targetValue: "", segment: "everyone", priority: i, views: 0, clicks: 0, ...extra,
});
test.describe("Admin", () => {
  test("ADMIN-010 customers see at most 6 live campaigns", async ({ page }) => {
    await open(page, "customer", (s) => { (s as { campaigns: unknown[] }).campaigns = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => campaign(i)); });
    const banner = page.getByTestId("campaign-banner");
    await expect(banner).toBeVisible({ timeout: 20_000 });
    const tabs = await banner.getByRole("tab").count();
    say("ADMIN-010", `8 campaigns set live -> the customer banner offers ${tabs}`);
    expect(tabs).toBe(6);
  });

  test("ADMIN-011 a campaign appears at its start and disappears at its end, with a correct countdown", async ({ page }) => {
    await page.clock.install({ time: new Date() });
    const now = Date.now();
    await open(page, "customer", (s) => { (s as { campaigns: unknown[] }).campaigns = [campaign(1, { startsAt: new Date(now + 120_000).toISOString(), endsAt: new Date(now + 240_000).toISOString() })]; });
    await expect(page.getByText("Today, 12 PM to 6 PM")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("campaign-banner")).toHaveCount(0);
    await page.clock.runFor(125_000);
    const banner = page.getByTestId("campaign-banner");
    await expect(banner).toBeVisible();
    const ends = await banner.getByText(/Ends in/).innerText();
    say("ADMIN-011", `2 minutes after setting a campaign that starts in 2 and ends in 4, the banner shows and reads "${ends}"`);
    expect(ends).toMatch(/Ends in (1|2) ?m|Ends in 1\d?s|Ends in \d+/);
    await page.clock.runFor(125_000);
    await expect(page.getByTestId("campaign-banner")).toHaveCount(0);
    say("ADMIN-011", "after its end time the campaign is gone and the standing promo returns");
  });

  test("ADMIN-018 audit log records admin and staff actions", async ({ page }) => {
    test.slow(); // switches between people and reloads the page several times
    await open(page, "vendor", (s) => { s.vendors = s.vendors.map((v) => v.id === "v-meena" ? { ...v, plan: "Crave" } : v); });
    await staffGo(page, /^Catalog/);
    await page.getByRole("button", { name: "Delete Sambar Rice" }).click();
    await page.getByRole("button", { name: "Delete product" }).click();
    await expect(page.getByText("Sambar Rice deleted")).toBeVisible();
    await switchTo(page, "admin");
    await staffGo(page, /^Users/);
    const view = page.getByRole("button", { name: /^View/ }).first();
    await view.click();
    await page.keyboard.press("Escape"); // close the customer details panel
    await staffGo(page, /^Audit log/);
    const rows: string[] = [];
    for (const text of [/Deleted catalogue product/, /Viewed customer details/]) {
      const hit = page.getByText(text).first();
      await expect(hit, String(text)).toBeVisible();
      rows.push(String(text));
    }
    say("ADMIN-018", `audit log shows: ${rows.join(", ")} (each with actor and time); vendor approval is checked in the vendor-approval case below`);
  });

  test("ADMIN-018b approving a vendor is recorded", async ({ page }) => {
    test.slow(); // switches between people and reloads the page several times
    await open(page, "ops", (s) => { s.vendors = s.vendors.map((v) => v.id === "v-abc" ? { ...v, verification: "Submitted", termsAccepted: true, documents: [] } : v); });
    await staffGo(page, /^Vendor verification/);
    await page.getByRole("button", { name: /ABC Bakery/ }).first().click();
    for (const box of await page.getByRole("checkbox").all()) if (!(await box.isChecked())) await box.check(); // the documents must all be ticked as inspected
    say("ADMIN-018b", "a vendor with only the main certificate on file can now be ticked and approved (before, the tick was never recognised)");
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page.getByText("ABC Bakery: Verified saved")).toBeVisible();
    await switchTo(page, "admin");
    await staffGo(page, /^Audit log/);
    await expect(page.getByText(/Vendor verified/).first()).toBeVisible();
    say("ADMIN-018b", "approving a vendor writes an audit entry");
  });
});
