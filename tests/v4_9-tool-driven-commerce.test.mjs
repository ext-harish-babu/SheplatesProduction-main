import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const route = fs.readFileSync(new URL("../app/api/agent/route.ts", import.meta.url), "utf8");
const runtime = fs.readFileSync(new URL("../lib/she-agent-commerce-runtime.ts", import.meta.url), "utf8");

test("customer commerce uses a model-driven business-tool loop", () => {
  assert.match(route, /runToolDrivenCommerceAgent/);
  assert.match(runtime, /name: "search_catalogue"/);
  assert.match(runtime, /name: "get_customer_context"/);
  assert.match(runtime, /name: "get_order_history"/);
  assert.match(runtime, /name: "get_order_status"/);
  assert.match(runtime, /name: "build_cart"/);
  assert.match(runtime, /tool_choice: "auto"/);
  assert.match(runtime, /tool_calls: calls\.map/);
  assert.match(runtime, /role: "tool"/);
});

test("natural discovery is delegated to the model rather than phrase routing", () => {
  // The model instructions are text, not routing code: look for phrase routing only outside the instruction templates.
  const codeOnly = runtime.replace(/`[^`]*`/g, "``");
  assert.doesNotMatch(codeOnly, /if\s*\(.*near me.*\)/i);
  assert.doesNotMatch(runtime, /what products are available near me/i);
  assert.match(runtime, /Understand normal human language semantically/);
  assert.match(runtime, /If the user says 'near me', 'available', 'low calorie'/);
  assert.match(runtime, /search_catalogue/);
});

test("chat-completions output is parsed from message content and tool calls", () => {
  assert.match(runtime, /function extractOutputText/);
  assert.match(runtime, /typeof message\?\.content === "string"/);
  assert.match(runtime, /Array\.isArray\(message\?\.content\)/);
  assert.match(runtime, /function extractRefusal/);
});

test("tool results remain role scoped", () => {
  assert.match(runtime, /role === "customer"/);
  assert.match(runtime, /role === "vendor"/);
  assert.match(runtime, /role === "operations" \|\| role === "admin"/);
  assert.match(runtime, /Tool is not available in this role workspace/);
});
