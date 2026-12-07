"use client";
// Stories monitor (O14): reported customer statuses and vendor Food Shorts in one place for Operations and Super Admin.
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "@/lib/error-message";
import { toast } from "sonner";
import { isLiveSupabaseMode } from "@/lib/supabase";
import { startAutoRefresh } from "@/lib/auto-refresh";
import { Play, Eye, Search, X } from "@/components/icons";
import { keepMonitorStatus, loadMonitorShorts, loadMonitorStatuses, loadMonitorSummary, removeMonitorStatus, setMonitorShortStatus, type MonitorFilter, type MonitorShort, type MonitorStatus, type MonitorSummary } from "@/lib/stories-monitor";

const FILTERS: [MonitorFilter, string][] = [["reported", "Reported"], ["newest", "Newest"], ["most_viewed", "Most viewed"]];
const TILE = ["#D3E8E9", "#FFF4CF", "#eaf5ec", "#edf3fd", "#fdecef"];

function ago(iso: string) {
  const minutes = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`;
}

function expiresIn(iso: string) {
  const diffMs = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "expired";
  const minutes = Math.max(1, Math.round(diffMs / 60000));
  if (minutes < 60) return `expires in ${minutes} min`;
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    const remMins = minutes % 60;
    return remMins > 0 ? `expires in ${hours} h ${remMins} min` : `expires in ${hours} h`;
  }
  return `expires in ${Math.round(minutes / 1440)} d`;
}

export function StoriesMonitor() {
  const live = isLiveSupabaseMode();
  const [tab, setTab] = useState<"statuses" | "shorts">("statuses");
  const [filter, setFilter] = useState<MonitorFilter>("reported");
  const [searchQuery, setSearchQuery] = useState("");
  const [summary, setSummary] = useState<MonitorSummary | null>(null);
  const [statuses, setStatuses] = useState<MonitorStatus[]>([]);
  const [shorts, setShorts] = useState<MonitorShort[]>([]);
  const [loading, setLoading] = useState(live);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<MonitorStatus | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const hasLoaded = useRef(false);

  const refresh = useCallback(async () => {
    if (!live) return;
    if (!hasLoaded.current) setLoading(true);
    setError("");
    try {
      const [sum, list, clips] = await Promise.all([loadMonitorSummary(), loadMonitorStatuses(filter), loadMonitorShorts()]);
      setSummary(sum); setStatuses(list); setShorts(clips);
    } catch (e) { setError(errorMessage(e, "The Stories monitor could not be loaded")); }
    finally { hasLoaded.current = true; setLoading(false); }
  }, [live, filter]);
  useEffect(() => {
    const initial = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(initial);
  }, [refresh]);
  useEffect(() => {
    if (!live) return;
    return startAutoRefresh(refresh);
  }, [live, refresh]);

  async function confirmRemove() {
    if (!removing) return;
    setBusy(true);
    try { await removeMonitorStatus(removing.id, reason); toast.success("Status removed. The author was told why."); setRemoving(null); setReason(""); await refresh(); }
    catch (e) { toast.error(errorMessage(e, "The status could not be removed")); }
    finally { setBusy(false); }
  }
  async function keep(item: MonitorStatus) {
    try { await keepMonitorStatus(item.id); toast.success("Kept. The reports were cleared."); await refresh(); }
    catch (e) { toast.error(errorMessage(e, "Could not update the status")); }
  }
  async function setShort(item: MonitorShort, status: "active" | "hidden" | "removed") {
    try { await setMonitorShortStatus(item.id, status); toast.success(status === "active" ? "Food Short is visible again" : status === "hidden" ? "Food Short hidden" : "Food Short removed"); await refresh(); }
    catch (e) { toast.error(errorMessage(e, "Could not update the Food Short")); }
  }

  const cards = summary ? [["Live statuses", summary.liveStatuses, "expire within 24 h"], ["Food Shorts live", summary.foodShortsLive, ""], ["Reported", summary.reported, summary.reported ? "Review now" : "Nothing to review"], ["Removed this week", summary.removedThisWeek, ""]] as const : [];
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredStatuses = normalizedQuery
    ? statuses.filter((item) =>
        [item.authorHandle, item.caption, item.lastReason]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(normalizedQuery))
      )
    : statuses;
  const filteredShorts = normalizedQuery
    ? shorts.filter((item) =>
        [item.vendorName, item.title, item.caption, item.status]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(normalizedQuery))
      )
    : shorts;

  return <div className="space-y-5">
    <div><h1 className="text-[28px] font-bold leading-tight">Stories monitor</h1><p className="mt-1 text-sm text-[#55656A]">Customer statuses and vendor Food Shorts in one place. Remove anything that breaks the community rules.</p></div>
    {!live && <p className="rounded-3xl bg-[#FFF4CF] p-4 text-sm font-medium text-[#795900]">The monitor reads the live community database. In demo mode there is nothing to moderate. After running supabase/V9_13_STORIES_MONITOR.sql, it works with your live data.</p>}
    {error && <p role="alert" className="rounded-3xl bg-[#fdecef] p-4 text-sm font-medium text-[#b42332]">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="What to review">
        <button type="button" role="tab" aria-selected={tab === "statuses"} onClick={() => setTab("statuses")} className={`h-10 rounded-full px-4 text-sm font-semibold ${tab === "statuses" ? "bg-[#155F65] text-white" : "bg-white text-[#2F3C3F]"}`}>Customer statuses</button>
        <button type="button" role="tab" aria-selected={tab === "shorts"} onClick={() => setTab("shorts")} className={`h-10 rounded-full px-4 text-sm font-semibold ${tab === "shorts" ? "bg-[#155F65] text-white" : "bg-white text-[#2F3C3F]"}`}>Vendor Food Shorts</button>
      </div>
      <div className="relative w-full sm:w-80">
        <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-[#55656A]" />
        <input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={tab === "statuses" ? "Search by handle, caption or report…" : "Search by vendor, title or caption…"}
          aria-label="Search stories monitor"
          className="h-10 w-full rounded-full border border-[#DDE3E4] bg-white pl-10 pr-9 text-sm text-[#202827] outline-none transition focus:border-[#155F65]"
        />
        {searchQuery && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => setSearchQuery("")}
            className="absolute right-2.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-[#55656A] hover:bg-stone-100"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
    </div>
    {cards.length > 0 && <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{cards.map(([label, value, note]) => <div key={label} className="surface-card rounded-3xl p-5"><div className="text-[13px] text-[#55656A]">{label}</div><div className="mt-1 text-[28px] font-bold leading-none tabular-nums">{value}</div>{note && <div className={`mt-3 text-xs font-semibold ${label === "Reported" && summary?.reported ? "text-[#b42332]" : "text-[#55656A]"}`}>{note}</div>}</div>)}</div>}

    {tab === "statuses" && <>
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Order of statuses">{FILTERS.map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={filter === key} onClick={() => setFilter(key)} className={`h-10 rounded-full px-4 text-sm font-semibold ${filter === key ? "bg-[#EAF4F2] text-[#202827] ring-2 ring-[#155F65]" : "bg-white text-[#2F3C3F]"}`}>{label}{key === "reported" && summary ? ` · ${summary.reported}` : ""}</button>)}</div>
      {loading ? <p role="status" className="text-sm text-[#55656A]">Loading statuses…</p> : filteredStatuses.length ? <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{filteredStatuses.map((item, index) => <article key={item.id} className="surface-card flex flex-col overflow-hidden rounded-3xl">
        <div className="relative isolate grid h-44 w-full shrink-0 place-items-center overflow-hidden" style={{ height: "11rem", flex: "0 0 11rem", background: item.thumbUrl || item.kind === "photo" ? undefined : TILE[index % TILE.length] }}>
          {item.thumbUrl || (item.kind === "photo" && item.mediaUrl) ? <img src={item.thumbUrl || item.mediaUrl} alt="" className="h-full min-h-0 w-full object-cover" /> : <Play className="size-10 text-[#55656A]" />}
          {item.reportCount > 0 && <span className="absolute left-3 top-3 rounded-full bg-white px-3 py-1 text-xs font-semibold text-[#b42332]">{item.reportCount} report{item.reportCount === 1 ? "" : "s"}</span>}
        </div>
          <div className="relative z-10 min-w-0 flex-1 space-y-2 bg-white p-4">
            <div className="break-words text-sm font-semibold">@{item.authorHandle} <span className="text-xs font-normal text-[#55656A]">· {ago(item.createdAt)}</span></div>
            {item.caption && <p className="break-words text-xs text-[#2F3C3F]">&ldquo;{item.caption}&rdquo;</p>}
            {item.lastReason && <p className="break-words text-xs text-[#b42332]">Reported: {item.lastReason}</p>}
            <div className="flex min-w-0 items-start gap-1 text-xs text-[#55656A]"><Eye className="mt-0.5 size-4 shrink-0" /><span className="min-w-0 break-words">Viewed {item.viewCount} times · {expiresIn(item.expiresAt)}</span></div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button type="button" onClick={() => { setRemoving(item); setReason(item.lastReason || ""); }} className="h-9 rounded-full bg-white px-3.5 text-xs font-semibold text-[#b42332] ring-1 ring-[#f0c3c9] transition hover:bg-rose-50">Remove</button>
              {item.reportCount > 0 && <button type="button" onClick={() => void keep(item)} className="h-9 rounded-full bg-white px-3.5 text-xs font-semibold ring-1 ring-[#DDE3E4] transition hover:bg-stone-50">Keep</button>}
              <a href={item.mediaUrl} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center justify-center rounded-full bg-white px-3.5 text-xs font-semibold ring-1 ring-[#DDE3E4] transition hover:bg-stone-50">Open</a>
            </div>
          </div>
      </article>)}</div> : <p className="rounded-3xl bg-white p-6 text-sm text-[#55656A]">{normalizedQuery ? `No statuses match "${searchQuery.trim()}".` : live ? (filter === "reported" ? "No reported statuses right now." : "No live statuses.") : "No statuses to show in demo mode."}</p>}
    </>}

    {tab === "shorts" && (loading ? <p role="status" className="text-sm text-[#55656A]">Loading Food Shorts…</p> : filteredShorts.length ? <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{filteredShorts.map((item, index) => <article key={item.id} className="surface-card flex flex-col overflow-hidden rounded-3xl">
      <div className="relative isolate grid h-44 w-full shrink-0 place-items-center overflow-hidden" style={{ height: "11rem", flex: "0 0 11rem", background: item.thumbUrl ? undefined : TILE[index % TILE.length] }}>{item.thumbUrl ? <img src={item.thumbUrl} alt="" className="h-full w-full object-cover" /> : <Play className="size-10 text-[#55656A]" />}<span className="absolute bottom-3 left-3 rounded-full bg-[#202827]/80 px-3 py-1 text-xs font-semibold text-white">0:{String(Math.round(item.durationS)).padStart(2, "0")}</span>{item.status === "hidden" && <span className="absolute left-3 top-3 rounded-full bg-[#FFF4CF] px-3 py-1 text-xs font-semibold text-[#795900]">Hidden</span>}</div>
      <div className="relative z-10 min-w-0 flex-1 space-y-2 bg-white p-4 pt-5">
        <div className="min-w-0 space-y-0.5">
          <p className="m-0 min-w-0 break-words [overflow-wrap:anywhere] text-sm font-bold leading-5 text-[#155F65]" style={{ color: "#155F65", WebkitTextFillColor: "#155F65" }}>{item.vendorName}</p>
          <p className="m-0 min-w-0 break-words [overflow-wrap:anywhere] text-sm font-semibold leading-5">{item.title}</p>
        </div>
        {item.caption && <p className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs text-[#2F3C3F]">&ldquo;{item.caption}&rdquo;</p>}
        <div className="break-words text-xs text-[#55656A]">Viewed {item.viewCount} times · {ago(item.createdAt)}</div>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {item.status === "hidden" ? <button type="button" onClick={() => void setShort(item, "active")} className="h-9 whitespace-nowrap rounded-full bg-[#155F65] px-3.5 text-xs font-bold text-white transition hover:bg-[#0F4A4F]">Show again</button> : <button type="button" onClick={() => void setShort(item, "hidden")} className="h-9 whitespace-nowrap rounded-full bg-white px-3.5 text-xs font-semibold ring-1 ring-[#DDE3E4] transition hover:bg-stone-50">Hide</button>}
          <button type="button" onClick={() => void setShort(item, "removed")} className="h-9 whitespace-nowrap rounded-full bg-white px-3.5 text-xs font-semibold text-[#b42332] ring-1 ring-[#f0c3c9] transition hover:bg-rose-50">Remove</button>
          <a href={item.videoUrl} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center justify-center whitespace-nowrap rounded-full bg-white px-3.5 text-xs font-semibold ring-1 ring-[#DDE3E4] transition hover:bg-stone-50">Open</a>
        </div>
      </div>
    </article>)}</div> : <p className="rounded-3xl bg-white p-6 text-sm text-[#55656A]">{normalizedQuery ? `No Food Shorts match "${searchQuery.trim()}".` : live ? "No Food Shorts to review." : "No Food Shorts to show in demo mode."}</p>)}

    <p className="rounded-3xl bg-[#edf3fd] p-4 text-sm font-medium text-[#285fba]">Statuses disappear on their own after 24 hours. Removing one hides it at once and the author is told why.</p>

    {removing && <div role="dialog" aria-modal="true" aria-label="Remove status" className="fixed inset-0 z-[300] grid place-items-center bg-[#202827]/50 p-4">
      <div className="w-full max-w-md space-y-3 rounded-[28px] bg-white p-6 shadow-xl">
        <div className="flex items-start justify-between gap-3"><div><h2 className="text-xl font-bold">Remove this status?</h2><p className="mt-1 text-sm text-[#55656A]">@{removing.authorHandle} will be told why it was removed.</p></div><button type="button" onClick={() => setRemoving(null)} aria-label="Close" className="grid size-9 place-items-center rounded-full bg-[#EEF2F2]"><X className="size-5" /></button></div>
        <label className="block text-sm font-semibold text-[#2F3C3F]">Reason<textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={200} rows={3} placeholder="For example: it shows someone without their permission" className="mt-2 w-full rounded-3xl bg-[#EEF2F2] p-4 text-sm outline-none" /></label>
        <div className="flex justify-end gap-2"><button type="button" onClick={() => setRemoving(null)} className="h-11 rounded-full bg-[#EEF2F2] px-5 text-sm font-semibold">Cancel</button><button type="button" disabled={busy} onClick={() => void confirmRemove()} className="h-11 rounded-full bg-[#b42332] px-5 text-sm font-bold text-white disabled:opacity-50">{busy ? "Removing…" : "Remove status"}</button></div>
      </div>
    </div>}
  </div>;
}
