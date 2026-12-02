import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { quickDenyCheck } from "../lib/food-name-validator.ts";
import { canCancelOrder } from "../lib/order-cancel-rules.ts";

const route = fs.readFileSync("app/api/agent/route.ts", "utf8");
const server = fs.readFileSync("lib/ai-conversation-server.ts", "utf8");

test("She Agent: every customer query is tied to the signed-in customer", () => {
  const a = route.indexOf('if (verifiedRole === "customer")');
  const b = route.indexOf('if (verifiedRole === "vendor")');
  const branch = route.slice(a, b);
  // Queries that read a person's own rows must filter on their own id.
  for (const table of ["customer_preferences", "product_schedules", "orders", "customer_requirements", "customer_ai_memory", "commerce_carts", "support_tickets"]) {
    const q = branch.slice(branch.indexOf(`from("${table}")`));
    const line = q.slice(0, q.indexOf("\n"));
    assert.match(line, /profile\.id/, `${table} is filtered by the signed-in customer`);
  }
  // Everything else is reached only through ids that came from those own rows.
  assert.match(branch, /\.in\("id", vendorIds\)/, "vendor names only for the customer's own orders");
  assert.match(branch, /\.in\("order_id", orderIds\)/, "delivery staff only for the customer's own orders");
  assert.match(branch, /\.eq\("cart_id", cartId\)/, "cart lines only for the customer's own draft cart");
  assert.ok(!/body\.context/.test(branch), "a customer's data never comes from the browser");
});

test("She Agent: a vendor sees only their own store's data", () => {
  const a = route.indexOf('if (verifiedRole === "vendor")');
  const b = route.indexOf("const operationalQueries");
  const branch = route.slice(a, b);
  for (const table of ["orders", "vendor_menu_items", "vendor_delivery_staff", "rfq_vendor_invitations", "vendor_quotes", "vendor_payouts"]) {
    const q = branch.slice(branch.indexOf(`from("${table}")`));
    const line = q.slice(0, q.indexOf("\n"));
    assert.match(line, /profile\.vendor_id/, `${table} is filtered by the vendor's own store`);
  }
  assert.ok(!/body\.context/.test(branch));
});

test("She Agent: when a person's own data cannot be loaded, the browser's data is never used instead", () => {
  assert.match(route, /safeFallbackContext = \{ role: auth\.role, live: false, context: safeDemoContext\(auth\.role, \{\}\)/);
});

test("She Agent: a conversation id from the browser is only used when it belongs to the signed-in person", () => {
  const fn = server.slice(server.indexOf("export async function loadConversationHistory"));
  assert.match(fn, /\.eq\("id", preferredConversationId\)\s*\.eq\("actor_id", actorId\)/, "owner check on the requested conversation");
  assert.match(fn, /\.eq\("conversation_id", convId\)\s*\.eq\("actor_id", actorId\)/, "messages are limited to the owner's own");
  const get = server.slice(server.indexOf("export async function getOrCreateConversation"), server.indexOf("export async function saveAgentMessage"));
  assert.match(get, /\.eq\("actor_id", actorId\)/);
});

test("She Agent: an order the model or the browser points at must be one of the person's own", () => {
  assert.match(route, /targetOrderId: raw\.targetOrderId && ownOrders\.has\(raw\.targetOrderId\)/);
});

test("Product-name check: real food names are never refused by the quick word check", () => {
  const foods = ["Turmeric Powder", "Chilli Powder", "Milk Powder", "Protein Powder", "Ice Cream", "Fresh Cream", "Rose Syrup", "Maple Syrup", "Flax Seeds", "Sunflower Seeds", "Pot Biryani", "Onion Rings", "Tea Bag Masala Chai", "Banana Flower", "Plant Based Milk", "Key Lime Pie", "Rack of Lamb", "Top Ramen Noodles", "Cream Biscuits", "Coffee Powder", "Baking Powder", "Cocoa Powder", "Chocolate Tablet", "Cap Mushroom", "Table Butter", "Iron Rich Ragi Mix", "Seed Mix", "Date Syrup", "Sambar Powder", "BBQ Chicken", "Rice Paper Rolls", "Game Meat Curry", "Fresh Cow Milk (500 ml)", "Idli Batter", "Gulab Jamun"];
  for (const food of foods) assert.equal(quickDenyCheck(food), null, `${food} must not be refused`);
  for (const nonFood of ["iPhone", "Earpods", "Samsung Mobile Phone", "Cotton Kurti", "Face Powder", "Shampoo 200ml", "Wooden Chair", "table", "asdf", "123", "Laptop Charger"]) {
    assert.equal(quickDenyCheck(nonFood)?.isFood, false, `${nonFood} is refused`);
  }
});

test("Product-name check route: sign-in and a limit are required, and the browser never blocks a vendor when it is unavailable", () => {
  const r = fs.readFileSync("app/api/validate-food-name/route.ts", "utf8");
  assert.match(r, /Sign in to check a product name/);
  assert.match(r, /429/);
  assert.match(r, /\["vendor", "operations", "admin"\]/);
  const ui = fs.readFileSync("components/sheplates-v3.tsx", "utf8");
  assert.match(ui, /if \(!res\.ok\) \{ setFoodNameValid\(null\); return true; \}/);
});

test("Cancelling an order: only an unpaid order, or a missed delivery for the customer, can be cancelled by customers and vendors", () => {
  const c = fs.readFileSync("app/api/commerce/route.ts", "utf8");
  assert.match(c, /Only an unpaid order can be cancelled here/);
  assert.match(c, /canCancelOrder\(/);
});

test("Cancel rules", () => {
  const base = { status: "confirmed", paid: true, foodDrop: false, scheduledDate: "2026-11-30", today: "2026-11-23" };
  // unpaid and still open: customer and vendor may cancel
  assert.equal(canCancelOrder({ ...base, role: "customer", status: "awaiting_payment", paid: false }), true);
  assert.equal(canCancelOrder({ ...base, role: "vendor", status: "awarded", paid: false }), true);
  // paid and not yet due: only Operations or admin
  assert.equal(canCancelOrder({ ...base, role: "customer" }), false);
  assert.equal(canCancelOrder({ ...base, role: "vendor" }), false);
  assert.equal(canCancelOrder({ ...base, role: "operations" }), true);
  assert.equal(canCancelOrder({ ...base, role: "admin" }), true);
  // a paid delivery whose date has passed: the customer may close it, the vendor may not
  assert.equal(canCancelOrder({ ...base, role: "customer", scheduledDate: "2026-11-20" }), true);
  assert.equal(canCancelOrder({ ...base, role: "vendor", scheduledDate: "2026-11-20" }), false);
  // but never one already delivered, completed or cancelled, and never a Food Drop
  assert.equal(canCancelOrder({ ...base, role: "customer", scheduledDate: "2026-11-20", status: "delivered" }), false);
  assert.equal(canCancelOrder({ ...base, role: "customer", scheduledDate: "2026-11-20", status: "cancelled" }), false);
  assert.equal(canCancelOrder({ ...base, role: "customer", scheduledDate: "2026-11-20", foodDrop: true }), false);
  assert.equal(canCancelOrder({ ...base, role: "customer", status: "preparing", paid: true }), false);
});

test("A customer with no saved delivery pin is treated as having no location (null is not the place 0, 0)", () => {
  const agent = fs.readFileSync("app/api/agent/route.ts", "utf8");
  assert.match(agent, /preferences\.data\?\.latitude == null \? Number\.NaN/);
  assert.match(agent, /locationSet: Number\.isFinite\(latitude\) && Number\.isFinite\(longitude\)/);
});
