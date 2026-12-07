import { NextResponse } from "next/server";
import { insertOrderWithBilling, priceSchedule } from "@/lib/schedule-billing";
import { pauseScheduleServer, resumeScheduleServer, closeScheduleServer, processScheduleDeadlines } from "@/lib/schedule-pause";
import { createClient } from "@supabase/supabase-js";
import { generateDeliveryVerificationCode, hashDeliveryVerificationCode } from "@/lib/third-party-delivery.mjs";
import {
  generateOrderVerificationCode,
  hashOrderVerificationCode,
  encryptOrderVerificationCode,
  decryptOrderVerificationCode,
  verifyOrderVerificationCode,
  getCustomerCodeLabel,
  isCodeVisibleToCustomer,
} from "@/lib/order-verification";
import { calculateBillingSummary } from "@/lib/billing";
import { loadCustomerCoords, loadVendorBillingTerms } from "@/lib/billing-server";
import { validateSkuSelection } from "@/lib/sku-master";
import { canAddDeliveryStaff, canAddDeliverySlot, extractPlanCode } from "@/lib/plans";
import { outletCertificationProblem } from "@/lib/vendor-compliance";

type Role = "customer" | "vendor" | "operations" | "admin";

function clients(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!url || !anon || !service || !token) return null;
  return {
    token,
    caller: createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } }),
    admin: createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } }),
  };
}

type AdminClient = NonNullable<ReturnType<typeof clients>>["admin"];

function errorDetails(error: unknown) {
  if (error instanceof Error) return { message: error.message, code: "" };
  if (typeof error === "object" && error !== null) {
    const value = error as { message?: unknown; code?: unknown };
    return {
      message: typeof value.message === "string" ? value.message : "",
      code: typeof value.code === "string" ? value.code : "",
    };
  }
  return { message: "", code: "" };
}

async function identity(request: Request) {
  const c = clients(request);
  if (!c) return null;
  const { data: authData } = await c.caller.auth.getUser(c.token);
  if (!authData.user) return null;
  const { data: profile } = await c.caller.from("profiles").select("id,full_name,role,vendor_id").eq("id", authData.user.id).maybeSingle();
  if (!profile) return null;
  let vendorId = (profile as { vendor_id?: string | null }).vendor_id || null;
  if (!vendorId && (profile as { role?: string }).role === "vendor") {
    const { data: ownedVendor } = await c.admin.from("vendors").select("id").eq("owner_id", authData.user.id).maybeSingle();
    if (ownedVendor?.id) vendorId = ownedVendor.id;
  }
  return { ...c, user: authData.user, profile: { ...profile, email: authData.user.email || "", vendor_id: vendorId } as { id: string; full_name: string; role: Role; vendor_id: string | null; email: string } };
}

function orderNumber() {
  return `SP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function recurrence(value: string) {
  const v = value.toLowerCase();
  return ["once", "daily", "weekly", "custom"].includes(v) ? v : "once";
}

function todayInIndia() {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function fulfilment(value: string) {
  if (/third[\s-]*party/i.test(value)) return "third_party_delivery";
  return /pickup/i.test(value) ? "self_pickup" : "vendor_delivery";
}

function resolveFulfilmentMode(vendor: { delivery_enabled?: boolean | null; pickup_enabled?: boolean | null } | null | undefined, requestedMode: string) {
  const deliveryEnabled = vendor?.delivery_enabled !== false;
  const pickupEnabled = vendor?.pickup_enabled === true;
  const requested = fulfilment(requestedMode);
  if (requested === "third_party_delivery") return requested;
  if (requested === "self_pickup" && pickupEnabled) return "self_pickup";
  if (requested === "vendor_delivery" && deliveryEnabled) return "vendor_delivery";
  if (deliveryEnabled) return "vendor_delivery";
  if (pickupEnabled) return "self_pickup";
  return null;
}

const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function timeToMinutes(timeStr: string): number {
  const parts = String(timeStr || "").split(":");
  const h = parseInt(parts[0], 10) || 0;
  const m = parseInt(parts[1], 10) || 0;
  return h * 60 + m;
}

function slotsOverlap(startA: string, endA: string, startB: string, endB: string): boolean {
  return timeToMinutes(startA) < timeToMinutes(endB) && timeToMinutes(startB) < timeToMinutes(endA);
}

function addDays(dateISO: string, days: number) { const date = new Date(`${dateISO}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); }
function isFutureDate(dateISO: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) return false;
  const parsed = new Date(`${dateISO}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateISO && dateISO > new Date().toISOString().slice(0, 10);
}
/** Customers can plan from tomorrow up to 15 days ahead. */
const ORDER_WINDOW_DAYS = 15;
function withinOrderWindow(dateISO: string) { return dateISO <= addDays(new Date().toISOString().slice(0, 10), ORDER_WINDOW_DAYS); }
function scheduleDates(schedule: { start_date: string; end_date?: string | null; recurrence: string; weekdays?: number[] | null }) {
  const start = String(schedule.start_date);
  const mode = String(schedule.recurrence || "once");
  if (mode === "once") return [start];
  const defaultHorizon = mode === "daily" ? 29 : mode === "weekly" ? 27 : 27;
  const end = schedule.end_date ? String(schedule.end_date) : addDays(start, defaultHorizon);
  const out: string[] = [];
  for (let cursor = start, guard = 0; cursor <= end && guard < 366; cursor = addDays(cursor, 1), guard++) {
    const day = new Date(`${cursor}T12:00:00Z`).getUTCDay();
    if (mode === "daily" || (mode === "weekly" && day === new Date(`${start}T12:00:00Z`).getUTCDay()) || (mode === "custom" && (schedule.weekdays || []).includes(day))) out.push(cursor);
  }
  return out.length ? out : [start];
}

async function serviceableProductsForCustomer(admin: AdminClient, customerId: string) {
  const { data: preference } = await admin.from("customer_preferences").select("latitude,longitude").eq("customer_id", customerId).maybeSingle();
  const latitude = Number(preference?.latitude);
  const longitude = Number(preference?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return new Map<string, Record<string, unknown>>();
  const marketplace = await admin.rpc("marketplace_menu_nearby", { customer_lat: latitude, customer_lng: longitude });
  if (marketplace.error) throw marketplace.error;
  const rows = (marketplace.data || []) as Array<Record<string, unknown>>;
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const id = String(row.item_id || "");
    if (id) byId.set(id, row);
  }
  return byId;
}

async function draftCartForCustomer(admin: AdminClient, customerId: string) {
  const cart = await admin.from("commerce_carts").select("id,status,created_by,created_at,updated_at").eq("customer_id", customerId).eq("status", "draft").order("updated_at", { ascending: false }).limit(1).maybeSingle();
  if (cart.error) throw cart.error;
  if (!cart.data) return { cart: null, items: [] as Array<Record<string, unknown>> };
  let items = await admin.from("commerce_cart_items").select("id,cart_id,menu_item_id,vendor_id,quantity,unit,unit_price,food_drop_id,created_at").eq("cart_id", cart.data.id).order("created_at", { ascending: true });
  // A database without the V9_13 Food Drop cart update has no food_drop_id column: the basket must still load.
  if (items.error && /food_drop_id/i.test(items.error.message || "")) items = await admin.from("commerce_cart_items").select("id,cart_id,menu_item_id,vendor_id,quantity,unit,unit_price,created_at").eq("cart_id", cart.data.id).order("created_at", { ascending: true }) as unknown as typeof items;
  if (items.error) throw items.error;
  return { cart: cart.data as Record<string, unknown>, items: (items.data || []) as Array<Record<string, unknown>> };
}

async function commerceSnapshot(ctx: Awaited<ReturnType<typeof identity>>) {
  if (!ctx) throw new Error("Unauthorised");
  const { admin, profile } = ctx;
  const role = profile.role;
  await processScheduleDeadlines(admin).catch(() => {});
  const selectWithBilling = "id,order_number,schedule_id,customer_id,vendor_id,vendor_base_total,markup_total,tax_amount,delivery_fee,customer_total,delivery_address,fulfilment_mode,scheduled_date,scheduled_slot,status,tracking_latitude,tracking_longitude,cancellation_fee,created_at,subtotal,gst_rate,gst_amount,discount_amount,total_amount,currency,delivery_distance,commission_percent,commission_amount,vendor_payout,invoice_type,order_items(id,product_name,quantity,unit,vendor_base_price,customer_price),payments(id,amount,status,provider,provider_reference,created_at)";
  const selectBase = "id,order_number,schedule_id,customer_id,vendor_id,vendor_base_total,markup_total,tax_amount,delivery_fee,customer_total,delivery_address,fulfilment_mode,scheduled_date,scheduled_slot,status,tracking_latitude,tracking_longitude,cancellation_fee,created_at,order_items(id,product_name,quantity,unit,vendor_base_price,customer_price),payments(id,amount,status,provider,provider_reference,created_at)";

  let orderQuery = admin.from("orders").select(selectWithBilling).order("created_at", { ascending: false }).limit(500);
  if (role === "customer") orderQuery = orderQuery.eq("customer_id", profile.id);
  if (role === "vendor") {
    if (!profile.vendor_id) return { orders: [], schedules: [], staff: [], assignments: [], deliverySlots: [], thirdPartyDeliveries: [], thirdPartyDeliveryAvailable: true };
    orderQuery = orderQuery.eq("vendor_id", profile.vendor_id);
  }
  const schedulesSelectWithPause = "id,customer_id,vendor_id,menu_item_id,start_date,end_date,recurrence,weekdays,scheduled_slot,quantity,unit,fulfilment_mode,status,next_delivery_at,whatsapp_reminder_enabled,created_at,paused_at,resume_by,closed_at,closure_reason";
  const schedulesSelectBase = "id,customer_id,vendor_id,menu_item_id,start_date,end_date,recurrence,weekdays,scheduled_slot,quantity,unit,fulfilment_mode,status,next_delivery_at,whatsapp_reminder_enabled,created_at";

  let schedulesQuery = admin.from("product_schedules").select(schedulesSelectWithPause).order("start_date", { ascending: true }).limit(500);
  if (role === "customer") schedulesQuery = schedulesQuery.eq("customer_id", profile.id);
  if (role === "vendor" && profile.vendor_id) schedulesQuery = schedulesQuery.eq("vendor_id", profile.vendor_id);

  let orders = (await orderQuery) as Awaited<typeof orderQuery>;
  let schedules = (await schedulesQuery) as Awaited<typeof schedulesQuery>;
  if (schedules.error && (schedules.error.code === "42703" || /column .* does not exist/i.test(schedules.error.message || ""))) {
    let fallbackSchedulesQuery = admin.from("product_schedules").select(schedulesSelectBase).order("start_date", { ascending: true }).limit(500);
    if (role === "customer") fallbackSchedulesQuery = fallbackSchedulesQuery.eq("customer_id", profile.id);
    if (role === "vendor" && profile.vendor_id) fallbackSchedulesQuery = fallbackSchedulesQuery.eq("vendor_id", profile.vendor_id);
    schedules = (await fallbackSchedulesQuery) as unknown as Awaited<typeof schedulesQuery>;
  }
  if (orders.error && (orders.error.code === "42703" || /column .* does not exist/i.test(orders.error.message || ""))) {
    let fallbackOrderQuery = admin.from("orders").select(selectBase).order("created_at", { ascending: false }).limit(500);
    if (role === "customer") fallbackOrderQuery = fallbackOrderQuery.eq("customer_id", profile.id);
    if (role === "vendor" && profile.vendor_id) fallbackOrderQuery = fallbackOrderQuery.eq("vendor_id", profile.vendor_id);
    orders = (await fallbackOrderQuery) as Awaited<typeof orders>;
  }
  if (orders.error) throw orders.error;
  if (schedules.error) throw schedules.error;
  const orderIds = (orders.data || []).map((order) => String(order.id));
  const deliveryRequests = await admin.from("third_party_delivery_requests")
    .select("order_id,customer_id,vendor_id,customer_notes,status,accepted_at,code_expires_at,code_issued_count,delivered_at,created_at,updated_at")
    .in("order_id", orderIds);
  const deliveryMigrationMissing = Boolean(deliveryRequests.error && (
    deliveryRequests.error.code === "42P01" ||
    deliveryRequests.error.code === "PGRST205" ||
    /third_party_delivery_requests.*(does not exist|not found)|could not find the table .*third_party_delivery_requests/i.test(deliveryRequests.error.message || "")
  ));
  if (deliveryRequests.error && !deliveryMigrationMissing) throw deliveryRequests.error;

  let staff: unknown[] = [];
  let assignments: Array<{ delivery_staff_id?: unknown;[key: string]: unknown }> = [];
  if (role === "vendor" && profile.vendor_id) {
    const [staffResult, assignmentResult] = await Promise.all([
      admin.from("vendor_delivery_staff").select("id,vendor_id,full_name,phone,active,created_at,updated_at").eq("vendor_id", profile.vendor_id).order("created_at"),
      admin.from("delivery_assignments").select("id,order_id,vendor_id,delivery_staff_id,assigned_at,completed_at").eq("vendor_id", profile.vendor_id),
    ]);
    if (staffResult.error) throw staffResult.error;
    if (assignmentResult.error) throw assignmentResult.error;
    staff = staffResult.data || [];
    assignments = assignmentResult.data || [];
  } else if (role === "customer" && orders.data?.length) {
    const customerOrderIds = orders.data.map((order) => String(order.id));
    const assignmentResult = await admin.from("delivery_assignments")
      .select("id,order_id,vendor_id,delivery_staff_id,assigned_at,completed_at")
      .in("order_id", customerOrderIds);
    if (assignmentResult.error) throw assignmentResult.error;
    assignments = assignmentResult.data || [];
    const assignedStaffIds = [...new Set(assignments.map((assignment) => String(assignment.delivery_staff_id)))];
    if (assignedStaffIds.length) {
      const staffResult = await admin.from("vendor_delivery_staff")
        .select("id,vendor_id,full_name,phone,active")
        .in("id", assignedStaffIds);
      if (staffResult.error) throw staffResult.error;
      staff = staffResult.data || [];
    }
  } else if (role === "operations" || role === "admin") {
    const [staffResult, assignmentResult] = await Promise.all([
      admin.from("vendor_delivery_staff").select("id,vendor_id,full_name,phone,active,created_at,updated_at").order("created_at"),
      admin.from("delivery_assignments").select("id,order_id,vendor_id,delivery_staff_id,assigned_at,completed_at"),
    ]);
    if (!staffResult.error) staff = staffResult.data || [];
    if (!assignmentResult.error) assignments = assignmentResult.data || [];
  }
  let cart: Record<string, unknown> | null = null;
  let cartItems: Array<Record<string, unknown>> = [];
  if (role === "customer") {
    const draft = await draftCartForCustomer(admin, profile.id);
    cart = draft.cart;
    cartItems = draft.items;
  }
  let deliverySlots: unknown[] = [];
  try {
    const slotsQuery = admin.from("vendor_delivery_slots")
      .select("id,vendor_id,slot_name,start_time,end_time,is_active,created_at,updated_at")
      .order("start_time");
    if (role === "vendor" && profile.vendor_id) {
      slotsQuery.eq("vendor_id", profile.vendor_id);
    } else if (role === "customer") {
      slotsQuery.eq("is_active", true);
    }
    const slotsResult = await slotsQuery;
    if (!slotsResult.error) {
      deliverySlots = slotsResult.data || [];
    }
  } catch {
    deliverySlots = [];
  }

  let returnedOrders = orders.data || [];
  if (role === "vendor") {
    const today = new Date().toISOString().slice(0, 10);
    const nonActiveScheduleIds = new Set(
      (schedules.data || [])
        .filter((s: { status?: string }) => s.status === "paused" || s.status === "closed")
        .map((s: { id: unknown }) => String(s.id))
    );
    returnedOrders = returnedOrders.filter((order) => {
      // Paused and closed schedules must not appear in vendor upcoming orders
      if (order.schedule_id && nonActiveScheduleIds.has(String(order.schedule_id))) {
        return false;
      }
      const pmts = Array.isArray(order.payments) ? order.payments : [];
      const isPaid = pmts.some((p: { status?: string }) => ["paid", "captured", "success"].includes(String(p.status || "").toLowerCase()));
      const isFoodDrop = pmts.some((p: { provider?: string }) => p.provider === "food_drop_pickup");
      if (!isPaid && !isFoodDrop) return false;
      const st = String(order.status || "").toLowerCase();
      if (st === "awaiting_payment" || st === "payment_failed" || st === "expired") return false;
      if (order.scheduled_date && order.scheduled_date < today && !isPaid) return false;
      return true;
    });
  }

  return { orders: returnedOrders, schedules: schedules.data || [], staff, assignments, cart, cartItems,
    thirdPartyDeliveries: deliveryRequests.data || [],
    thirdPartyDeliveryAvailable: !deliveryMigrationMissing,
    deliverySlots,
  };
}

export async function GET(request: Request) {
  const ctx = await identity(request);
  if (!ctx) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  try {
    return NextResponse.json(await commerceSnapshot(ctx));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Commerce data is unavailable." }, { status: 500 });
  }
}

/**
 * Whether a Food Drop can be bought right now. The drop's own start and end times (set by the database when the drop is
 * created: 12 PM to 6 PM IST) are the only window; the database repeats this check atomically when the stock is taken.
 * While a basket is only being saved (isCartSync) the remaining stock is not enforced yet, because it is checked again at payment.
 */
function isFoodDropAvailable(drop: Record<string, unknown> | undefined, quantity: number, now: number = Date.now(), isCartSync: boolean = false): boolean {
  if (!drop || drop.status !== "active") return false;
  if (!Number.isInteger(quantity) || quantity <= 0) return false;
  if (!isCartSync && Number(drop.remaining_quantity || 0) < quantity) return false;
  const start = new Date(String(drop.starts_at || 0)).getTime();
  const end = new Date(String(drop.ends_at || 0)).getTime();
  return Number.isFinite(start) && Number.isFinite(end) && now >= start && now < end;
}

export async function POST(request: Request) {
  const ctx = await identity(request);
  if (!ctx) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const body = await request.json() as Record<string, unknown>;
  const action = String(body.action || "");
  const { admin, profile } = ctx;
  try {
    if (action === "claim_food_drop") {
      const dropId = String(body.dropId || "");
      const quantity = Math.max(1, Math.floor(Number(body.quantity || 1)));
      const { data: drop, error: fetchErr } = await admin.from("food_drops").select("id,vendor_id,product_id,title,drop_price,remaining_quantity,starts_at,ends_at,status").eq("id", dropId).maybeSingle();
      if (fetchErr || !drop) return NextResponse.json({ error: "Food Drop not found." }, { status: 404 });
      if (drop.status !== "active") return NextResponse.json({ error: "This Food Drop is no longer active." }, { status: 409 });
      if (Number(drop.remaining_quantity || 0) < quantity) {
        return NextResponse.json({ error: `Only ${drop.remaining_quantity} pack(s) remaining.` }, { status: 409 });
      }

      const start = new Date(String(drop.starts_at || 0));
      const istStart = new Date(start.getTime() + 330 * 60_000);
      let newStartsAt = drop.starts_at;
      let newEndsAt = drop.ends_at;
      if (istStart.getUTCHours() >= 18) {
        const correctedStart = new Date(Date.UTC(istStart.getUTCFullYear(), istStart.getUTCMonth(), istStart.getUTCDate(), 12) - 330 * 60_000);
        const correctedEnd = new Date(correctedStart.getTime() + 6 * 60 * 60_000);
        newStartsAt = correctedStart.toISOString();
        newEndsAt = correctedEnd.toISOString();
      }

      const nextRemaining = Math.max(0, Number(drop.remaining_quantity || 0) - quantity);
      const updateResult = await admin.from("food_drops").update({
        remaining_quantity: nextRemaining,
        starts_at: newStartsAt,
        ends_at: newEndsAt,
        updated_at: new Date().toISOString(),
      }).eq("id", dropId);
      if (updateResult.error) throw updateResult.error;

      try {
        await admin.from("food_drop_claims").insert({
          drop_id: dropId,
          customer_id: profile.id,
          quantity,
          unit_price: Number(drop.drop_price || 0),
          total_price: Number(drop.drop_price || 0) * quantity,
        });
      } catch {}

      const ordNum = orderNumber();
      const code = generateDeliveryVerificationCode();
      const dropPrice = Number(drop.drop_price || 0);
      const total = dropPrice * quantity;
      const today = new Date().toISOString().slice(0, 10);
      let createdOrderId: string | undefined;

      try {
        const insertedOrder = await admin.from("orders").insert({
          order_number: ordNum,
          customer_id: profile.id,
          vendor_id: drop.vendor_id,
          vendor_base_total: 0,
          markup_total: 0,
          tax_amount: 0,
          delivery_fee: 0,
          customer_total: total,
          delivery_address: "Store Self-Pickup",
          fulfilment_mode: "self_pickup",
          scheduled_date: today,
          scheduled_slot: "12:00 PM – 06:00 PM (Pickup)",
          status: "confirmed",
        }).select("id,order_number").single();

        if (insertedOrder.data) {
          createdOrderId = insertedOrder.data.id;
          await admin.from("order_items").insert({
            order_id: insertedOrder.data.id,
            product_name: `${drop.title} (Food Drop)`,
            quantity,
            unit: "packs",
            vendor_base_price: 0,
            markup_percent: 0,
            customer_price: dropPrice,
          });
          await admin.from("payments").insert({
            order_id: insertedOrder.data.id,
            customer_id: profile.id,
            amount: total,
            status: "paid",
            provider: "food_drop_pickup",
            provider_reference: `FOOD_DROP_CODE:${code}`,
          });
        }
      } catch (orderErr) {
        console.error("Order creation in claim_food_drop error:", orderErr);
      }

      return NextResponse.json({
        success: true,
        remainingQuantity: nextRemaining,
        dropId,
        orderId: createdOrderId,
        orderNumber: ordNum,
        verificationCode: code,
      });
    }
    if (action === "sync_cart") {
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const requested = Array.isArray(body.items) ? body.items.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")) : [];
      const boundedRequested = requested.slice(0, 100);
      const allowed = await serviceableProductsForCustomer(admin, profile.id);
      const requestedDrops = [...new Set(boundedRequested.map((item) => String(item.foodDropId || "")).filter(Boolean))];
      const dropQuery = requestedDrops.length
        ? await admin.from("food_drops").select("id,product_id,vendor_id,title,drop_price,remaining_quantity,starts_at,ends_at,status").in("id", requestedDrops)
        : { data: [], error: null };
      if (dropQuery.error) throw dropQuery.error;
      if (dropQuery.data && dropQuery.data.length > 0) {
        for (const drop of dropQuery.data) {
          const start = new Date(String(drop.starts_at || 0));
          const istStart = new Date(start.getTime() + 330 * 60_000);
          if (istStart.getUTCHours() >= 18) {
            const correctedStart = new Date(Date.UTC(istStart.getUTCFullYear(), istStart.getUTCMonth(), istStart.getUTCDate(), 12) - 330 * 60_000);
            const correctedEnd = new Date(correctedStart.getTime() + 6 * 60 * 60_000);
            void admin.from("food_drops").update({ starts_at: correctedStart.toISOString(), ends_at: correctedEnd.toISOString() }).eq("id", drop.id);
            drop.starts_at = correctedStart.toISOString();
            drop.ends_at = correctedEnd.toISOString();
          }
        }
      }
      const dropMap = new Map((dropQuery.data || []).map((drop) => [String(drop.id), drop as Record<string, unknown>]));
      const normalized: Array<{ productId: string; vendorId: string; quantity: number; unit: string; unitPrice: number; foodDropId?: string }> = [];
      for (const item of boundedRequested) {
        const productId = String(item.productId || item.menuItemId || "");
        const row = allowed.get(productId);
        const quantity = Math.max(0.001, Number(item.quantity || 1));
        const foodDropId = String(item.foodDropId || "");
        if (!Number.isFinite(quantity) || quantity <= 0) continue;
        if (foodDropId) {
          const drop = dropMap.get(foodDropId);
          if (!drop || String(drop.product_id) !== productId || !isFoodDropAvailable(drop, quantity, Date.now(), true)) {
            return NextResponse.json({ error: "This Food Drop is no longer available." }, { status: 409 });
          }
          const productResult = row
            ? { data: row, error: null }
            : await admin.from("vendor_menu_items").select("id,vendor_id,unit,active").eq("id", productId).maybeSingle();
          if (productResult.error) throw productResult.error;
          if (!productResult.data || productResult.data.active === false || String(productResult.data.vendor_id) !== String(drop.vendor_id)) {
            return NextResponse.json({ error: "The product in this Food Drop is no longer available." }, { status: 409 });
          }
          normalized.push({ productId, vendorId: String(drop.vendor_id), quantity, unit: String(productResult.data.unit || "pack"), unitPrice: Number(drop.drop_price), foodDropId });
          continue;
        }
        if (!row) continue;
        const stock = Number(row.stock_quantity || 0);
        if (stock <= 0) continue;
        normalized.push({ productId, vendorId: String(row.vendor_id), quantity: Math.min(quantity, stock), unit: String(row.unit || "pack"), unitPrice: Math.max(0, Number(row.customer_price || 0)) });
      }
      const draft = await draftCartForCustomer(admin, profile.id);
      let cartId = draft.cart?.id ? String(draft.cart.id) : "";
      if (!cartId) {
        const created = await admin.from("commerce_carts").insert({ customer_id: profile.id, status: "draft", created_by: String(body.createdBy || "customer") === "she_agent" ? "she_agent" : "customer" }).select("id").single();
        if (created.error) throw created.error;
        cartId = created.data.id;
      }
      const removed = await admin.from("commerce_cart_items").delete().eq("cart_id", cartId);
      if (removed.error) throw removed.error;
      if (normalized.length) {
        const added = await admin.from("commerce_cart_items").insert(normalized.map((item) => ({ cart_id: cartId, menu_item_id: item.productId, vendor_id: item.vendorId, quantity: item.quantity, unit: item.unit, unit_price: item.unitPrice, ...(item.foodDropId ? { food_drop_id: item.foodDropId } : {}) })));
        if (added.error) throw added.error;
      }
      await admin.from("commerce_carts").update({ updated_at: new Date().toISOString(), created_by: String(body.createdBy || "customer") === "she_agent" ? "she_agent" : "customer" }).eq("id", cartId);
      return NextResponse.json({ ok: true, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "checkout_cart") {
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const deliveryAddress = String(body.deliveryAddress || "").trim();
      if (!deliveryAddress) return NextResponse.json({ error: "Choose or enter a delivery address before checkout." }, { status: 400 });
      const requestedMode = String(body.mode || "Vendor delivery");
      const isThirdParty = fulfilment(requestedMode) === "third_party_delivery";
      const customerNotes = String(body.deliveryInstructions || "").trim();
      if (isThirdParty && (!customerNotes || customerNotes.length > 1000)) {
        return NextResponse.json({ error: "Enter delivery instructions (up to 1,000 characters) for third-party delivery." }, { status: 400 });
      }
      const draft = await draftCartForCustomer(admin, profile.id);
      const cartId = draft.cart?.id ? String(draft.cart.id) : "";
      if (!cartId || !draft.items.length) return NextResponse.json({ error: "Your cart is empty." }, { status: 409 });
      const productIds = [...new Set(draft.items.map((item) => String(item.menu_item_id)))];
      const products = await admin.from("vendor_menu_items").select("id,vendor_id,name,unit,vendor_base_price,active,stock_quantity").in("id", productIds);
      if (products.error) throw products.error;
      const productMap = new Map((products.data || []).map((item) => [String(item.id), item]));
      const dropIds = [...new Set(draft.items.map((item) => String(item.food_drop_id || "")).filter(Boolean))];
      const drops = dropIds.length
        ? await admin.from("food_drops").select("id,product_id,vendor_id,title,drop_price,original_price,remaining_quantity,starts_at,ends_at,status").in("id", dropIds)
        : { data: [], error: null };
      if (drops.error) throw drops.error;
      if (drops.data && drops.data.length > 0) {
        for (const drop of drops.data) {
          const start = new Date(String(drop.starts_at || 0));
          const istStart = new Date(start.getTime() + 330 * 60_000);
          if (istStart.getUTCHours() >= 18) {
            const correctedStart = new Date(Date.UTC(istStart.getUTCFullYear(), istStart.getUTCMonth(), istStart.getUTCDate(), 12) - 330 * 60_000);
            const correctedEnd = new Date(correctedStart.getTime() + 6 * 60 * 60_000);
            void admin.from("food_drops").update({ starts_at: correctedStart.toISOString(), ends_at: correctedEnd.toISOString() }).eq("id", drop.id);
            drop.starts_at = correctedStart.toISOString();
            drop.ends_at = correctedEnd.toISOString();
          }
        }
      }
      const dropMap = new Map((drops.data || []).map((drop) => [String(drop.id), drop]));
      const grouped = new Map<string, Array<Record<string, unknown>>>();
      for (const item of draft.items) {
        const product = productMap.get(String(item.menu_item_id));
        const foodDropId = String(item.food_drop_id || "");
        const drop = foodDropId ? dropMap.get(foodDropId) : undefined;
        if (!product || !product.active) continue;
        if (foodDropId) {
          if (!drop || String(drop.product_id) !== String(product.id) || String(drop.vendor_id) !== String(product.vendor_id)
            || !isFoodDropAvailable(drop, Number(item.quantity), Date.now(), false)) {
            return NextResponse.json({ error: "A Food Drop in your cart is no longer available." }, { status: 409 });
          }
        } else if (Number(product.stock_quantity || 0) <= 0) continue;
        const list = grouped.get(String(product.vendor_id)) || [];
        list.push({ ...item, product, drop });
        grouped.set(String(product.vendor_id), list);
      }
      if (!grouped.size) return NextResponse.json({ error: "The items in your cart are no longer available." }, { status: 409 });
      const containsFoodDrop = draft.items.some((item) => Boolean(item.food_drop_id));
      const scheduledDate = String(body.scheduledDate || (containsFoodDrop ? new Date().toISOString().slice(0, 10) : addDays(new Date().toISOString().slice(0, 10), 1)));
      const isAllowedDate = containsFoodDrop
        ? (/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate) && scheduledDate >= new Date().toISOString().slice(0, 10))
        : isFutureDate(scheduledDate);
      if (!isAllowedDate) return NextResponse.json({ error: containsFoodDrop ? "Choose today or a future delivery date." : "Choose a delivery date after today." }, { status: 400 });
      if (!withinOrderWindow(scheduledDate)) return NextResponse.json({ error: `Choose a delivery date within the next ${ORDER_WINDOW_DAYS} days.` }, { status: 400 });
      const scheduledSlot = String(body.slot || "07:00–08:00 AM");
      const vendorFulfilments = new Map<string, string>();
      for (const vendorId of grouped.keys()) {
        const vendor = await admin.from("vendors").select("delivery_enabled,pickup_enabled").eq("id", vendorId).maybeSingle();
        const mode = resolveFulfilmentMode(vendor.data, requestedMode);
        if (!mode) return NextResponse.json({ error: "This vendor does not currently support delivery or pickup." }, { status: 409 });
        vendorFulfilments.set(vendorId, mode);
      }
      const foodDropItems = [...grouped.values()].flat().filter((item) => Boolean(item.food_drop_id));
      if (foodDropItems.length) {
        const claims = await ctx.caller.rpc("claim_food_drops", {
          p_drop_ids: foodDropItems.map((item) => String(item.food_drop_id)),
          p_quantities: foodDropItems.map((item) => Number(item.quantity)),
        });
        if (claims.error) return NextResponse.json({ error: claims.error.message || "Food Drops could not be reserved." }, { status: 409 });
      }
      const orderIds: string[] = [];
      for (const [vendorId, items] of grouped.entries()) {
        const isFoodDrop = items.some((item) => Boolean(item.food_drop_id));
        const fulfilmentMode = isFoodDrop ? "self_pickup" : vendorFulfilments.get(vendorId);
        if (!fulfilmentMode) return NextResponse.json({ error: "This vendor's fulfilment settings could not be loaded." }, { status: 409 });

        const customerCoords = await loadCustomerCoords(admin, profile.id, { latitude: body.customerLatitude, longitude: body.customerLongitude });
        const terms = await loadVendorBillingTerms(admin, vendorId);

        let vendorBaseTotal = 0;
        const orderItems = items.map((item) => {
          const product = item.product as Record<string, unknown>;
          const drop = item.drop as Record<string, unknown> | undefined;
          const quantity = Math.max(0.001, Number(item.quantity || 1));
          const base = Math.max(0, Number(product.vendor_base_price || 0));
          const price = drop ? Math.max(0, Number(drop.drop_price)) : Math.max(0, Number(item.unit_price ?? base));
          vendorBaseTotal += base * quantity;
          return { product_name: drop ? `${String(drop.title)} — ${String(product.name || "Product")}` : String(product.name || "Product"), quantity, unit: String(item.unit || product.unit || "pack"), vendor_base_price: base, markup_percent: base > 0 ? Math.max(0, ((price / base) - 1) * 100) : 0, customer_price: price };
        });

        const billing = calculateBillingSummary({
          items: orderItems.map((item) => ({
            name: item.product_name,
            price: item.customer_price,
            quantity: item.quantity,
          })),
          mode: fulfilmentMode,
          customerCoords,
          vendorCoords: { latitude: terms.latitude, longitude: terms.longitude },
          serviceRadiusKm: terms.radiusKm,
          vendorCustomFee: terms.deliveryFeeOverride,
          gstMode: terms.gstMode,
          vendorCategory: terms.category,
          vendorPlan: terms.plan,
          commissionPercentOverride: terms.commissionPercent,
        });

        if (!billing.isWithinRadius && fulfilmentMode === "vendor_delivery") {
          return NextResponse.json({ error: billing.warningMessage || "Delivery address is beyond the vendor's service radius." }, { status: 400 });
        }

        const baseOrder = {
          order_number: orderNumber(),
          customer_id: profile.id,
          vendor_id: vendorId,
          vendor_base_total: vendorBaseTotal,
          markup_total: Math.max(0, billing.subtotal - vendorBaseTotal),
          tax_amount: billing.gstAmount,
          delivery_fee: billing.deliveryFee,
          customer_total: billing.totalAmount,
          delivery_address: deliveryAddress,
          fulfilment_mode: fulfilmentMode,
          scheduled_date: scheduledDate,
          scheduled_slot: scheduledSlot,
          status: "awaiting_payment",
        };
        // The bill breakdown, commission and invoice type are stored when the database has those columns (V9_22). Without
        // them the order is still created with its totals, so checkout never breaks on a missing migration.
        const breakdown = {
          subtotal: billing.subtotal, gst_amount: billing.gstAmount, gst_rate: billing.gstRate, delivery_distance: billing.deliveryDistanceKm,
          commission_percent: billing.commissionPercent, commission_amount: billing.commissionAmount, vendor_payout: billing.vendorPayout,
          invoice_type: billing.invoiceType, gst_mode: billing.gstMode, discount_amount: billing.discountAmount, total_amount: billing.totalAmount, currency: billing.currency,
        };
        const isStatusEnumError = (e: { code?: string; message?: string; details?: string } | null | undefined) =>
          Boolean(e && (
            e.code === "22P02" ||
            /invalid input value for enum/i.test(e.message || "") ||
            /invalid input syntax for type .*order_status/i.test(e.message || "") ||
            /order_status/i.test(e.message || "") ||
            /order_status/i.test(e.details || "")
          ));
        const isMissingCol = (e: { code?: string; message?: string } | null | undefined) =>
          Boolean(e && (e.code === "42703" || e.code === "PGRST204" || /column .* (does not exist|of relation)|schema cache/i.test(e.message || "")));

        let inserted = await admin.from("orders").insert({ ...baseOrder, ...breakdown }).select("id,order_number").single();
        if (inserted.error && isStatusEnumError(inserted.error)) {
          baseOrder.status = "awarded";
          inserted = await admin.from("orders").insert({ ...baseOrder, ...breakdown }).select("id,order_number").single();
        }
        if (inserted.error && isMissingCol(inserted.error)) {
          inserted = await admin.from("orders").insert(baseOrder).select("id,order_number").single();
          if (inserted.error && isStatusEnumError(inserted.error)) {
            baseOrder.status = "awarded";
            inserted = await admin.from("orders").insert(baseOrder).select("id,order_number").single();
          }
        }
        if (inserted.error && isStatusEnumError(inserted.error) && baseOrder.status === "awaiting_payment") {
          baseOrder.status = "awarded";
          inserted = await admin.from("orders").insert(baseOrder).select("id,order_number").single();
        }
        if (inserted.error) throw inserted.error;
        orderIds.push(inserted.data.id);
        if (fulfilmentMode === "third_party_delivery") {
          const requestInsert = await admin.from("third_party_delivery_requests").insert({
            order_id: inserted.data.id, customer_id: profile.id, vendor_id: vendorId, customer_notes: customerNotes,
          });
          if (requestInsert.error) throw requestInsert.error;
        }
        const itemInsert = await admin.from("order_items").insert(orderItems.map((item) => ({ order_id: inserted.data.id, ...item })));
        if (itemInsert.error) throw itemInsert.error;
          const payment = await admin.from("payments").insert({ order_id: inserted.data.id, customer_id: profile.id, amount: billing.totalAmount, status: "pending", provider: "checkout" });
          if (payment.error) throw payment.error;
          await admin.from("notifications").insert({ recipient_id: profile.id, kind: "payment", title: "Complete payment", body: `${inserted.data.order_number} is ready for payment.`, entity_type: "order", entity_id: inserted.data.id });
      }
      await admin.from("commerce_carts").update({ status: "converted", updated_at: new Date().toISOString() }).eq("id", cartId).eq("customer_id", profile.id);
      return NextResponse.json({ ok: true, orderIds, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "create_schedule") {
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const productId = String(body.productId || "");
      const { data: product, error: productError } = await admin.from("vendor_menu_items").select("id,vendor_id,name,unit,vendor_base_price,active,stock_quantity").eq("id", productId).maybeSingle();
      if (productError || !product || !product.active || Number(product.stock_quantity) <= 0) return NextResponse.json({ error: "This product is no longer available." }, { status: 409 });
      const vendorRow = await admin.from("vendors").select("delivery_enabled,pickup_enabled").eq("id", product.vendor_id).maybeSingle();
      const fulfilmentMode = resolveFulfilmentMode(vendorRow.data, String(body.mode || "Vendor delivery"));
      if (!fulfilmentMode) return NextResponse.json({ error: "This vendor does not currently support delivery or pickup." }, { status: 409 });
      const requestedRecurrence = recurrence(String(body.recurrence || "once"));
      const customerNotes = String(body.deliveryInstructions || "").trim();
      if (fulfilmentMode === "third_party_delivery" && requestedRecurrence !== "once") {
        return NextResponse.json({ error: "Third-party delivery is available for one-time plans only." }, { status: 400 });
      }
      if (fulfilmentMode === "third_party_delivery" && (!customerNotes || customerNotes.length > 1000)) {
        return NextResponse.json({ error: "Enter delivery instructions (up to 1,000 characters) for third-party delivery." }, { status: 400 });
      }
      const quantity = Math.max(0.001, Number(body.quantity || 1));
      const startDate = String(body.startDate || "");
      const endDate = body.endDate ? String(body.endDate) : "";
      if (!isFutureDate(startDate)) return NextResponse.json({ error: "Choose a first delivery date after today." }, { status: 400 });
      if (!withinOrderWindow(startDate)) return NextResponse.json({ error: `The first delivery can be at most ${ORDER_WINDOW_DAYS} days from today.` }, { status: 400 });
      if (endDate && (!isFutureDate(endDate) || endDate < startDate)) return NextResponse.json({ error: "Choose an end date on or after the first delivery date." }, { status: 400 });
      // The subscription is priced on the server, delivery by delivery, exactly like a cart order: product price (a home-food plan has
      // its own price per weekday), plus GST, plus the delivery fee. The browser's prices are never used.
      const weekdayNumbers: number[] = Array.isArray(body.weekdays) ? body.weekdays.map((d) => weekdayMap[String(d)]).filter((n) => Number.isInteger(n)) : [];
      const priced = await priceSchedule(admin, { customerId: profile.id, vendorId: product.vendor_id, menuItem: { id: product.id, name: product.name, vendor_base_price: Number(product.vendor_base_price) }, quantity, fulfilmentMode, dates: scheduleDates({ start_date: startDate, end_date: endDate || null, recurrence: requestedRecurrence, weekdays: weekdayNumbers }) });
      if (priced.isPlan && (!priced.deliveries.length || priced.deliveries[0].date !== startDate)) return NextResponse.json({ error: "The kitchen is not cooking on that day. Choose a day shown on its weekly menu." }, { status: 409 });
      if (!priced.deliveries.length) return NextResponse.json({ error: "This schedule has no delivery dates." }, { status: 400 });
      if (!priced.withinRadius && fulfilmentMode === "vendor_delivery") return NextResponse.json({ error: priced.warning || "Your delivery address is beyond this vendor's delivery radius." }, { status: 400 });
      const firstDelivery = priced.deliveries[0];
      let scheduleInsert = await admin.from("product_schedules").insert({
        customer_id: profile.id, vendor_id: product.vendor_id, menu_item_id: product.id,
        start_date: startDate, end_date: endDate || null,
        recurrence: requestedRecurrence,
        weekdays: weekdayNumbers,
        scheduled_slot: String(body.slot || "Vendor to confirm"), quantity, unit: String(body.unit || product.unit),
        fulfilment_mode: fulfilmentMode, status: "awaiting_payment",
        whatsapp_reminder_enabled: fulfilmentMode === "third_party_delivery" ? false : body.whatsappReminder !== false,
      }).select("id").single();
      if (scheduleInsert.error && (scheduleInsert.error.code === "23514" || /violates check constraint/i.test(scheduleInsert.error.message || ""))) {
        scheduleInsert = await admin.from("product_schedules").insert({
          customer_id: profile.id, vendor_id: product.vendor_id, menu_item_id: product.id,
          start_date: startDate, end_date: endDate || null,
          recurrence: requestedRecurrence,
          weekdays: weekdayNumbers,
          scheduled_slot: String(body.slot || "Vendor to confirm"), quantity, unit: String(body.unit || product.unit),
          fulfilment_mode: fulfilmentMode, status: "active",
          whatsapp_reminder_enabled: fulfilmentMode === "third_party_delivery" ? false : body.whatsappReminder !== false,
        }).select("id").single();
      }
      if (scheduleInsert.error) throw scheduleInsert.error;
      const orderInsert = await insertOrderWithBilling(admin, {
        order_number: orderNumber(), schedule_id: scheduleInsert.data.id, customer_id: profile.id, vendor_id: product.vendor_id,
        fulfilment_mode: fulfilmentMode, scheduled_date: startDate,
        scheduled_slot: String(body.slot || "Vendor to confirm"), status: "awaiting_payment",
      }, firstDelivery);
      if (orderInsert.error) throw orderInsert.error;
      if (fulfilmentMode === "third_party_delivery") {
        const requestInsert = await admin.from("third_party_delivery_requests").insert({
          order_id: orderInsert.data.id, customer_id: profile.id, vendor_id: String(product.vendor_id), customer_notes: customerNotes,
        });
        if (requestInsert.error) throw requestInsert.error;
      }
      const itemInsert = await admin.from("order_items").insert({
        order_id: orderInsert.data.id, product_name: firstDelivery.label || product.name, quantity, unit: String(body.unit || product.unit),
        vendor_base_price: firstDelivery.baseUnit, markup_percent: firstDelivery.baseUnit > 0 ? Math.max(0, ((firstDelivery.customerUnit / firstDelivery.baseUnit) - 1) * 100) : 0,
        customer_price: firstDelivery.customerUnit,
      });
      if (itemInsert.error) throw itemInsert.error;
      await admin.from("payments").insert({ order_id: orderInsert.data.id, customer_id: profile.id, amount: priced.total, status: "pending", provider: "checkout" });
      await admin.from("notifications").insert({ recipient_id: profile.id, kind: "payment", title: "Complete payment", body: `${product.name} is reserved for ${startDate}. Complete payment to send the order to the vendor.`, entity_type: "order", entity_id: orderInsert.data.id });
      await admin.from("communication_outbox").insert({ recipient_id: profile.id, channel: "in_app", template_key: "payment_reminder", payload: { orderId: orderInsert.data.id, orderNumber: orderInsert.data.order_number }, scheduled_for: new Date(Date.now() + 30 * 60 * 1000).toISOString() });
      return NextResponse.json({ ok: true, scheduleId: scheduleInsert.data.id, orderId: orderInsert.data.id, orderNumber: orderInsert.data.order_number });
    }

    if (action === "mark_paid") {
      if (process.env.NEXT_PUBLIC_DEMO_MODE === "false") {
        if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
          return NextResponse.json({ error: "Direct payment marking is disabled in live mode when Razorpay is configured. Complete checkout via Razorpay." }, { status: 403 });
        }
      }
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const { data: order } = await admin.from("orders").select("id,order_number,schedule_id,customer_id,vendor_id,customer_total,scheduled_date,scheduled_slot,fulfilment_mode,vendor_base_total,markup_total,tax_amount,delivery_fee,order_items(product_name,quantity,unit,vendor_base_price,markup_percent,customer_price),product_schedules(start_date,end_date,recurrence,weekdays)").eq("id", orderId).eq("customer_id", profile.id).maybeSingle();
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      const rawSchedule = Array.isArray(order.product_schedules) ? order.product_schedules[0] : order.product_schedules;
      if (order.fulfilment_mode === "third_party_delivery" && rawSchedule && String(rawSchedule.recurrence) !== "once") {
        return NextResponse.json({ error: "Third-party delivery is available for one-time plans only." }, { status: 400 });
      }
      const updated = await admin.from("payments").update({ status: "paid", provider: String(body.method || "checkout").toLowerCase(), provider_reference: String(body.reference || `SIM-${Date.now()}`), updated_at: new Date().toISOString() }).eq("order_id", order.id).eq("customer_id", profile.id);
      if (updated.error) throw updated.error;

      const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "sheplates-order-verification-secret";
      const isThirdParty = String(order.fulfilment_mode || "").toLowerCase().includes("third_party");
      let orderUpdatePayload: Record<string, unknown> = { status: "confirmed", updated_at: new Date().toISOString() };
      if (!isThirdParty && secret) {
        try {
          const code = generateOrderVerificationCode();
          const codeHash = hashOrderVerificationCode(order.id, code, secret);
          const codeEncrypted = encryptOrderVerificationCode(order.id, code, secret);
          orderUpdatePayload = {
            ...orderUpdatePayload,
            verification_code_hash: codeHash,
            verification_code_encrypted: codeEncrypted,
            verification_attempts: 0,
          };
        } catch (codeErr) {
          console.error("Verification code generation error in mark_paid:", codeErr);
        }
      }

      let orderUpdate = await admin.from("orders").update(orderUpdatePayload).eq("id", order.id);
      if (orderUpdate.error && /verification_code/i.test(orderUpdate.error.message || "")) {
        orderUpdate = await admin.from("orders").update({ status: "confirmed", updated_at: new Date().toISOString() }).eq("id", order.id);
      }
      if (orderUpdate.error) throw orderUpdate.error;
      if (order.schedule_id) await admin.from("product_schedules").update({ status: "active", updated_at: new Date().toISOString() }).eq("id", order.schedule_id).eq("status", "awaiting_payment");
      const dates = rawSchedule ? scheduleDates(rawSchedule as { start_date: string; end_date?: string | null; recurrence: string; weekdays?: number[] | null }) : [String(order.scheduled_date)];
      const firstItem = Array.isArray(order.order_items) ? order.order_items[0] : order.order_items;
      const remainingDates = dates.filter((date) => date !== String(order.scheduled_date));
      for (const date of remainingDates) {
        const duplicate = await admin.from("orders").select("id").eq("schedule_id", order.schedule_id).eq("scheduled_date", date).maybeSingle();
        if (duplicate.data?.id) continue;
        const created = await admin.from("orders").insert({
          order_number: orderNumber(), schedule_id: order.schedule_id, customer_id: order.customer_id, vendor_id: order.vendor_id,
          vendor_base_total: Number(order.vendor_base_total || 0), markup_total: Number(order.markup_total || 0), tax_amount: Number(order.tax_amount || 0), delivery_fee: Number(order.delivery_fee || 0),
          customer_total: Number(order.customer_total || 0), fulfilment_mode: order.fulfilment_mode, scheduled_date: date, scheduled_slot: order.scheduled_slot, status: "confirmed",
        }).select("id").single();
        if (created.error) throw created.error;
        if (!isThirdParty && secret && created.data?.id) {
          try {
            const sCode = generateOrderVerificationCode();
            const sHash = hashOrderVerificationCode(created.data.id, sCode, secret);
            const sEnc = encryptOrderVerificationCode(created.data.id, sCode, secret);
            await admin.from("orders").update({
              verification_code_hash: sHash,
              verification_code_encrypted: sEnc,
              verification_attempts: 0,
            }).eq("id", created.data.id);
          } catch {}
        }
        if (firstItem) {
          const item = firstItem as Record<string, unknown>;
          await admin.from("order_items").insert({ order_id: created.data.id, product_name: String(item.product_name || "Scheduled item"), quantity: Number(item.quantity || 1), unit: String(item.unit || "pack"), vendor_base_price: Number(item.vendor_base_price || 0), markup_percent: Number(item.markup_percent || 0), customer_price: Number(item.customer_price || 0) });
        }
        await admin.from("payments").insert({ order_id: created.data.id, customer_id: profile.id, amount: 0, status: "paid", provider: "schedule_prepaid", provider_reference: `COVERED-${order.id}` });
      }
      const { data: vendor } = await admin.from("vendors").select("owner_id,name").eq("id", order.vendor_id).maybeSingle();
      if (vendor?.owner_id) await admin.from("notifications").insert({ recipient_id: vendor.owner_id, kind: "new_order", title: "New paid order", body: `${order.order_number} is confirmed for ${order.scheduled_date}.`, entity_type: "order", entity_id: order.id });
      await admin.from("notifications").insert({ recipient_id: profile.id, kind: "payment", title: "Payment confirmed", body: `${order.order_number} is confirmed and has been sent to the vendor.`, entity_type: "order", entity_id: order.id });
      await admin.from("communication_outbox").update({ status: "cancelled" }).eq("recipient_id", profile.id).eq("template_key", "payment_reminder").contains("payload", { orderId: order.id }).eq("status", "queued");
      return NextResponse.json({ ok: true, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "accept_third_party_delivery") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const accepted = await ctx.caller.rpc("accept_third_party_delivery", { p_order_id: String(body.orderId || "") });
      if (accepted.error) throw accepted.error;
      const result = accepted.data as { ok?: boolean; error?: string; status?: string } | null;
      if (!result?.ok) {
        const messages: Record<string, { message: string; status: number }> = {
          unauthorized: { message: "Vendor access required.", status: 403 },
          not_found: { message: "Third-party delivery request not found for this store.", status: 404 },
          payment_required: { message: "The customer must complete payment before this request can be accepted.", status: 409 },
          not_pending: { message: "This delivery request can no longer be accepted.", status: 409 },
        };
        const failure = messages[String(result?.error || "")] || { message: "The delivery request could not be accepted.", status: 409 };
        return NextResponse.json({ error: failure.message }, { status: failure.status });
      }
      return NextResponse.json({ ok: true, status: "accepted" });
    }

    if (action === "issue_third_party_delivery_code") {
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!secret) return NextResponse.json({ error: "Secure code service is unavailable." }, { status: 503 });
      const code = generateDeliveryVerificationCode();
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const issued = await ctx.caller.rpc("issue_third_party_delivery_code", {
        p_order_id: orderId,
        p_code_hash: hashDeliveryVerificationCode(orderId, code, secret),
        p_code_expires_at: expiresAt,
      });
      if (issued.error) throw issued.error;
      const result = issued.data as { ok?: boolean; error?: string } | null;
      if (!result?.ok) {
        const messages: Record<string, { message: string; status: number }> = {
          unauthorized: { message: "Customer access required.", status: 403 },
          not_found: { message: "Third-party delivery request not found.", status: 404 },
          not_accepted: { message: "Wait for the vendor to accept this delivery request before requesting a code.", status: 409 },
          attempt_limit: { message: "This delivery request has reached its verification-attempt limit.", status: 429 },
          issue_limit: { message: "This delivery request has reached its code-issue limit.", status: 429 },
          invalid_code_request: { message: "A secure code could not be issued. Please try again.", status: 400 },
        };
        const failure = messages[String(result?.error || "")] || { message: "A delivery code could not be issued.", status: 409 };
        return NextResponse.json({ error: failure.message }, { status: failure.status });
      }
      return NextResponse.json({ ok: true, code, expiresAt });
    }

    if (action === "verify_third_party_delivery_code") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const code = String(body.code || "").trim();
      if (!/^\d{6}$/.test(code)) return NextResponse.json({ error: "Enter the six-digit customer handover code." }, { status: 400 });
      const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!secret) return NextResponse.json({ error: "Secure code service is unavailable." }, { status: 503 });
      const verified = await ctx.caller.rpc("verify_third_party_delivery_code", {
        p_order_id: orderId,
        p_code_hash: hashDeliveryVerificationCode(orderId, code, secret),
      });
      if (verified.error) throw verified.error;
      const result = verified.data as { ok?: boolean; error?: string; remaining_attempts?: number } | null;
      if (!result?.ok) {
        const messages: Record<string, { message: string; status: number }> = {
          unauthorized: { message: "Vendor access required.", status: 403 },
          not_found: { message: "Third-party delivery request not found for this store.", status: 404 },
          already_delivered: { message: "This order has already been delivered.", status: 409 },
          attempt_limit: { message: "Verification is locked after five incorrect attempts.", status: 429 },
          code_not_issued: { message: "The customer has not issued a delivery code yet.", status: 409 },
          expired: { message: "This delivery code has expired. Ask the customer to issue a new code.", status: 410 },
          invalid_code: { message: `The code is incorrect. ${result?.remaining_attempts ?? 0} attempt(s) remain.`, status: 400 },
        };
        const failure = messages[String(result?.error || "")] || { message: "The delivery code could not be verified.", status: 409 };
        return NextResponse.json({ error: failure.message }, { status: failure.status });
      }
      return NextResponse.json({ ok: true, status: "delivered" });
    }

    if (action === "notify_nutrition_review") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const productId = String(body.productId || "");
      const productName = String(body.productName || "Product").trim() || "Product";
      const reason = String(body.reason || "Nutrition is not yet verified.").slice(0, 500);
      const { data: product } = await admin.from("vendor_menu_items").select("id,vendor_id,name").eq("id", productId).eq("vendor_id", profile.vendor_id).maybeSingle();
      if (!product) return NextResponse.json({ error: "Product not found for this store." }, { status: 404 });
      // The status column is added by the v6.1 migration. Ignore the update error so a
      // missing migration never blocks the vendor from selling the product.
      await admin.from("vendor_menu_items").update({ nutrition_status: "pending_review", nutrition_note: reason, updated_at: new Date().toISOString() }).eq("id", productId).eq("vendor_id", profile.vendor_id);
      const { data: operators } = await admin.from("profiles").select("id").eq("role", "operations");
      const rows = (operators || []).map((operator) => ({
        recipient_id: operator.id, kind: "nutrition_review", title: "Nutrition review needed",
        body: `${productName} needs a nutrition review. ${reason}`, entity_type: "product", entity_id: productId,
      }));
      if (rows.length) {
        const notified = await admin.from("notifications").insert(rows);
        if (notified.error) throw notified.error;
      }
      return NextResponse.json({ ok: true, notified: rows.length });
    }


    if (action === "update_order_status") {
      const orderId = String(body.orderId || "");
      const statusMap: Record<string, string> = {
        Scheduled: "awarded",
        Confirmed: "confirmed",
        Preparing: "preparing",
        Ready: "ready",
        "Out for delivery": "out_for_delivery",
        "Ready for pickup": "ready_for_pickup",
        Completed: "completed",
        Delivered: "delivered",
        Cancelled: "cancelled",
      };
      const requestedStatus = String(body.status || "").trim();
      const nextStatus = statusMap[requestedStatus] || requestedStatus.toLowerCase().replace(/[ -]+/g, "_");

      if (nextStatus === "cancelled") {
        const { data: order } = await admin.from("orders").select("id,vendor_id,customer_id,order_number,fulfilment_mode,scheduled_date,status,payments(id,status,provider)").eq("id", orderId).maybeSingle();
        if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
        if (profile.role === "customer" && order.customer_id !== profile.id) {
          return NextResponse.json({ error: "Not authorised." }, { status: 403 });
        }
        if (profile.role === "vendor" && order.vendor_id !== profile.vendor_id) {
          return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
        }
        await admin.from("orders").update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("id", orderId);
        await admin.from("payments").update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("order_id", orderId).eq("status", "pending");
        await admin.from("communication_outbox").update({ status: "cancelled" }).eq("recipient_id", order.customer_id).eq("template_key", "payment_reminder").contains("payload", { orderId: order.id }).eq("status", "queued");
        return NextResponse.json({ ok: true, snapshot: await commerceSnapshot(ctx) });
      }

      if (!(["vendor", "operations", "admin"] as Role[]).includes(profile.role)) return NextResponse.json({ error: "Not authorised." }, { status: 403 });
      const allowedStatuses = new Set([
        "awarded",
        "confirmed",
        "preparing",
        "ready",
        "out_for_delivery",
        "ready_for_pickup",
        "completed",
        "delivered",
      ]);
      if (!allowedStatuses.has(nextStatus)) {
        return NextResponse.json({ error: "Cancellation and unsupported order statuses are disabled." }, { status: 400 });
      }
      const { data: order } = await admin.from("orders").select("id,vendor_id,customer_id,order_number,fulfilment_mode,scheduled_date,status,payments(id,status,provider)").eq("id", orderId).maybeSingle();
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      if (profile.role === "vendor" && order.vendor_id !== profile.vendor_id) return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
      const pmts = Array.isArray(order.payments) ? order.payments : [];
      const isPaid = pmts.some((p: { status?: string }) => ["paid", "captured", "success"].includes(String(p.status || "").toLowerCase()));
      const isFoodDrop = pmts.some((p: { provider?: string }) => p.provider === "food_drop_pickup");
      if (profile.role === "vendor" && !isPaid && !isFoodDrop) {
        return NextResponse.json({ error: "Cannot accept an order before payment is confirmed." }, { status: 403 });
      }
      if (order.fulfilment_mode === "third_party_delivery" && (nextStatus === "completed" || nextStatus === "delivered")) {
        return NextResponse.json({ error: "Third-party orders can only be marked delivered after the handover code is verified." }, { status: 409 });
      }
      if (!isFoodDrop && (nextStatus === "completed" || nextStatus === "delivered")) {
        if (profile.role === "vendor") {
          return NextResponse.json({
            error: "Orders can only be completed by verifying the customer's verification code.",
          }, { status: 409 });
        }
        if (profile.role === "operations" || profile.role === "admin") {
          return NextResponse.json({
            error: "Operations must use the override action with a mandatory reason to complete orders without a code.",
          }, { status: 409 });
        }
      }
      const deliveryStatuses = new Set(["preparing", "ready", "out_for_delivery", "ready_for_pickup", "completed", "delivered"]);
      if (deliveryStatuses.has(nextStatus) && order.scheduled_date && isFutureDate(order.scheduled_date)) {
        return NextResponse.json({ error: `This order is scheduled for ${order.scheduled_date}. Delivery actions are only allowed on or after the delivery date.` }, { status: 400 });
      }
      const updated = await admin.from("orders").update({ status: nextStatus, updated_at: new Date().toISOString() }).eq("id", orderId);
      if (updated.error) throw updated.error;

      let notifBody = `${order.order_number} is now ${String(body.status || "updated").toLowerCase()}.`;
      if (nextStatus === "ready_for_pickup") {
        notifBody = `${order.order_number} is ready for pickup. Show your pickup code at the store.`;
      } else if (nextStatus === "out_for_delivery") {
        notifBody = `${order.order_number} is out for delivery. Share your delivery code with the partner upon arrival.`;
      }

      await admin.from("notifications").insert({ recipient_id: order.customer_id, kind: "order", title: `Order ${String(body.status || "updated").toLowerCase()}`, body: notifBody, entity_type: "order", entity_id: orderId });
      return NextResponse.json({ ok: true });
    }

    if (action === "get_order_verification_code") {
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const { data: order, error: orderErr } = await admin
        .from("orders")
        .select("id,order_number,customer_id,fulfilment_mode,status,verification_code_hash,verification_code_encrypted,verification_locked_at")
        .eq("id", orderId)
        .eq("customer_id", profile.id)
        .maybeSingle();

      if (orderErr || !order) return NextResponse.json({ error: "Order not found." }, { status: 404 });

      const visible = isCodeVisibleToCustomer(order.status, order.fulfilment_mode);
      if (!visible) {
        return NextResponse.json({
          ok: true,
          visible: false,
          message: "Verification code is only visible during active pickup or delivery stages.",
        });
      }

      const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "sheplates-order-verification-secret";
      let encryptedCode = order.verification_code_encrypted;

      // Handle legacy orders in progress that didn't have a code generated at payment time
      if (!encryptedCode && secret) {
        try {
          const freshCode = generateOrderVerificationCode();
          const freshHash = hashOrderVerificationCode(order.id, freshCode, secret);
          encryptedCode = encryptOrderVerificationCode(order.id, freshCode, secret);
          await admin.from("orders").update({
            verification_code_hash: freshHash,
            verification_code_encrypted: encryptedCode,
            verification_attempts: 0,
            updated_at: new Date().toISOString(),
          }).eq("id", order.id);
        } catch (e) {
          console.error("Failed to generate fallback code for legacy order:", e);
        }
      }

      const decrypted = encryptedCode ? decryptOrderVerificationCode(order.id, encryptedCode, secret) : null;
      if (!decrypted) {
        return NextResponse.json({
          error: "Verification code could not be retrieved securely.",
        }, { status: 500 });
      }

      return NextResponse.json({
        ok: true,
        visible: true,
        code: decrypted,
        label: getCustomerCodeLabel(order.fulfilment_mode),
        status: order.status,
      });
    }

    if (action === "verify_order_verification_code" || action === "verify_pickup_code" || action === "verify_delivery_code") {
      if (!(["vendor", "operations", "admin"] as Role[]).includes(profile.role)) {
        return NextResponse.json({ error: "Authorised vendor or operations access required." }, { status: 403 });
      }
      const orderId = String(body.orderId || "");
      const rawCode = String(body.code || "").trim();
      if (!/^\d{6}$/.test(rawCode)) {
        return NextResponse.json({ error: "Enter the 6-digit verification code." }, { status: 400 });
      }

      const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "sheplates-order-verification-secret";
      const codeHash = hashOrderVerificationCode(orderId, rawCode, secret);

      // Try stored procedure first if migration was run
      try {
        const rpcRes = await ctx.caller.rpc("verify_order_verification_code", {
          p_order_id: orderId,
          p_code_hash: codeHash,
          p_actor_role: profile.role,
        });
        if (!rpcRes.error && rpcRes.data) {
          const data = rpcRes.data as { ok?: boolean; error?: string; remaining_attempts?: number; status?: string };
          if (data.ok) {
            return NextResponse.json({ ok: true, status: data.status });
          }
          if (data.error === "attempt_limit") {
            return NextResponse.json({ error: "Verification is locked after 5 failed attempts. Please contact Operations support.", locked: true, remainingAttempts: 0 }, { status: 429 });
          }
          if (data.error === "invalid_code") {
            return NextResponse.json({ error: `The code is incorrect. ${data.remaining_attempts ?? 0} attempt(s) remain.`, remainingAttempts: data.remaining_attempts ?? 0 }, { status: 400 });
          }
          if (data.error === "already_completed") {
            return NextResponse.json({ error: "This order has already been completed." }, { status: 409 });
          }
          if (data.error === "cancelled") {
            return NextResponse.json({ error: "This order was cancelled." }, { status: 409 });
          }
          if (data.error === "not_found") {
            return NextResponse.json({ error: "Order not found." }, { status: 404 });
          }
          if (data.error === "unauthorized") {
            return NextResponse.json({ error: "Not authorised to verify this order." }, { status: 403 });
          }
        }
      } catch {
        // Fallback to pure TS/Node verification
      }

      // JS fallback implementation
      const { data: order, error: fetchErr } = await admin
        .from("orders")
        .select("id,order_number,vendor_id,customer_id,fulfilment_mode,status,verification_code_hash,verification_attempts,verification_locked_at")
        .eq("id", orderId)
        .maybeSingle();

      if (fetchErr || !order) return NextResponse.json({ error: "Order not found." }, { status: 404 });

      if (profile.role === "vendor" && order.vendor_id !== profile.vendor_id) {
        return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
      }

      const st = String(order.status || "").toLowerCase();
      if (st === "completed" || st === "delivered") {
        return NextResponse.json({ error: "This order has already been completed." }, { status: 409 });
      }
      if (st === "cancelled") {
        return NextResponse.json({ error: "This order was cancelled." }, { status: 409 });
      }

      const currentAttempts = Number(order.verification_attempts || 0);
      if (currentAttempts >= 5 || order.verification_locked_at) {
        return NextResponse.json({ error: "Verification is locked after 5 failed attempts. Please contact Operations support.", locked: true, remainingAttempts: 0 }, { status: 429 });
      }

      const isMatch = verifyOrderVerificationCode(orderId, rawCode, order.verification_code_hash, secret);
      if (isMatch) {
        const isPickup = String(order.fulfilment_mode || "").toLowerCase().includes("pickup");
        const nextStatus = isPickup ? "completed" : "delivered";
        const verifiedAt = new Date().toISOString();

        await admin.from("orders").update({
          status: nextStatus,
          verified_at: verifiedAt,
          verification_attempts: 0,
          updated_at: verifiedAt,
        }).eq("id", orderId);

        // Notify customer
        await admin.from("notifications").insert({
          recipient_id: order.customer_id,
          kind: "order",
          title: isPickup ? "Order Picked Up" : "Order Delivered",
          body: `Order ${order.order_number} has been verified and marked ${nextStatus}.`,
          entity_type: "order",
          entity_id: orderId,
        });

        return NextResponse.json({ ok: true, status: nextStatus, verifiedAt });
      } else {
        const nextAttempts = currentAttempts + 1;
        const isLocked = nextAttempts >= 5;
        const updatePayload: Record<string, unknown> = {
          verification_attempts: nextAttempts,
          updated_at: new Date().toISOString(),
        };
        if (isLocked) {
          updatePayload.verification_locked_at = new Date().toISOString();
        }
        await admin.from("orders").update(updatePayload).eq("id", orderId);

        if (isLocked) {
          const { data: ops } = await admin.from("profiles").select("id").in("role", ["operations", "admin"]);
          if (ops?.length) {
            await admin.from("notifications").insert(
              ops.map((p) => ({
                recipient_id: p.id,
                kind: "security_alert",
                title: "Order Verification Locked",
                body: `Order ${order.order_number} locked after 5 failed code attempts. Requires Operations review.`,
                entity_type: "order",
                entity_id: orderId,
              }))
            );
          }
          return NextResponse.json({
            error: "Verification is locked after 5 failed attempts. Please contact Operations support.",
            locked: true,
            remainingAttempts: 0,
          }, { status: 429 });
        }

        return NextResponse.json({
          error: `The code is incorrect. ${5 - nextAttempts} attempt(s) remain.`,
          remainingAttempts: 5 - nextAttempts,
        }, { status: 400 });
      }
    }

    if (action === "operations_override_order_completion") {
      if (!(["operations", "admin"] as Role[]).includes(profile.role)) {
        return NextResponse.json({ error: "Only Operations or Admin can override order completion." }, { status: 403 });
      }
      const orderId = String(body.orderId || "");
      const reason = String(body.reason || "").trim();
      if (!reason || reason.length < 3) {
        return NextResponse.json({ error: "A valid reason (at least 3 characters) is required to override order completion." }, { status: 400 });
      }

      const { data: order, error: orderErr } = await admin
        .from("orders")
        .select("id,order_number,customer_id,fulfilment_mode,status")
        .eq("id", orderId)
        .maybeSingle();

      if (orderErr || !order) return NextResponse.json({ error: "Order not found." }, { status: 404 });

      const isPickup = String(order.fulfilment_mode || "").toLowerCase().includes("pickup");
      const nextStatus = isPickup ? "completed" : "delivered";
      const now = new Date().toISOString();

      const updatePayload: Record<string, unknown> = {
        status: nextStatus,
        verified_at: now,
        completed_via_override: true,
        override_reason: reason,
        override_by: profile.id,
        updated_at: now,
      };

      let updRes = await admin.from("orders").update(updatePayload).eq("id", orderId);
      if (updRes.error && /override|verified_at/i.test(updRes.error.message || "")) {
        delete updatePayload.completed_via_override;
        delete updatePayload.override_reason;
        delete updatePayload.override_by;
        delete updatePayload.verified_at;
        updRes = await admin.from("orders").update(updatePayload).eq("id", orderId);
      }
      if (updRes.error) throw updRes.error;

      try {
        await admin.from("audit_log").insert({
          actor_id: profile.id,
          action: "operations_override_completion",
          entity_type: "orders",
          entity_id: orderId,
          metadata: {
            order_number: order.order_number,
            reason,
            previous_status: order.status,
            new_status: nextStatus,
            fulfilment_mode: order.fulfilment_mode,
            actor_email: profile.email,
          },
        });
      } catch {
        try {
          await admin.from("audit_logs").insert({
            actor_id: profile.id,
            actor_role: profile.role,
            action: "operations_override_completion",
            entity_type: "orders",
            entity_id: orderId,
          });
        } catch {}
      }

      await admin.from("notifications").insert({
        recipient_id: order.customer_id,
        kind: "order",
        title: isPickup ? "Order Completed (Support Override)" : "Order Delivered (Support Override)",
        body: `Order ${order.order_number} has been completed by Operations support. Reason: ${reason}`,
        entity_type: "order",
        entity_id: orderId,
      });

      return NextResponse.json({ ok: true, status: nextStatus, completedViaOverride: true });
    }

    if (action === "reschedule_order") {
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const { data: order } = await admin.from("orders").select("id,customer_id,vendor_id,order_number").eq("id", orderId).eq("customer_id", profile.id).maybeSingle();
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      const newDate = String(body.date || "");
      if (!isFutureDate(newDate) || !withinOrderWindow(newDate)) return NextResponse.json({ error: `Choose a date from tomorrow up to ${ORDER_WINDOW_DAYS} days ahead.` }, { status: 400 });
      const updated = await admin.from("orders").update({ scheduled_date: String(body.date || ""), scheduled_slot: String(body.slot || ""), updated_at: new Date().toISOString() }).eq("id", orderId);
      if (updated.error) throw updated.error;
      const { data: vendor } = await admin.from("vendors").select("owner_id").eq("id", order.vendor_id).maybeSingle();
      if (vendor?.owner_id) await admin.from("notifications").insert({ recipient_id: vendor.owner_id, kind: "order", title: "Customer rescheduled order", body: `${order.order_number} moved to ${String(body.date || "")} · ${String(body.slot || "")}.`, entity_type: "order", entity_id: orderId });
      return NextResponse.json({ ok: true });
    }

    if (action === "pause_schedule") {
      const scheduleId = String(body.scheduleId || "");
      if (!scheduleId) return NextResponse.json({ error: "Schedule ID required." }, { status: 400 });
      const result = await pauseScheduleServer(admin, scheduleId, {
        id: profile.id,
        email: profile.email || "user@sheplates.internal",
        role: profile.role,
      });
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status || 400 });
      return NextResponse.json({ ok: true, scheduleId, status: "paused", pausedAt: result.pausedAt, resumeBy: result.resumeBy, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "resume_schedule") {
      const scheduleId = String(body.scheduleId || "");
      if (!scheduleId) return NextResponse.json({ error: "Schedule ID required." }, { status: 400 });
      const adminReason = body.reason ? String(body.reason) : undefined;
      const result = await resumeScheduleServer(admin, scheduleId, {
        id: profile.id,
        email: profile.email || "user@sheplates.internal",
        role: profile.role,
      }, adminReason);
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status || 400 });
      return NextResponse.json({ ok: true, scheduleId, status: "active", nextDeliveryDate: result.nextDeliveryDate, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "close_schedule") {
      const scheduleId = String(body.scheduleId || "");
      if (!scheduleId) return NextResponse.json({ error: "Schedule ID required." }, { status: 400 });
      const reason = String(body.reason || "Closed by user request");
      const result = await closeScheduleServer(admin, scheduleId, {
        id: profile.id,
        email: profile.email || "user@sheplates.internal",
        role: profile.role,
      }, reason);
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status || 400 });
      return NextResponse.json({ ok: true, scheduleId, status: "closed", snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "reopen_schedule") {
      if (!(["operations", "admin"] as Role[]).includes(profile.role)) {
        return NextResponse.json({ error: "Only operations and admins can reopen a closed schedule." }, { status: 403 });
      }
      const scheduleId = String(body.scheduleId || "");
      const reason = String(body.reason || "").trim();
      if (!scheduleId || !reason) {
        return NextResponse.json({ error: "Schedule ID and reason are required to reopen a closed schedule." }, { status: 400 });
      }
      const result = await resumeScheduleServer(admin, scheduleId, {
        id: profile.id,
        email: profile.email || "user@sheplates.internal",
        role: profile.role,
      }, reason);
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status || 400 });
      return NextResponse.json({ ok: true, scheduleId, status: "active", nextDeliveryDate: result.nextDeliveryDate, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "save_staff") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const staffId = body.staffId ? String(body.staffId) : "";
      if (!staffId) {
        const { data: vendorRow } = await admin.from("vendors").select("plan_id,vendor_plans(code)").eq("id", profile.vendor_id).maybeSingle();
        const planCode = extractPlanCode(vendorRow?.vendor_plans) || "crave";
        const { count: currentStaffCount } = await admin.from("vendor_delivery_staff").select("id", { count: "exact", head: true }).eq("vendor_id", profile.vendor_id);
        const planCheck = canAddDeliveryStaff(planCode || "crave", currentStaffCount ?? 0);
        if (!planCheck.allowed) return NextResponse.json({ error: planCheck.message }, { status: 403 });
      }
      const row = { vendor_id: profile.vendor_id, full_name: String(body.name || "").trim(), phone: String(body.phone || "").trim(), active: body.active !== false, updated_at: new Date().toISOString() };
      if (!row.full_name || !row.phone) return NextResponse.json({ error: "Name and phone are required." }, { status: 400 });
      const result = staffId ? await admin.from("vendor_delivery_staff").update(row).eq("id", staffId).eq("vendor_id", profile.vendor_id).select("id").single() : await admin.from("vendor_delivery_staff").insert(row).select("id").single();
      if (result.error) throw result.error;
      return NextResponse.json({ ok: true, id: result.data.id });
    }

    if (action === "delete_staff") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const staffId = String(body.staffId || "");
      await admin.from("delivery_assignments").delete().eq("delivery_staff_id", staffId).eq("vendor_id", profile.vendor_id);
      const deleted = await admin.from("vendor_delivery_staff").delete().eq("id", staffId).eq("vendor_id", profile.vendor_id);
      if (deleted.error) throw deleted.error;
      return NextResponse.json({ ok: true });
    }

    if (action === "assign_staff") {
      if (!(["vendor", "operations", "admin"] as Role[]).includes(profile.role)) return NextResponse.json({ error: "Not authorised." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const staffId = String(body.staffId || "");
      const { data: order } = await admin.from("orders").select("id,vendor_id,customer_id").eq("id", orderId).maybeSingle();
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      if (profile.role === "vendor" && order.vendor_id !== profile.vendor_id) return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
      await admin.from("delivery_assignments").delete().eq("order_id", orderId);
      if (staffId) {
        const { data: staff } = await admin.from("vendor_delivery_staff").select("id,vendor_id,full_name").eq("id", staffId).eq("vendor_id", order.vendor_id).maybeSingle();
        if (!staff) return NextResponse.json({ error: "Delivery person not found for this store." }, { status: 400 });
        const inserted = await admin.from("delivery_assignments").insert({ order_id: orderId, vendor_id: order.vendor_id, delivery_staff_id: staffId, assigned_by: profile.id });
        if (inserted.error) throw inserted.error;
        await admin.from("notifications").insert({ recipient_id: order.customer_id, kind: "delivery", title: "Delivery person assigned", body: `${staff.full_name} has been assigned to your order.`, entity_type: "order", entity_id: orderId });
      }
      return NextResponse.json({ ok: true });
    }

    if (action === "resubmit_verification" || action === "save_verification") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const isResubmit = action === "resubmit_verification" || body.resubmit === true;
      const documentNumber = String(body.documentNumber || "").trim();
      const expiryDate = body.expiryDate ? String(body.expiryDate).trim() : null;
      const fileName = body.fileName ? String(body.fileName).trim() : null;
      const storagePath = body.storagePath ? String(body.storagePath).trim() : null;

      if (expiryDate) {
        const today = new Date().toISOString().slice(0, 10);
        if (expiryDate < today) {
          return NextResponse.json({ error: "Expiry date cannot be in the past." }, { status: 400 });
        }
      }

      const { data: existingDocs } = await admin
        .from("vendor_documents")
        .select("id,document_number,storage_path,file_name,expiry_date")
        .eq("vendor_id", profile.vendor_id)
        .in("document_type", ["food_certificate", "fssai"])
        .order("created_at", { ascending: false })
        .limit(1);

      const existing = existingDocs?.[0];
      const docPath = storagePath || existing?.storage_path || "pending-upload";
      const docFileName = fileName || existing?.file_name || "fssai-certificate.pdf";

      if (storagePath && existing && storagePath !== existing.storage_path) {
        // New file uploaded: insert a fresh version row to retain old document in history
        const insertPayload: Record<string, unknown> = {
          vendor_id: profile.vendor_id,
          document_type: "food_certificate",
          document_number: documentNumber,
          storage_path: docPath,
          file_name: docFileName,
          expiry_date: expiryDate,
          verification_status: isResubmit ? "submitted" : "draft",
          created_at: new Date().toISOString(),
        };
        const insRes = await admin.from("vendor_documents").insert(insertPayload);
        if (insRes.error && /file_name/i.test(insRes.error.message)) {
          delete insertPayload.file_name;
          const retryRes = await admin.from("vendor_documents").insert(insertPayload);
          if (retryRes.error) throw retryRes.error;
        } else if (insRes.error) {
          throw insRes.error;
        }
      } else if (existing?.id) {
        // Update the current document
        const updatePayload: Record<string, unknown> = {
          document_number: documentNumber,
          expiry_date: expiryDate,
        };
        if (docPath && docPath !== "pending-upload") updatePayload.storage_path = docPath;
        if (docFileName) updatePayload.file_name = docFileName;
        if (isResubmit) updatePayload.verification_status = "submitted";

        const updRes = await admin.from("vendor_documents").update(updatePayload).eq("id", existing.id);
        if (updRes.error && /file_name/i.test(updRes.error.message)) {
          delete updatePayload.file_name;
          const retryRes = await admin.from("vendor_documents").update(updatePayload).eq("id", existing.id);
          if (retryRes.error) throw retryRes.error;
        } else if (updRes.error) {
          throw updRes.error;
        }
      } else {
        // First time adding document
        const insertPayload: Record<string, unknown> = {
          vendor_id: profile.vendor_id,
          document_type: "food_certificate",
          document_number: documentNumber,
          storage_path: docPath,
          file_name: docFileName,
          expiry_date: expiryDate,
          verification_status: isResubmit ? "submitted" : "draft",
          created_at: new Date().toISOString(),
        };
        const insRes = await admin.from("vendor_documents").insert(insertPayload);
        if (insRes.error && /file_name/i.test(insRes.error.message)) {
          delete insertPayload.file_name;
          const retryRes = await admin.from("vendor_documents").insert(insertPayload);
          if (retryRes.error) throw retryRes.error;
        } else if (insRes.error) {
          throw insRes.error;
        }
      }

      // Update vendors row: fssai_number, expiry_date, and status if resubmitting
      const vendorUpdate: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
        fssai_number: documentNumber,
        expiry_date: expiryDate,
      };
      if (isResubmit) {
        vendorUpdate.verification_status = "submitted";
        vendorUpdate.operational_status = "inactive";
        vendorUpdate.marketplace_visible = false;
      }
      const vUpdateRes = await admin.from("vendors").update(vendorUpdate).eq("id", profile.vendor_id);
      if (vUpdateRes.error && /fssai_number|expiry_date/i.test(vUpdateRes.error.message)) {
        delete vendorUpdate.fssai_number;
        delete vendorUpdate.expiry_date;
        await admin.from("vendors").update(vendorUpdate).eq("id", profile.vendor_id);
      }

      if (isResubmit) {
        const { data: vRecord } = await admin.from("vendors").select("name").eq("id", profile.vendor_id).maybeSingle();
        const vendorName = vRecord?.name || profile.full_name || "A vendor";
        const { data: ops } = await admin.from("profiles").select("id").in("role", ["operations", "admin"]);
        if (ops?.length) {
          await admin.from("notifications").insert(
            ops.map((p) => ({
              recipient_id: p.id,
              kind: "verification",
              title: "Vendor resubmitted verification",
              body: `${vendorName} updated certification details for review.`,
              entity_type: "vendor",
              entity_id: profile.vendor_id,
            }))
          );
        }
      }

      return NextResponse.json({ ok: true, fssaiNumber: documentNumber, expiryDate, fileName: docFileName, storagePath: docPath });
    }

    if (action === "save_outlet_certificate") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const outletId = String(body.outletId || "");
      const certificateNumber = String(body.certificateNumber || "").trim();
      const certificateExpiry = String(body.certificateExpiry || "").trim();
      const certificateProblem = outletCertificationProblem(certificateNumber, certificateExpiry, todayInIndia());
      if (certificateProblem) return NextResponse.json({ error: certificateProblem }, { status: 400 });
      if (!outletId) return NextResponse.json({ error: "Outlet is required." }, { status: 400 });
      const result = await admin.from("vendor_outlets").update({ certificate_number: certificateNumber, certificate_expiry: certificateExpiry, updated_at: new Date().toISOString() }).eq("id", outletId).eq("vendor_id", profile.vendor_id).select("id").maybeSingle();
      if (result.error) throw result.error;
      if (!result.data) return NextResponse.json({ error: "Outlet not found." }, { status: 404 });
      return NextResponse.json({ ok: true });
    }

    if (action === "create_vendor_outlet") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const name = String(body.name || "").trim();
      const address = String(body.address || "").trim();
      const latitude = Number(body.latitude);
      const longitude = Number(body.longitude);
      const radiusKm = Number(body.radiusKm);
      const certificateNumber = String(body.certificateNumber || "").trim();
      const certificateExpiry = String(body.certificateExpiry || "").trim();
      if (!name) return NextResponse.json({ error: "Outlet name is required." }, { status: 400 });
      if (!address) return NextResponse.json({ error: "Outlet address is required." }, { status: 400 });
      if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        return NextResponse.json({ error: "Find the outlet address on the map before submitting it." }, { status: 400 });
      }
      if (!Number.isFinite(radiusKm) || radiusKm < 0.5 || radiusKm > 100) {
        return NextResponse.json({ error: "Service radius must be between 0.5 and 100 km." }, { status: 400 });
      }
      const certificateProblem = outletCertificationProblem(certificateNumber, certificateExpiry, todayInIndia());
      if (certificateProblem) return NextResponse.json({ error: certificateProblem }, { status: 400 });
      const result = await admin.from("vendor_outlets").insert({
        vendor_id: profile.vendor_id,
        name,
        address,
        latitude,
        longitude,
        service_radius_km: radiusKm,
        certificate_number: certificateNumber,
        certificate_expiry: certificateExpiry,
        active: false,
        open_today: false,
      }).select("id,vendor_id,name,address,latitude,longitude,service_radius_km,open_today,active,certificate_number,certificate_expiry,certificate_storage_path").single();
      if (result.error) throw result.error;
      const opsProfiles = await admin.from("profiles").select("id").in("role", ["operations", "admin"]).limit(10);
      if (opsProfiles.data?.length) {
        await admin.from("notifications").insert(
          opsProfiles.data.map((ops) => ({
            recipient_id: ops.id,
            kind: "pos_outlet_submitted",
            title: "New POS outlet awaiting approval",
            body: `${name} (${address}) was submitted for verification.`,
            entity_type: "vendor",
            entity_id: profile.vendor_id,
          }))
        );
      }
      return NextResponse.json({ outlet: result.data });
    }

    if (action === "review_vendor_outlet") {
      if (profile.role !== "operations" && profile.role !== "admin") {
        return NextResponse.json({ error: "Operations access required." }, { status: 403 });
      }
      const outletId = String(body.outletId || "");
      if (!outletId) return NextResponse.json({ error: "Outlet is required." }, { status: 400 });
      const outlet = await admin.from("vendor_outlets")
        .select("id,vendor_id,certificate_number,certificate_expiry")
        .eq("id", outletId)
        .maybeSingle();
      if (outlet.error) throw outlet.error;
      if (!outlet.data) return NextResponse.json({ error: "Outlet not found." }, { status: 404 });
      const certificateProblem = outletCertificationProblem(
        String(outlet.data.certificate_number || ""),
        String(outlet.data.certificate_expiry || ""),
        todayInIndia(),
      );
      if (certificateProblem) return NextResponse.json({ error: certificateProblem }, { status: 409 });
      const result = await admin.from("vendor_outlets")
        .update({ active: true, open_today: true, updated_at: new Date().toISOString() })
        .eq("id", outletId)
        .select("id,vendor_id,name,address,latitude,longitude,service_radius_km,open_today,active,certificate_number,certificate_expiry,certificate_storage_path")
        .single();
      if (result.error) throw result.error;
      return NextResponse.json({ outlet: result.data });
    }

    if (action === "request_category_change") {
      if (profile.role !== "vendor" || !profile.vendor_id) {
        return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      }
      const requestedCategory = String(body.requestedCategory || "").trim();
      if (!requestedCategory) {
        return NextResponse.json({ error: "Requested business category is required." }, { status: 400 });
      }
      const { data: vendorRow, error: vendorErr } = await admin
        .from("vendors")
        .select("id,name,category")
        .eq("id", profile.vendor_id)
        .maybeSingle();
      if (vendorErr) throw vendorErr;
      if (!vendorRow) return NextResponse.json({ error: "Vendor not found." }, { status: 404 });

      const nowIso = new Date().toISOString();
      // Keep the shop closed and do NOT overwrite vendors.category until approved
      const closeRes = await admin
        .from("vendors")
        .update({ store_open_today: false, operational_status: "inactive", updated_at: nowIso })
        .eq("id", profile.vendor_id);
      if (closeRes.error) throw closeRes.error;

      // Mark any previous pending category change request as superseded
      await admin
        .from("vendor_documents")
        .update({ verification_status: "rejected" })
        .eq("vendor_id", profile.vendor_id)
        .eq("document_type", "category_change_request")
        .eq("verification_status", "submitted");

      const docRes = await admin.from("vendor_documents").insert({
        vendor_id: profile.vendor_id,
        document_type: "category_change_request",
        document_number: requestedCategory,
        storage_path: "category-change",
        verification_status: "submitted",
        metadata: {
          previousCategory: vendorRow.category,
          requestedCategory,
          requestedBy: ctx.user.id,
          requestedAt: nowIso,
        },
        created_at: nowIso,
      });
      if (docRes.error) throw docRes.error;

      const opsAndAdmin = await admin.from("profiles").select("id").in("role", ["operations", "admin"]).limit(20);
      if (opsAndAdmin.data?.length) {
        await admin.from("notifications").insert(
          opsAndAdmin.data.map((recipient) => ({
            recipient_id: recipient.id,
            kind: "category_change_request",
            title: "Business category change pending approval",
            body: `${vendorRow.name} requested to change category from ${vendorRow.category} to ${requestedCategory}. Shop is closed until approved.`,
            entity_type: "vendor",
            entity_id: profile.vendor_id,
          }))
        );
      }
      return NextResponse.json({ ok: true, pendingCategory: requestedCategory });
    }

    if (action === "decide_category_change") {
      if (profile.role !== "operations" && profile.role !== "admin") {
        return NextResponse.json({ error: "Operations or Admin access required." }, { status: 403 });
      }
      const vendorId = String(body.vendorId || "");
      const approved = Boolean(body.approved);
      if (!vendorId) return NextResponse.json({ error: "Vendor is required." }, { status: 400 });

      const { data: reqDoc, error: reqErr } = await admin
        .from("vendor_documents")
        .select("id,document_number,metadata")
        .eq("vendor_id", vendorId)
        .eq("document_type", "category_change_request")
        .eq("verification_status", "submitted")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (reqErr) throw reqErr;

      const requestedCategory = String(reqDoc?.document_number || body.requestedCategory || "").trim();
      if (!requestedCategory && approved) {
        return NextResponse.json({ error: "No pending category change found." }, { status: 404 });
      }

      const nowIso = new Date().toISOString();
      const { data: vendorRow } = await admin.from("vendors").select("id,owner_id,name,verification_status").eq("id", vendorId).maybeSingle();

      if (approved) {
        const vendorPatch: Record<string, unknown> = {
          category: requestedCategory,
          updated_at: nowIso,
        };
        if (vendorRow?.verification_status === "verified") {
          vendorPatch.operational_status = "active";
        }
        const upd = await admin.from("vendors").update(vendorPatch).eq("id", vendorId);
        if (upd.error) throw upd.error;
      } else if (vendorRow?.verification_status === "verified") {
        await admin.from("vendors").update({ operational_status: "active", updated_at: nowIso }).eq("id", vendorId);
      }

      if (reqDoc?.id) {
        await admin
          .from("vendor_documents")
          .update({ verification_status: approved ? "verified" : "rejected" })
          .eq("id", reqDoc.id);
      }

      if (vendorRow?.owner_id) {
        await admin.from("notifications").insert({
          recipient_id: vendorRow.owner_id,
          kind: "category_change_decision",
          title: approved ? "Business category change approved" : "Business category change rejected",
          body: approved
            ? `Your business category is now ${requestedCategory}. You can open your shop in Store & radius.`
            : `Your request to change business category to ${requestedCategory || "the new category"} was not approved.`,
          entity_type: "vendor",
          entity_id: vendorId,
        });
      }
      return NextResponse.json({ ok: true, approved, category: approved ? requestedCategory : undefined });
    }

    if (action === "notify_campaign_request") {
      const campaignName = String(body.campaignName || "").trim();
      const vendorName = String(body.vendorName || "Vendor").trim();
      const vendorId = String(body.vendorId || profile.vendor_id || "");
      const offer = String(body.offer || "").trim();
      if (!campaignName) return NextResponse.json({ error: "Campaign name is required." }, { status: 400 });

      const admins = await admin.from("profiles").select("id").eq("role", "admin").limit(20);
      if (admins.data?.length) {
        await admin.from("notifications").insert(
          admins.data.map((recipient) => ({
            recipient_id: recipient.id,
            kind: "campaign_request",
            title: "New vendor campaign request",
            body: `${vendorName} requested campaign "${campaignName}"${offer ? ` (${offer})` : ""}. Review in Homepage & campaigns.`,
            entity_type: "campaign_request",
          }))
        );
      }
      return NextResponse.json({ ok: true, notified: admins.data?.length || 0 });
    }

    if (action === "notify_campaign_decision") {
      if (profile.role !== "admin") return NextResponse.json({ error: "Admin access required." }, { status: 403 });
      const vendorId = String(body.vendorId || "");
      const campaignName = String(body.campaignName || "").trim();
      const approved = Boolean(body.approved);
      if (vendorId && campaignName) {
        const { data: vendorRow } = await admin.from("vendors").select("owner_id").eq("id", vendorId).maybeSingle();
        if (vendorRow?.owner_id) {
          await admin.from("notifications").insert({
            recipient_id: vendorRow.owner_id,
            kind: "campaign_decision",
            title: approved ? "Campaign request approved" : "Campaign request declined",
            body: approved
              ? `Super Admin approved "${campaignName}" and opened campaign setup.`
              : `Super Admin declined your campaign request "${campaignName}".`,
            entity_type: "campaign_decision",
          });
        }
      }
      return NextResponse.json({ ok: true });
    }

    if (action === "save_delivery_slot") {
      let targetVendorId = profile.vendor_id;
      if (!targetVendorId && profile.role === "vendor") {
        if (body.vendorId) {
          const { data: v } = await admin.from("vendors").select("id").eq("id", String(body.vendorId)).eq("owner_id", ctx.user.id).maybeSingle();
          if (v) targetVendorId = v.id;
        }
        if (!targetVendorId) {
          const { data: v } = await admin.from("vendors").select("id").eq("owner_id", ctx.user.id).maybeSingle();
          if (v) targetVendorId = v.id;
        }
      } else if (profile.role === "operations" || profile.role === "admin") {
        targetVendorId = String(body.vendorId || "");
      }
      if (!targetVendorId) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      profile.vendor_id = targetVendorId;
      const slotName = String(body.slotName || "").trim();
      if (!slotName) return NextResponse.json({ error: "Slot name is required." }, { status: 400 });
      if (slotName.length > 80) return NextResponse.json({ error: "Slot name cannot exceed 80 characters." }, { status: 400 });

      const startTime = String(body.startTime || "").trim().slice(0, 5);
      const endTime = String(body.endTime || "").trim().slice(0, 5);
      if (!startTime) return NextResponse.json({ error: "Start time is required." }, { status: 400 });
      if (!endTime) return NextResponse.json({ error: "End time is required." }, { status: 400 });

      if (timeToMinutes(endTime) <= timeToMinutes(startTime)) {
        return NextResponse.json({ error: "End time must be later than start time." }, { status: 400 });
      }

      const slotId = body.slotId ? String(body.slotId) : "";
      const isActive = body.isActive !== false;

      // Duplicate name check
      const { data: existingSlots } = await admin.from("vendor_delivery_slots")
        .select("id,slot_name,start_time,end_time,is_active")
        .eq("vendor_id", targetVendorId);

      const allSlots = existingSlots || [];
      if (!slotId) {
        const { data: vendorRow } = await admin.from("vendors").select("plan_id,vendor_plans(code)").eq("id", targetVendorId).maybeSingle();
        const planCode = extractPlanCode(vendorRow?.vendor_plans) || "crave";
        const planCheck = canAddDeliverySlot(planCode, allSlots.length);
        if (!planCheck.allowed) return NextResponse.json({ error: planCheck.message }, { status: 403 });
      }
      const duplicateName = allSlots.find(
        (s) => s.id !== slotId && String(s.slot_name).trim().toLowerCase() === slotName.toLowerCase()
      );
      if (duplicateName) {
        return NextResponse.json({ error: `A delivery slot named "${duplicateName.slot_name}" already exists for your store.` }, { status: 400 });
      }

      // Overlap check for active slots
      if (isActive) {
        const conflicting = allSlots.find(
          (s) => s.id !== slotId && s.is_active && slotsOverlap(startTime, endTime, String(s.start_time), String(s.end_time))
        );
        if (conflicting) {
          return NextResponse.json({
            error: `This time window overlaps with active slot "${conflicting.slot_name}" (${String(conflicting.start_time).slice(0, 5)} - ${String(conflicting.end_time).slice(0, 5)}). Edit or switch off that slot first.`,
          }, { status: 400 });
        }
      }

      const row = {
        vendor_id: targetVendorId,
        slot_name: slotName,
        start_time: startTime,
        end_time: endTime,
        is_active: isActive,
        updated_at: new Date().toISOString(),
      };

      const result = slotId
        ? await admin.from("vendor_delivery_slots").update(row).eq("id", slotId).eq("vendor_id", targetVendorId).select("id").single()
        : await admin.from("vendor_delivery_slots").insert(row).select("id").single();

      if (result.error) throw result.error;
      return NextResponse.json({ ok: true, id: result.data.id, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "delete_delivery_slot") {
      let targetVendorId = profile.vendor_id;
      const slotId = String(body.slotId || "");
      if (!slotId) return NextResponse.json({ error: "Slot ID required." }, { status: 400 });
      if (!targetVendorId) {
        const { data: slot } = await admin.from("vendor_delivery_slots").select("vendor_id").eq("id", slotId).maybeSingle();
        if (slot) {
          if (profile.role === "operations" || profile.role === "admin") {
            targetVendorId = slot.vendor_id;
          } else {
            const { data: v } = await admin.from("vendors").select("id").eq("id", slot.vendor_id).eq("owner_id", ctx.user.id).maybeSingle();
            if (v) targetVendorId = v.id;
          }
        }
      }
      if (!targetVendorId) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      profile.vendor_id = targetVendorId;
      const deleted = await admin.from("vendor_delivery_slots").delete().eq("id", slotId).eq("vendor_id", targetVendorId);
      if (deleted.error) throw deleted.error;
      return NextResponse.json({ ok: true, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "toggle_delivery_slot") {
      let targetVendorId = profile.vendor_id;
      const slotId = String(body.slotId || "");
      if (!slotId) return NextResponse.json({ error: "Slot ID required." }, { status: 400 });
      if (!targetVendorId) {
        const { data: slot } = await admin.from("vendor_delivery_slots").select("vendor_id").eq("id", slotId).maybeSingle();
        if (slot) {
          if (profile.role === "operations" || profile.role === "admin") {
            targetVendorId = slot.vendor_id;
          } else {
            const { data: v } = await admin.from("vendors").select("id").eq("id", slot.vendor_id).eq("owner_id", ctx.user.id).maybeSingle();
            if (v) targetVendorId = v.id;
          }
        }
      }
      if (!targetVendorId) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      profile.vendor_id = targetVendorId;
      const active = Boolean(body.active);

      if (active) {
        const { data: targetSlot } = await admin.from("vendor_delivery_slots").select("*").eq("id", slotId).eq("vendor_id", targetVendorId).maybeSingle();
        if (!targetSlot) return NextResponse.json({ error: "Slot not found." }, { status: 404 });
        const { data: otherSlots } = await admin.from("vendor_delivery_slots").select("*").eq("vendor_id", targetVendorId).eq("is_active", true).neq("id", slotId);
        const conflicting = (otherSlots || []).find((s) => slotsOverlap(String(targetSlot.start_time), String(targetSlot.end_time), String(s.start_time), String(s.end_time)));
        if (conflicting) {
          return NextResponse.json({
            error: `Cannot activate: overlaps with active slot "${conflicting.slot_name}" (${String(conflicting.start_time).slice(0, 5)} - ${String(conflicting.end_time).slice(0, 5)}). Edit or switch off that slot first.`,
          }, { status: 400 });
        }
      }

      const updated = await admin.from("vendor_delivery_slots").update({ is_active: active, updated_at: new Date().toISOString() }).eq("id", slotId).eq("vendor_id", targetVendorId);
      if (updated.error) throw updated.error;
      return NextResponse.json({ ok: true, snapshot: await commerceSnapshot(ctx) });
    }

    if (action === "validate_sku") {
      const category = String(body.category || "");
      const group = String(body.group || "");
      const packSize = String(body.packSize || "");
      const validation = validateSkuSelection(category, group, packSize);
      if (!validation.valid) {
        return NextResponse.json({ ok: false, error: validation.error }, { status: 400 });
      }
      return NextResponse.json({ ok: true, sku: validation.sku });
    }

    return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
  } catch (error) {
    const { message } = errorDetails(error);
    return NextResponse.json({ error: message || "The request could not be completed." }, { status: 500 });
  }
}