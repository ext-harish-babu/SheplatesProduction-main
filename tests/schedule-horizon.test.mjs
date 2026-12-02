import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

// The schedule dialog adds up its total over the deliveries it lists; the server prices the deliveries it creates. When the two used a
// different default length (30 days vs 4 weeks) a weekly schedule showed one delivery more than it charged for.
test("the schedule dialog and the server use the same default schedule length", () => {
  const dialog = fs.readFileSync("components/sheplates-v3.tsx", "utf8");
  assert.match(dialog, /recurrence === "Daily" \? 29 : 27/, "dialog: 29 days if daily, otherwise 27");
  for (const file of ["app/api/commerce/route.ts", "app/api/payments/razorpay/route.ts", "lib/payment-confirm.ts"]) {
    const source = fs.readFileSync(file, "utf8");
    assert.match(source, /mode === "daily" \? 29 : (mode === "weekly" \? 27 : 27|27)/, `${file}: 29 days if daily, otherwise 27`);
  }
});
