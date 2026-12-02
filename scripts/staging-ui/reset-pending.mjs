const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL, SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY; const sh = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json", Prefer: "return=representation" };
const vid = process.env.VID;
const a = await fetch(`${URL_}/rest/v1/vendors?id=eq.${vid}`, { method: "PATCH", headers: sh, body: JSON.stringify({ verification_status: "submitted", operational_status: "inactive", marketplace_visible: false }) });
const b = await fetch(`${URL_}/rest/v1/vendor_signatures?vendor_id=eq.${vid}`, { method: "DELETE", headers: sh });
const c = await fetch(`${URL_}/rest/v1/signing_codes?vendor_id=eq.${vid}`, { method: "DELETE", headers: sh });
console.log("reset", a.status, b.status, c.status);
