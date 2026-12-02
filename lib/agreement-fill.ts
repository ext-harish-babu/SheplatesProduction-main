import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type { SupabaseClient } from "@supabase/supabase-js";
import { commissionPercentFor } from "./billing.ts";
import { loadVendorBillingTerms } from "./billing-server.ts";
import { normalizePlanCode } from "./plans.ts";

/**
 * The Vendor Partnership Agreement is a fixed PDF with blank lines. Each vendor signs their own copy: the blanks are filled
 * from their profile, plan and commission BEFORE they read and sign it, so nothing is signed blank.
 *
 * The blank positions below belong to the file public/docs/sheplates-vendor-partnership-agreement-v1.1.pdf (points from the
 * bottom-left corner of the page). If that file is replaced with a different layout, these positions must be measured again;
 * the test in tests/agreement-fill.test.mjs checks that the template still has the same blanks in the same places.
 */

export type AgreementValues = {
  effectiveDate: string;
  vendorName: string; businessName: string; category: string; address: string; phone: string; email: string;
  planName: string; planFee: string; feePeriod: string;
  /** "listing" for the Taster plan (clause 4.1), "ordering" for Crave, Thrive and Crown (clause 4.2). */
  module: "listing" | "ordering";
  commissionPercent: string;
  sheplatesSignatory: string;
};

const FIELD_LABELS: Array<[keyof AgreementValues, string]> = [
  ["vendorName", "Owner name"], ["businessName", "Business name"], ["category", "Business category"], ["address", "Business address"],
  ["phone", "Phone number"], ["email", "Email address"], ["planName", "Subscription plan"], ["planFee", "Subscription fee"],
  ["commissionPercent", "Platform commission"],
];

/** The details still missing before the agreement can be shown for signing. Empty when it can be signed. */
export function missingAgreementFields(values: Partial<AgreementValues>): string[] {
  return FIELD_LABELS.filter(([key]) => !String(values[key] ?? "").trim()).map(([, label]) => label);
}

/** "25 November 2026" for the signing date, in India time. */
export function agreementDate(now: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "long", year: "numeric" }).format(now);
}
const shortDate = (now: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric" }).format(now);

type Blank = { page: number; x: number; y: number; width: number };
const UL = 4.074; // width of one underscore at the document's font size
const blank = (page: number, x: number, y: number, underscores: number): Blank => ({ page, x, y, width: underscores * UL });

const BLANKS = {
  effectiveDate: blank(0, 386.43, 719.02, 10),
  vendorName: blank(0, 102.97, 648.48, 26), businessName: blank(0, 110.62, 629.13, 24), category: blank(0, 117.5, 609.79, 22),
  address: blank(0, 121.42, 590.44, 21), phone: blank(0, 68.97, 571.1, 32), email: blank(0, 66.21, 551.76, 32),
  listingPlan: blank(0, 199.43, 115.18, 15), listingFee: blank(0, 156.73, 100.35, 8), listingPer: blank(0, 210.19, 100.35, 8),
  orderingPlan: blank(1, 198.7, 780.26, 20), orderingCommission: blank(1, 175.3, 765.4, 8), orderingFee: blank(1, 156.73, 750.6, 8), orderingPer: blank(1, 210.19, 750.6, 8),
  signVendorName: blank(6, 102.97, 432.2, 22), signBusinessName: blank(6, 110.62, 417.4, 20),
  signVendorSignature: blank(6, 84.3, 402.6, 24), signVendorDate: blank(6, 61.0, 387.7, 29),
  signSheplatesName: blank(6, 138.9, 344.7, 20), signSheplatesSignature: blank(6, 84.3, 329.8, 31), signSheplatesDate: blank(6, 61.0, 315.0, 36),
};
/** Exported so a test can confirm the template still has a blank line at each of these places. */
export const AGREEMENT_BLANK_POSITIONS = BLANKS;

const ink = rgb(0.04, 0.18, 0.42);
const clean = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/₹/g, "Rs ").replace(/\s+/g, " ").trim().replace(/[^\x20-\x7e]/g, "?");

function put(page: PDFPage, font: PDFFont, text: string, b: Blank, opts: { max?: number; size?: number; min?: number } = {}) {
  const value = clean(text);
  if (!value) return;
  const max = opts.max ?? Math.max(b.width, 60);
  let size = opts.size ?? 9;
  const min = opts.min ?? 6;
  while (size > min && font.widthOfTextAtSize(value, size) > max) size -= 0.25;
  let shown = value;
  while (shown.length > 3 && font.widthOfTextAtSize(shown, size) > max) shown = shown.slice(0, -1);
  if (shown !== value) shown = shown.slice(0, -3) + "...";
  page.drawText(shown, { x: b.x + 1.5, y: b.y + 2.7, size, font, color: ink });
}

/**
 * The agreement with the vendor's details filled in. `stage` "review" is what the vendor reads and what the fingerprint is taken of;
 * "signed" adds the date and the signature marks. The "review" bytes are the same every time for the same values.
 */
export async function fillAgreementPdf(
  template: Uint8Array,
  values: AgreementValues,
  stage: { kind: "review" } | { kind: "signed"; signedAt: Date; signerName: string; signaturePng: Uint8Array },
  effectiveAt: Date,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(template, { ignoreEncryption: true });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const italic = await pdf.embedFont(StandardFonts.HelveticaOblique);
  const pages = pdf.getPages();
  const on = (b: Blank) => pages[b.page];

  put(on(BLANKS.effectiveDate), font, shortDate(effectiveAt), BLANKS.effectiveDate, { max: BLANKS.effectiveDate.width, size: 8.5, min: 6.5 });
  put(on(BLANKS.vendorName), font, values.vendorName, BLANKS.vendorName, { max: 330 });
  put(on(BLANKS.businessName), font, values.businessName, BLANKS.businessName, { max: 330 });
  put(on(BLANKS.category), font, values.category, BLANKS.category, { max: 330 });
  put(on(BLANKS.address), font, values.address, BLANKS.address, { max: 420, min: 6.5 });
  put(on(BLANKS.phone), font, values.phone, BLANKS.phone, { max: 330 });
  put(on(BLANKS.email), font, values.email, BLANKS.email, { max: 330 });

  const listing = values.module === "listing";
  const na = (page: PDFPage, b: Blank) => put(page, font, "N/A", b, { max: b.width });
  if (listing) {
    put(on(BLANKS.listingPlan), font, values.planName, BLANKS.listingPlan, { max: 120 });
    put(on(BLANKS.listingFee), font, values.planFee, BLANKS.listingFee, { max: BLANKS.listingFee.width });
    put(on(BLANKS.listingPer), font, values.feePeriod, BLANKS.listingPer, { max: BLANKS.listingPer.width });
    na(on(BLANKS.orderingPlan), BLANKS.orderingPlan); na(on(BLANKS.orderingCommission), BLANKS.orderingCommission);
    na(on(BLANKS.orderingFee), BLANKS.orderingFee); na(on(BLANKS.orderingPer), BLANKS.orderingPer);
  } else {
    put(on(BLANKS.orderingPlan), font, values.planName, BLANKS.orderingPlan, { max: 130 });
    put(on(BLANKS.orderingCommission), font, values.commissionPercent, BLANKS.orderingCommission, { max: BLANKS.orderingCommission.width });
    put(on(BLANKS.orderingFee), font, values.planFee, BLANKS.orderingFee, { max: BLANKS.orderingFee.width });
    put(on(BLANKS.orderingPer), font, values.feePeriod, BLANKS.orderingPer, { max: BLANKS.orderingPer.width });
    na(on(BLANKS.listingPlan), BLANKS.listingPlan); na(on(BLANKS.listingFee), BLANKS.listingFee); na(on(BLANKS.listingPer), BLANKS.listingPer);
  }

  const sign = on(BLANKS.signVendorName);
  put(sign, font, values.vendorName, BLANKS.signVendorName, { max: 300 });
  put(sign, font, values.businessName, BLANKS.signBusinessName, { max: 300 });
  put(sign, font, values.sheplatesSignatory, BLANKS.signSheplatesName, { max: 300 });

  if (stage.kind === "signed") {
    put(sign, italic, `Signed electronically: ${stage.signerName}`, BLANKS.signVendorSignature, { max: 230, size: 8.5, min: 6.5 });
    put(sign, font, agreementDate(stage.signedAt), BLANKS.signVendorDate, { max: 200 });
    put(sign, italic, "Countersigned electronically for Sheplates", BLANKS.signSheplatesSignature, { max: 230, size: 8.5, min: 6.5 });
    put(sign, font, agreementDate(stage.signedAt), BLANKS.signSheplatesDate, { max: 200 });
    // The drawn signature sits to the right of the signature line, where the page is empty.
    const image = await pdf.embedPng(stage.signaturePng);
    const scale = Math.min(130 / image.width, 40 / image.height);
    sign.drawImage(image, { x: 310, y: BLANKS.signVendorSignature.y - 14, width: image.width * scale, height: image.height * scale });
  }

  // Fixed dates and metadata, so the same values always give the same file and therefore the same fingerprint.
  const fixed = new Date(Date.UTC(effectiveAt.getUTCFullYear(), effectiveAt.getUTCMonth(), effectiveAt.getUTCDate()));
  pdf.setCreationDate(fixed); pdf.setModificationDate(fixed);
  pdf.setProducer("Sheplates"); pdf.setCreator("Sheplates");
  return pdf.save();
}

export type VendorForAgreement = { id: string; name: string; owner_id: string };

/**
 * Everything the agreement needs for one vendor, read from the database. Anything not on record comes back empty, and
 * missingAgreementFields() then lists it, so the vendor is asked to complete the profile instead of signing a blank.
 */
export async function loadAgreementValues(admin: SupabaseClient, vendor: VendorForAgreement, ownerEmail: string, now: Date, sheplatesSignatory: string): Promise<AgreementValues> {
  const [row, profile, terms] = await Promise.all([
    admin.from("vendors").select("name,category,address,locality,whatsapp_number,plan_id").eq("id", vendor.id).maybeSingle(),
    admin.from("profiles").select("full_name,phone").eq("id", vendor.owner_id).maybeSingle(),
    loadVendorBillingTerms(admin, vendor.id),
  ]);
  const v = (row.data || {}) as { name?: string; category?: string; address?: string; locality?: string; whatsapp_number?: string; plan_id?: string };
  const p = (profile.data || {}) as { full_name?: string; phone?: string };
  let planName = "", monthlyPrice: number | null = null, planCode = "";
  if (v.plan_id) {
    const plan = await admin.from("vendor_plans").select("code,name,monthly_price").eq("id", v.plan_id).maybeSingle();
    const pl = (plan.data || {}) as { code?: string; name?: string; monthly_price?: number | string | null };
    planCode = normalizePlanCode(pl.code);
    planName = pl.name || "";
    monthlyPrice = pl.monthly_price === null || pl.monthly_price === undefined ? null : Number(pl.monthly_price);
  }
  const listing = planCode === "taster";
  const commission = listing ? 0 : commissionPercentFor(terms.category || v.category, terms.commissionPercent, planCode);
  return {
    effectiveDate: agreementDate(now),
    vendorName: (p.full_name || "").trim(),
    businessName: (v.name || vendor.name || "").trim(),
    category: (terms.category || v.category || "").trim(),
    address: (v.address || v.locality || "").trim(),
    phone: (p.phone || v.whatsapp_number || "").trim(),
    email: ownerEmail.trim(),
    planName,
    planFee: monthlyPrice !== null && Number.isFinite(monthlyPrice) && monthlyPrice > 0 ? String(Math.round(monthlyPrice)) : "",
    feePeriod: "month",
    module: listing ? "listing" : "ordering",
    commissionPercent: planName ? String(commission) : "",
    sheplatesSignatory,
  };
}
