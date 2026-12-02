import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { validateBooking, parseRepeatPhrase, quantityFromMessage, isAgreement, wantsToCheckOut, describeBooking, addDaysISO } from "../lib/agent-booking.ts";

const TODAY = "2026-11-24"; // a Tuesday
const allowed = new Set(["p-mini", "p-full"]);

test("booking: only a product available to this customer can be booked", () => {
  assert.equal(validateBooking({ productId: "p-secret", quantity: 1, recurrence: "Daily" }, allowed, TODAY), null);
  assert.equal(validateBooking(null, allowed, TODAY), null);
  assert.ok(validateBooking({ productId: "p-mini", quantity: 1, recurrence: "Daily" }, allowed, TODAY));
});

test("booking: the first delivery is never today or earlier, and never more than 15 days ahead", () => {
  assert.equal(validateBooking({ productId: "p-mini", recurrence: "Daily", startDate: "2026-11-24" }, allowed, TODAY).startDate, "2026-11-25");
  assert.equal(validateBooking({ productId: "p-mini", recurrence: "Daily", startDate: "2026-01-01" }, allowed, TODAY).startDate, "2026-11-25");
  assert.equal(validateBooking({ productId: "p-mini", recurrence: "Daily", startDate: "2027-06-01" }, allowed, TODAY).startDate, "2026-12-09");
  assert.equal(validateBooking({ productId: "p-mini", recurrence: "Daily", startDate: "not a date" }, allowed, TODAY).startDate, "2026-11-25");
});

test("booking: quantity is a whole number from 1 to 99, the end is never before the start", () => {
  assert.equal(validateBooking({ productId: "p-mini", quantity: 0, recurrence: "Once" }, allowed, TODAY).quantity, 1);
  assert.equal(validateBooking({ productId: "p-mini", quantity: -5, recurrence: "Once" }, allowed, TODAY).quantity, 1);
  assert.equal(validateBooking({ productId: "p-mini", quantity: 500, recurrence: "Once" }, allowed, TODAY).quantity, 99);
  assert.equal(validateBooking({ productId: "p-mini", quantity: 2.6, recurrence: "Once" }, allowed, TODAY).quantity, 3);
  const b = validateBooking({ productId: "p-mini", recurrence: "Daily", startDate: "2026-11-27", endDate: "2026-11-20" }, allowed, TODAY);
  assert.equal(b.endDate, b.startDate);
  assert.equal(validateBooking({ productId: "p-mini", recurrence: "Once", endDate: "2026-12-01" }, allowed, TODAY).endDate, "");
});

test("booking: a custom plan keeps only real weekdays, and falls back to daily when none are given", () => {
  assert.deepEqual(validateBooking({ productId: "p-mini", recurrence: "Custom", weekdays: ["Mon", "Thu", "Funday"] }, allowed, TODAY).weekdays, ["Mon", "Thu"]);
  assert.equal(validateBooking({ productId: "p-mini", recurrence: "Custom", weekdays: [] }, allowed, TODAY).recurrence, "Daily");
  assert.equal(validateBooking({ productId: "p-mini", recurrence: "Bogus" }, allowed, TODAY).recurrence, "Once");
});

test("repeat phrases are understood", () => {
  const a = parseRepeatPhrase("I want it every morning for the next 5 days", TODAY);
  assert.deepEqual([a.recurrence, a.startDate, a.endDate], ["Daily", "2026-11-25", "2026-11-29"]);
  const b = parseRepeatPhrase("daily for a week", TODAY);
  assert.deepEqual([b.recurrence, b.endDate], ["Daily", "2026-12-01"]);
  const c = parseRepeatPhrase("every Monday and Thursday for two weeks", TODAY);
  assert.deepEqual([c.recurrence, c.weekdays, c.endDate], ["Custom", ["Mon", "Thu"], "2026-12-08"]);
  const d = parseRepeatPhrase("weekdays only", TODAY);
  assert.deepEqual([d.recurrence, d.weekdays], ["Custom", ["Mon", "Tue", "Wed", "Thu", "Fri"]]);
  assert.equal(parseRepeatPhrase("every morning", TODAY).recurrence, "Daily");
  assert.equal(parseRepeatPhrase("deliver the day after tomorrow, daily for 3 days", TODAY).startDate, "2026-11-26");
  assert.equal(parseRepeatPhrase("help me book a mini tiffin", TODAY), null);
  assert.equal(parseRepeatPhrase("add 2 paneer to my basket", TODAY), null);
  assert.equal(parseRepeatPhrase("what is the capital of France", TODAY), null);
});

test("quantities and agreement are understood, and days or rupees are not mistaken for a quantity", () => {
  assert.equal(quantityFromMessage("yes, 2 of them"), 2);
  assert.equal(quantityFromMessage("three packs please"), 3);
  assert.equal(quantityFromMessage("every morning for the next 5 days"), null);
  assert.equal(quantityFromMessage("under 150 rupees"), null);
  assert.equal(quantityFromMessage("2 packs every morning for 5 days"), 2);
  assert.equal(isAgreement("yes, 2 of them"), true);
  assert.equal(isAgreement("ok book it"), true);
  assert.equal(isAgreement("go ahead"), true);
  assert.equal(isAgreement("show me paneer"), false);
  assert.equal(wantsToCheckOut("help me book a mini tiffin"), true);
  assert.equal(wantsToCheckOut("what is in my basket"), false);
  assert.match(describeBooking({ recurrence: "Daily", weekdays: [], startDate: "2026-11-25", endDate: "2026-11-29" }), /every day, from 2026-11-25 to 2026-11-29/);
  assert.equal(addDaysISO("2026-11-30", 1), "2026-12-01");
});

test("She Agent is wired to book without ever paying", () => {
  const route = fs.readFileSync("app/api/agent/route.ts", "utf8");
  const ui = fs.readFileSync("components/sheplates-v3.tsx", "utf8");
  const runtime = fs.readFileSync("lib/she-agent-commerce-runtime.ts", "utf8");
  // the model can give quantities and a booking
  assert.match(runtime, /properties\.basketItems =/);
  assert.match(runtime, /properties\.booking =/);
  assert.match(runtime, /You never place the order, never take payment/);
  // the server checks the booking before the app sees it
  assert.match(route, /validateBooking\(rawBooking, new Set\(allowed\.keys\(\)\)/);
  // the app opens the normal schedule form; it does not create a schedule or an order itself
  assert.match(ui, /onPlan\(planned, \{ startDate: result\.booking\.startDate/);
  const handler = ui.slice(ui.indexOf("A repeating delivery: open the normal schedule form"), ui.indexOf("const destination = result.navigateTo"));
  const code = handler.replace(/\/\/.*$/gm, ""); // ignore comments
  assert.ok(!/createLiveScheduledCheckout|checkoutLiveCart|createLiveSchedule|markLiveOrderPaid|openPayment|setPaying|razorpay/i.test(code), "the agent code path does not create orders or take payment");
  // the form accepts the agent's values
  assert.match(ui, /setEndDate\(preset\?\.endDate/);
  assert.match(ui, /preset\?\.quantity && preset\.quantity >= product\.quantityStep/);

  // going to the Cart from the full-page chat must not be undone by closing the chat page
  const nav = ui.slice(ui.indexOf("const destination = result.navigateTo"), ui.indexOf("const productIds = selectedProducts.map"));
  assert.ok(nav.indexOf("setOpen(false)") > -1 && nav.indexOf("setOpen(false)") < nav.indexOf("navigate(destination)"), "the chat closes first, then the move to the destination happens last");
});
