import { test, expect, type Page } from "@playwright/test";
import { creds, signIn, skipTour } from "./helpers";

// The chat window asks for a streamed answer. This is the path that broke (the agent could not search), so it is tested through the window itself.
test.describe.configure({ mode: "serial" });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage(); });
test.afterAll(async () => { await page.context().close(); });
const box = () => page.getByPlaceholder(/Ask naturally about food/i);
/** Sends a message and returns what the chat window received from the server (the streamed events, with the final result). */
async function say(text: string) {
  const answer = page.waitForResponse((r) => r.url().includes("/api/agent") && r.request().method() === "POST" && (r.request().postData() || "").includes(JSON.stringify(text).slice(1, -1)), { timeout: 90_000 });
  // an earlier answer may have taken the person to the cart or a form, which closes the chat: open it again
  if (!(await box().isVisible().catch(() => false))) await page.getByRole("button", { name: /She Agent/ }).first().click();
  await expect(box()).toBeVisible();
  await box().fill(text);
  await box().press("Enter");
  const response = await answer;
  const body = await response.text();
  const events = body.split("\n\n").filter(Boolean).map((chunk) => { try { return JSON.parse(chunk.replace(/^data: /, "")); } catch { return null; } }).filter(Boolean);
  const result = (events.find((e) => e.type === "result")?.result ?? JSON.parse(body || "{}").result ?? {}) as { intent?: string; reply?: string; basketItems?: unknown[]; navigateTo?: string };
  console.log(`She Agent: "${text}" -> intent ${result.intent}, navigate ${result.navigateTo ?? "-"}: ${String(result.reply ?? "").slice(0, 100)}`);
  return { status: response.status(), result };
}
const FAILED = /unable to check|can.t check the live|couldn.t complete that request|try again in a moment|I.m not able to check/i;

test("She Agent searches the live catalogue from the chat window (it names a real dish, not 'I can't check')", async () => {
  await signIn(page, "customer", creds().customer);
  await expect(page.getByText(/Nearby kitchens|Home Meals/).first()).toBeVisible({ timeout: 40_000 });
  await skipTour(page);
  await page.getByRole("button", { name: /She Agent/ }).first().click();
  const { status, result } = await say("show me idli");
  expect(status).toBe(200);
  expect(result.reply ?? "").not.toMatch(FAILED);
  expect(result.reply ?? "").toMatch(/ZZUI Idli plate/);
});

test("She Agent can find a dish by another name too", async () => {
  const { status, result } = await say("do you have poori?");
  expect(status).toBe(200);
  expect(result.reply ?? "").not.toMatch(FAILED);
  expect(result.reply ?? "").toMatch(/ZZUI Poori set/);
});

test("She Agent adds to the cart when asked, or asks a sensible question first", async () => {
  const { status, result } = await say("add 2 of the ZZUI Idli plate to my cart");
  expect(status).toBe(200);
  expect(result.reply ?? "").not.toMatch(FAILED);
  expect(["add_to_basket", "clarify"]).toContain(result.intent);
  if (result.intent === "add_to_basket") expect(JSON.stringify(result.basketItems ?? [])).toContain('"quantity":2');
});
