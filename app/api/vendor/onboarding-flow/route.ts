import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { fssaiFieldProblem, phoneFieldProblem } from "@/lib/vendor-compliance";
import { normalizePlanCode, getPlanLimits, type PlanCode } from "@/lib/plans";
import {
  buildFilledAgreement,
  calculatePlanBilling,
  canReachOnboardingStatus,
  computeAgreementFingerprint,
  getAgreementVersion,
  getConfigurablePlans,
  getGstRatePercent,
  validateAgreementDetails,
  type VendorOnboardingDetails,
  type VendorOnboardingStatus,
} from "@/lib/vendor-onboarding-config";
import {
  confirmVendorSubscriptionPayment,
  nextMonthFirstIso,
  verifyRazorpayCheckoutSignature,
} from "@/lib/vendor-subscription-server";

export const dynamic = "force-dynamic";

function clientIp(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim().slice(0, 100);
  return (request.headers.get("x-real-ip") || "").trim().slice(0, 100);
}

async function getAuthContext(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!url || !anon || !service || !token) return null;

  const caller = createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
  });
  const admin = createClient(url, service, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: authData } = await caller.auth.getUser(token);
  if (!authData.user) return null;

  const { data: profile } = await admin
    .from("profiles")
    .select("id, full_name, role, vendor_id")
    .eq("id", authData.user.id)
    .maybeSingle();

  if (!profile) return null;
  return {
    admin,
    user: authData.user,
    profile: profile as { id: string; full_name: string; role: string; vendor_id: string | null },
  };
}

async function createRazorpayOrderOnServer(input: {
  amountPaise: number;
  receipt: string;
  notes: Record<string, string>;
}): Promise<{ id: string; keyId: string | null; testMode: boolean }> {
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!keyId || !keySecret) {
    return {
      id: `order_sim_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      keyId: null,
      testMode: true,
    };
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  const resp = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: input.amountPaise,
      currency: "INR",
      receipt: input.receipt.slice(0, 40),
      notes: input.notes,
    }),
  });
  const json = (await resp.json().catch(() => ({}))) as { id?: string; error?: { description?: string } };
  if (!resp.ok || !json.id) {
    throw new Error(json.error?.description || "Could not create Razorpay payment order.");
  }
  return { id: json.id, keyId, testMode: keyId.startsWith("rzp_test_") };
}

export async function GET(request: Request) {
  const ctx = await getAuthContext(request);
  if (!ctx) return NextResponse.json({ error: "Sign in again." }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const action = searchParams.get("action");

  if (action === "download_agreement") {
    const recordId = searchParams.get("recordId") || "";
    if (!recordId) return NextResponse.json({ error: "Agreement record ID is required." }, { status: 400 });

    const { data: record } = await ctx.admin
      .from("vendor_agreement_records")
      .select("*")
      .eq("id", recordId)
      .maybeSingle();

    if (!record) return NextResponse.json({ error: "Signed agreement not found." }, { status: 404 });

    const isOwner = record.user_id === ctx.user.id || (ctx.profile.vendor_id && record.vendor_id === ctx.profile.vendor_id);
    const isStaff = ctx.profile.role === "operations" || ctx.profile.role === "admin";
    if (!isOwner && !isStaff) {
      return NextResponse.json({ error: "Not authorized to view this agreement." }, { status: 403 });
    }

    const body = `${record.filled_text}\n\n--- ELECTRONIC ACCEPTANCE RECORD ---\nAgreement Record ID: ${record.id}\nAgreement Version: v${record.agreement_version}\nAgreed At (UTC): ${record.agreed_at}\nIP Address: ${record.ip_address || "Recorded on server"}\nFingerprint (SHA-256): ${record.fingerprint}\n`;
    return new NextResponse(body, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="sheplates-vendor-agreement-v${record.agreement_version}.txt"`,
      },
    });
  }

  if (ctx.profile.role !== "vendor" && ctx.profile.role !== "operations" && ctx.profile.role !== "admin") {
    return NextResponse.json({ error: "Vendor access is required." }, { status: 403 });
  }

  if (ctx.profile.role === "vendor" && !ctx.user.email_confirmed_at) {
    return NextResponse.json({ error: "Verify your email before accessing onboarding.", requiresEmailVerification: true }, { status: 403 });
  }

  const gstPercent = getGstRatePercent();
  const [draftRes, agreementsRes, paymentsRes] = await Promise.all([
    ctx.admin.from("vendor_onboarding_drafts").select("*").eq("user_id", ctx.user.id).maybeSingle(),
    ctx.admin
      .from("vendor_agreement_records")
      .select("id, agreement_version, plan_code, fingerprint, agreed_at, invalidated_at, ip_address")
      .eq("user_id", ctx.user.id)
      .order("agreed_at", { ascending: false })
      .limit(5),
    ctx.admin
      .from("vendor_subscription_payments")
      .select("*")
      .eq("user_id", ctx.user.id)
      .order("created_at", { ascending: false })
      .limit(20),
  ]);

  const activeAgreement = ((agreementsRes.data || []) as Array<Record<string, unknown>>).find((r) => !r.invalidated_at) || null;

  return NextResponse.json({
    draft: draftRes.data || {
      user_id: ctx.user.id,
      onboarding_status: "email_verified",
      current_step: 1,
      details_json: { ownerName: ctx.profile.full_name, email: ctx.user.email || "" },
      selected_plan_code: null,
    },
    activeAgreement,
    payments: paymentsRes.data || [],
    plans: getConfigurablePlans(gstPercent),
    gstPercent,
    agreementVersion: getAgreementVersion(),
  });
}

export async function POST(request: Request) {
  const ctx = await getAuthContext(request);
  if (!ctx) return NextResponse.json({ error: "Sign in again." }, { status: 401 });

  if (ctx.profile.role === "vendor" && !ctx.user.email_confirmed_at) {
    return NextResponse.json(
      { error: "Email verification is required before continuing onboarding." },
      { status: 403 },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }

  const action = String(body.action || "");
  const nowIso = new Date().toISOString();

  const { data: existingDraft } = await ctx.admin
    .from("vendor_onboarding_drafts")
    .select("*")
    .eq("user_id", ctx.user.id)
    .maybeSingle();

  const currentStatus = (existingDraft?.onboarding_status || "email_verified") as VendorOnboardingStatus;

  if (action === "save_details") {
    const rawDetails = (body.details || {}) as Partial<VendorOnboardingDetails>;
    const currentStep = Math.max(1, Math.min(4, Number(body.currentStep || existingDraft?.current_step || 1)));
    const finalizeDetails = body.finalize === true;

    const mergedDetails: Partial<VendorOnboardingDetails> = {
      ...(existingDraft?.details_json as Partial<VendorOnboardingDetails> | undefined),
      ...rawDetails,
      email: ctx.user.email || rawDetails.email || "",
    };

    if (mergedDetails.phone) {
      const phoneErr = phoneFieldProblem(mergedDetails.phone, "contact phone number", true);
      if (phoneErr) return NextResponse.json({ error: phoneErr, field: "phone" }, { status: 400 });
    }
    if (mergedDetails.fssaiNumber) {
      const fssaiErr = fssaiFieldProblem(mergedDetails.fssaiNumber, true);
      if (fssaiErr) return NextResponse.json({ error: fssaiErr, field: "fssaiNumber" }, { status: 400 });
    }

    let nextStatus: VendorOnboardingStatus = currentStatus;
    if (finalizeDetails) {
      const check = validateAgreementDetails(mergedDetails);
      if (!check.ok) {
        return NextResponse.json(
          { error: `Please complete your business details first: ${check.missingFields.join(", ")}.`, missingFields: check.missingFields },
          { status: 400 },
        );
      }
      if (!Number.isFinite(mergedDetails.latitude) || !Number.isFinite(mergedDetails.longitude)) {
        return NextResponse.json({ error: "Confirm your store location pin on the map." }, { status: 400 });
      }
      if (!mergedDetails.delivery && !mergedDetails.pickup) {
        return NextResponse.json({ error: "Enable delivery or pickup." }, { status: 400 });
      }
      nextStatus = canReachOnboardingStatus(currentStatus, "details_complete") ? currentStatus : "details_complete";
    }

    // Invalidate existing agreement if details changed after signing
    if (existingDraft?.selected_plan_code && existingDraft?.agreement_fingerprint) {
      const newFp = computeAgreementFingerprint(mergedDetails, String(existingDraft.selected_plan_code));
      if (newFp !== existingDraft.agreement_fingerprint) {
        await ctx.admin
          .from("vendor_agreement_records")
          .update({ invalidated_at: nowIso, invalidated_reason: "vendor_details_changed" })
          .eq("user_id", ctx.user.id)
          .is("invalidated_at", null);
        nextStatus = "details_complete";
      }
    }

    const { data: savedDraft, error: saveErr } = await ctx.admin
      .from("vendor_onboarding_drafts")
      .upsert(
        {
          user_id: ctx.user.id,
          onboarding_status: nextStatus,
          current_step: currentStep,
          details_json: mergedDetails,
          updated_at: nowIso,
        },
        { onConflict: "user_id" },
      )
      .select("*")
      .single();

    if (saveErr) return NextResponse.json({ error: saveErr.message }, { status: 500 });
    return NextResponse.json({ ok: true, draft: savedDraft });
  }

  if (action === "select_plan") {
    if (!canReachOnboardingStatus(currentStatus, "details_complete")) {
      return NextResponse.json(
        { error: "Please complete your business details first before choosing a plan.", redirectStep: "details" },
        { status: 400 },
      );
    }
    const planCode = normalizePlanCode(String(body.planCode || ""));
    const details = (existingDraft?.details_json || {}) as Partial<VendorOnboardingDetails>;
    const newFp = computeAgreementFingerprint(details, planCode);

    let nextStatus: VendorOnboardingStatus = "plan_selected";
    if (existingDraft?.agreement_fingerprint && existingDraft.agreement_fingerprint !== newFp) {
      await ctx.admin
        .from("vendor_agreement_records")
        .update({ invalidated_at: nowIso, invalidated_reason: "plan_changed" })
        .eq("user_id", ctx.user.id)
        .is("invalidated_at", null);
    } else if (canReachOnboardingStatus(currentStatus, "agreement_signed") && existingDraft?.selected_plan_code === planCode) {
      nextStatus = currentStatus;
    }

    const { data: savedDraft, error: err } = await ctx.admin
      .from("vendor_onboarding_drafts")
      .update({
        selected_plan_code: planCode,
        onboarding_status: nextStatus,
        current_step: 5,
        updated_at: nowIso,
      })
      .eq("user_id", ctx.user.id)
      .select("*")
      .single();

    if (err) return NextResponse.json({ error: err.message }, { status: 500 });
    return NextResponse.json({ ok: true, draft: savedDraft, billing: calculatePlanBilling(planCode) });
  }

  if (action === "preview_agreement") {
    const planCode = normalizePlanCode(String(body.planCode || existingDraft?.selected_plan_code || ""));
    if (!body.isPlanChange && !canReachOnboardingStatus(currentStatus, "plan_selected")) {
      return NextResponse.json(
        { error: "Please complete your details and select a plan first.", redirectStep: "details" },
        { status: 400 },
      );
    }
    const details = (body.details || existingDraft?.details_json || {}) as Partial<VendorOnboardingDetails>;
    const check = validateAgreementDetails(details);
    if (!check.ok) {
      return NextResponse.json(
        {
          error: `Please complete your business details first (${check.missingFields.join(", ")}).`,
          missingFields: check.missingFields,
          redirectStep: "details",
        },
        { status: 400 },
      );
    }
    const filled = buildFilledAgreement(details as VendorOnboardingDetails, planCode, {
      startDate: typeof body.startDate === "string" ? body.startDate : undefined,
    });
    return NextResponse.json({ ok: true, agreement: filled, billing: calculatePlanBilling(planCode) });
  }

  if (action === "agree") {
    const isPlanChange = body.isPlanChange === true;
    const planCode = normalizePlanCode(String(body.planCode || existingDraft?.selected_plan_code || ""));
    if (!isPlanChange && !canReachOnboardingStatus(currentStatus, "plan_selected")) {
      return NextResponse.json({ error: "Select a plan before agreeing to the terms." }, { status: 400 });
    }
    if (body.scrolledToEnd !== true) {
      return NextResponse.json({ error: "Please read the full agreement to the end before agreeing." }, { status: 400 });
    }
    if (body.consent !== true) {
      return NextResponse.json({ error: "Tick the I agree checkbox to continue." }, { status: 400 });
    }

    const details = (body.details || existingDraft?.details_json || {}) as Partial<VendorOnboardingDetails>;
    const check = validateAgreementDetails(details);
    if (!check.ok) {
      return NextResponse.json(
        { error: `Please complete your business details first (${check.missingFields.join(", ")}).`, missingFields: check.missingFields },
        { status: 400 },
      );
    }

    const filled = buildFilledAgreement(details as VendorOnboardingDetails, planCode, {
      startDate: typeof body.startDate === "string" ? body.startDate : undefined,
    });
    const ip = clientIp(request);
    const ua = (request.headers.get("user-agent") || "").slice(0, 300);

    await ctx.admin
      .from("vendor_agreement_records")
      .update({ invalidated_at: nowIso, invalidated_reason: "superseded_by_new_agreement" })
      .eq("user_id", ctx.user.id)
      .is("invalidated_at", null);

    const { data: record, error: recErr } = await ctx.admin
      .from("vendor_agreement_records")
      .insert({
        vendor_id: ctx.profile.vendor_id || existingDraft?.vendor_id || null,
        user_id: ctx.user.id,
        agreement_version: filled.version,
        plan_code: planCode,
        filled_text: filled.text,
        details_snapshot: details,
        fingerprint: filled.fingerprint,
        ip_address: ip || null,
        user_agent: ua || null,
        agreed_at: nowIso,
      })
      .select("*")
      .single();

    if (recErr || !record) return NextResponse.json({ error: "Could not save agreement record." }, { status: 500 });

    if (!isPlanChange) {
      await ctx.admin
        .from("vendor_onboarding_drafts")
        .update({
          onboarding_status: "agreement_signed",
          agreement_fingerprint: filled.fingerprint,
          current_step: 6,
          updated_at: nowIso,
        })
        .eq("user_id", ctx.user.id);
    }

    await ctx.admin.from("audit_logs").insert({
      actor_id: ctx.user.id,
      action: isPlanChange ? "vendor_plan_change_agreed" : "vendor_onboarding_agreed",
      entity_type: "vendor_agreement_record",
      entity_id: record.id,
      after_data: { version: filled.version, planCode, ip, fingerprint: filled.fingerprint },
    }).then(() => null, () => null);

    return NextResponse.json({ ok: true, agreementRecord: record });
  }

  if (action === "create_payment_order") {
    const changeType = (body.changeType === "upgrade" || body.changeType === "downgrade") ? body.changeType : "onboarding";
    const planCode = normalizePlanCode(String(body.planCode || existingDraft?.selected_plan_code || ""));

    if (changeType === "onboarding" && !canReachOnboardingStatus(currentStatus, "agreement_signed")) {
      return NextResponse.json({ error: "Agree to the Vendor Partnership Agreement before paying." }, { status: 400 });
    }

    const { data: activeAg } = await ctx.admin
      .from("vendor_agreement_records")
      .select("*")
      .eq("user_id", ctx.user.id)
      .is("invalidated_at", null)
      .order("agreed_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!activeAg) {
      return NextResponse.json({ error: "Your agreement is missing or invalidated. Please review and agree again." }, { status: 400 });
    }

    if (normalizePlanCode(String(activeAg.plan_code)) !== planCode) {
      return NextResponse.json({ error: "Selected plan changed after agreeing. Please review and agree again." }, { status: 400 });
    }

    // Idempotent check: reuse open 'created' order for the same agreement & plan
    const { data: openOrder } = await ctx.admin
      .from("vendor_subscription_payments")
      .select("*")
      .eq("user_id", ctx.user.id)
      .eq("agreement_record_id", activeAg.id)
      .eq("plan_code", planCode)
      .eq("status", "created")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (openOrder) {
      const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || null;
      return NextResponse.json({
        ok: true,
        payment: openOrder,
        razorpayOrderId: openOrder.razorpay_order_id,
        amountPaise: openOrder.amount_paise,
        keyId,
        testMode: !keyId || keyId.startsWith("rzp_test_"),
      });
    }

    const billing = calculatePlanBilling(planCode);
    const rzp = await createRazorpayOrderOnServer({
      amountPaise: billing.totalPaise,
      receipt: `sub_${ctx.user.id.slice(0, 8)}_${Date.now()}`,
      notes: { userId: ctx.user.id, planCode, changeType, agreementRecordId: String(activeAg.id) },
    });

    const { data: pmt, error: pmtErr } = await ctx.admin
      .from("vendor_subscription_payments")
      .insert({
        vendor_id: ctx.profile.vendor_id || existingDraft?.vendor_id || null,
        user_id: ctx.user.id,
        plan_code: planCode,
        previous_plan_code: typeof body.previousPlanCode === "string" ? normalizePlanCode(body.previousPlanCode) : null,
        change_type: changeType,
        agreement_record_id: activeAg.id,
        razorpay_order_id: rzp.id,
        amount_paise: billing.totalPaise,
        base_amount_inr: billing.baseInr,
        gst_percent: billing.gstPercent,
        gst_amount_inr: billing.gstInr,
        total_amount_inr: billing.totalInr,
        status: "created",
        effective_from: changeType === "downgrade" ? nextMonthFirstIso() : nowIso.slice(0, 10),
      })
      .select("*")
      .single();

    if (pmtErr || !pmt) return NextResponse.json({ error: "Could not record payment order." }, { status: 500 });

    if (changeType === "onboarding") {
      await ctx.admin
        .from("vendor_onboarding_drafts")
        .update({ onboarding_status: "awaiting_payment", current_step: 7, updated_at: nowIso })
        .eq("user_id", ctx.user.id);
    }

    return NextResponse.json({
      ok: true,
      payment: pmt,
      razorpayOrderId: rzp.id,
      amountPaise: billing.totalPaise,
      keyId: rzp.keyId,
      testMode: rzp.testMode,
    });
  }

  if (action === "verify_payment") {
    const razorpayOrderId = String(body.razorpay_order_id || "");
    const razorpayPaymentId = String(body.razorpay_payment_id || "");
    const razorpaySignature = String(body.razorpay_signature || "");
    if (!razorpayOrderId || !razorpayPaymentId) {
      return NextResponse.json({ error: "Missing Razorpay payment confirmation details." }, { status: 400 });
    }

    const secret = process.env.RAZORPAY_KEY_SECRET || "";
    if (secret) {
      if (!razorpaySignature || !verifyRazorpayCheckoutSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, secret)) {
        return NextResponse.json({ error: "Payment signature verification failed." }, { status: 400 });
      }
    }

    const confirmed = await confirmVendorSubscriptionPayment(ctx.admin, {
      razorpayOrderId,
      razorpayPaymentId,
    });
    if (!confirmed.ok) {
      return NextResponse.json({ error: "Payment could not be verified." }, { status: 400 });
    }

    return NextResponse.json({ ok: true, alreadyPaid: confirmed.alreadyPaid, payment: confirmed.payment });
  }

  if (action === "schedule_downgrade") {
    const newPlanCode = normalizePlanCode(String(body.newPlanCode || ""));
    const oldPlanCode = normalizePlanCode(String(body.oldPlanCode || ""));
    const vendorId = String(body.vendorId || ctx.profile.vendor_id || "");
    if (!vendorId) return NextResponse.json({ error: "Vendor ID is required." }, { status: 400 });

    const { data: activeAg } = await ctx.admin
      .from("vendor_agreement_records")
      .select("*")
      .eq("user_id", ctx.user.id)
      .is("invalidated_at", null)
      .order("agreed_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!activeAg || normalizePlanCode(String(activeAg.plan_code)) !== newPlanCode) {
      return NextResponse.json({ error: "Review and agree to the new plan agreement first." }, { status: 400 });
    }

    const effectiveFrom = nextMonthFirstIso();
    const limits = getPlanLimits(newPlanCode);

    await ctx.admin.from("vendor_plan_changes").insert({
      vendor_id: vendorId,
      user_id: ctx.user.id,
      old_plan_code: oldPlanCode,
      new_plan_code: newPlanCode,
      change_type: "downgrade",
      agreement_version: activeAg.agreement_version,
      agreement_record_id: activeAg.id,
      effective_from: effectiveFrom,
      status: "scheduled",
    });

    await ctx.admin.from("audit_logs").insert({
      actor_id: ctx.user.id,
      action: "vendor_plan_downgrade_scheduled",
      entity_type: "vendor",
      entity_id: vendorId,
      after_data: {
        old_plan_code: oldPlanCode,
        new_plan_code: newPlanCode,
        agreement_version: activeAg.agreement_version,
        effective_from: effectiveFrom,
      },
    }).then(() => null, () => null);

    return NextResponse.json({
      ok: true,
      effectiveFrom,
      newPlanName: limits.name,
    });
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 });
}
