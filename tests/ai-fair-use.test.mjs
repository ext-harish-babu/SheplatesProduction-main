import assert from "node:assert/strict";
import test from "node:test";
import { checkVendorAiUse, recordVendorAiUse, fairUseLimits, startOfIstDay, DEFAULT_DAILY_LIMIT, DEFAULT_IMAGE_LIMIT } from "../lib/ai-fair-use.ts";

/** A tiny stand-in for the database client: counts rows in vendor_ai_usage. */
function fakeAdmin(rows, { failing = false } = {}) {
  const query = (table) => {
    const state = { filters: [] };
    const api = {
      select: () => api, insert: async (row) => { if (failing) return { error: { message: "boom" } }; rows.push({ ...row, created_at: new Date().toISOString() }); return { error: null }; },
      eq: (c, v) => { state.filters.push((r) => r[c] === v); return api; },
      in: (c, vs) => { state.filters.push((r) => vs.includes(r[c])); return api; },
      gte: (c, v) => { state.filters.push((r) => r[c] >= v); return api; },
      then: (resolve) => resolve(failing ? { error: { message: "boom" }, count: null } : { error: null, count: rows.filter((r) => state.filters.every((f) => f(r))).length }),
    };
    return api;
  };
  return { from: query };
}

test("a vendor can use AI freely until the daily limit, then is told clearly (no credits involved)", async () => {
  const rows = [];
  const admin = fakeAdmin(rows);
  assert.equal((await checkVendorAiUse(admin, "v1", "she_agent_chat")).allowed, true);
  for (let i = 0; i < DEFAULT_DAILY_LIMIT; i++) rows.push({ vendor_id: "v1", action: "she_agent_chat", created_at: new Date().toISOString() });
  const over = await checkVendorAiUse(admin, "v1", "she_agent_chat");
  assert.equal(over.allowed, false);
  assert.match(over.message, /fair-use limit/i);
  assert.doesNotMatch(over.message, /credit/i);
  assert.equal((await checkVendorAiUse(admin, "v2", "she_agent_chat")).allowed, true, "another store is not affected");
});

test("pictures have their own smaller daily limit", async () => {
  const rows = [];
  for (let i = 0; i < DEFAULT_IMAGE_LIMIT; i++) rows.push({ vendor_id: "v1", action: "product_image_generate", created_at: new Date().toISOString() });
  const admin = fakeAdmin(rows);
  assert.equal((await checkVendorAiUse(admin, "v1", "product_image_generate")).allowed, false);
  assert.equal((await checkVendorAiUse(admin, "v1", "she_agent_chat")).allowed, true, "chat still works when pictures are used up");
});

test("a problem reading or writing the log never blocks the vendor", async () => {
  const broken = fakeAdmin([], { failing: true });
  assert.equal((await checkVendorAiUse(broken, "v1", "she_agent_chat")).allowed, true);
  await assert.doesNotReject(recordVendorAiUse(broken, "v1", "she_agent_chat"));
});

test("limits are settings, and the day starts at midnight India time", () => {
  assert.deepEqual(fairUseLimits({ AI_FAIR_USE_DAILY_LIMIT: "50", AI_FAIR_USE_IMAGE_LIMIT: "5" }), { daily: 50, images: 5 });
  assert.deepEqual(fairUseLimits({ AI_FAIR_USE_DAILY_LIMIT: "nope" }), { daily: DEFAULT_DAILY_LIMIT, images: DEFAULT_IMAGE_LIMIT });
  assert.equal(startOfIstDay(new Date("2026-11-25T20:00:00Z")), "2026-11-25T18:30:00.000Z");
  assert.equal(startOfIstDay(new Date("2026-11-25T10:00:00Z")), "2026-11-24T18:30:00.000Z");
});
