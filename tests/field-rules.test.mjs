import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../lib/field-rules.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { nameProblem, phoneProblem, emailProblem, textLimitProblem, LIMITS } = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

test("names: blank, spaces only, 60 characters, 61 characters and symbols only", () => {
  assert.match(nameProblem("   ", "Business name"), /Enter the business name/);
  assert.equal(nameProblem("A"), null);
  assert.equal(nameProblem("N".repeat(60)), null);
  assert.match(nameProblem("N".repeat(61), "Product name"), /at most 60/);
  assert.match(nameProblem("!!!"), /at least one letter or number/);
  assert.equal(nameProblem("Deepa Artisanal Bakes"), null);
  assert.equal(nameProblem("தமிழ்செல்வி Kitchen"), null);
});

test("phone: 9, 10, 15 and 16 digits, spaces, a leading +, letters and dashes", () => {
  assert.match(phoneProblem("987654321"), /10 to 15/);
  assert.equal(phoneProblem("9876543210"), null);
  assert.equal(phoneProblem("+919876543210"), null);
  assert.equal(phoneProblem("98765 43210"), null);
  assert.equal(phoneProblem("123456789012345"), null);
  assert.match(phoneProblem("1234567890123456"), /10 to 15/);
  assert.match(phoneProblem("98765abcde"), /digits, spaces/);
  assert.match(phoneProblem("98765-43210"), /digits, spaces/);
  assert.match(phoneProblem("          "), /Enter a phone number/);
  assert.equal(phoneProblem("", false), null);
  assert.equal(LIMITS.phoneDigitsMax, 15);
});

test("email: normal, plus tag, no @, no dot after @, spaces, two @, empty", () => {
  assert.equal(emailProblem("qa.cust01@example.test"), null);
  assert.equal(emailProblem("first.last+tag@example.co.in"), null);
  for (const bad of ["plainaddress", "a@b", "a b@c.com", "@example.test", "name@", "name@@example.test"]) assert.match(emailProblem(bad), /valid email/, bad);
  assert.match(emailProblem(""), /Enter an email/);
  assert.match(emailProblem("x".repeat(330) + "@e.co"), /too long/);
});

test("free text limit", () => {
  assert.equal(textLimitProblem("x".repeat(1000), 1000), null);
  assert.match(textLimitProblem("x".repeat(1001), 1000, "Delivery instructions"), /at most 1,000/);
});
