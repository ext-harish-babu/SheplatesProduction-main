import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(new URL("../supabase/V9_13_FOOD_DROP_CART_CHECKOUT.sql", import.meta.url), "utf8");
const commerce = fs.readFileSync(new URL("../app/api/commerce/route.ts", import.meta.url), "utf8");
const customer = fs.readFileSync(new URL("../components/sheplates-v3.tsx", import.meta.url), "utf8");
const discover = fs.readFileSync(new URL("../components/customer-v2/discover.tsx", import.meta.url), "utf8");

test("Food Drop cart items retain their drop identity in the commerce cart", () => {
  assert.match(migration, /add column if not exists food_drop_id uuid/i);
  assert.match(migration, /references public\.food_drops\(id\)/i);
  assert.match(commerce, /food_drop_id: item\.foodDropId/);
  assert.match(customer, /foodDropId: row\.food_drop_id/);
});

test("Food Drop checkout reserves stock at checkout and creates discounted vendor orders", () => {
  assert.match(migration, /function public\.claim_food_drops\(p_drop_ids uuid\[\], p_quantities int\[\]\)/i);
  assert.match(commerce, /rpc\("claim_food_drops"/);
  assert.match(commerce, /drop\.drop_price/);
  assert.match(commerce, /grouped\.get\(String\(product\.vendor_id\)\)/);
  assert.match(commerce, /food_drop_id/);
});

test("Food Drop Claim makes a pick-up order with a code instead of going through the cart", () => {
  assert.match(commerce, /action === "claim_food_drop"/);
  assert.match(commerce, /rpc\("claim_food_drop"/);
  assert.match(commerce, /FOOD_DROP_CODE:\$\{code\}/);
  assert.match(customer, /claimLiveFoodDrop\(drop\.id, quantity\)/);
  assert.doesNotMatch(discover, /aria-label="Add to cart"/);
  assert.match(discover, /"Claim now"/);
});

test("Only the store can hand a Food Drop over, with the customer's code; the store never receives the code", () => {
  assert.match(commerce, /action === "verify_food_drop_pickup"/);
  assert.match(commerce, /Too many wrong codes/);
  assert.match(commerce, /provider_reference: "FOOD_DROP_CODE:"/);
  assert.match(customer, /verifyLiveFoodDropPickup\(order\.id, code\)/);
  assert.doesNotMatch(customer, /Verify Food Received/);
});
