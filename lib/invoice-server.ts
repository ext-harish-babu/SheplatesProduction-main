import type { SupabaseClient } from "@supabase/supabase-js";
import { commissionPercentFor, settlementFor } from "./billing.ts";
import { buildCustomerInvoice, buildSettlementStatement, financialYear, sellerFromEnv, type CustomerInvoice, type GstMode, type SettlementRow, type SettlementStatement } from "./invoice.ts";
import { renderSettlementPdf } from "./invoice-pdf.ts";
import { enqueueEmail } from "./email/outbox.ts";

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const BUCKET = "vendor-statements";
const istDate = (now = new Date()) => new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const addDays = (iso: string, days: number) => new Date(new Date(`${iso}T12:00:00Z`).getTime() + days * 86_400_000).toISOString().slice(0, 10);
const gstMode = (value: unknown): GstMode => (value === "none" || value === "platform" ? value : "vendor");

// ---------------------------------------------------------------------------------------------------------------- customer invoice
export const NOT_INVOICEABLE = ["awaiting_payment", "cancelled", "expired", "pending"];

/** The invoice for an order: the one already issued, or a new one with the next number. Returns an error message when there is nothing to invoice yet. */
export async function getOrCreateInvoice(admin: SupabaseClient, orderId: string): Promise<{ invoice: CustomerInvoice } | { error: string; status: number }> {
  const existing = await admin.from("order_invoices").select("snapshot").eq("order_id", orderId).maybeSingle();
  if (existing.data?.snapshot) return { invoice: existing.data.snapshot as CustomerInvoice };

  const orderRes = await admin.from("orders").select("id,order_number,customer_id,vendor_id,status,scheduled_date,created_at,subtotal,gst_rate,gst_amount,delivery_fee,discount_amount,total_amount,gst_mode,delivery_address,fulfilment_mode").eq("id", orderId).maybeSingle();
  const order = orderRes.data as Record<string, unknown> | null;
  if (!order) return { error: "Order not found.", status: 404 };
  if (NOT_INVOICEABLE.includes(String(order.status))) return { error: "An invoice is available once the order is paid.", status: 409 };

  const [items, vendorRes, docs, profile] = await Promise.all([
    admin.from("order_items").select("product_name,quantity,unit,customer_price").eq("order_id", orderId).order("created_at"),
    admin.from("vendors").select("id,name,category,address,locality,gst_mode").eq("id", String(order.vendor_id)).maybeSingle(),
    admin.from("vendor_documents").select("document_number,document_type").eq("vendor_id", String(order.vendor_id)).eq("document_type", "business_details"),
    admin.from("profiles").select("full_name").eq("id", String(order.customer_id)).maybeSingle(),
  ]);
  const vendor = vendorRes.data as { id: string; name: string; category: string | null; address: string | null; locality: string | null; gst_mode: string | null } | null;
  if (!vendor) return { error: "The vendor for this order was not found.", status: 404 };
  const gstin = ((docs.data || []) as Array<{ document_number: string | null }>).map((d) => String(d.document_number || "").trim().toUpperCase()).find((n) => GSTIN.test(n)) || "";
  const issuedOn = istDate();
  const seller = sellerFromEnv();
  const mode = gstMode(order.gst_mode ?? vendor.gst_mode);
  const number = await admin.rpc("next_document_no", { p_prefix: "INV", p_fy: financialYear(issuedOn) });
  if (number.error || !number.data) return { error: "The invoice number could not be created. Run the V9_37 database update first.", status: 500 };
  const invoice = buildCustomerInvoice({
    invoiceNo: String(number.data), issuedOn, seller,
    order: { id: String(order.id), orderNumber: String(order.order_number), scheduledDate: order.scheduled_date as string | null, createdAt: order.created_at as string | null, subtotal: Number(order.subtotal || 0), gstRate: Number(order.gst_rate || 0), gstAmount: Number(order.gst_amount || 0), deliveryFee: Number(order.delivery_fee || 0), discountAmount: Number(order.discount_amount || 0), totalAmount: Number(order.total_amount || 0), gstMode: mode, deliveryAddress: order.delivery_address as string | null, fulfilmentMode: order.fulfilment_mode as string | null },
    items: ((items.data || []) as Array<{ product_name: string; quantity: number; unit: string | null; customer_price: number }>).map((i) => ({ name: i.product_name, quantity: Number(i.quantity), unit: i.unit || undefined, price: Number(i.customer_price) })),
    vendor: { id: vendor.id, name: vendor.name, category: vendor.category || undefined, address: vendor.address || vendor.locality, gstin },
    customer: { name: (profile.data as { full_name?: string } | null)?.full_name || "Customer", address: order.delivery_address as string | null },
  });
  const saved = await admin.from("order_invoices").insert({ order_id: orderId, invoice_no: invoice.invoiceNo, kind: invoice.kind, issued_on: issuedOn, snapshot: invoice });
  if (saved.error) {
    // Two people asked at once: use the invoice that won.
    const again = await admin.from("order_invoices").select("snapshot").eq("order_id", orderId).maybeSingle();
    if (again.data?.snapshot) return { invoice: again.data.snapshot as CustomerInvoice };
    return { error: "The invoice could not be saved.", status: 500 };
  }
  return { invoice };
}

// ---------------------------------------------------------------------------------------------------------------- weekly settlement
export type WeekResult = { weekStart: string; weekEnd: string; payoutDate: string; created: number; skipped: number; emailed: number; errors: string[] };

/** The Monday to Sunday week that has just finished, in Indian time. */
export function lastFinishedWeek(now = new Date()): { weekStart: string; weekEnd: string; payoutDate: string } {
  const today = istDate(now);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  const thisMonday = addDays(today, -((dow + 6) % 7));
  const weekStart = addDays(thisMonday, -7);
  return settlementFor(weekStart);
}

/** What a vendor is paid for one order. Newer orders carry the amounts saved at checkout; older ones are worked out the same way the checkout does. */
export function payoutForOrder(order: { subtotal?: number | null; vendor_base_total?: number | null; markup_total?: number | null; delivery_fee?: number | null; gst_amount?: number | null; gst_mode?: string | null; commission_amount?: number | null; vendor_payout?: number | null }, vendor: { category: string; gstMode: GstMode; commissionOverride: number | null; planCode?: string | null }) {
  const food = Number(order.subtotal) || (Number(order.vendor_base_total || 0) + Number(order.markup_total || 0));
  const delivery = Number(order.delivery_fee || 0);
  const mode = gstMode(order.gst_mode ?? vendor.gstMode);
  const gst = Number(order.gst_amount || 0);
  const saved = order.commission_amount != null && order.vendor_payout != null;
  const commission = saved ? Number(order.commission_amount) : Math.round(food * commissionPercentFor(vendor.category, vendor.commissionOverride, vendor.planCode)) / 100;
  const net = saved ? Number(order.vendor_payout) : Math.round((food + delivery + (mode === "vendor" ? gst : 0) - commission) * 100) / 100;
  return { food, delivery, gstForVendor: mode === "vendor" ? gst : 0, commission, net };
}


/**
 * Builds, stores and emails the statement of every vendor who has completed orders to be paid out this week. Orders are the source (an order
 * counts once it is completed or delivered), and each order is paid in exactly one statement: a vendor who already has a statement for that
 * week is skipped, and an order that finished late is picked up the next week. Safe to run again.
 */
export async function generateWeeklyStatements(admin: SupabaseClient, options: { weekStart?: string; now?: Date; force?: boolean; vendorIds?: string[]; since?: string } = {}): Promise<WeekResult> {
  const week = options.weekStart ? settlementFor(options.weekStart) : lastFinishedWeek(options.now);
  const result: WeekResult = { ...week, created: 0, skipped: 0, emailed: 0, errors: [] };
  // By default only orders of the week itself count. Set SETTLEMENT_START_DATE (the day statements begin) to also pick up orders that finished
  // after their own week's statement was made; nothing before that day is ever included, so old orders that were paid some other way stay out.
  const startDate = options.since || process.env.SETTLEMENT_START_DATE || "";
  const from = /^\d{4}-\d{2}-\d{2}$/.test(startDate) && startDate < week.weekStart ? startDate : week.weekStart;
  let query = admin.from("orders").select("id,order_number,vendor_id,scheduled_date,created_at,subtotal,vendor_base_total,markup_total,delivery_fee,gst_amount,gst_mode,commission_amount,vendor_payout").in("status", ["completed", "delivered"]).gte("scheduled_date", from).lte("scheduled_date", week.weekEnd);
  if (options.vendorIds?.length) query = query.in("vendor_id", options.vendorIds);
  const found = await query;
  if (found.error) { result.errors.push(found.error.message); return result; }
  type OrderRow = NonNullable<typeof found.data>[number];
  const candidates = (found.data || []) as OrderRow[];
  if (!candidates.length) return result;
  const settled = await admin.from("vendor_statement_orders").select("order_id,statement_id").in("order_id", candidates.map((o) => o.id));
  const settledMap = new Map(((settled.data || []) as Array<{ order_id: string; statement_id: string }>).map((r) => [r.order_id, r.statement_id]));

  const vendorIds = [...new Set(candidates.map((o) => o.vendor_id))];
  const [vendorsRes, termsRes, docsRes, existing] = await Promise.all([
    admin.from("vendors").select("id,name,category,address,locality,owner_id,gst_mode,vendor_plans(code)").in("id", vendorIds),
    admin.from("vendor_commercial_terms").select("vendor_id,commission_percent").in("vendor_id", vendorIds),
    admin.from("vendor_documents").select("vendor_id,document_number").in("vendor_id", vendorIds).eq("document_type", "business_details"),
    admin.from("vendor_settlement_statements").select("id,vendor_id").eq("week_start", week.weekStart).in("vendor_id", vendorIds),
  ]);
  const existingByVendor = new Map(((existing.data || []) as Array<{ id: string; vendor_id: string }>).map((r) => [r.vendor_id, r.id]));
  const terms = new Map(((termsRes.data || []) as Array<{ vendor_id: string; commission_percent: number | null }>).map((t) => [t.vendor_id, t.commission_percent]));
  const gstins = new Map<string, string>();
  for (const d of (docsRes.data || []) as Array<{ vendor_id: string; document_number: string | null }>) { const n = String(d.document_number || "").trim().toUpperCase(); if (GSTIN.test(n)) gstins.set(d.vendor_id, n); }
  const seller = sellerFromEnv();
  const commissionGstPercent = Number(process.env.SETTLEMENT_COMMISSION_GST_PERCENT || 0) || 0;
  const generatedOn = istDate(options.now);

  for (const v of (vendorsRes.data || []) as unknown as Array<{ id: string; name: string; category: string | null; address: string | null; locality: string | null; owner_id: string | null; gst_mode: string | null; vendor_plans: { code: string } | { code: string }[] | null }>) {
    try {
      const have = existingByVendor.get(v.id);
      if (have && !options.force) { result.skipped++; continue; }
      if (have && options.force) await admin.from("vendor_statement_orders").delete().eq("statement_id", have); // release its orders, they are paid again below
      const mine = candidates.filter((o) => o.vendor_id === v.id && (!settledMap.has(o.id) || (options.force && settledMap.get(o.id) === have)));
      if (!mine.length) { result.skipped++; continue; }
      const planCode = Array.isArray(v.vendor_plans) ? v.vendor_plans[0]?.code : v.vendor_plans?.code;
      const override = terms.get(v.id) ?? null;
      const category = v.category || "Other";
      const commissionPercent = commissionPercentFor(category, override, planCode);
      const commissionSource = String(planCode || "").toLowerCase() === "taster" ? "plan" : override != null ? "vendor" : "category";
      const rows: SettlementRow[] = mine.map((o) => {
        const p = payoutForOrder(o, { category, gstMode: gstMode(v.gst_mode), commissionOverride: override, planCode });
        return { orderNumber: o.order_number, date: String(o.scheduled_date || o.created_at || week.weekStart).slice(0, 10), ...p };
      }).sort((a, b) => a.date.localeCompare(b.date) || a.orderNumber.localeCompare(b.orderNumber));
      const number = await admin.rpc("next_document_no", { p_prefix: "SS", p_fy: financialYear(generatedOn) });
      if (number.error || !number.data) throw new Error("statement number: " + (number.error?.message || "none"));
      const statement: SettlementStatement = buildSettlementStatement({
        statementNo: String(number.data), generatedOn, ...week, vendor: { id: v.id, name: v.name, category, address: v.address || v.locality, gstin: gstins.get(v.id) || "" },
        category, commissionPercent, commissionSource, gstMode: gstMode(v.gst_mode), commissionGstPercent, rows, seller,
      });
      const pdf = await renderSettlementPdf(statement);
      const path = `${v.id}/${statement.statementNo.replace(/\//g, "-")}.pdf`;
      const up = await admin.storage.from(BUCKET).upload(path, pdf, { contentType: "application/pdf", upsert: true });
      if (up.error) throw new Error("upload: " + up.error.message);
      const row = { vendor_id: v.id, week_start: week.weekStart, week_end: week.weekEnd, payout_date: week.payoutDate, statement_no: statement.statementNo, net_payable: statement.totals.net, snapshot: statement, pdf_path: path };
      let statementId = have;
      if (have) { const upd = await admin.from("vendor_settlement_statements").update(row).eq("id", have); if (upd.error) throw new Error("save: " + upd.error.message); }
      else { const ins = await admin.from("vendor_settlement_statements").insert(row).select("id").single(); if (ins.error || !ins.data) throw new Error("save: " + (ins.error?.message || "none")); statementId = ins.data.id; }
      const link = await admin.from("vendor_statement_orders").insert(mine.map((o) => ({ order_id: o.id, statement_id: statementId, vendor_id: v.id })));
      if (link.error) throw new Error("link orders: " + link.error.message);
      result.created++;

      if (v.owner_id) {
        const owner = await admin.auth.admin.getUserById(v.owner_id);
        const email = owner.data.user?.email;
        const t = statement.totals;
        if (email) {
          const queued = await enqueueEmail(admin, { to: email, template: "settlement_statement", dedupeKey: `settlement:${v.id}:${week.weekStart}`,
            data: { weekStart: week.weekStart, weekEnd: week.weekEnd, payoutDate: week.payoutDate, statementNo: statement.statementNo, totalNet: t.net, totalFood: t.food, totalDelivery: t.delivery, totalCommission: t.commission + t.commissionGst, totalSubscription: 0, totalRefund: t.adjustments, rows: rows.map((r) => ({ orderNumber: r.orderNumber, date: r.date, food: r.food, delivery: r.delivery, commission: r.commission, refund: 0, net: r.net })) },
            attachments: [{ bucket: BUCKET, path, filename: `Settlement-${statement.statementNo.replace(/\//g, "-")}.pdf`, contentType: "application/pdf" }] });
          if (queued) { result.emailed++; await admin.from("vendor_settlement_statements").update({ emailed_at: new Date().toISOString() }).eq("id", statementId); }
        }
        await admin.from("notifications").insert({ recipient_id: v.owner_id, kind: "settlement", title: "Your weekly settlement statement is ready", body: `Statement ${statement.statementNo} for ${week.weekStart} to ${week.weekEnd}: paid on ${week.payoutDate}. Open Settlements to download it.`, entity_type: "settlement_statement", entity_id: statement.statementNo }).then(() => undefined, () => undefined);
      }
    } catch (error) { result.errors.push(`${v.name}: ${(error as Error).message}`); }
  }
  return result;
}
