"use client";
// Download buttons for the invoice of an order and the weekly settlement statements. Both fetch with the signed-in token and save the PDF.
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Download, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/error-message";
import { getAccessToken } from "@/lib/supabase";

async function saveFile(url: string, fallbackName: string) {
  const token = await getAccessToken();
  const response = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!response.ok) { const json = await response.json().catch(() => ({})) as { error?: string }; throw new Error(json.error || "The file could not be downloaded."); }
  const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") || "")?.[1] || fallbackName;
  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href; link.download = name; document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

/** The invoice of one order (a Tax Invoice or Bill of Supply, made from the order's own details). */
export function DownloadInvoiceButton({ orderId, orderNumber, className }: { orderId: string; orderNumber?: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  return <Button type="button" size="sm" variant="outline" disabled={busy} className={className || "rounded-xl"} onClick={async () => {
    setBusy(true);
    try { await saveFile(`/api/invoice?orderId=${encodeURIComponent(orderId)}`, `Invoice-${orderNumber || orderId.slice(0, 8)}.pdf`); toast.success("Invoice downloaded"); }
    catch (error) { toast.error(errorMessage(error, "The invoice could not be downloaded")); }
    finally { setBusy(false); }
  }}><Download className="size-4" />{busy ? "Preparing…" : "Download invoice"}</Button>;
}

type Statement = { id: string; statementNo: string; weekStart: string; weekEnd: string; payoutDate: string; netPayable: number; orders: number; food: number; commission: number };
const rupees = (n: number) => `₹${(Math.round(n * 100) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** The vendor's weekly settlement statements (made automatically every Monday and also emailed). */
export function WeeklyStatements({ vendorId }: { vendorId?: string }) {
  const [list, setList] = useState<Statement[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      const token = await getAccessToken();
      const response = await fetch(`/api/settlement-statements${vendorId ? `?vendorId=${encodeURIComponent(vendorId)}` : ""}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const json = await response.json().catch(() => ({})) as { statements?: Statement[]; error?: string };
      if (!response.ok) throw new Error(json.error || "Statements could not be loaded.");
      setList(json.statements || []); setError("");
    } catch (e) { setError(errorMessage(e, "Statements could not be loaded.")); }
  }, [vendorId]);
  useEffect(() => { void load(); }, [load]);
  return <section className="surface-card rounded-[28px] p-5" aria-label="Weekly settlement statements" data-testid="weekly-statements">
    <div className="flex items-center gap-2"><FileText className="size-5 text-[#155F65]" /><h3 className="text-lg font-semibold">Weekly settlement statements</h3></div>
    <p className="mt-1 text-xs text-[#55656A]">A statement is made every Monday for the week before (Monday to Sunday) and emailed to you. It lists each order, the commission and what is paid on Wednesday.</p>
    {error && <p className="mt-3 rounded-2xl bg-amber-50 p-3 text-sm text-amber-900">{error}</p>}
    {!list && !error && <p className="mt-3 text-sm text-[#55656A]">Loading…</p>}
    {list && !list.length && <p className="mt-3 rounded-2xl bg-[#EEF2F2] p-4 text-sm text-[#55656A]">Your first statement arrives on the Monday after your first full week of paid orders.</p>}
    {list && list.length > 0 && <div className="mt-3 space-y-2">{list.map((s) => <div key={s.id} className="grid items-center gap-2 rounded-[18px] bg-white px-4 py-3 text-sm sm:grid-cols-[1.2fr_1fr_auto_auto]">
      <div className="min-w-0"><b className="block">{day(s.weekStart)} to {day(s.weekEnd)}</b><span className="block truncate font-mono text-[11px] text-[#55656A]">{s.statementNo}</span></div>
      <div className="text-xs text-[#55656A]">{s.orders} order{s.orders === 1 ? "" : "s"} · commission {rupees(s.commission)}<br />Paid on {day(s.payoutDate)}</div>
      <div className="font-black tabular-nums">{rupees(s.netPayable)}</div>
      <Button type="button" size="sm" variant="outline" className="rounded-xl" onClick={async () => { try { await saveFile(`/api/settlement-statements?id=${encodeURIComponent(s.id)}`, `Settlement-${s.statementNo.replace(/\//g, "-")}.pdf`); } catch (e) { toast.error(errorMessage(e, "The statement could not be downloaded")); } }}><Download className="size-4" />PDF</Button>
    </div>)}</div>}
  </section>;
}
