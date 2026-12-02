"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { BadgeCheck, ShieldCheck, AlertTriangle, ArrowRight } from "@/components/icons";
import { Button } from "@/components/ui/button";

export default function VerifyEmailPage() {
  const [status, setStatus] = useState<"verifying" | "verified" | "error">("verifying");
  const [message, setMessage] = useState("Verifying your email address…");
  const [email, setEmail] = useState("");
  const [resending, setResending] = useState(false);
  const [resendDone, setResendDone] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get("token") || "";
    const emailParam = params.get("email") || "";
    queueMicrotask(() => setEmail(emailParam));

    if (!token) {
      queueMicrotask(() => {
        setStatus("error");
        setMessage("This verification link is missing its token. Request a new verification email below.");
      });
      return;
    }

    fetch(`/api/auth/vendor-verification?token=${encodeURIComponent(token)}&email=${encodeURIComponent(emailParam)}`)
      .then(async (res) => {
        const json = (await res.json().catch(() => ({}))) as { ok?: boolean; email?: string; error?: string };
        if (!res.ok || !json.ok) {
          setStatus("error");
          setMessage(json.error || "This verification link is invalid or expired.");
          return;
        }
        if (json.email) setEmail(json.email);
        setStatus("verified");
        setMessage("Your email has been verified. Please sign in to continue vendor onboarding.");
      })
      .catch(() => {
        setStatus("error");
        setMessage("Could not verify your email right now. Please try again.");
      });
  }, []);

  async function handleResend() {
    if (!email.trim()) return;
    setResending(true);
    setResendDone("");
    try {
      const res = await fetch("/api/auth/vendor-verification", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resend", email: email.trim() }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; remainingResends?: number };
      if (!res.ok) {
        setResendDone(json.error || "Could not resend email.");
      } else {
        setResendDone(`A new verification email was sent to ${email.trim()}. (${json.remainingResends ?? 0} resends left this hour)`);
      }
    } finally {
      setResending(false);
    }
  }

  return (
    <main className="app-shell-bg min-h-screen grid place-items-center p-4">
      <div className="surface-card w-full max-w-md rounded-3xl p-7 text-center shadow-xl space-y-5">
        {status === "verifying" && (
          <>
            <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-[#EAF4F2] text-[#155F65]">
              <ShieldCheck className="size-7 animate-pulse" />
            </div>
            <h1 className="text-xl font-black text-[#202827]">Verifying email…</h1>
            <p className="text-sm text-stone-500">{message}</p>
          </>
        )}

        {status === "verified" && (
          <>
            <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-emerald-50 text-emerald-600">
              <BadgeCheck className="size-8" />
            </div>
            <h1 className="text-xl font-black text-[#202827]">Email verified</h1>
            <p className="text-sm text-stone-600">{message}</p>
            <Button asChild className="h-12 w-full rounded-xl bg-[#155F65] font-black text-white">
              <Link href="/">
                Sign in to continue
                <ArrowRight />
              </Link>
            </Button>
          </>
        )}

        {status === "error" && (
          <>
            <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-amber-50 text-amber-600">
              <AlertTriangle className="size-8" />
            </div>
            <h1 className="text-xl font-black text-[#202827]">Verification link issue</h1>
            <p className="text-sm text-stone-600">{message}</p>
            <div className="space-y-3 text-left">
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Enter your vendor email"
                className="h-11 w-full rounded-xl border border-stone-200 px-3 text-sm"
              />
              <Button
                type="button"
                disabled={resending || !email.trim()}
                onClick={() => void handleResend()}
                className="h-11 w-full rounded-xl bg-[#155F65] font-black text-white"
              >
                {resending ? "Sending…" : "Get a new verification email"}
              </Button>
              {resendDone && <p className="text-xs font-semibold text-[#155F65]">{resendDone}</p>}
            </div>
            <Link href="/" className="block text-xs font-bold text-stone-500 hover:text-stone-900">
              Back to sign in
            </Link>
          </>
        )}
      </div>
    </main>
  );
}
