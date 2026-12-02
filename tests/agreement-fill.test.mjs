import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { AGREEMENT_BLANK_POSITIONS, fillAgreementPdf, missingAgreementFields, agreementDate } from "../lib/agreement-fill.ts";
import { AGREEMENT_DOCUMENTS } from "../lib/agreements.ts";

const template = fs.readFileSync(new URL("../public/docs/" + AGREEMENT_DOCUMENTS[0].file, import.meta.url));
const values = { effectiveDate: "25 November 2026", vendorName: "Asha Raman", businessName: "Asha's Kitchen", category: "Home food", address: "12 Gandhi Street, Coimbatore 641006", phone: "9876543210", email: "asha@example.com", planName: "Crave", planFee: "699", feePeriod: "month", module: "ordering", commissionPercent: "10", sheplatesSignatory: "Sheplates Private Limited" };
const now = new Date("2026-11-25T10:00:00Z");
// a 1x1 PNG
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("the agreement is version 1.1, so vendors who signed the blank 1.0 are asked to sign again", () => {
  assert.equal(AGREEMENT_DOCUMENTS.length, 1);
  assert.equal(AGREEMENT_DOCUMENTS[0].version, "1.1");
});

test("the template is the file the blank positions were measured on", () => {
  // If this fails, the template changed: measure the blank lines again and update the positions and this fingerprint.
  assert.equal(createHash("sha256").update(template).digest("hex"), "3db7c0a3ee9ee4437603ed0e0f732b46e4fc6163ec65d16c8c29d37f7e5678c4");
  assert.ok(Object.keys(AGREEMENT_BLANK_POSITIONS).length >= 20);
});

test("nothing can be signed while a detail is missing, and each missing detail is named", () => {
  assert.deepEqual(missingAgreementFields(values), []);
  assert.deepEqual(missingAgreementFields({ ...values, address: " ", planFee: "" }), ["Business address", "Subscription fee"]);
  assert.deepEqual(missingAgreementFields({}).slice(0, 3), ["Owner name", "Business name", "Business category"]);
});

test("the filled agreement keeps every page and is the same file every time for the same details", async () => {
  const a = await fillAgreementPdf(template, values, { kind: "review" }, now);
  const b = await fillAgreementPdf(template, values, { kind: "review" }, now);
  assert.equal(Buffer.compare(Buffer.from(a), Buffer.from(b)), 0, "same details, same bytes, so the fingerprint is stable");
  const original = await PDFDocument.load(template), filled = await PDFDocument.load(a);
  assert.equal(filled.getPageCount(), original.getPageCount());
  const c = await fillAgreementPdf(template, { ...values, businessName: "Another Kitchen" }, { kind: "review" }, now);
  assert.notEqual(createHash("sha256").update(a).digest("hex"), createHash("sha256").update(c).digest("hex"), "other details give another fingerprint");
  assert.notEqual(createHash("sha256").update(a).digest("hex"), createHash("sha256").update(template).digest("hex"), "the filled copy is not the blank file");
});

test("signing adds the signature marks and a date to the filled copy, for both modules and for odd names", async () => {
  const review = await fillAgreementPdf(template, values, { kind: "review" }, now);
  const signed = await fillAgreementPdf(template, values, { kind: "signed", signedAt: now, signerName: "Asha Raman", signaturePng: png }, now);
  assert.ok(signed.length > review.length);
  const taster = await fillAgreementPdf(template, { ...values, module: "listing", planName: "Taster", planFee: "499", commissionPercent: "0" }, { kind: "signed", signedAt: now, signerName: "Asha", signaturePng: png }, now);
  assert.ok(taster.length > 0);
  // Tamil letters, a very long address and an apostrophe must not stop the file from being made.
  const odd = await fillAgreementPdf(template, { ...values, vendorName: "அசோகா", address: "A very long address ".repeat(30) }, { kind: "review" }, now);
  assert.equal((await PDFDocument.load(odd)).getPageCount(), 9);
});

test("the effective date is the signing day in India time", () => {
  assert.equal(agreementDate(new Date("2026-11-25T20:00:00Z")), "26 November 2026");
});

test("the signing route fills the agreement, stops on missing details and fingerprints the filled copy", () => {
  const route = fs.readFileSync(new URL("../app/api/vendor/sign/route.ts", import.meta.url), "utf8");
  assert.match(route, /missingAgreementFields\(/);
  assert.match(route, /status: 422/);
  assert.match(route, /fillAgreementPdf\(template, filledValues, \{ kind: "review" \}/);
  assert.match(route, /documentSha256 = sha256Hex\(original\)/);
  assert.match(route, /preview/);
});
