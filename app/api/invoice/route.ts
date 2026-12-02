import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getOrCreateInvoice } from "@/lib/invoice-server";
import { renderCustomerInvoicePdf } from "@/lib/invoice-pdf";
import { staffGuard } from "@/lib/staff-guard";

export const dynamic = "force-dynamic";

/**
 * GET /api/invoice?orderId=...  Returns the invoice PDF for an order.
 * Who may ask: the customer who placed the order, the vendor who fulfils it, and staff whose team may see orders or vendor payments.
 * The first request issues the invoice (next number); later requests return the same invoice as issued.
 */
export async function GET(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!url || !anon || !service) return NextResponse.json({ error: "Invoices are not available in this deployment." }, { status: 503 });
  if (!token) return NextResponse.json({ error: "Sign in to download an invoice." }, { status: 401 });
  const orderId = new URL(request.url).searchParams.get("orderId") || "";
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return NextResponse.json({ error: "orderId is required." }, { status: 400 });

  const caller = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: auth } = await caller.auth.getUser(token);
  if (!auth.user) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const { data: profile } = await caller.from("profiles").select("id,role,vendor_id,staff_active").eq("id", auth.user.id).maybeSingle();
  if (!profile) return NextResponse.json({ error: "Your profile could not be loaded." }, { status: 403 });
  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });

  const order = await admin.from("orders").select("id,customer_id,vendor_id").eq("id", orderId).maybeSingle();
  if (!order.data) return NextResponse.json({ error: "Order not found." }, { status: 404 });
  const o = order.data as { customer_id: string; vendor_id: string };
  let allowed = false;
  if (profile.role === "customer") allowed = o.customer_id === profile.id;
  else if (profile.role === "vendor") allowed = Boolean(profile.vendor_id) && o.vendor_id === profile.vendor_id;
  else if (profile.role === "operations" || profile.role === "admin") {
    const viaOrders = await staffGuard(caller, { module: "orders", need: "read" });
    allowed = viaOrders === null || (await staffGuard(caller, { module: "vendor_payments", need: "read" })) === null;
  }
  if (!allowed) return NextResponse.json({ error: "You cannot download this invoice." }, { status: 403 });

  const result = await getOrCreateInvoice(admin, orderId);
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status });
  const pdf = await renderCustomerInvoicePdf(result.invoice);
  return new Response(Buffer.from(pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="Invoice-${result.invoice.orderNumber}.pdf"`, "Cache-Control": "private, no-store" } });
}
