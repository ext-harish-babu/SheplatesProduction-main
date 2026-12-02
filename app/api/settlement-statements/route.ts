import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { BUCKET } from "@/lib/invoice-server";
import { staffGuard } from "@/lib/staff-guard";

export const dynamic = "force-dynamic";

/**
 * GET /api/settlement-statements                 the signed-in vendor's statements (newest first); staff with Vendor payments access may pass ?vendorId=
 * GET /api/settlement-statements?id=...          the statement PDF
 */
export async function GET(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!url || !anon || !service) return NextResponse.json({ error: "Statements are not available in this deployment." }, { status: 503 });
  if (!token) return NextResponse.json({ error: "Sign in to see your statements." }, { status: 401 });
  const caller = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: auth } = await caller.auth.getUser(token);
  if (!auth.user) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const { data: profile } = await caller.from("profiles").select("id,role,vendor_id").eq("id", auth.user.id).maybeSingle();
  if (!profile) return NextResponse.json({ error: "Your profile could not be loaded." }, { status: 403 });
  const params = new URL(request.url).searchParams;
  const staff = profile.role === "operations" || profile.role === "admin";
  if (staff) { const denied = await staffGuard(caller, { module: "vendor_payments", need: "read" }); if (denied) return denied; }
  else if (profile.role !== "vendor") return NextResponse.json({ error: "Statements are for vendors." }, { status: 403 });
  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });

  const own = async (vendorId: string) => {
    if (staff) return true;
    if (profile.vendor_id === vendorId) return true;
    const owned = await admin.from("vendors").select("id").eq("id", vendorId).eq("owner_id", auth.user!.id).maybeSingle();
    return Boolean(owned.data);
  };

  const id = params.get("id");
  if (id) {
    const row = await admin.from("vendor_settlement_statements").select("vendor_id,statement_no,pdf_path").eq("id", id).maybeSingle();
    const r = row.data as { vendor_id: string; statement_no: string; pdf_path: string | null } | null;
    if (!r || !(await own(r.vendor_id))) return NextResponse.json({ error: "Statement not found." }, { status: 404 });
    if (!r.pdf_path) return NextResponse.json({ error: "This statement has no file yet." }, { status: 404 });
    const file = await admin.storage.from(BUCKET).download(r.pdf_path);
    if (file.error || !file.data) return NextResponse.json({ error: "The statement file could not be read." }, { status: 500 });
    return new Response(Buffer.from(await file.data.arrayBuffer()), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="Settlement-${r.statement_no.replace(/\//g, "-")}.pdf"`, "Cache-Control": "private, no-store" } });
  }

  const vendorId = staff ? params.get("vendorId") : profile.vendor_id || (await admin.from("vendors").select("id").eq("owner_id", auth.user.id).maybeSingle()).data?.id;
  if (!vendorId) return NextResponse.json({ statements: [] });
  if (!(await own(String(vendorId)))) return NextResponse.json({ error: "Not allowed." }, { status: 403 });
  const list = await admin.from("vendor_settlement_statements").select("id,statement_no,week_start,week_end,payout_date,net_payable,emailed_at,created_at,snapshot").eq("vendor_id", vendorId).order("week_start", { ascending: false }).limit(104);
  if (list.error) return NextResponse.json({ error: list.error.message }, { status: 500 });
  const statements = (list.data || []).map((s) => { const t = (s.snapshot as { totals?: Record<string, number> } | null)?.totals || {}; return { id: s.id, statementNo: s.statement_no, weekStart: s.week_start, weekEnd: s.week_end, payoutDate: s.payout_date, netPayable: Number(s.net_payable), orders: t.orders ?? 0, food: t.food ?? 0, commission: t.commission ?? 0, emailedAt: s.emailed_at }; });
  return NextResponse.json({ statements });
}
