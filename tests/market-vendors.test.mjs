import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { matchesSub, realVendorRating, subCategoriesOf } from "../lib/market-vendors.ts";

const product = (id, skuGroupName) => ({ id, vendorId: "v1", name: id, category: "Milk & dairy", skuGroupName });

test("Sub-categories come from the SKU groups, most items first, with unlabelled items under Other", () => {
  const subs = subCategoriesOf([product("a", "Milk"), product("b", "Milk"), product("c", "Curd"), product("d", "Paneer"), product("e", undefined), product("f", "  ")]);
  assert.deepEqual(subs, [{ key: "Milk", count: 2 }, { key: "Curd", count: 1 }, { key: "Paneer", count: 1 }, { key: "Other", count: 2 }]);
});

test("Picking a sub-category keeps only its items; All keeps everything; Other keeps the unlabelled", () => {
  assert.equal(matchesSub(product("a", "Milk"), "Milk"), true);
  assert.equal(matchesSub(product("a", "Milk"), "Curd"), false);
  assert.equal(matchesSub(product("a", "Milk"), "All"), true);
  assert.equal(matchesSub(product("e", undefined), "Other"), true);
  assert.equal(matchesSub(product("a", "Milk"), "Other"), false);
});

test("A vendor's rating counts only real reviews; sample reviews leave the store as New", () => {
  const state = { reviews: [
    { vendorId: "v1", rating: 5, customerEmail: "priya@example.com" },
    { vendorId: "v1", rating: 4, customerEmail: "ravi@example.com" },
    { vendorId: "v1", rating: 1, customerEmail: "demo42@sheplates.demo" },
    { vendorId: "v2", rating: 5, customerEmail: "demo7@sheplates.demo" },
  ] };
  assert.deepEqual(realVendorRating(state, "v1"), { average: 4.5, count: 2 });
  assert.equal(realVendorRating(state, "v2"), null);
  assert.equal(realVendorRating(state, "v3"), null);
});

test("Quotations sits right after Maps in the customer menu", () => {
  const source = readFileSync(new URL("../components/customer-v2/shell.tsx", import.meta.url), "utf8");
  const menu = source.slice(source.indexOf("export const CUSTOMER_MENU"), source.indexOf("export const CUSTOMER_PHONE_TABS"));
  const keys = [...menu.matchAll(/key: "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(keys, ["Marketplace", "Search", "Food Drops", "Stories", "Maps", "My quotations", "My schedule", "Orders"]);
});

test("The Marketplace shows vendors first, with a Products view, and filters by radius, delivery, pickup and rating", () => {
  const app = readFileSync(new URL("../components/sheplates-v3.tsx", import.meta.url), "utf8");
  assert.match(app, /useState<"vendors" \| "products">\("vendors"\)/);
  assert.match(app, /<VendorResultList state=\{state\} results=\{vendorResults\}/);
  for (const name of ["radiusKm", "wantDelivery", "wantPickup", "minRating"]) assert.ok(app.includes(`[${name}, set`), `${name} filter state`);
});
