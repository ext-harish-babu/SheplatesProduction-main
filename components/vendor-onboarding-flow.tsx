"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Check,
  CreditCard,
  FileCheck2,
  ShieldCheck,
  Sparkles,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/error-message";
import { getAccessToken, isLiveSupabaseMode } from "@/lib/supabase";
import {
  calculatePlanBilling,
  getConfigurablePlans,
  type PlanOffering,
  type VendorOnboardingDetails,
} from "@/lib/vendor-onboarding-config";
import {
  VendorAgreementSection,
  type SavedAgreementRecord,
} from "@/components/vendor-agreement-modal";
import type { PlanCode } from "@/lib/plans";

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => { open: () => void };
  }
}

function loadRazorpayCheckoutScript(): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof window === "undefined") return resolve(false);
    if (window.Razorpay) return resolve(true);
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export function VendorPlanAndPaymentFlow({
  details,
  initialPlanCode,
  initialAgreement,
  onBackToDetails,
  onComplete,
}: {
  details: VendorOnboardingDetails;
  initialPlanCode?: PlanCode | null;
  initialAgreement?: SavedAgreementRecord | null;
  onBackToDetails: () => void;
  onComplete: (result: { planCode: PlanCode; paymentId: string; orderId: string }) => void;
}) {
  const [stage, setStage] = useState<"plan" | "agreement" | "payment" | "success">(
    initialAgreement ? "payment" : initialPlanCode ? "agreement" : "plan",
  );
  const [plans, setPlans] = useState<PlanOffering[]>(() => getConfigurablePlans());
  const [selectedPlan, setSelectedPlan] = useState<PlanCode>(initialPlanCode || "crave");
  const [agreementRecord, setAgreementRecord] = useState<SavedAgreementRecord | null>(
    initialAgreement || null,
  );
  const [busy, setBusy] = useState(false);
  const [paymentError, setPaymentError] = useState("");
  const [paidInfo, setPaidInfo] = useState<{ orderId: string; paymentId: string } | null>(null);

  useEffect(() => {
    if (!isLiveSupabaseMode()) return;
    getAccessToken().then(async (token) => {
      if (!token) return;
      const res = await fetch("/api/vendor/onboarding-flow", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const json = (await res.json().catch(() => ({}))) as {
        plans?: PlanOffering[];
        draft?: { selected_plan_code?: PlanCode };
        activeAgreement?: SavedAgreementRecord | null;
      };
      if (json.plans?.length) setPlans(json.plans);
      if (json.draft?.selected_plan_code) setSelectedPlan(json.draft.selected_plan_code);
      if (json.activeAgreement) setAgreementRecord(json.activeAgreement);
    }).catch(() => null);
  }, []);

  const billing = calculatePlanBilling(selectedPlan);

  async function handleSelectPlan(code: PlanCode) {
    setSelectedPlan(code);
    if (agreementRecord && agreementRecord.plan_code !== code) {
      setAgreementRecord(null);
    }
    if (isLiveSupabaseMode()) {
      setBusy(true);
      try {
        const token = await getAccessToken();
        const res = await fetch("/api/vendor/onboarding-flow", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ action: "select_plan", planCode: code }),
        });
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) throw new Error(json.error || "Could not select plan.");
      } catch (err) {
        toast.error(errorMessage(err, "Could not save selected plan."));
        setBusy(false);
        return;
      } finally {
        setBusy(false);
      }
    }
    setStage("agreement");
  }

  async function handlePayWithRazorpay() {
    setBusy(true);
    setPaymentError("");
    try {
      if (!isLiveSupabaseMode()) {
        const simOrder = `order_demo_${Date.now()}`;
        const simPayment = `pay_demo_${Date.now()}`;
        setPaidInfo({ orderId: simOrder, paymentId: simPayment });
        setStage("success");
        toast.success("Payment successful! Sent to Operations review.");
        onComplete({ planCode: selectedPlan, orderId: simOrder, paymentId: simPayment });
        return;
      }

      const token = await getAccessToken();
      const orderRes = await fetch("/api/vendor/onboarding-flow", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ action: "create_payment_order", planCode: selectedPlan, changeType: "onboarding" }),
      });
      const orderJson = (await orderRes.json().catch(() => ({}))) as {
        razorpayOrderId?: string;
        amountPaise?: number;
        keyId?: string | null;
        testMode?: boolean;
        error?: string;
      };
      if (!orderRes.ok || !orderJson.razorpayOrderId) {
        throw new Error(orderJson.error || "Could not start payment.");
      }

      if (!orderJson.keyId) {
        const simPayment = `pay_sim_${Date.now()}`;
        const verifyRes = await fetch("/api/vendor/onboarding-flow", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            action: "verify_payment",
            razorpay_order_id: orderJson.razorpayOrderId,
            razorpay_payment_id: simPayment,
            razorpay_signature: "",
          }),
        });
        const verifyJson = (await verifyRes.json().catch(() => ({}))) as { error?: string };
        if (!verifyRes.ok) throw new Error(verifyJson.error || "Could not verify payment.");
        setPaidInfo({ orderId: orderJson.razorpayOrderId, paymentId: simPayment });
        setStage("success");
        toast.success("Payment confirmed! Sent to Operations review.");
        onComplete({ planCode: selectedPlan, orderId: orderJson.razorpayOrderId, paymentId: simPayment });
        return;
      }

      const loaded = await loadRazorpayCheckoutScript();
      if (!loaded || !window.Razorpay) {
        throw new Error("Razorpay checkout could not load. Please try again.");
      }

      const rzp = new window.Razorpay({
        key: orderJson.keyId,
        amount: orderJson.amountPaise,
        currency: "INR",
        name: "Sheplates",
        description: `${billing.planName} Plan Subscription`,
        order_id: orderJson.razorpayOrderId,
        prefill: {
          name: details.ownerName,
          email: details.email,
          contact: details.phone,
        },
        theme: { color: "#155F65" },
        modal: {
          ondismiss: () => {
            setBusy(false);
            setPaymentError("Payment window was closed before completion. Your agreement remains saved — click Try again to pay.");
          },
        },
        handler: async (resp: {
          razorpay_order_id: string;
          razorpay_payment_id: string;
          razorpay_signature: string;
        }) => {
          try {
            const verifyRes = await fetch("/api/vendor/onboarding-flow", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
              },
              body: JSON.stringify({
                action: "verify_payment",
                ...resp,
              }),
            });
            const verifyJson = (await verifyRes.json().catch(() => ({}))) as { error?: string };
            if (!verifyRes.ok) throw new Error(verifyJson.error || "Payment verification failed.");
            setPaidInfo({ orderId: resp.razorpay_order_id, paymentId: resp.razorpay_payment_id });
            setStage("success");
            toast.success("Payment confirmed! Sent to Operations review.");
            onComplete({
              planCode: selectedPlan,
              orderId: resp.razorpay_order_id,
              paymentId: resp.razorpay_payment_id,
            });
          } catch (err) {
            setPaymentError(errorMessage(err, "Payment verification failed. Please try again."));
          } finally {
            setBusy(false);
          }
        },
      });
      rzp.open();
    } catch (err) {
      setPaymentError(errorMessage(err, "Payment failed. Please try again."));
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2 text-xs font-black">
        {[
          ["plan", "5. Choose Plan"],
          ["agreement", "6. Agreement"],
          ["payment", "7. Pay with Razorpay"],
        ].map(([key, label]) => (
          <span
            key={key}
            className={`rounded-full px-3 py-1.5 ${
              stage === key
                ? "bg-[#155F65] text-white"
                : "bg-stone-100 text-stone-500"
            }`}
          >
            {label}
          </span>
        ))}
      </div>

      {stage === "plan" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-xl font-black text-[#202827]">Choose your subscription plan</h2>
              <p className="text-xs text-stone-500">Nothing is charged yet. You will review the agreement first.</p>
            </div>
            <Button type="button" variant="outline" onClick={onBackToDetails} className="rounded-xl">
              <ArrowLeft className="size-4 mr-1" /> Edit details
            </Button>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {plans.map((plan) => (
              <div
                key={plan.code}
                className={`flex flex-col justify-between rounded-3xl border p-5 ${
                  selectedPlan === plan.code
                    ? "border-[#155F65] bg-[#EAF4F2]/60 ring-2 ring-[#155F65]/20"
                    : "border-stone-200 bg-white"
                }`}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <h3 className="text-lg font-black">{plan.name}</h3>
                    <span className="rounded-full bg-[#EAF4F2] px-2.5 py-0.5 text-xs font-bold text-[#155F65]">
                      <Sparkles className="inline size-3 mr-1" />
                      {plan.includedAiCredits} AI credits
                    </span>
                  </div>
                  <div className="mt-3">
                    <span className="text-2xl font-black">₹{plan.monthlyFeeInr}</span>
                    <span className="text-xs text-stone-500"> / month + {plan.gstPercent}% GST (₹{plan.totalAmountInr} total)</span>
                  </div>
                  <ul className="mt-4 space-y-1.5 text-xs text-stone-600">
                    {plan.highlights.map((item) => (
                      <li key={item} className="flex items-center gap-2">
                        <Check className="size-3.5 text-[#155F65] shrink-0" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSelectPlan(plan.code)}
                  className="mt-5 h-11 w-full rounded-xl bg-[#155F65] font-black text-white"
                >
                  Select {plan.name}
                  <ArrowRight className="size-4 ml-1" />
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      {stage === "agreement" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <Button type="button" variant="outline" onClick={() => setStage("plan")} className="rounded-xl">
              <ArrowLeft className="size-4 mr-1" /> Change plan
            </Button>
          </div>
          <VendorAgreementSection
            details={details}
            planCode={selectedPlan}
            existingRecord={agreementRecord}
            onMissingDetails={onBackToDetails}
            onAgreed={(rec) => {
              setAgreementRecord(rec);
              setStage("payment");
            }}
          />
          {agreementRecord && (
            <Button
              type="button"
              onClick={() => setStage("payment")}
              className="h-11 rounded-xl bg-[#155F65] font-black text-white"
            >
              Continue to payment <ArrowRight className="size-4 ml-1" />
            </Button>
          )}
        </div>
      )}

      {stage === "payment" && (
        <div className="space-y-4 rounded-3xl border border-stone-200 bg-white p-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-5 text-[#155F65]" />
              <h3 className="text-lg font-black">Payment summary</h3>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setStage("agreement")} className="rounded-xl">
              View agreement
            </Button>
          </div>
          <div className="space-y-2 rounded-2xl bg-[#F6FAFA] p-4 text-sm">
            <div className="flex justify-between"><span>Selected plan</span><b>{billing.planName}</b></div>
            <div className="flex justify-between"><span>Monthly fee</span><b>₹{billing.baseInr.toFixed(2)}</b></div>
            <div className="flex justify-between"><span>GST ({billing.gstPercent}%)</span><b>₹{billing.gstInr.toFixed(2)}</b></div>
            <div className="flex justify-between border-t border-stone-200 pt-2 text-base font-black">
              <span>Total payable</span>
              <span>₹{billing.totalInr.toFixed(2)}</span>
            </div>
          </div>
          {paymentError && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-bold text-red-700">
              {paymentError}
            </div>
          )}
          <Button
            type="button"
            disabled={busy}
            onClick={() => void handlePayWithRazorpay()}
            className="h-12 w-full rounded-xl bg-[#155F65] text-base font-black text-white hover:bg-[#0F4A4F]"
          >
            <CreditCard className="size-5 mr-2" />
            {busy ? "Processing payment…" : paymentError ? `Try again · ₹${billing.totalInr.toFixed(2)}` : `Pay ₹${billing.totalInr.toFixed(2)} with Razorpay`}
          </Button>
        </div>
      )}

      {stage === "success" && paidInfo && (
        <div className="space-y-4 rounded-3xl border border-emerald-200 bg-emerald-50 p-6 text-center">
          <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-white text-emerald-600 shadow-sm">
            <BadgeCheck className="size-8" />
          </div>
          <h3 className="text-xl font-black text-emerald-950">Payment confirmed!</h3>
          <p className="text-sm text-emerald-900">
            Your <b>{billing.planName}</b> subscription payment is verified and your store has been moved to <b>Operations review</b>. A receipt has been sent to your email.
          </p>
          <div className="mx-auto max-w-sm rounded-2xl bg-white p-3 text-xs text-stone-600 space-y-1">
            <div>Order ID: <b className="font-mono">{paidInfo.orderId}</b></div>
            <div>Payment ID: <b className="font-mono">{paidInfo.paymentId}</b></div>
          </div>
          <div className="flex items-center justify-center gap-2 text-xs font-bold text-emerald-800">
            <FileCheck2 className="size-4" />
            <span>Operations will review your documents and approve your store shortly.</span>
          </div>
        </div>
      )}
    </div>
  );
}
