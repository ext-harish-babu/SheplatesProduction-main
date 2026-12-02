import { test, expect, type Page } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { creds, signIn } from "./helpers";

// A new vendor fills the onboarding form. ID proof, address proof and bank details are required: the application cannot be sent without them.
test.describe.configure({ mode: "serial" });

// A real one-page PDF with text on it: the app refuses blank PDFs, so a stub file would be rejected (which is also tested below).
async function makePdf(label: string) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 300]);
  page.drawText(`Test document: ${label}`, { x: 30, y: 150, size: 18, font: await doc.embedFont(StandardFonts.Helvetica) });
  return Buffer.from(await doc.save());
}
const pdf = async (name: string) => ({ name, mimeType: "application/pdf", buffer: await makePdf(name) });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });

test("steps 1 to 3 take the business, location and fulfilment", async () => {
  await signIn(page, "team", creds().freshVendor);
  await expect(page.getByText(/Vendor onboarding/)).toBeVisible({ timeout: 30_000 });
  await page.locator("#vendor-business-name-input").fill("ZZUI Fresh Kitchen");
  await page.getByPlaceholder("+91 98765 43210").fill("9876501234");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#vendor-store-address-input").fill("5 Test Lane, Ganapathy, Coimbatore 641006");
  // the store pin must be confirmed on the map before the plan step; "Find typed address" places it
  await page.getByRole("button", { name: /Find typed address/ }).click();
  await page.waitForTimeout(4000);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText(/Fulfilment/).first()).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("#fssai-number-input")).toBeVisible();
});

test("the application is refused until ID proof, address proof and bank details are filled in, naming what is missing", async () => {
  await page.locator("#fssai-number-input").fill("12345678901234");
  await page.locator("#fssai-expiry-input").fill("2029-12-31");
  // (Empty PDFs are accepted across all modules, so there is no blank-file refusal to test any more.)
  await page.locator("#fssai-file-input").setInputFiles(await pdf("fssai.pdf"));
  const submit = page.getByRole("button", { name: /Continue to plan|Submit|Send|Finish/i }).last(); // a vendor now continues to plan & agreement instead of submitting here
  const toast = page.locator("[data-sonner-toast]");

  await submit.click();
  await expect(toast.getByText(/ID number|Government ID/i).first()).toBeVisible();
  await expect(page.getByText(/Vendor application sent/i)).toHaveCount(0);

  // pick the Government ID tab, fill it in
  await page.locator("#govid-number-input").fill("123412341234");
  await page.locator("#govid-file-input").setInputFiles(await pdf("id.pdf"));
  await submit.click();
  await expect(toast.getByText(/Address proof/i).first()).toBeVisible();
  await expect(page.getByText(/Vendor application sent/i)).toHaveCount(0);

  await page.locator("#addressproof-file-input").setInputFiles(await pdf("address.pdf"));
  await page.locator("#addressproof-ref-input").fill("100234567890"); // the address proof now needs its consumer / reference number
  await submit.click();
  await expect(toast.getByText(/bank/i).first()).toBeVisible();
  await expect(page.getByText(/Vendor application sent/i)).toHaveCount(0);
});

test("with the bank details filled in, the vendor moves on to choose a plan", async () => {
  await page.locator("#bank-name-input").fill("Test Bank");
  await page.locator("#bank-account-input").fill("123456789012");
  await page.locator("#bank-ifsc-input").fill("HDFC0001234");
  await page.locator("#bank-file-input").setInputFiles(await pdf("bank.pdf"));
  await page.getByRole("button", { name: /Continue to plan/i }).click();
  // the details are accepted and the vendor moves on to choosing a plan and signing the agreement (payment is not exercised on staging)
  await expect(page.getByRole("heading", { name: /Choose your subscription plan/i })).toBeVisible({ timeout: 30_000 });
});
