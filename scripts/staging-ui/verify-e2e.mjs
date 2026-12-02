// Pickup / delivery verification codes on staging: who may see and try a code, locking, override. Throwaway ZZVER data, removed at the end.
import crypto from "node:crypto";
const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TAG = "ZZVER", APP = "http://127.0.0.1:3000";
const results = []; const made = { users: [], vendors: [], orders: [] };
const check = (n, ok, x = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${x ? "  -> " + x : ""}`); };
const sh = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };
async function rest(path, { method = "GET", body } = {}) { const r = await fetch(`${URL_}/rest/v1/${path}`, { method, headers: { ...sh, Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); let j; try { j = t ? JSON.parse(t) : null; } catch { j = t; } return { status: r.status, json: j }; }
async function mk(label, role, extra = {}) {
  const email = `${TAG.toLowerCase()}-${label}-${crypto.randomBytes(3).toString("hex")}@example.com`, password = crypto.randomBytes(9).toString("base64url") + "Aa1!";
  const u = await fetch(`${URL_}/auth/v1/admin/users`, { method: "POST", headers: sh, body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { full_name: `${TAG} ${label}`, role: ["admin", "operations"].includes(role) ? "customer" : role } }) }).then((r) => r.json());
  made.users.push(u.id);
  if (["admin", "operations"].includes(role)) await rest(`profiles?id=eq.${u.id}`, { method: "PATCH", body: { role, ...extra } });
  const t = await fetch(`${URL_}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json());
  return { id: u.id, email, token: t.access_token };
}
async function kitchen(label) {
  const owner = await mk(`${label}-owner`, "vendor");
  const v = (await rest("vendors", { method: "POST", body: { name: `${TAG} ${label}`, category: "Home food", locality: "Test", address: "1 Test St", latitude: 11.03, longitude: 76.98, service_radius_km: 10, delivery_enabled: true, pickup_enabled: true, verification_status: "verified", operational_status: "active", store_open_today: true, owner_id: owner.id } })).json[0];
  made.vendors.push(v.id); await rest(`profiles?id=eq.${owner.id}`, { method: "PATCH", body: { vendor_id: v.id } }); return { owner, vendor: v };
}
const day = (n) => new Date(Date.now() + 5.5 * 3600e3 + n * 86400000).toISOString().slice(0, 10);
async function order(customer, vendor, mode, status) {
  const o = (await rest("orders", { method: "POST", body: { order_number: `ZZ-${crypto.randomBytes(4).toString("hex").toUpperCase()}`, customer_id: customer.id, vendor_id: vendor.id, fulfilment_mode: mode, scheduled_date: day(1), scheduled_slot: "07:00 AM", status, vendor_base_total: 100, markup_total: 0, tax_amount: 5, delivery_fee: 0, customer_total: 105 } })).json[0];
  made.orders.push(o.id); await rest("payments", { method: "POST", body: { order_id: o.id, customer_id: customer.id, amount: 105, status: "paid", provider: "razorpay" } });
  await rest("order_items", { method: "POST", body: [{ order_id: o.id, product_name: "Idli", quantity: 1, unit: "plate", vendor_base_price: 100, markup_percent: 0, customer_price: 100 }] }); return o;
}
const call = async (user, body) => { const r = await fetch(`${APP}/api/commerce`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${user.token}` }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
try {
  const cust = await mk("cust", "customer"), other = await mk("other", "customer");
  const A = await kitchen("A"), B = await kitchen("B");
  const ops = await mk("ops", "operations"), cx = await mk("cx", "operations", { staff_team: "customer_experience", staff_level: "manager" }), vg = await mk("vg", "operations", { staff_team: "vendor_growth", staff_level: "manager" });
  const pick = await order(cust, A.vendor, "self_pickup", "confirmed");
  const code = await call(cust, { action: "get_order_verification_code", orderId: pick.id });
  check("the customer sees the 6-digit pickup code for their own confirmed pickup order", code.status === 200 && code.json.visible === true && /^\d{6}$/.test(code.json.code || ""), JSON.stringify(code.json).slice(0, 100));
  const theirs = await call(other, { action: "get_order_verification_code", orderId: pick.id });
  check("another customer cannot see it", theirs.status === 404, `status ${theirs.status}`);
  const vSees = await call(A.owner, { action: "get_order_verification_code", orderId: pick.id });
  check("the store cannot ask for the code either", vSees.status === 403, `status ${vSees.status}`);
  const stolen = await rest(`orders?id=eq.${pick.id}&select=verification_code_encrypted,verification_code_hash`);
  check("nothing stored for the code is a plain number", !/\b\d{6}\b/.test(JSON.stringify(stolen.json)));
  const wrongStore = await call(B.owner, { action: "verify_order_verification_code", orderId: pick.id, code: "000000" });
  check("another store cannot try a code on this order (and the tries are not counted)", wrongStore.status === 403, `status ${wrongStore.status}`);
  const attemptsAfter = (await rest(`orders?id=eq.${pick.id}&select=verification_attempts`)).json[0].verification_attempts;
  check("so the order is not closer to locking", attemptsAfter === 0, `attempts ${attemptsAfter}`);
  const rpcBy = async (who) => fetch(`${URL_}/rest/v1/rpc/verify_order_verification_code`, { method: "POST", headers: { apikey: ANON, Authorization: `Bearer ${who.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ p_order_id: pick.id, p_code_hash: "x".repeat(64), p_actor_role: "customer" }) });
  const rc = await rpcBy(cust), rv = await rpcBy(B.owner);
  check("a signed-in person cannot run the locking function directly", [401, 403, 404].includes(rc.status) && [401, 403, 404].includes(rv.status), `${rc.status}/${rv.status}`);
  const wrong = await call(A.owner, { action: "verify_order_verification_code", orderId: pick.id, code: code.json.code === "123456" ? "654321" : "123456" });
  check("a wrong code is refused and counted", wrong.status === 400 && /incorrect|4 attempt/i.test(wrong.json.error || ""), JSON.stringify(wrong.json).slice(0, 100));
  const done = await call(A.owner, { action: "verify_order_verification_code", orderId: pick.id, code: code.json.code });
  const st = (await rest(`orders?id=eq.${pick.id}&select=status,verified_at`)).json[0];
  check("the right code from the right store completes the order", done.status === 200 && st.status === "completed" && Boolean(st.verified_at), JSON.stringify(st));
  const nowHidden = await call(cust, { action: "get_order_verification_code", orderId: pick.id });
  check("a finished order no longer shows its code", nowHidden.json.visible === false);

  // locking
  const p2 = await order(cust, A.vendor, "self_pickup", "ready_for_pickup");
  const c2 = await call(cust, { action: "get_order_verification_code", orderId: p2.id });
  let last; for (let i = 0; i < 5; i++) last = await call(A.owner, { action: "verify_order_verification_code", orderId: p2.id, code: c2.json.code === "111111" ? "222222" : "111111" });
  check("five wrong codes lock the order", last.status === 429 && last.json.locked === true, JSON.stringify(last.json).slice(0, 100));
  const afterLock = await call(A.owner, { action: "verify_order_verification_code", orderId: p2.id, code: c2.json.code });
  check("even the right code is refused once locked", afterLock.status === 429, `status ${afterLock.status}`);
  const noReason = await call(ops, { action: "operations_override_order_completion", orderId: p2.id, reason: "" });
  check("Operations must give a reason to override", noReason.status === 400, `status ${noReason.status}`);
  const vOverride = await call(A.owner, { action: "operations_override_order_completion", orderId: p2.id, reason: "I am the store" });
  check("a store cannot override", vOverride.status === 403, `status ${vOverride.status}`);
  const vgOverride = await call(vg, { action: "operations_override_order_completion", orderId: p2.id, reason: "Vendor Growth should not" });
  check("a team without write access to Orders cannot override", vgOverride.status === 403, `status ${vgOverride.status}`);
  const cxOverride = await call(cx, { action: "operations_override_order_completion", orderId: p2.id, reason: "Customer lost the phone, store confirmed by call" });
  const st2 = (await rest(`orders?id=eq.${p2.id}&select=status,completed_via_override,override_reason`)).json[0];
  check("Customer Experience (Orders write) can override with a reason, and it is recorded", cxOverride.status === 200 && st2.status === "completed" && st2.completed_via_override === true && /lost the phone/.test(st2.override_reason || ""), JSON.stringify(st2).slice(0, 120));
  const audit = (await rest(`audit_logs?entity_id=eq.${p2.id}&select=action`)).json || [];
  check("the override is in the audit log", audit.some((a) => /override/i.test(a.action)), JSON.stringify(audit).slice(0, 80));

  // status shortcuts are closed
  const p3 = await order(cust, A.vendor, "self_pickup", "ready_for_pickup");
  const shortcut = await call(A.owner, { action: "update_order_status", orderId: p3.id, status: "completed" });
  check("a store cannot mark a pickup order Completed without the code", shortcut.status === 409, `status ${shortcut.status}`);
  const opsShortcut = await call(ops, { action: "update_order_status", orderId: p3.id, status: "completed" });
  check("Operations cannot either (they use the override with a reason)", opsShortcut.status === 409, `status ${opsShortcut.status}`);

  // delivery
  const d1 = await order(cust, A.vendor, "vendor_delivery", "out_for_delivery");
  const dc = await call(cust, { action: "get_order_verification_code", orderId: d1.id });
  check("an out-for-delivery order shows its delivery code to the customer", dc.status === 200 && dc.json.visible === true, JSON.stringify(dc.json).slice(0, 90));
  const dv = await call(A.owner, { action: "verify_delivery_code", orderId: d1.id, code: dc.json.code });
  const dst = (await rest(`orders?id=eq.${d1.id}&select=status`)).json[0];
  check("the delivery code marks it Delivered", dv.status === 200 && dst.status === "delivered", JSON.stringify(dst));
} catch (e) { console.log("ERROR", e); results.push(false); }
finally {
  for (const id of made.orders) { await rest(`order_items?order_id=eq.${id}`, { method: "DELETE" }); await rest(`payments?order_id=eq.${id}`, { method: "DELETE" }); await rest(`notifications?entity_id=eq.${id}`, { method: "DELETE" }); await rest(`audit_logs?entity_id=eq.${id}`, { method: "DELETE" }); await rest(`orders?id=eq.${id}`, { method: "DELETE" }); }
  for (const u of made.users) await rest(`profiles?id=eq.${u}`, { method: "PATCH", body: { vendor_id: null } });
  for (const v of made.vendors) await rest(`vendors?id=eq.${v}`, { method: "DELETE" });
  for (const u of made.users) await fetch(`${URL_}/auth/v1/admin/users/${u}`, { method: "DELETE", headers: sh });
  console.log(results.every(Boolean) ? `ALL ${results.length} PASSED` : `FAILED: ${results.filter((x) => !x).length} of ${results.length}`);
}
