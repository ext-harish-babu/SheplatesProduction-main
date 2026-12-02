import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("Vendor signup and duplicate account handling validation", () => {
  const entry = fs.readFileSync("components/sheplates-entry.tsx", "utf8");
  const auth = fs.readFileSync("lib/supabase.ts", "utf8");
  const profileRoute = fs.readFileSync("app/api/auth/profile/route.ts", "utf8");
  const checkEmailRoute = fs.readFileSync("app/api/auth/check-email/route.ts", "utf8");
  const app = fs.readFileSync("components/sheplates-v3.tsx", "utf8");

  // 1. Check email endpoint detects existing accounts
  assert.ok(checkEmailRoute.includes('auth_email_exists'), "check-email route looks the address up directly in auth.users");
  assert.ok(checkEmailRoute.includes('429'), "check-email route is rate limited");
  assert.ok(!/role\s*[:=]/.test(checkEmailRoute) && !checkEmailRoute.includes('.role'), "check-email route never reveals the account role");
  assert.ok(checkEmailRoute.includes('This email is already registered. Please sign in instead.'), "check-email route returns clear error message");

  // 2. liveSignUp calls checkEmailRegistered before signUp
  assert.ok(auth.includes('checkEmailRegistered(normalizedEmail)'), "liveSignUp checks if email is already registered");
  assert.ok(auth.includes('auth_role=${input.role}'), "liveSignUp includes auth_role param in emailRedirectTo");
  assert.ok(auth.includes('This email is already registered. Please sign in instead.'), "liveSignUp returns proper error message on duplicate");

  // 3. getLiveAuthSession verifies and syncs role through authoritative API
  assert.ok(auth.includes('/api/auth/profile'), "getLiveAuthSession calls /api/auth/profile to sync and verify role");

  // 4. Server profile route allows upgrading to vendor role so vendor onboarding is reached
  assert.ok(profileRoute.includes('effectiveRole === "vendor"'), "profile route checks vendor role intent");
  assert.ok(profileRoute.includes('role: "vendor"'), "profile route updates profile role to vendor");

  // 5. Vendor & Customer tabs in AuthDialog
  assert.ok(entry.includes('Register as vendor'), "AuthDialog includes explicit tab for vendor registration");
  assert.ok(entry.includes('Register as Vendor with Google'), "AuthDialog includes Google vendor registration label");
  assert.ok(entry.includes('Register as a Vendor'), "AuthDialog includes vendor registration title");

  // 6. The customer setup no longer carries a vendor switch: vendors register through their own sign-up flow (email verification, details, plan, agreement, payment).
  assert.equal(app.includes('Registering as a vendor? Switch to vendor onboarding →'), false);

  // 7. Role safety: only customer or vendor can be asked for, and only a customer account can become a vendor
  assert.ok(profileRoute.includes('body.preferredRole === "vendor" || body.preferredRole === "customer"'), "profile route whitelists the requested role");
  assert.ok(profileRoute.includes('profile.role === "customer"'), "only a customer account is upgraded to vendor");
});

test("Guest store access gives anonymous visitors no direct table access", () => {
  const sql = fs.readFileSync("supabase/V9_30_GUEST_VENDOR_STORE_ACCESS.sql", "utf8");
  assert.ok(!/grant\s+select\s+on\s+public\.\w+\s+to\s+anon/i.test(sql), "no table-wide select grant to anon");
  assert.ok(/revoke select on public\.vendors from anon/i.test(sql), "any earlier direct grant is removed");
  for (const secret of ["owner_name", "fssai_number", "expiry_date", "plan_id", "gst_mode", "delivery_fee_override", "whatsapp", "phone"]) {
    const body = sql.slice(sql.indexOf("create or replace function"));
    assert.ok(!body.includes(secret), `guest store never returns ${secret}`);
  }
});

test("The sample Kandan Foods store is used only in the demo build", () => {
  const app = fs.readFileSync("components/sheplates-v3.tsx", "utf8");
  assert.match(app, /customers: \[\], vendors: \[\], products: \[\]/, "live default state holds no sample vendor");
  assert.match(app, /KANDAN_FOODS_ID && !isLiveSupabaseMode\(\)/);
});
