import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { enqueueEmail } from "./email/outbox";
import { getPlanLimits, normalizePlanCode } from "./plans";
import { PLAN_INCLUDED_CREDITS } from "./ai-credits-config";

export function verifyRazorpayCheckoutSignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  signature: string,
  secret: string,
): boolean {
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function nextMonthFirstIso(): string {
  const now = new Date();
  const year = now.getUTCMonth() === 11 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
  const month = now.getUTCMonth() === 11 ? 1 : now.getUTCMonth() + 2;
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

export async function confirmVendorSubscriptionPayment(
  admin: SupabaseClient,
  input: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    amountPaise?: number;
  },
): Promise<{
  ok: boolean;
  alreadyPaid?: boolean;
  reason?: string;
  payment?: Record<string, unknown>;
}> {
  const { data: paymentRow, error: fetchErr } = await admin
    .from("vendor_subscription_payments")
    .select("*")
    .eq("razorpay_order_id", input.razorpayOrderId)
    .maybeSingle();

  if (fetchErr || !paymentRow) {
    return { ok: false, reason: "payment_not_found" };
  }

  if (paymentRow.status === "paid") {
    return { ok: true, alreadyPaid: true, payment: paymentRow as Record<string, unknown> };
  }

  if (input.amountPaise && Number(input.amountPaise) !== Number(paymentRow.amount_paise)) {
    return { ok: false, reason: "amount_mismatch" };
  }

  const paidAt = new Date().toISOString();
  const updated = await admin
    .from("vendor_subscription_payments")
    .update({
      status: "paid",
      razorpay_payment_id: input.razorpayPaymentId,
      paid_at: paidAt,
      updated_at: paidAt,
    })
    .eq("id", paymentRow.id)
    .eq("status", "created")
    .select("*")
    .maybeSingle();

  if (!updated.data) {
    const reread = await admin
      .from("vendor_subscription_payments")
      .select("*")
      .eq("id", paymentRow.id)
      .maybeSingle();
    if (reread.data?.status === "paid") {
      return { ok: true, alreadyPaid: true, payment: reread.data as Record<string, unknown> };
    }
    return { ok: false, reason: "update_conflict" };
  }

  const planCode = normalizePlanCode(String(paymentRow.plan_code));
  const limits = getPlanLimits(planCode);
  const planLookup = await admin
    .from("vendor_plans")
    .select("id, code")
    .eq("code", planCode)
    .maybeSingle();

  const changeType = String(paymentRow.change_type || "onboarding");
  const vendorId = paymentRow.vendor_id ? String(paymentRow.vendor_id) : "";
  const userId = String(paymentRow.user_id);

  if (vendorId && changeType === "onboarding") {
    await admin
      .from("vendors")
      .update({
        plan_id: planLookup.data?.id || undefined,
        billing_status: "paid",
        onboarding_status: "under_review",
        verification_status: "submitted",
        ai_credits_balance: PLAN_INCLUDED_CREDITS[planCode] ?? limits.includedAiCredits,
        updated_at: paidAt,
      })
      .eq("id", vendorId);
  } else if (vendorId && changeType === "upgrade") {
    await admin
      .from("vendors")
      .update({
        plan_id: planLookup.data?.id || undefined,
        billing_status: "paid",
        ai_credits_balance: PLAN_INCLUDED_CREDITS[planCode] ?? limits.includedAiCredits,
        updated_at: paidAt,
      })
      .eq("id", vendorId);
  }

  if (changeType === "onboarding") {
    await admin
      .from("vendor_onboarding_drafts")
      .update({ onboarding_status: "under_review", updated_at: paidAt })
      .eq("user_id", userId);
  }

  let agreementVersion = "1.0";
  if (paymentRow.agreement_record_id) {
    const ag = await admin
      .from("vendor_agreement_records")
      .select("agreement_version")
      .eq("id", paymentRow.agreement_record_id)
      .maybeSingle();
    if (ag.data?.agreement_version) agreementVersion = String(ag.data.agreement_version);
  }

  if (vendorId) {
    await admin.from("vendor_plan_changes").insert({
      vendor_id: vendorId,
      user_id: userId,
      old_plan_code: paymentRow.previous_plan_code || null,
      new_plan_code: planCode,
      change_type: changeType,
      agreement_version: agreementVersion,
      agreement_record_id: paymentRow.agreement_record_id || null,
      payment_id: paymentRow.id,
      effective_from: paymentRow.effective_from || paidAt.slice(0, 10),
      status: changeType === "downgrade" ? "scheduled" : "applied",
    });

    await admin.from("audit_logs").insert({
      actor_id: userId,
      action: changeType === "onboarding" ? "vendor_onboarding_paid" : `vendor_plan_${changeType}_paid`,
      entity_type: "vendor",
      entity_id: vendorId,
      after_data: {
        old_plan_code: paymentRow.previous_plan_code || null,
        new_plan_code: planCode,
        agreement_version: agreementVersion,
        razorpay_order_id: input.razorpayOrderId,
        razorpay_payment_id: input.razorpayPaymentId,
        total_amount_inr: paymentRow.total_amount_inr,
      },
    }).then(() => null, () => null);
  }

  const userRes = await admin.auth.admin.getUserById(userId);
  const recipientEmail = userRes.data?.user?.email;
  if (recipientEmail) {
    await enqueueEmail(admin, {
      to: recipientEmail,
      template: "vendor_subscription_receipt",
      dedupeKey: `vendor_sub_receipt:${input.razorpayOrderId}`,
      data: {
        planName: limits.name,
        orderId: input.razorpayOrderId,
        paymentId: input.razorpayPaymentId,
        baseAmount: `₹${Number(paymentRow.base_amount_inr).toFixed(2)}`,
        gstAmount: `₹${Number(paymentRow.gst_amount_inr).toFixed(2)} (${paymentRow.gst_percent}%)`,
        totalAmount: `₹${Number(paymentRow.total_amount_inr).toFixed(2)}`,
        paidAt: paidAt.slice(0, 10),
      },
    }).catch(() => null);
  }

  return { ok: true, alreadyPaid: false, payment: updated.data as Record<string, unknown> };
}
