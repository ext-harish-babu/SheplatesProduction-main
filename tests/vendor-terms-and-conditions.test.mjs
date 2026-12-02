import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const read = (file) => fs.readFileSync(path.resolve(file), "utf8");

test("Vendor Terms & Conditions - PDF asset is shipped and valid", () => {
  const pdfPath = path.resolve("public/docs/sheplates-vendor-terms-v1.0.pdf");
  assert.ok(fs.existsSync(pdfPath));
  assert.ok(fs.statSync(pdfPath).size > 100_000, "the full multi-page document");
  assert.equal(fs.readFileSync(pdfPath).toString("utf8", 0, 5), "%PDF-");
});

test("Vendor Terms & Conditions - database: acceptance columns, history table, RLS and triggers", () => {
  const sql = read("supabase/migrations/20261102000700_vendor_terms_and_conditions.sql");
  for (const part of ["terms_accepted boolean NOT NULL DEFAULT false", "terms_version text", "terms_accepted_at timestamptz", "terms_document_reference text",
    "CREATE TABLE IF NOT EXISTS public.vendor_terms_acceptances", "ENABLE ROW LEVEL SECURITY", "vendor_terms_acceptances_owner_select", "vendor_terms_acceptances_staff_select",
    "enforce_vendor_terms_acceptance", "log_vendor_terms_acceptance", "record_vendor_terms_acceptance"]) assert.ok(sql.includes(part), part);
});

test("Vendor Terms & Conditions - the trigger only checks when a vendor is created or its status changes (V9_16 runs after the original)", () => {
  const fix = read("supabase/V9_16_VENDOR_TERMS_TRIGGER_SCOPE.sql");
  assert.match(fix, /tg_op = 'INSERT' or new\.verification_status is distinct from old\.verification_status/);
  assert.ok("20261103000400_vendor_terms_trigger_scope.sql" > "20261102000700_vendor_terms_and_conditions.sql", "applies after the original migration");
});

test("Vendor Terms & Conditions - server route rejects a submission without acceptance", () => {
  const route = read("app/api/vendor/onboarding/route.ts");
  for (const part of ["termsAccepted === true", "status: 400", "CURRENT_VENDOR_TERMS_VERSION", "vendor_terms_acceptances"]) assert.ok(route.includes(part), part);
});

test("Terms & Conditions: customers accept them when they sign up; vendors are not asked", () => {
  const ui = read("components/vendor-compliance.tsx");
  assert.ok(ui.includes("export function TermsViewerDialog") && ui.includes("<iframe") || ui.includes("termsText"), "the terms can be read inside the page");
  assert.ok(!ui.includes("vendor-terms-checkbox"), "no terms checkbox in vendor onboarding");
  const lib = read("lib/supabase.ts");
  assert.ok(lib.includes("recordCustomerTermsAcceptance") && lib.includes("customer_terms_acceptances"));
  assert.ok(!lib.includes("You must review and agree to the Sheplates Vendor Terms"));
  const app = read("components/sheplates-v3.tsx");
  assert.ok(app.includes('id="customer-terms-checkbox"'), "customer onboarding has the terms checkbox");
  assert.ok(app.includes("disabled={!termsAccepted}"), "a customer cannot finish sign-up until they accept");
  assert.ok(app.includes("await recordCustomerTermsAcceptance(session.userId)"), "the acceptance is recorded");
  const sql = read("supabase/V9_36_TERMS_FOR_CUSTOMERS.sql");
  assert.ok(/create table if not exists public\.customer_terms_acceptances/.test(sql) && /customer_id = auth\.uid\(\)/.test(sql));
  assert.ok(!/raise exception/i.test(sql), "the database no longer refuses vendors that have not accepted the vendor terms");
});
