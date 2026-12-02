"use client";
import { useEffect, useState } from "react";
import { Sparkles } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/error-message";
import { getAccessToken, isLiveSupabaseMode } from "@/lib/supabase";

async function call(method: "GET" | "POST", body?: Record<string, unknown>) {
  const token = await getAccessToken();
  const response = await fetch("/api/nutrition-fill", { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await response.json().catch(() => ({ error: response.status === 504 ? "The AI took too long. Try again." : "Nutrition could not be filled." })) as { products?: number; filled?: number; failed?: number; failedIds?: string[]; remaining?: number; error?: string };
  if (!response.ok) throw new Error(json.error || "Nutrition could not be filled.");
  return json;
}

/** Fills products that have no nutrition with an AI estimate. Customers see it marked "AI estimate" until a person verifies it. */
export function NutritionFill({ who }: { who: "store" | "all" }) {
  const [missing, setMissing] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!isLiveSupabaseMode()) return;
    let cancelled = false;
    call("GET").then((value) => { if (!cancelled) setMissing(value.products ?? 0); }).catch(() => { if (!cancelled) setMissing(null); });
    return () => { cancelled = true; };
  }, []);

  async function run() {
    setBusy(true); setNote("");
    const skipped: string[] = []; let done = 0;
    try {
      for (let round = 0; round < 120; round += 1) {
        const result = await call("POST", { limit: 3, skip: skipped });
        done += result.filled ?? 0; skipped.push(...(result.failedIds ?? []));
        setMissing((result.remaining ?? 0) + skipped.length);
        setNote(`${done} product${done === 1 ? "" : "s"} filled…`);
        if ((result.remaining ?? 0) <= 0) break;
        if ((result.filled ?? 0) === 0 && (result.failed ?? 0) === 0) break;
      }
      setNote(`${done} product${done === 1 ? "" : "s"} now show an AI estimate.${skipped.length ? ` ${skipped.length} could not be estimated (add the values by hand).` : ""}`);
    } catch (error) { setNote(`${done} filled. ${errorMessage(error, "Nutrition could not be filled.")}`); }
    finally { setBusy(false); }
  }

  if (missing === null || (missing === 0 && !note)) return null;
  return <section aria-label="Nutrition" className="surface-card flex flex-wrap items-center justify-between gap-4 rounded-3xl p-5">
    <div className="flex min-w-0 items-start gap-3">
      <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-[#EAF4F2] text-[#155F65]"><Sparkles /></div>
      <div className="min-w-0"><h3 className="font-black">Nutrition</h3>
        <p className="text-sm text-[#55656A]">{missing === 0 ? "Every product has nutrition." : `${missing} ${who === "store" ? "of your " : ""}product${missing === 1 ? " has" : "s have"} no nutrition yet. AI can add a typical estimate, shown to customers as “AI estimate” until you or Operations verify it.`}</p>
        {note && <p role="status" className="mt-1 text-sm font-semibold text-[#202827]">{note}</p>}</div>
    </div>
    {(missing ?? 0) > 0 && <Button onClick={() => void run()} disabled={busy}>{busy ? "Adding estimates…" : "Fill with AI estimates"}</Button>}
  </section>;
}
