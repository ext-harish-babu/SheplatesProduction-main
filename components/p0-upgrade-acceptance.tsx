"use client";

import { useEffect, useState } from "react";
import { errorMessage } from "@/lib/error-message";
import Link from "next/link";
import { getAccessToken, getSupabaseBrowserClient } from "@/lib/supabase";

export function P0UpgradeAcceptance({ invitationId: initialInvitationId }: { invitationId?: string }) {
  const [invitationId] = useState(() => {
    if (initialInvitationId) return initialInvitationId;
    return typeof window === "undefined"
      ? ""
      : new URL(window.location.href).searchParams.get("invitation") || "";
  });
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [signedInAs, setSignedInAs] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      window.setTimeout(() => setError("Account sign-in is unavailable in this deployment."), 0);
      return;
    }
    void supabase.auth.getSession().then(({ data, error: sessionError }) => {
      if (sessionError) setError(sessionError.message);
      else if (data.session) { setReady(true); setSignedInAs(data.session.user.email || ""); }
    });
  }, []);

  // The invited vendor signs in here so the invitation link is not lost on the way.
  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    const supabase = getSupabaseBrowserClient();
    if (!supabase) return;
    setBusy(true); setError("");
    const { data, error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (signInError || !data.session) return setError("That email and password did not match. Check them and try again.");
    setReady(true); setSignedInAs(data.session.user.email || ""); setPassword("");
  }
  async function useAnotherAccount() {
    await getSupabaseBrowserClient()?.auth.signOut();
    setReady(false); setSignedInAs(""); setError(""); setMessage("");
  }

  async function accept() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (!invitationId) throw new Error("The invitation link is missing its invitation ID.");
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in with the invited vendor account, then reopen this invitation link.");
      const response = await fetch("/api/p0/upgrade/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ invitationId }),
      });
      const result = await response.json() as { completed?: boolean; vendorId?: string; error?: string };
      if (!response.ok || !result.completed || !result.vendorId) {
        throw new Error(result.error || "The upgrade could not be completed.");
      }
      setMessage("Account ownership is confirmed and the existing vendor record has been upgraded. Opening the vendor portal…");
      try {
        const supabase = getSupabaseBrowserClient();
        if (!supabase) throw new Error("Account sign-in is unavailable.");
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        const user = sessionData.session?.user;
        if (sessionError || !user?.email) throw sessionError || new Error("The authenticated account could not be loaded.");
        const fullName = user.user_metadata?.full_name;
        window.localStorage.setItem("sheplates-v3-session", JSON.stringify({
          email: user.email,
          name: typeof fullName === "string" && fullName ? fullName : user.email.split("@")[0],
          role: "vendor",
          userId: user.id,
          vendorId: result.vendorId,
          toursCompleted: [],
        }));
        window.setTimeout(() => window.location.assign("/"), 900);
      } catch {
        setError("The vendor upgrade completed, but the portal session could not be prepared. Sign out and sign in again to continue.");
      }
    } catch (caught) {
      setError(errorMessage(caught, "The upgrade could not be completed."));
    } finally {
      setBusy(false);
    }
  }

  return <main className="grid min-h-screen place-items-center bg-[#EEF2F2] p-5">
    <section className="w-full max-w-lg rounded-3xl border border-stone-200 bg-white p-6 shadow-xl sm:p-8">
      <p className="text-xs font-black uppercase tracking-[.15em] text-[#155F65]">Sheplates vendor upgrade</p>
      <h1 className="mt-2 text-2xl font-black">Confirm account ownership</h1>
      <p className="mt-3 text-sm leading-6 text-stone-600">
        This confirmation upgrades the existing P0 vendor record to the selected subscription plan. It does not create another vendor.
      </p>
      {ready && signedInAs && <p className="mt-5 text-sm text-stone-700">Signed in as <b>{signedInAs}</b>. This must be the account the invitation was sent to. <button type="button" onClick={() => void useAnotherAccount()} className="font-black text-[#155F65] underline">Use another account</button></p>}
      {!ready && <form onSubmit={(event) => void signIn(event)} className="mt-5 grid gap-3" aria-label="Sign in to accept the invitation">
        <p className="text-sm text-stone-700">Sign in with the vendor account this invitation was sent to. You will return to this page.</p>
        <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Vendor account email" className="h-11 rounded-xl border border-stone-300 px-3 text-sm" />
        <input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" className="h-11 rounded-xl border border-stone-300 px-3 text-sm" />
        <button type="submit" disabled={busy} className="rounded-xl bg-[#155F65] px-5 py-3 text-sm font-black text-white disabled:opacity-50">{busy ? "Signing in…" : "Sign in"}</button>
      </form>}
      {message && <p role="status" className="mt-5 rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-800">{message}</p>}
      {error && <p role="alert" className="mt-5 rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-800">{error}</p>}
      <div className="mt-6 flex flex-wrap gap-3">
        <button type="button" onClick={() => void accept()} disabled={!ready || busy || Boolean(message)} className="rounded-xl bg-[#155F65] px-5 py-3 text-sm font-black text-white disabled:opacity-50">
          {busy ? "Validating invitation…" : "Confirm and upgrade"}
        </button>
        <Link href="/" className="rounded-xl border border-stone-200 px-5 py-3 text-sm font-black text-stone-700">Back to Sheplates</Link>
      </div>
      <p className="mt-5 text-xs leading-5 text-stone-500">The server checks account identity, invitation expiry, vendor status, and Operations authorization before changing ownership or plan.</p>
    </section>
  </main>;
}
