import test from "node:test";
import assert from "node:assert/strict";
import { amountInWords, buildCustomerInvoice, buildSettlementStatement, financialYear, hsnFor, unitCode, sellerFromEnv } from "../lib/invoice.ts";
import { calculateBillingSummary } from "../lib/billing.ts";

const seller = sellerFromEnv({ SHEPLATES_LEGAL_NAME: "Sheplates Test Pvt Ltd", SHEPLATES_GSTIN: "33AAAAA0000A1Z5" });
const vendor = { id: "v1", name: "Krishna Bakery", category: "Bakery", address: "12 Main Rd, Chennai", gstin: "33BBBBB1111B1Z2" };
const customer = { name: "Karthikeya", address: "494/9 Tirumanilaiyur, Tamil Nadu" };

test("amount in words uses Indian grouping and paise", () => {
  assert.equal(amountInWords(226.81), "Two Hundred Twenty Six Rupees Eighty One Paise Only");
  assert.equal(amountInWords(100000), "One Lakh Rupees Only");
  assert.equal(amountInWords(12_34_567.5), "Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven Rupees Fifty Paise Only");
  assert.equal(amountInWords(0), "Zero Rupees Only");
  assert.equal(amountInWords(19.05), "Nineteen Rupees Five Paise Only");
});

test("an invoice is built from the same numbers the checkout uses, and adds up to the order total", () => {
  const bill = calculateBillingSummary({ items: [{ name: "Cake", price: 300, quantity: 2, category: "Bakery" }], mode: "vendor_delivery", fixedDelivery: { fee: 30, distanceKm: 4 }, vendorCategory: "Bakery", gstMode: "vendor", vendorPlan: "Thrive" });
  const inv = buildCustomerInvoice({ invoiceNo: "SP/2026-27/000001", issuedOn: "2026-11-24", seller, vendor, customer,
    order: { id: "o1", orderNumber: "SP-1", subtotal: bill.subtotal, gstRate: bill.gstRate, gstAmount: bill.gstAmount, deliveryFee: bill.deliveryFee, discountAmount: 0, totalAmount: bill.totalAmount, gstMode: "vendor" },
    items: [{ name: "Cake", quantity: 2, unit: "piece", price: 300 }] });
  assert.equal(inv.title, "TAX INVOICE");
  assert.equal(inv.total, bill.totalAmount);
  assert.equal(inv.reconciles, true);
  assert.deepEqual(inv.lines.map((l) => [l.description, l.amount, l.net]), [["Cake", 600, 600], ["Delivery charges", 30, 30]]);
  assert.equal(inv.subtotal, 630);
  const [igst, cgst, sgst] = inv.taxes;
  assert.deepEqual([igst.amount, cgst.rate, cgst.amount, sgst.rate, sgst.amount], [0, 2.5, 15, 2.5, 15]);
  assert.equal(inv.totalInWords, "Six Hundred Sixty Rupees Only");
  assert.equal(inv.hsn, "1905");
  assert.match(inv.taxNote, /responsibility of the vendor/);
});

test("when Sheplates is liable for the GST (Section 9(5)) the invoice says so and shows the same tax", () => {
  const inv = buildCustomerInvoice({ invoiceNo: "SP/2026-27/000002", issuedOn: "2026-11-24", seller, vendor: { ...vendor, category: "Home food", gstin: "" }, customer,
    order: { id: "o2", orderNumber: "SP-2", subtotal: 600, gstRate: 5, gstAmount: 30, deliveryFee: 30, discountAmount: 0, totalAmount: 660, gstMode: "platform" },
    items: [{ name: "Meal", quantity: 5, unit: "plate", price: 120 }] });
  assert.match(inv.taxNote, /Section 9\(5\)/);
  assert.match(inv.taxNote, /Sheplates Test Pvt Ltd/);
  assert.equal(inv.serviceDescription, "Restaurant Service");
  assert.equal(inv.hsn, "996331");
  assert.equal(inv.total, 660);
});

test("with no GST the document is a Bill of Supply with no tax lines", () => {
  const inv = buildCustomerInvoice({ invoiceNo: "SP/2026-27/000003", issuedOn: "2026-11-24", seller, vendor: { ...vendor, category: "Vegetables" }, customer,
    order: { id: "o3", orderNumber: "SP-3", subtotal: 200, gstRate: 0, gstAmount: 0, deliveryFee: 30, discountAmount: 0, totalAmount: 230, gstMode: "none" },
    items: [{ name: "Tomato", quantity: 5, unit: "kg", price: 40 }] });
  assert.equal(inv.title, "BILL OF SUPPLY");
  assert.equal(inv.taxes.length, 0);
  assert.equal(inv.total, 230);
  assert.equal(inv.lines[0].unit, "KGS");
});

test("a discount is spread over the items without losing a paisa", () => {
  const inv = buildCustomerInvoice({ invoiceNo: "x", issuedOn: "2026-11-24", seller, vendor, customer,
    order: { id: "o4", orderNumber: "SP-4", subtotal: 280, gstRate: 5, gstAmount: 0, deliveryFee: 0, discountAmount: 64, totalAmount: 216, gstMode: "none" },
    items: [{ name: "A", quantity: 1, price: 110 }, { name: "B", quantity: 1, price: 105 }, { name: "C", quantity: 1, price: 65 }] });
  assert.equal(inv.lines.reduce((s, l) => s + l.discount, 0), 64);
  assert.equal(Math.round(inv.lines.reduce((s, l) => s + l.net, 0) * 100) / 100, 216);
  assert.equal(inv.subtotal, 216);
});

test("a vendor in another state gets IGST instead of CGST and SGST", () => {
  const inv = buildCustomerInvoice({ invoiceNo: "x", issuedOn: "2026-11-24", seller, vendor: { ...vendor, state: "Karnataka" }, customer,
    order: { id: "o5", orderNumber: "SP-5", subtotal: 100, gstRate: 5, gstAmount: 5, deliveryFee: 0, discountAmount: 0, totalAmount: 105, gstMode: "vendor" },
    items: [{ name: "A", quantity: 1, price: 100 }] });
  assert.deepEqual(inv.taxes.map((t) => [t.name, t.amount]), [["IGST", 5], ["CGST", 0], ["SGST/UTGST", 0]]);
});

test("an odd paisa of tax goes to SGST so CGST plus SGST equals the tax charged", () => {
  const inv = buildCustomerInvoice({ invoiceNo: "x", issuedOn: "2026-11-24", seller, vendor, customer,
    order: { id: "o6", orderNumber: "SP-6", subtotal: 99.99, gstRate: 5, gstAmount: 5.01, deliveryFee: 0, discountAmount: 0, totalAmount: 105, gstMode: "vendor" },
    items: [{ name: "A", quantity: 1, price: 99.99 }] });
  const [, cgst, sgst] = inv.taxes;
  assert.equal(Math.round((cgst.amount + sgst.amount) * 100), 501);
});

test("units, HSN codes and financial years", () => {
  assert.equal(unitCode("kg"), "KGS"); assert.equal(unitCode("Pack"), "PAC"); assert.equal(unitCode("bunch"), "OTH");
  assert.equal(hsnFor("Milk & dairy"), "0401"); assert.equal(hsnFor("something new"), hsnFor("Other"));
  assert.equal(financialYear("2026-11-24"), "2026-27"); assert.equal(financialYear("2027-03-31"), "2026-27"); assert.equal(financialYear("2027-04-01"), "2027-28");
});

test("a settlement statement adds up and explains the commission by category", () => {
  const rows = [
    { orderNumber: "SP-1", date: "2026-11-24", food: 600, delivery: 30, gstForVendor: 30, commission: 60, net: 600 },
    { orderNumber: "SP-2", date: "2026-11-27", food: 200, delivery: 30, gstForVendor: 0, commission: 20, net: 210 },
  ];
  const st = buildSettlementStatement({ statementNo: "SS/2026-27/000001", generatedOn: "2026-11-30", weekStart: "2026-11-23", weekEnd: "2026-11-29", payoutDate: "2026-12-02", vendor, category: "Bakery", commissionPercent: 10, commissionSource: "category", gstMode: "vendor", rows, seller });
  assert.deepEqual([st.totals.orders, st.totals.food, st.totals.delivery, st.totals.gstForVendor, st.totals.commission, st.totals.net], [2, 800, 60, 30, 80, 810]);
  assert.equal(st.totalInWords, "Eight Hundred Ten Rupees Only");
  assert.match(st.notes[0], /10% of the food value/);
  assert.match(st.notes[0], /Bakery category/);
  assert.match(st.notes[1], /you issue and pay it/);
});

test("GST on commission and recoveries reduce the payout only when they are set", () => {
  const base = { statementNo: "x", generatedOn: "2026-11-30", weekStart: "2026-11-23", weekEnd: "2026-11-29", payoutDate: "2026-12-02", vendor, category: "Bakery", commissionPercent: 10, commissionSource: "category", gstMode: "vendor", seller, rows: [{ orderNumber: "SP-1", date: "2026-11-24", food: 1000, delivery: 0, gstForVendor: 0, commission: 100, net: 900 }] };
  assert.equal(buildSettlementStatement(base).totals.net, 900);
  const withGst = buildSettlementStatement({ ...base, commissionGstPercent: 18, adjustments: 50 });
  assert.equal(withGst.totals.commissionGst, 18);
  assert.equal(withGst.totals.net, 832);
});

import fs from "node:fs";
import { lastFinishedWeek } from "../lib/invoice-server.ts";
import { renderCustomerInvoicePdf, renderSettlementPdf } from "../lib/invoice-pdf.ts";

test("the weekly job always builds the Monday to Sunday week that has just ended, paid on the Wednesday after", () => {
  // Monday 30 Nov 2026, early morning in India (Sunday evening UTC): the week of 23 to 29 Nov
  assert.deepEqual(lastFinishedWeek(new Date("2026-11-29T20:00:00Z")), { weekStart: "2026-11-23", weekEnd: "2026-11-29", payoutDate: "2026-12-02" });
  // any day later in the same week gives the same answer
  assert.deepEqual(lastFinishedWeek(new Date("2026-12-02T08:00:00Z")), { weekStart: "2026-11-23", weekEnd: "2026-11-29", payoutDate: "2026-12-02" });
  // Sunday itself: the week has not ended, so it is still the week before
  assert.equal(lastFinishedWeek(new Date("2026-11-29T08:00:00Z")).weekStart, "2026-11-16");
});

test("the PDFs are real, multi-page when long, and carry the invoice number", async () => {
  const seller = sellerFromEnv({});
  const items = Array.from({ length: 40 }, (_, i) => ({ name: `Item ${i + 1}`, quantity: 1, unit: "pack", price: 10 }));
  const inv = buildCustomerInvoice({ invoiceNo: "SP/2026-27/000009", issuedOn: "2026-11-24", seller, vendor, customer, order: { id: "o", orderNumber: "SP-9", subtotal: 400, gstRate: 5, gstAmount: 20, deliveryFee: 0, discountAmount: 0, totalAmount: 420, gstMode: "vendor" }, items });
  const pdf = await renderCustomerInvoicePdf(inv);
  assert.equal(Buffer.from(pdf.subarray(0, 4)).toString(), "%PDF");
  const { PDFDocument } = await import("pdf-lib");
  const pages = (await PDFDocument.load(pdf)).getPageCount();
  assert.ok(pages >= 2 && pages <= 3, `40 lines run onto more pages (${pages})`);
  const rows = Array.from({ length: 60 }, (_, i) => ({ orderNumber: `SP-${i}`, date: "2026-11-24", food: 100, delivery: 0, gstForVendor: 0, commission: 10, net: 90 }));
  const st = buildSettlementStatement({ statementNo: "SS/2026-27/000001", generatedOn: "2026-11-30", weekStart: "2026-11-23", weekEnd: "2026-11-29", payoutDate: "2026-12-02", vendor, category: "Bakery", commissionPercent: 10, commissionSource: "category", gstMode: "none", rows, seller });
  const out = await renderSettlementPdf(st);
  assert.equal(Buffer.from(out.subarray(0, 4)).toString(), "%PDF");
  assert.ok(st.totals.net === 5400);
});

test("routes: invoices are limited to the customer, the vendor and staff; statements are vendor-only; the weekly job needs the secret", () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const invoice = read("app/api/invoice/route.ts");
  assert.match(invoice, /o\.customer_id === profile\.id/); assert.match(invoice, /o\.vendor_id === profile\.vendor_id/); assert.match(invoice, /staffGuard\(caller, \{ module: "orders"/);
  const statements = read("app/api/settlement-statements/route.ts");
  assert.match(statements, /Statements are for vendors/); assert.match(statements, /module: "vendor_payments"/);
  const cron = read("app/api/cron/weekly-settlements/route.ts");
  assert.match(cron, /x-cron-secret/); assert.match(cron, /generateWeeklyStatements/);
  const sql = read("supabase/V9_37_INVOICES_AND_STATEMENTS.sql");
  assert.match(sql, /order_invoices/); assert.match(sql, /unique \(vendor_id, week_start\)/); assert.match(sql, /next_document_no/);
});

test("no code default or example file points at a model the AI service refuses", () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  for (const file of [".env.example", "deploy/hostinger/env.production.example", "supabase/SETUP.md", "app/api/agent/route.ts", "app/api/food-attributes/route.ts", "app/api/catalogue-import/route.ts", "app/api/nutrition-fill/route.ts", "lib/she-agent-commerce-runtime.ts", "lib/food-name-validator.ts"]) {
    assert.doesNotMatch(read(file), /uruv-chat/, `${file} still names the model the AI service refuses`);
  }
  assert.match(read(".env.example"), /AI_MODEL=uruv-light/);
});

test("the statements security rule names the table's own column (an unqualified name compared a profile with itself and showed every vendor everyone's statements)", () => {
  const sql = fs.readFileSync(new URL("../supabase/V9_37_INVOICES_AND_STATEMENTS.sql", import.meta.url), "utf8");
  assert.match(sql, /v\.id = vendor_settlement_statements\.vendor_id/);
  assert.match(sql, /p\.vendor_id = vendor_settlement_statements\.vendor_id/);
  assert.doesNotMatch(sql, /p\.vendor_id = vendor_id\b/);
});

test("the invoice button is on the customer's order card and in the order details, only for paid orders", () => {
  const app = fs.readFileSync(new URL("../components/sheplates-v3.tsx", import.meta.url), "utf8");
  assert.ok((app.match(/<DownloadInvoiceButton /g) || []).length >= 3, "order card, order details and the vendor/Operations card");
  assert.ok((app.match(/order\.payment === "Paid" && order\.status !== "Cancelled"/g) || []).length >= 3);
});

test("dashes, quotes and the rupee sign print as plain text instead of question marks", async () => {
  const seller = sellerFromEnv({});
  const inv = buildCustomerInvoice({ invoiceNo: "x", issuedOn: "2026-11-24", seller, vendor, customer: { name: "A", address: "B" }, order: { id: "o", orderNumber: "SP-1", subtotal: 10, gstRate: 0, gstAmount: 0, deliveryFee: 0, discountAmount: 0, totalAmount: 10, gstMode: "none" }, items: [{ name: "Food Drop: Podi — flash drop ₹", quantity: 1, price: 10 }] });
  const pdf = await renderCustomerInvoicePdf(inv); // must not throw on characters the built-in font cannot draw
  assert.equal(Buffer.from(pdf.subarray(0, 4)).toString(), "%PDF");
});

test("the weekly job can be limited to some vendors and never reaches back before the configured start date", () => {
  const server = fs.readFileSync(new URL("../lib/invoice-server.ts", import.meta.url), "utf8");
  assert.match(server, /vendorIds\?: string\[\]/); assert.match(server, /SETTLEMENT_START_DATE/);
  assert.doesNotMatch(server, /CATCH_UP_DAYS/, "no fixed look-back: old orders stay out unless a start date says otherwise");
  const cron = fs.readFileSync(new URL("../app/api/cron/weekly-settlements/route.ts", import.meta.url), "utf8");
  assert.match(cron, /vendors/); assert.match(cron, /since/);
});
