"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Check, Download, FileText } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/error-message";
import { getAccessToken, isLiveSupabaseMode } from "@/lib/supabase";
import {
  buildFilledAgreement,
  validateAgreementDetails,
  type VendorOnboardingDetails,
} from "@/lib/vendor-onboarding-config";

export type SavedAgreementRecord = {
  id: string;
  agreement_version: string;
  plan_code: string;
  fingerprint: string;
  agreed_at: string;
};

export function VendorAgreementSection({
  details,
  planCode,
  existingRecord,
  isPlanChange = false,
  onMissingDetails,
  onAgreed,
}: {
  details: Partial<VendorOnboardingDetails>;
  planCode: string;
  existingRecord?: SavedAgreementRecord | null;
  isPlanChange?: boolean;
  onMissingDetails?: () => void;
  onAgreed: (record: SavedAgreementRecord) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrolledToEnd, setScrolledToEnd] = useState(false);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);

  const check = validateAgreementDetails(details);
  const filled = check.ok
    ? buildFilledAgreement(details as VendorOnboardingDetails, planCode)
    : null;

  const alreadyAgreedForCurrent = Boolean(
    existingRecord &&
      filled &&
      existingRecord.fingerprint === filled.fingerprint,
  );

  useEffect(() => {
    setScrolledToEnd(false);
    setConsent(false);
    const el = scrollRef.current;
    if (el && el.scrollHeight <= el.clientHeight + 12) {
      setScrolledToEnd(true);
    }
  }, [filled?.fingerprint]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) {
      setScrolledToEnd(true);
    }
  }

  async function handleAgree() {
    if (!filled || !scrolledToEnd || !consent) return;
    setBusy(true);
    try {
      if (isLiveSupabaseMode()) {
        const token = await getAccessToken();
        const res = await fetch("/api/vendor/onboarding-flow", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            action: "agree",
            planCode,
            details,
            scrolledToEnd: true,
            consent: true,
            isPlanChange,
          }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          agreementRecord?: SavedAgreementRecord;
          error?: string;
        };
        if (!res.ok || !json.agreementRecord) {
          throw new Error(json.error || "Could not record agreement.");
        }
        toast.success("Agreement accepted and recorded.");
        onAgreed(json.agreementRecord);
      } else {
        const localRecord: SavedAgreementRecord = {
          id: `agr_${Date.now()}`,
          agreement_version: filled.version,
          plan_code: planCode,
          fingerprint: filled.fingerprint,
          agreed_at: new Date().toISOString(),
        };
        toast.success("Agreement accepted.");
        onAgreed(localRecord);
      }
    } catch (err) {
      toast.error(errorMessage(err, "Could not save agreement."));
    } finally {
      setBusy(false);
    }
  }

  async function handleDownloadSignedCopy() {
    if (!existingRecord) return;
    try {
      if (isLiveSupabaseMode()) {
        const token = await getAccessToken();
        const res = await fetch(
          `/api/vendor/onboarding-flow?action=download_agreement&recordId=${encodeURIComponent(existingRecord.id)}`,
          { headers: token ? { Authorization: `Bearer ${token}` } : {} },
        );
        if (!res.ok) throw new Error("Could not download signed copy.");
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `sheplates-vendor-agreement-v${existingRecord.agreement_version}.txt`;
        a.click();
        URL.revokeObjectURL(url);
      } else if (filled) {
        const blob = new Blob([filled.text], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `sheplates-vendor-agreement-v${filled.version}.txt`;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      toast.error(errorMessage(err, "Could not download signed copy."));
    }
  }

  if (!check.ok || !filled) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 space-y-3">
        <div className="flex items-start gap-3">
          <AlertTriangle className="size-5 shrink-0 text-amber-700 mt-0.5" />
          <div>
            <h3 className="text-sm font-black text-amber-950">
              Please complete your business details first
            </h3>
            <p className="mt-1 text-xs text-amber-800">
              Missing required agreement details: {check.missingFields.join(", ")}.
            </p>
          </div>
        </div>
        {onMissingDetails && (
          <Button type="button" variant="outline" onClick={onMissingDetails} className="rounded-xl">
            Back to business details
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileText className="size-5 text-[#155F65]" />
          <div>
            <h3 className="text-base font-black text-[#202827]">
              {filled.title} (v{filled.version})
            </h3>
            <p className="text-xs text-stone-500">
              All fields below are filled automatically from your saved details and selected plan.
            </p>
          </div>
        </div>
        {alreadyAgreedForCurrent && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleDownloadSignedCopy()}
            className="rounded-xl"
          >
            <Download className="size-4 mr-1.5" />
            Download signed copy
          </Button>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="vendor-agreement-scrollbox"
        className="max-h-80 overflow-y-auto rounded-2xl border border-stone-200 bg-white p-5 text-xs leading-6 text-stone-700 whitespace-pre-wrap shadow-inner"
      >
        {filled.text}
      </div>

      {!alreadyAgreedForCurrent ? (
        <div className="space-y-3 rounded-2xl border border-stone-200 bg-[#F7FAFA] p-4">
          {!scrolledToEnd && (
            <p className="text-xs font-semibold text-amber-700">
              Scroll to the end of the agreement above to enable the checkbox.
            </p>
          )}
          <label className="flex items-start gap-2.5 text-xs font-semibold text-[#202827]">
            <input
              type="checkbox"
              disabled={!scrolledToEnd}
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-0.5 size-4 accent-[#155F65] disabled:opacity-40"
            />
            <span>
              I have read the full Terms &amp; Conditions and Vendor Partnership Agreement (v{filled.version}) and I agree to be bound by them.
            </span>
          </label>
          <Button
            type="button"
            disabled={!scrolledToEnd || !consent || busy}
            onClick={() => void handleAgree()}
            className="h-11 rounded-xl bg-[#155F65] font-black text-white hover:bg-[#0F4A4F]"
          >
            <Check className="size-4 mr-1.5" />
            {busy ? "Recording agreement…" : "Agree and continue"}
          </Button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-xs font-bold text-emerald-900">
          <span>Agreement v{existingRecord?.agreement_version} accepted and recorded.</span>
        </div>
      )}
    </div>
  );
}
