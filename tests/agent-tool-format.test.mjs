import test from "node:test";
import assert from "node:assert/strict";
import { runToolDrivenCommerceAgent } from "../lib/she-agent-commerce-runtime.ts";

// She Agent sends its tools to the AI service. If a tool is sent without function.name the service answers 422
// ("Request validation failed") and She Agent silently falls back to simple rule-based answers. This test sends nothing
// anywhere: it captures the request and checks its shape.
test("She Agent sends every tool in the nested { type, function: { name, description, parameters } } form, for every role", async () => {
  const realFetch = globalThis.fetch;
  const captured = [];
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ error: { message: "stub" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  try {
    for (const role of ["customer", "vendor", "operations", "admin"]) {
      captured.length = 0;
      await runToolDrivenCommerceAgent({ apiKey: "test", model: "test-model", role, message: "hello", history: [], context: {} }).catch(() => undefined);
      assert.ok(captured.length >= 1, `${role}: a request was built`);
      const tools = captured[0].tools;
      assert.ok(Array.isArray(tools) && tools.length >= 3, `${role}: has tools`);
      for (const tool of tools) {
        assert.equal(tool.type, "function", `${role}: tool type`);
        assert.match(String(tool.function?.name), /^[A-Za-z0-9_-]{1,64}$/, `${role}: every tool has a valid function.name`);
        assert.ok(typeof tool.function.description === "string" && tool.function.description.length > 0, `${role}: ${tool.function.name} has a description`);
        assert.equal(tool.function.parameters?.type, "object", `${role}: ${tool.function.name} has object parameters`);
      }
      const names = tools.map((t) => t.function.name);
      assert.equal(new Set(names).size, names.length, `${role}: tool names are unique`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
