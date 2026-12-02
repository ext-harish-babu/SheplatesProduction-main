import test from "node:test";
import assert from "node:assert/strict";
import { runToolDrivenCommerceAgent } from "../lib/she-agent-commerce-runtime.ts";

// The AI model's answer format forces every search field, so for "no limit" it sends 0 (max_price 0, max_calories 0,
// max_distance_km 0). Those zeros once meant "at most Rs 0", so every search came back empty and She Agent answered
// "I couldn't find ..." for items that were on sale. This test runs a real search with those zeros.
const products = [
  { item_id: "p-mini", item_name: "Mini Tiffin (idli, vada, chutney)", vendor_name: "Home Kitchen", category: "Meals", customer_price: 70, calories_per_unit: 420, protein_g: 12, stock_quantity: 20, distance_km: 0.5, dietary_tags: ["Vegetarian"] },
  { item_id: "p-full", item_name: "Full Tiffin (dosa, pongal, sambar)", vendor_name: "Home Kitchen", category: "Meals", customer_price: 120, calories_per_unit: 700, protein_g: 18, stock_quantity: 20, distance_km: 0.5, dietary_tags: ["Vegetarian"] },
  { item_id: "p-milk", item_name: "Fresh Cow Milk 500ml", vendor_name: "Dairy", category: "Beverages & Dairy", customer_price: 32, calories_per_unit: 160, protein_g: 8, stock_quantity: 20, distance_km: 1.2, dietary_tags: [] },
];

async function searchWith(args) {
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) {
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "search_catalogue", arguments: JSON.stringify(args) } }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { message: "stop here" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  try {
    await runToolDrivenCommerceAgent({ apiKey: "t", model: "m", role: "customer", message: "x", history: [], context: { availableProducts: products } }).catch(() => undefined);
  } finally { globalThis.fetch = realFetch; }
  const toolMessage = (requests[1]?.messages || []).find((m) => m.role === "tool");
  return JSON.parse(toolMessage.content);
}

const none = { category: "", vendor: "", max_price: 0, max_calories: 0, min_protein: 0, dietary_tags: [], max_distance_km: 0, sort_by: "relevance", limit: 10 };

test("search: zeros mean 'no limit', so 'mini tiffin' is found", async () => {
  const out = await searchWith({ ...none, query: "mini tiffin" });
  const names = JSON.stringify(out);
  assert.match(names, /Mini Tiffin/);
});

test("search: a real limit still works", async () => {
  const cheap = await searchWith({ ...none, query: "", max_price: 100 });
  const text = JSON.stringify(cheap);
  assert.match(text, /Mini Tiffin/);
  assert.match(text, /Fresh Cow Milk/);
  assert.doesNotMatch(text, /Full Tiffin/);
  const lowCal = await searchWith({ ...none, query: "", max_calories: 200 });
  assert.match(JSON.stringify(lowCal), /Fresh Cow Milk/);
  assert.doesNotMatch(JSON.stringify(lowCal), /Mini Tiffin/);
  const protein = await searchWith({ ...none, query: "", min_protein: 15 });
  assert.match(JSON.stringify(protein), /Full Tiffin/);
  assert.doesNotMatch(JSON.stringify(protein), /Mini Tiffin/);
});

test("search: with no words and no limits, everything available is returned", async () => {
  const all = await searchWith({ ...none, query: "" });
  const text = JSON.stringify(all);
  assert.match(text, /Mini Tiffin/);
  assert.match(text, /Full Tiffin/);
  assert.match(text, /Fresh Cow Milk/);
});

test("search: a dish word put in the category or vendor field still finds the dish", async () => {
  for (const args of [{ ...none, query: "", category: "tiffin" }, { ...none, query: "tiffin", category: "tiffin" }, { ...none, query: "", vendor: "tiffin" }]) {
    const out = JSON.stringify(await searchWith(args));
    assert.match(out, /Mini Tiffin/);
    assert.match(out, /Full Tiffin/);
    assert.doesNotMatch(out, /Fresh Cow Milk/);
  }
  // a real category still filters
  const meals = JSON.stringify(await searchWith({ ...none, query: "", category: "meals" }));
  assert.match(meals, /Mini Tiffin/);
  assert.doesNotMatch(meals, /Fresh Cow Milk/);
  const dairy = JSON.stringify(await searchWith({ ...none, query: "", category: "dairy" }));
  assert.match(dairy, /Fresh Cow Milk/);
  assert.doesNotMatch(dairy, /Tiffin/);
});

test("search: with no saved delivery location the tool says so, instead of looking like an empty catalogue", async () => {
  const realFetch = globalThis.fetch; const requests = [];
  globalThis.fetch = async (_u, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_catalogue", arguments: JSON.stringify({ ...none, query: "" }) } }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error: { message: "stop" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  try { await runToolDrivenCommerceAgent({ apiKey: "t", model: "m", role: "customer", message: "x", history: [], context: { availableProducts: [], locationSet: false } }).catch(() => undefined); } finally { globalThis.fetch = realFetch; }
  const out = JSON.parse(requests[1].messages.find((m) => m.role === "tool").content);
  assert.equal(out.count, 0);
  assert.equal(out.location_set, false);
  assert.match(out.note, /delivery location/i);
});
