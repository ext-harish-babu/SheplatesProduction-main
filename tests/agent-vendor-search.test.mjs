import test from "node:test";
import assert from "node:assert/strict";
import { runToolDrivenCommerceAgent } from "../lib/she-agent-commerce-runtime.ts";

const vendors = [
  { id: "v1", name: "Alpha Kitchen", verification_status: "submitted", operational_status: "inactive" },
  { id: "v2", name: "Beta Dairy", verification_status: "verified", operational_status: "active" },
  { id: "v3", name: "Gamma Bakery", verification_status: "submitted", operational_status: "inactive" },
];

async function operationsSearch(args) {
  const realFetch = globalThis.fetch; const requests = [];
  globalThis.fetch = async (_u, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_vendors", arguments: JSON.stringify(args) } }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error: { message: "stop" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  try { await runToolDrivenCommerceAgent({ apiKey: "t", model: "m", role: "operations", message: "x", history: [], context: { vendors } }).catch(() => undefined); } finally { globalThis.fetch = realFetch; }
  return JSON.parse(requests[1].messages.find((m) => m.role === "tool").content);
}

test("Operations can list vendors waiting for verification", async () => {
  const out = await operationsSearch({ query: "", verification_status: "submitted", operational_status: "", limit: 20 });
  assert.equal(out.count, 2);
  assert.deepEqual(out.vendors.map((v) => v.name).sort(), ["Alpha Kitchen", "Gamma Bakery"]);
  assert.equal((await operationsSearch({ query: "", verification_status: "verified", operational_status: "", limit: 20 })).count, 1);
  assert.equal((await operationsSearch({ query: "", verification_status: "", operational_status: "", limit: 20 })).count, 3);
  assert.equal((await operationsSearch({ query: "bakery", verification_status: "submitted", operational_status: "", limit: 20 })).count, 1);
});
