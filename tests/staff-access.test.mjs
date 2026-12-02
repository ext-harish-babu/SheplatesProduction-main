import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ACCESS_MATRIX, STAFF_MODULES, accessOf, canRead, canWrite, canDownload, mfaRequired, maskOrdersForStaff, reportsFor, MODULE_OF_NAV } from "../lib/staff-access.ts";

const TODAY = "2026-11-24", TOMORROW = "2026-11-25";

test("the screens' access table is identical to the one the database enforces", () => {
  const sql = fs.readFileSync(new URL("../supabase/V9_33_STAFF_ACCESS.sql", import.meta.url), "utf8");
  const seeded = {};
  for (const m of sql.matchAll(/\('(vendor_growth|customer_experience|finance)', '([a-z_0-9]+)', '(none|read|limited|custom|full)'/g)) (seeded[m[1]] ||= {})[m[2]] = m[3];
  assert.deepEqual(seeded, ACCESS_MATRIX);
  for (const team of Object.keys(ACCESS_MATRIX)) assert.deepEqual(Object.keys(ACCESS_MATRIX[team]).sort(), [...STAFF_MODULES].sort());
});

test("each team gets what the permission table says", () => {
  const vg = { role: "operations", team: "vendor_growth", active: true };
  const cx = { role: "operations", team: "customer_experience", active: true };
  const fin = { role: "operations", team: "finance", active: true };
  assert.equal(accessOf(vg, "vendor_verification"), "full");
  assert.equal(accessOf(vg, "vendor_payments"), "none");
  assert.equal(accessOf(vg, "orders"), "read");
  assert.equal(canWrite(vg, "orders"), false);
  assert.equal(accessOf(cx, "p0_connect"), "none");
  assert.equal(canWrite(cx, "orders"), true);
  assert.equal(canWrite(cx, "cancellations"), true);
  assert.equal(accessOf(cx, "rfq_desk"), "read");
  assert.equal(canRead(fin, "store_radius"), false);
  assert.equal(canWrite(fin, "vendor_payments"), true);
  assert.equal(canWrite(fin, "item_pricing"), false);
});

test("a person without a team keeps today's access, the Super Admin has everything, a switched-off person has nothing", () => {
  assert.equal(accessOf({ role: "operations", team: null }, "vendor_payments"), "full");
  assert.equal(accessOf({ role: "admin" }, "vendor_payments"), "full");
  assert.equal(accessOf({ role: "operations", team: "finance", active: false }, "vendor_payments"), "none");
  assert.equal(accessOf({ role: "admin", active: false }, "orders"), "none");
  assert.equal(accessOf({ role: "customer" }, "orders"), "none");
  assert.equal(canDownload({ role: "operations", team: "finance", level: "manager", active: false }), false);
});

test("only managers (and the Super Admin) may download; Finance and the Super Admin need a second step to sign in", () => {
  assert.equal(canDownload({ role: "operations", team: "vendor_growth", level: "executive" }), false);
  assert.equal(canDownload({ role: "operations", team: "customer_experience", level: "executive" }), false);
  assert.equal(canDownload({ role: "operations", team: "vendor_growth", level: "manager" }), true);
  assert.equal(canDownload({ role: "operations", team: null }), true);
  assert.equal(canDownload({ role: "admin" }), true);
  assert.equal(mfaRequired({ role: "admin" }), true);
  assert.equal(mfaRequired({ role: "operations", team: "finance" }), true);
  assert.equal(mfaRequired({ role: "operations", team: "customer_experience" }), false);
});

const order = (extra = {}) => ({
  id: "o1", status: "confirmed", scheduled_date: TODAY, customer_id: "c1", delivery_address: "12 Main St", tracking_latitude: 1, tracking_longitude: 2,
  customer_total: 500, commission_percent: 10, commission_amount: 50, vendor_payout: 450, markup_total: 20, vendor_base_total: 400, total_amount: 500,
  payments: [{ id: "p1", amount: 500, provider_reference: "pay_ABC", status: "paid" }],
  order_items: [{ id: "i1", product_name: "Mini tiffin", quantity: 1, vendor_base_price: 80, customer_price: 100 }], ...extra,
});

test("Vendor Growth sees only today's and tomorrow's deliveries, without customer or money details or transaction ids", () => {
  const out = maskOrdersForStaff([order(), order({ id: "o2", scheduled_date: TOMORROW }), order({ id: "o3", scheduled_date: "2026-11-30" }), order({ id: "o4", status: "cancelled" })],
    { role: "operations", team: "vendor_growth" }, TODAY, TOMORROW);
  assert.deepEqual(out.map((o) => o.id), ["o1", "o2"]);
  const text = JSON.stringify(out);
  for (const secret of ["c1", "12 Main St", "pay_ABC", "commission", "vendor_payout", "customer_total", "vendor_base_price", "tracking_latitude"]) assert.ok(!text.includes(secret), secret);
  assert.equal(out[0].order_items[0].product_name, "Mini tiffin");
});

test("Customer Experience sees customers but never commission, payout, markup or transaction ids", () => {
  const [out] = maskOrdersForStaff([order()], { role: "operations", team: "customer_experience" }, TODAY, TOMORROW);
  assert.equal(out.customer_id, "c1");
  assert.equal(out.delivery_address, "12 Main St");
  assert.equal(out.customer_total, 500);
  for (const key of ["commission_percent", "commission_amount", "vendor_payout", "markup_total", "vendor_base_total"]) assert.ok(!(key in out), key);
  assert.ok(!("amount" in out.payments[0]) && !("provider_reference" in out.payments[0]));
  assert.ok(!("vendor_base_price" in out.order_items[0]));
});

test("Finance sees values and transactions but not where the customer lives", () => {
  const [out] = maskOrdersForStaff([order()], { role: "operations", team: "finance" }, TODAY, TOMORROW);
  assert.equal(out.commission_amount, 50);
  assert.equal(out.payments[0].provider_reference, "pay_ABC");
  for (const key of ["customer_id", "delivery_address", "tracking_latitude", "tracking_longitude"]) assert.ok(!(key in out), key);
});

test("unscoped staff, the Super Admin see everything; a switched-off person sees nothing", () => {
  const rows = [order()];
  assert.deepEqual(maskOrdersForStaff(rows, { role: "admin" }, TODAY, TOMORROW), rows);
  assert.deepEqual(maskOrdersForStaff(rows, { role: "operations", team: null }, TODAY, TOMORROW), rows);
  assert.deepEqual(maskOrdersForStaff(rows, { role: "operations", team: "finance", active: false }, TODAY, TOMORROW), []);
});

test("reports: each team only gets its own list", () => {
  const all = ["orders", "zoho_orders", "payments", "tickets", "vendors", "cancellations", "customers"];
  assert.deepEqual(reportsFor({ role: "operations", team: "vendor_growth" }, all), ["tickets", "vendors"]);
  assert.ok(!reportsFor({ role: "operations", team: "customer_experience" }, all).includes("payments"));
  assert.ok(!reportsFor({ role: "operations", team: "customer_experience" }, all).includes("customers"));
  assert.ok(reportsFor({ role: "operations", team: "finance" }, all).includes("payments"));
  assert.deepEqual(reportsFor({ role: "operations", team: null }, all), all);
});

test("the menu names map to modules", () => {
  assert.equal(MODULE_OF_NAV["Vendor payments"], "vendor_payments");
  assert.equal(MODULE_OF_NAV["Stories monitor"], "stories_monitor");
});

test("server routes ask the database before acting with the service key", () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  for (const route of ["app/api/admin/invite-vendor/route.ts", "app/api/admin/vendor-plan/route.ts", "app/api/vendor/commercial/route.ts",
    "app/api/p0/vendors/route.ts", "app/api/certificate-upload/route.ts", "app/api/vendor/onboarding/route.ts", "app/api/vendor/branding/route.ts", "app/api/product-image-upload/route.ts"]) {
    assert.match(read(route), /staffGuard\(/, route);
  }
  const commerce = read("app/api/commerce/route.ts");
  assert.match(commerce, /maskOrdersForStaff\(/);
  assert.match(commerce, /Your team can view orders but not change them/);
  assert.match(commerce, /order_status_changed_by_staff/);
});

test("the admin staff route is Super Admin only, cannot lock the Super Admin out, and bans switched-off people", () => {
  const src = fs.readFileSync(new URL("../app/api/admin/staff/route.ts", import.meta.url), "utf8");
  assert.match(src, /profile\.role !== "admin"/);
  assert.match(src, /cannot switch off your own access/);
  assert.match(src, /ban_duration/);
});

test("sign-in security: the database check, the route guard and the screens all know about the second step", () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const sql = read("supabase/V9_35_STAFF_SECURITY.sql");
  assert.match(sql, /"mfa_enforced": false/); // off until the Super Admin switches it on
  assert.match(sql, /aal2/);
  assert.match(sql, /auth\.sessions/);
  assert.match(read("lib/staff-guard.ts"), /security_ok === false/);
  assert.match(read("app/api/commerce/route.ts"), /staff_security_ok/);
  const screens = read("components/sheplates-v3.tsx");
  assert.match(screens, /StaffMfaStep/);
  assert.match(screens, /signed out after a period of inactivity/);
});

test("the Operations workspace does not ask for a column the documents table does not have", () => {
  const src = fs.readFileSync(new URL("../lib/supabase.ts", import.meta.url), "utf8");
  const line = src.split("\n").find((l) => l.includes('from("vendor_documents").select("id,vendor_id,document_type'));
  assert.ok(line && !line.includes("updated_at"));
});

test("the commission, GST mode and delivery fee saved for a vendor are loaded again on refresh", () => {
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const loader = read("lib/supabase.ts");
  assert.match(loader, /from\("vendor_commercial_terms"\)\.select\("vendor_id,commission_percent"\)/);
  assert.match(loader, /markups: liveMarkups, commercial/);
  assert.match(read("components/sheplates-v3.tsx"), /workspace\.commercial\?\.\[row\.id\]/);
});
