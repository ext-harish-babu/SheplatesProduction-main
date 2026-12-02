import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { generateWeeklyStatements } from "@/lib/invoice-server";

export const dynamic = "force-dynamic";

function sameSecret(given: string | null, secret: string) {
  if (!given) return false;
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Run every Monday morning (Indian time). Builds the statement of the Monday to Sunday week that just ended for every vendor with completed
 * orders to pay out (an order is paid once, in the first statement after it completes), saves the PDF to the vendor's Settlements page and emails it. Safe to run again (a vendor with a statement for that
 * week is skipped). Optional: ?week=YYYY-MM-DD (any date in the week to build), ?force=1 (rebuild an existing statement), ?vendors=id,id (only these vendors), ?since=YYYY-MM-DD (also pick up orders back to that day). Set SETTLEMENT_START_DATE on the server before the first live run.
 */
export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && !sameSecret(request.headers.get("x-cron-secret"), secret)) return NextResponse.json({ error: "Not allowed" }, { status: 401 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !service) return NextResponse.json({ error: "Supabase not configured." }, { status: 503 });
  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const params = new URL(request.url).searchParams;
  const week = params.get("week");
  if (week && !/^\d{4}-\d{2}-\d{2}$/.test(week)) return NextResponse.json({ error: "week must be YYYY-MM-DD" }, { status: 400 });
  try {
    const since = params.get("since"), vendors = (params.get("vendors") || "").split(",").map((x) => x.trim()).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
    if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) return NextResponse.json({ error: "since must be YYYY-MM-DD" }, { status: 400 });
    return NextResponse.json({ ok: true, ...(await generateWeeklyStatements(admin, { weekStart: week || undefined, force: params.get("force") === "1", since: since || undefined, vendorIds: vendors.length ? vendors : undefined })) });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
export async function GET(request: Request) { return POST(request); }
