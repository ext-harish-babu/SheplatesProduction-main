import { test, expect, type Page } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { creds, signIn, skipTour } from "./helpers";

// Operations creates a complete vendor on the server: the owner's login (by invitation), the store and every document, in one step.
// The owner's address is the mail simulator's, so no real mailbox is written to and nothing bounces. Cleaned up by provision.mjs cleanup.
test.describe.configure({ mode: "serial" });
async function makePdf(label: string) {
  const doc = await PDFDocument.create();
  doc.addPage([400, 300]).drawText(`Test document: ${label}`, { x: 30, y: 150, size: 18, font: await doc.embedFont(StandardFonts.Helvetica) });
  return Buffer.from(await doc.save());
}
const pdf = async (name: string) => ({ name, mimeType: "application/pdf", buffer: await makePdf(name) });
let page: Page;
const stamp = Date.now().toString().slice(-6);
const ownerEmail = `success+zzui${stamp}@simulator.amazonses.com`;
const businessName = `ZZUI Ops Kitchen ${stamp}`;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });
const nav = (name: string) => page.locator("aside, nav").getByRole("button", { name: new RegExp(`^${name}`) }).first();

test("Operations onboarding asks for the owner's real name and email, not a demo login", async () => {
  await signIn(page, "team", creds().ops);
  await expect(nav("Vendor onboarding")).toBeVisible({ timeout: 30_000 });
  await skipTour(page);
  await nav("Vendor onboarding").click();
  await page.getByRole("button", { name: "Start onboarding" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("owner-login-note")).toBeVisible();
  expect(await dialog.innerText()).not.toMatch(/vendor@sheplates\.demo|Assign to vendor login/);
  await dialog.locator("#vendor-business-name-input").fill(businessName);
  await dialog.getByPlaceholder("Full legal name").fill("ZZUI Owner");
  await dialog.getByPlaceholder("+91 98765 43210").fill("9876501234");
  await dialog.getByPlaceholder("owner@theirbusiness.com").fill(ownerEmail);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.locator("#vendor-store-address-input").fill("7 Test Lane, Ganapathy, Coimbatore 641006");
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.locator("#fssai-number-input")).toBeVisible();
});

test("the vendor is created on the server with every document, and is still there after a reload", async () => {
  const dialog = page.getByRole("dialog");
  await dialog.locator("#fssai-number-input").fill("12345678901234");
  await dialog.locator("#fssai-expiry-input").fill("2029-12-31");
  await dialog.locator("#fssai-file-input").setInputFiles(await pdf("fssai.pdf"));
  await dialog.getByRole("button", { name: /^Govt ID/ }).click();
  await dialog.locator("#govid-number-input").fill("123412341234");
  await dialog.locator("#govid-file-input").setInputFiles(await pdf("id.pdf"));
  await dialog.getByRole("button", { name: /^Address Proof/ }).click();
  await dialog.locator("#addressproof-file-input").setInputFiles(await pdf("address.pdf"));
  await dialog.locator("#addressproof-ref-input").fill("100234567890"); // the address proof now needs its consumer / reference number
  await dialog.getByRole("button", { name: /^Bank Details/ }).click();
  await dialog.locator("#bank-name-input").fill("Test Bank");
  await dialog.locator("#bank-account-input").fill("123456789012");
  await dialog.locator("#bank-ifsc-input").fill("HDFC0001234");
  await dialog.locator("#bank-file-input").setInputFiles(await pdf("bank.pdf"));
  await dialog.getByRole("button", { name: /Submit/i }).last().click();
  await expect(page.locator("[data-sonner-toast]").getByText(new RegExp(`invitation was emailed to ${ownerEmail.replace(/[+.]/g, "\\$&")}`, "i")).first()).toBeVisible({ timeout: 60_000 });

  await page.reload(); await skipTour(page);
  await nav("Vendor verification").click();
  await expect(page.getByText(businessName).first()).toBeVisible({ timeout: 30_000 });
});
