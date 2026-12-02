import assert from "node:assert/strict";
import test from "node:test";

const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => void store.set(k, String(v)), removeItem: (k) => void store.delete(k) };
const { loginPausedForMinutes, noteLoginFailure, clearLoginFailures, LOGIN_FAIL_LIMIT } = await import("../lib/login-throttle.ts");

test("five wrong passwords for one email pause sign-in for that email only, for five minutes", () => {
  store.clear();
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < LOGIN_FAIL_LIMIT - 1; i++) { noteLoginFailure("A@Example.com", t0 + i * 1000); assert.equal(loginPausedForMinutes("a@example.com", t0 + 5000), 0); }
  noteLoginFailure("a@example.com", t0 + 6000);
  assert.equal(loginPausedForMinutes("A@EXAMPLE.COM", t0 + 7000), 5);
  assert.equal(loginPausedForMinutes("someone-else@example.com", t0 + 7000), 0);
  assert.equal(loginPausedForMinutes("a@example.com", t0 + 6000 + 5 * 60_000 + 1), 0, "the pause ends by itself");
});

test("failures older than 15 minutes do not add up, and a good sign-in clears them", () => {
  store.clear();
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 4; i++) noteLoginFailure("b@example.com", t0);
  noteLoginFailure("b@example.com", t0 + 16 * 60_000);
  assert.equal(loginPausedForMinutes("b@example.com", t0 + 16 * 60_000 + 1000), 0);
  for (let i = 0; i < 4; i++) noteLoginFailure("c@example.com", t0);
  clearLoginFailures("c@example.com");
  noteLoginFailure("c@example.com", t0 + 1000);
  assert.equal(loginPausedForMinutes("c@example.com", t0 + 2000), 0);
});
