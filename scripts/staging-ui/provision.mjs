// Runs on the staging server (inside the web container). Creates throwaway accounts and a verified kitchen for the browser tests,
// prints them as JSON, and `cleanup` removes everything tagged ZZUI. Nothing here touches real vendors or customers.
import crypto from "node:crypto";
const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TAG = "ZZUI";
const sh = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };
async function rest(path, { method = "GET", body } = {}) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, { method, headers: { ...sh, Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j; try { j = t ? JSON.parse(t) : null; } catch { j = t; } return { status: res.status, json: j };
}
const rand = () => crypto.randomBytes(3).toString("hex");
async function mk(label, role, extra = {}) {
  const email = `${TAG.toLowerCase()}-${label}-${rand()}@example.com`, password = crypto.randomBytes(9).toString("base64url") + "Aa1!";
  const u = await fetch(`${URL_}/auth/v1/admin/users`, { method: "POST", headers: sh, body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { full_name: `${TAG} ${label}`, role: ["admin", "operations"].includes(role) ? "customer" : role } }) }).then((r) => r.json());
  if (!u.id) throw new Error("user not created: " + JSON.stringify(u).slice(0, 200));
  if (["admin", "operations"].includes(role)) await rest(`profiles?id=eq.${u.id}`, { method: "PATCH", body: { role, ...extra } });
  return { id: u.id, email, password, role };
}

if (process.argv[2] === "cleanup") {
  const users = (await fetch(`${URL_}/auth/v1/admin/users?per_page=1000`, { headers: sh }).then((r) => r.json())).users || [];
  // test owners created through Operations use the mail simulator address success+zzui…@simulator.amazonses.com, so no real mailbox and no bounce
  const mine = users.filter((u) => (u.email || "").startsWith(`${TAG.toLowerCase()}-`) || (u.email || "").startsWith(`success+${TAG.toLowerCase()}`));
  const vendors = (await rest(`vendors?name=like.${TAG}*&select=id`)).json || [];
  for (const v of vendors) {
    await rest(`vendor_menu_items?vendor_id=eq.${v.id}`, { method: "DELETE" });
    await rest(`vendor_documents?vendor_id=eq.${v.id}`, { method: "DELETE" });
  }
  for (const u of mine) await rest(`profiles?id=eq.${u.id}`, { method: "PATCH", body: { vendor_id: null } });
  for (const v of vendors) await rest(`vendors?id=eq.${v.id}`, { method: "DELETE" });
  let removed = 0;
  for (const u of mine) { const r = await fetch(`${URL_}/auth/v1/admin/users/${u.id}`, { method: "DELETE", headers: sh }); if (r.ok) removed++; }
  console.log(JSON.stringify({ usersRemoved: removed, vendorsRemoved: vendors.length }));
  process.exit(0);
}

if (process.argv[2] === "recovery") {
  const email = process.argv[3];
  const r = await fetch(`${URL_}/auth/v1/admin/generate_link`, { method: "POST", headers: sh, body: JSON.stringify({ type: "recovery", email, redirect_to: "https://staging.sheplates.com/reset-password?audience=" + (process.argv[4] || "customer") }) });
  const j = await r.json();
  console.log(JSON.stringify({ status: r.status, link: j.action_link || j.properties?.action_link || null, err: j.msg || j.error || null }));
  process.exit(0);
}

if (process.argv[2] === "drop") {
  const [vendorId, productId] = [process.argv[3], process.argv[4]];
  const r = await rest("food_drops", { method: "POST", body: { vendor_id: vendorId, product_id: productId, title: "ZZUI evening surplus", drop_price: 25, original_price: 40, total_quantity: 5, remaining_quantity: 5, status: "active" } });
  const id = r.json?.[0]?.id;
  // the database sets the evening window when a drop is created; for the test, open it now for an hour
  const open = await rest(`food_drops?id=eq.${id}`, { method: "PATCH", body: { starts_at: new Date(Date.now() - 600000).toISOString(), ends_at: new Date(Date.now() + 3600000).toISOString() } });
  console.log(JSON.stringify({ id, status: r.status, patch: open.status, win: r.json?.[0]?.starts_at + " -> " + r.json?.[0]?.ends_at }));
  process.exit(0);
}

if (process.argv[2] === "tempitems") {
  const vendorId = process.argv[3], made = [];
  for (const name of ["ZZUI Temp A", "ZZUI Temp B", "ZZUI Temp C"]) {
    const r = await rest("vendor_menu_items", { method: "POST", body: { vendor_id: vendorId, name, category: "Home food", unit: "plate", pack_size: "1 plate", vendor_base_price: 30, stock_quantity: 5, active: true, calories_per_unit: 100, protein_g: 3, carbs_g: 10, fat_g: 2, fibre_g: 1, quantity_step: 1 } });
    made.push(r.status < 300 ? r.json?.[0]?.id : `ERR ${r.status}`);
  }
  console.log(JSON.stringify(made));
  process.exit(0);
}

if (process.argv[2] === "more") {
  const extra = {};
  extra.fresh = await mk("fresh", "customer");
  extra.freshVendor = await mk("freshvendor", "vendor");
  extra.resetVendor = await mk("resetvendor", "vendor");
  console.log(JSON.stringify(extra));
  process.exit(0);
}

const out = {};
out.customer = await mk("customer", "customer");
// this customer has finished setup (location and household), so the marketplace tests start on the marketplace
await rest("customer_preferences", { method: "POST", body: { customer_id: out.customer.id, address: "Ganapathy, Coimbatore", latitude: 11.0295, longitude: 76.9866, onboarding_complete: true } });
out.vendor = await mk("vendor", "vendor");
out.ops = await mk("ops", "operations");
out.admin = await mk("admin", "admin");
out.pending = await mk("pending", "vendor");
const plans = (await rest("vendor_plans?select=id,code")).json;
const planId = (code) => plans.find((p) => p.code === code)?.id;
async function kitchen(owner, name, extra = {}) {
  const v = (await rest("vendors", { method: "POST", body: { name, category: "Home food", locality: "Ganapathy", address: "12 Test Street, Ganapathy, Coimbatore", latitude: 11.0295, longitude: 76.9866, service_radius_km: 25, delivery_enabled: true, pickup_enabled: true, store_open_today: true, owner_id: owner.id, vendor_kind: "subscription", plan_id: planId("crave"), whatsapp_number: "9876543210", ...extra } })).json?.[0];
  if (!v?.id) throw new Error("vendor not created");
  await rest(`profiles?id=eq.${owner.id}`, { method: "PATCH", body: { vendor_id: v.id, phone: "9876543210", full_name: `${TAG} ${owner.email.split("-")[1]} owner` } });
  return v;
}
const v1 = await kitchen(out.vendor, `${TAG} Verified Kitchen`, { verification_status: "verified", operational_status: "active", marketplace_visible: true, terms_accepted: false });
const v2 = await kitchen(out.pending, `${TAG} Pending Kitchen`, { verification_status: "submitted", operational_status: "inactive", marketplace_visible: false, store_open_today: false });
out.vendorId = v1.id; out.pendingVendorId = v2.id;
const items = [];
for (const [name, price] of [["ZZUI Idli plate", 40], ["ZZUI Poori set", 60]]) {
  const r = await rest("vendor_menu_items", { method: "POST", body: { vendor_id: v1.id, name, category: "Home food", unit: "plate", pack_size: "1 plate", vendor_base_price: price, stock_quantity: 25, active: true, calories_per_unit: 300, protein_g: 8, carbs_g: 50, fat_g: 6, fibre_g: 3, quantity_step: 1 } });
  items.push(r.status < 300 ? r.json?.[0]?.id : `ERR ${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
}
out.items = items;
console.log(JSON.stringify(out));
