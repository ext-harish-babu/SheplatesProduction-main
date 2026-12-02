import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  buildFilledAgreement,
  calculatePlanBilling,
  canReachOnboardingStatus,
  computeAgreementFingerprint,
  getConfigurablePlans,
  validateAgreementDetails,
} from "../lib/vendor-onboarding-config.ts";
import { verifyRazorpayCheckoutSignature } from "../lib/vendor-subscription-server.ts";
import { passwordProblem } from "../lib/password-rules.ts";

const sampleDetails = {
  businessName: "Kandan Foods",
  category: "Home food",
  ownerName: "Kandan M",
  ownerRole: "Proprietor",
  phone: "9876543210",
  email: "kandan@example.com",
  address: "12 Gandhi Road, RS Puram, Coimbatore, Tamil Nadu, 641002",
  radiusKm: 5,
  delivery: true,
  pickup: true,
  fssaiNumber: "12345678901234",
  fssaiExpiry: "2028-12-31",
};

test("Password rules reject numbers-only passwords and short passwords", () => {
  assert.ok(passwordProblem("12345678"));
  assert.ok(passwordProblem("short"));
  assert.equal(passwordProblem("Vendor@123"), null);
});

test("Missing details block agreement generation", () => {
  const res = validateAgreementDetails({ businessName: "Test Shop" });
  assert.equal(res.ok, false);
  assert.ok(res.missingFields.includes("Vendor full name"));
  assert.ok(res.missingFields.includes("FSSAI licence number"));
});

test("Agreement auto-fill populates all fields with no blank placeholders", () => {
  const filled = buildFilledAgreement(sampleDetails, "thrive", {
    todayDate: "2026-11-30",
    startDate: "2026-11-30",
    agreementVersion: "1.0",
    gstPercent: 18,
  });
  assert.equal(filled.text.includes("____"), false);
  assert.equal(filled.text.includes("Kandan M"), true);
  assert.equal(filled.text.includes("Kandan Foods"), true);
  assert.equal(filled.text.includes("12345678901234"), true);
  assert.equal(filled.text.includes("Thrive"), true);
  assert.equal(filled.text.includes("₹799.00"), true);
  assert.equal(filled.text.includes("Coimbatore - 641002"), true);
});

test("Changing a detail or plan invalidates agreement fingerprint", () => {
  const fp1 = computeAgreementFingerprint(sampleDetails, "crave", "1.0");
  const fp2 = computeAgreementFingerprint({ ...sampleDetails, phone: "9998887776" }, "crave", "1.0");
  const fp3 = computeAgreementFingerprint(sampleDetails, "crown", "1.0");
  assert.notEqual(fp1, fp2);
  assert.notEqual(fp1, fp3);
});

test("Plan configuration includes all 4 plans and GST (AI credits are not sold: the assistant is fair use)", () => {
  const plans = getConfigurablePlans(18);
  assert.deepEqual(plans.map((p) => p.code), ["taster", "crave", "thrive", "crown"]);
  const crown = calculatePlanBilling("crown", 18);
  assert.equal(crown.baseInr, 999);
  assert.equal(crown.gstInr, 179.82);
  assert.equal(crown.totalInr, 1178.82);
  assert.equal(crown.totalPaise, 117882);
  assert.equal("includedAiCredits" in crown, false);
});

test("Onboarding status gating enforces step order", () => {
  assert.equal(canReachOnboardingStatus("registered", "email_verified"), false);
  assert.equal(canReachOnboardingStatus("email_verified", "details_complete"), false);
  assert.equal(canReachOnboardingStatus("details_complete", "plan_selected"), false);
  assert.equal(canReachOnboardingStatus("agreement_signed", "agreement_signed"), true);
  assert.equal(canReachOnboardingStatus("under_review", "details_complete"), true);
});

test("Razorpay checkout signature verification rejects tampered signatures", () => {
  const secret = "rzp_test_secret_123";
  const orderId = "order_123";
  const paymentId = "pay_456";
  const validSig = crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  assert.equal(verifyRazorpayCheckoutSignature(orderId, paymentId, validSig, secret), true);
  assert.equal(verifyRazorpayCheckoutSignature(orderId, paymentId, "0".repeat(64), secret), false);
});
