import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("no verification secret is written in the source: it comes from the server settings, and without one nothing is issued", () => {
  for (const file of ["app/api/commerce/route.ts", "app/api/agent/route.ts", "lib/payment-confirm.ts", "lib/order-verification.ts"]) {
    assert.doesNotMatch(read(file), /sheplates-order-verification-secret/, file);
  }
  assert.match(read("lib/order-verification.ts"), /ORDER_VERIFICATION_SECRET \|\| process\.env\.SUPABASE_SERVICE_ROLE_KEY \|\| ""/);
});

test("only the server can run the database function that counts wrong codes, so nobody can lock other people's orders", () => {
  const sql = read("supabase/migrations/20261124000100_pickup_and_vendor_delivery_verification.sql");
  assert.match(sql, /revoke all on function public\.verify_order_verification_code\(uuid, text, text\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.verify_order_verification_code\(uuid, text, text\) to service_role;/);
  assert.doesNotMatch(sql, /owns_vendor\(ord\.vendor_id\) and public\.current_app_role\(\) not in/, "the old check that let any vendor through is gone");
  assert.doesNotMatch(sql, /public\.audit_log\b/, "the override is done by the app, which writes the real audit table");
});

test("the route decides who may try a code before the database counts it", () => {
  const route = read("app/api/commerce/route.ts");
  const verify = route.slice(route.indexOf('action === "verify_order_verification_code"'), route.indexOf('action === "operations_override_order_completion"'));
  assert.match(verify, /target\.data\.vendor_id !== profile\.vendor_id/, "a store only for its own orders");
  assert.match(verify, /canUpdateOrders\(/, "Operations only with Orders access");
  assert.match(verify, /admin\.rpc\("verify_order_verification_code"/, "the function is called with the service client, not the person's own");
  assert.ok(verify.indexOf("target.data.vendor_id") < verify.indexOf('admin.rpc("verify_order_verification_code"'), "the checks come first");
  const override = route.slice(route.indexOf('action === "operations_override_order_completion"'));
  assert.match(override.slice(0, 1200), /canUpdateOrders\(/, "the override needs Orders write access too");
});

test("a reply that names a dish keeps its product cards even though it also names the kitchen", () => {
  const agent = read("app/api/agent/route.ts");
  assert.match(agent, /const isVendorListing = mentionsVendors && !namesAProduct;/);
});

test("an override is written to the real audit table, with the reason", () => {
  const route = read("app/api/commerce/route.ts");
  const override = route.slice(route.indexOf('action === "operations_override_order_completion"'));
  assert.match(override.slice(0, 3500), /from\("audit_logs"\)\.insert\(\{[\s\S]*operations_override_completion[\s\S]*reason/);
  assert.doesNotMatch(route, /from\("audit_log"\)/);
});
