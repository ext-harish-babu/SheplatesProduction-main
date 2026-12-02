import test from "node:test";
import assert from "node:assert/strict";
import { extractPartialReply } from "../lib/she-agent-commerce-runtime.ts";

// She Agent streams its answer: the reply is the first property of the result JSON, so the words can be
// shown while the rest of the document is still being written.

test("returns nothing until the reply text has started", () => {
  assert.equal(extractPartialReply(""), "");
  assert.equal(extractPartialReply('{"rep'), "");
  assert.equal(extractPartialReply('{"reply"'), "");
  assert.equal(extractPartialReply('{"reply":'), "");
});

test("returns the words written so far, growing with each chunk", () => {
  assert.equal(extractPartialReply('{"reply":"Hi'), "Hi");
  assert.equal(extractPartialReply('{"reply":"Hi there, I found'), "Hi there, I found");
  assert.equal(extractPartialReply('{"reply":"Hi there!","intent":"answer"'), "Hi there!");
});

test("stops at the closing quote and ignores the other fields", () => {
  assert.equal(extractPartialReply('{"reply":"Done.","intent":"browse","budget":-1,"clarifyingQuestion":"not this"}'), "Done.");
});

test("decodes escapes and waits for an unfinished one", () => {
  assert.equal(extractPartialReply('{"reply":"She said \\"hello\\" today"}'), 'She said "hello" today');
  assert.equal(extractPartialReply('{"reply":"Line one\\nLine two"}'), "Line one\nLine two");
  assert.equal(extractPartialReply('{"reply":"Price \\u20b9120 only"}'), "Price ₹120 only");
  assert.equal(extractPartialReply('{"reply":"Cut off \\'), "Cut off ");
  assert.equal(extractPartialReply('{"reply":"Rupee \\u20'), "Rupee ");
});

test("tolerates spaces after the colon", () => {
  assert.equal(extractPartialReply('{ "reply" :   "Spaced out'), "Spaced out");
});

import { mergeToolCallDeltas } from "../lib/she-agent-commerce-runtime.ts";

test("streamed tool calls keep the right name, whether it is sent once, repeated, or in pieces", () => {
  const once = mergeToolCallDeltas([], [{ index: 0, id: "c1", function: { name: "search_catalogue", arguments: '{"query":"id' } }, { index: 0, function: { arguments: 'li"}' } }]);
  assert.equal(once[0].function.name, "search_catalogue");
  assert.equal(once[0].function.arguments, '{"query":"idli"}');
  // the gateway repeats the whole name in later chunks: it must not become "search_cataloguesearch_catalogue"
  const repeated = mergeToolCallDeltas([], [{ index: 0, id: "c1", function: { name: "search_catalogue", arguments: "" } }, { index: 0, function: { name: "search_catalogue", arguments: '{"query":"idli"}' } }]);
  assert.equal(repeated[0].function.name, "search_catalogue");
  const pieces = mergeToolCallDeltas([], [{ index: 0, id: "c1", function: { name: "get_current" } }, { index: 0, function: { name: "_cart", arguments: "{}" } }]);
  assert.equal(pieces[0].function.name, "get_current_cart");
  const two = mergeToolCallDeltas([], [{ index: 0, id: "a", function: { name: "get_current_cart", arguments: "{}" } }, { index: 1, id: "b", function: { name: "search_catalogue", arguments: '{"query":"x"}' } }, { index: 1, function: { name: "search_catalogue" } }]);
  assert.deepEqual(two.map((c) => c.function.name), ["get_current_cart", "search_catalogue"]);
});
