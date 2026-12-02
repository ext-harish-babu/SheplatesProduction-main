import test from "node:test";
import assert from "node:assert/strict";
import { runToolDrivenCommerceAgent } from "../lib/she-agent-commerce-runtime.ts";

// The AI model may need several lookups for one question (for example the customer's preferences, then a search). Every round must
// still show the model what the earlier rounds found. Before this was fixed only the newest round was sent, so the model forgot,
// looped and gave up ("no usable response"), and She Agent fell back to its simple answers.
const finalAnswer = JSON.stringify({ reply: "Here you go.", intent: "answer", budget: -1, selectedProductIds: [], basketProductIds: [], basketItems: [], booking: { kind: "none", productId: "", quantity: 1, recurrence: "Once", weekdays: [], startDate: "", endDate: "" }, removeProductIds: [], navigateTo: "", clarifyingQuestion: "", requiresPhoto: false, targetOrderId: "", createTicket: false, ticketSubject: "", ticketCategory: "Other", ticketPriority: "Normal", memoryUpdates: [] });
const toolCall = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const reply = (message) => new Response(JSON.stringify({ choices: [{ message }] }), { status: 200, headers: { "content-type": "application/json" } });
const products = [{ item_id: "p1", item_name: "Veg Thali", vendor_name: "Kitchen", category: "Meals", customer_price: 150, calories_per_unit: 650, protein_g: 18, stock_quantity: 10, distance_km: 1, dietary_tags: [] }];
const searchArgs = { query: "", category: "", vendor: "", max_price: 0, max_calories: 0, min_protein: 0, dietary_tags: [], max_distance_km: 0, sort_by: "relevance", limit: 5 };

async function run(script) {
  const realFetch = globalThis.fetch; const requests = [];
  globalThis.fetch = async (_url, init) => { const body = JSON.parse(init.body); requests.push(body); return script(requests.length, body); };
  try { return { result: await runToolDrivenCommerceAgent({ apiKey: "t", model: "m", role: "customer", message: "recommend something", history: [], context: { availableProducts: products, preferences: { diet: "Vegetarian" } } }), requests }; }
  finally { globalThis.fetch = realFetch; }
}

test("each round still shows the model what the earlier rounds found", async () => {
  const { result, requests } = await run((n) => n === 1 ? reply({ role: "assistant", content: null, tool_calls: [toolCall("c1", "get_customer_context", {})] })
    : n === 2 ? reply({ role: "assistant", content: null, tool_calls: [toolCall("c2", "search_catalogue", searchArgs)] })
    : reply({ role: "assistant", content: finalAnswer }));
  assert.equal(result.reply, "Here you go.");
  assert.equal(requests.length, 3);
  const third = requests[2].messages;
  assert.deepEqual(third.filter((m) => m.role === "tool").map((m) => m.tool_call_id), ["c1", "c2"], "both rounds' tool results are present");
  assert.equal(third.filter((m) => m.role === "assistant" && m.tool_calls).length, 2, "both rounds' tool calls are present");
  assert.match(third.find((m) => m.tool_call_id === "c1").content, /Vegetarian/);
  assert.match(third.find((m) => m.tool_call_id === "c2").content, /Veg Thali/);
});

test("a model that keeps asking for tools is made to answer after the last round", async () => {
  let calls = 0;
  const { result, requests } = await run((n, body) => {
    if (body.tool_choice === "none") return reply({ role: "assistant", content: finalAnswer });
    calls += 1;
    return reply({ role: "assistant", content: null, tool_calls: [toolCall(`c${n}`, "search_catalogue", searchArgs)] });
  });
  assert.equal(result.reply, "Here you go.");
  const last = requests[requests.length - 1];
  assert.equal(last.tool_choice, "none", "the final request tells the model to answer, not to call tools");
  assert.ok(last.messages.filter((m) => m.role === "tool").length >= 6, "it sees every lookup it made");
  assert.ok(calls <= 7);
});

test("a model that answers straight away makes one request", async () => {
  const { result, requests } = await run(() => reply({ role: "assistant", content: finalAnswer }));
  assert.equal(result.reply, "Here you go.");
  assert.equal(requests.length, 1);
});
