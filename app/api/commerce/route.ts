import { NextResponse } from "next/server";
import { insertOrderWithBilling, priceSchedule } from "@/lib/schedule-billing";
import { canCancelOrder } from "@/lib/order-cancel-rules";
import { canProcessCancellations, canUpdateOrders, maskOrdersForStaff } from "@/lib/staff-access";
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
  isCodeVisibleToCustomer, orderCodeSecret } from "@/lib/order-verification";
import { calculateBillingSummary } from "@/lib/billing";
import { loadCustomerCoords, loadVendorBillingTerms } from "@/lib/billing-server";
import { validateSkuSelection } from "@/lib/sku-master";
import { LIMITS, nameProblem, phoneProblem } from "@/lib/field-rules";
import { canAddDeliveryStaff, canAddDeliverySlot, extractPlanCode } from "@/lib/plans";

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
  let profileResult = await c.caller.from("profiles").select("id,full_name,role,vendor_id,staff_team,staff_level,staff_active").eq("id", authData.user.id).maybeSingle();
  // A database that has not had the staff-access update yet has no such columns: fall back to the plain row.
  if (profileResult.error && /staff_(team|level|active)/i.test(profileResult.error.message || "")) profileResult = await c.caller.from("profiles").select("id,full_name,role,vendor_id").eq("id", authData.user.id).maybeSingle() as typeof profileResult;
  const profile = profileResult.data as ({ id: string; full_name: string; role: string; vendor_id: string | null; staff_team?: string | null; staff_level?: string | null; staff_active?: boolean | null }) | null;
  if (!profile) return null;
  // A staff member whose access has been switched off is signed out of everything at once.
  if ((profile.role === "operations" || profile.role === "admin") && profile.staff_active === false) return null;
  // The second sign-in step and the session time limit, when the Super Admin has switched them on.
  if (profile.role === "operations" || profile.role === "admin") {
    const secure = await c.caller.rpc("staff_security_ok");
    if (!secure.error && secure.data === false) return null;
  }
  let vendorId = (profile as { vendor_id?: string | null }).vendor_id || null;
  if (!vendorId && (profile as { role?: string }).role === "vendor") {
    const { data: ownedVendor } = await c.admin.from("vendors").select("id").eq("owner_id", authData.user.id).maybeSingle();
    if (ownedVendor?.id) vendorId = ownedVendor.id;
  }
  return { ...c, user: authData.user, profile: { ...profile, vendor_id: vendorId, email: authData.user.email || "" } as { id: string; full_name: string; role: Role; vendor_id: string | null; email: string; staff_team?: string | null; staff_level?: string | null; staff_active?: boolean | null } };
}

const pickupAttempts = new Map<string, { count: number; since: number }>();

function orderNumber() {
  return `SP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function recurrence(value: string) {
  const v = value.toLowerCase();
  return ["once", "daily", "weekly", "custom"].includes(v) ? v : "once";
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
  const latitude = preference?.latitude == null ? Number.NaN : Number(preference.latitude);
  const longitude = preference?.longitude == null ? Number.NaN : Number(preference.longitude);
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
    schedules = (await fallbackSchedulesQuery) as unknown as typeof schedules;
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

  // The pick-up code of a Food Drop order belongs to the customer: the store and staff see the order, never the code.
  const unmaskedOrders = role === "customer" ? returnedOrders : returnedOrders.map((order) => {
    const row = order as unknown as { payments?: Array<{ provider_reference?: string | null }> };
    if (!Array.isArray(row.payments)) return order;
    return { ...order, payments: row.payments.map((pay) => (pay.provider_reference?.startsWith("FOOD_DROP_CODE:") ? { ...pay, provider_reference: "FOOD_DROP_CODE:" } : pay)) } as typeof order;
  });
  // Operations teams see only what their access allows (Vendor Growth, Customer Experience and Finance each get a different view).
  const indiaNow = Date.now() + 5.5 * 3600_000; // deliveries are dated in Indian time
  const today = new Date(indiaNow).toISOString().slice(0, 10);
  const tomorrow = new Date(indiaNow + 86400000).toISOString().slice(0, 10);
  const visibleOrders = role === "operations"
    ? (maskOrdersForStaff(unmaskedOrders as unknown as Array<Record<string, unknown>>, { role, team: profile.staff_team, active: profile.staff_active }, today, tomorrow) as unknown as typeof unmaskedOrders)
    : unmaskedOrders;
  return { orders: visibleOrders, schedules: schedules.data || [], staff, assignments, cart, cartItems,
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
 * created: 6 PM to 10 PM IST) are the only window; the database repeats this check atomically when the stock is taken.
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
      // Take the basket: only one request can turn it into orders. A double click, or the same basket open in two tabs, would
      // otherwise create every order twice. If anything below fails, the basket is handed back and nothing is left half done.
      const taken = await admin.from("commerce_carts").update({ status: "converted", updated_at: new Date().toISOString() }).eq("id", cartId).eq("customer_id", profile.id).eq("status", "draft").select("id");
      if (taken.error) throw taken.error;
      if (!taken.data?.length) return NextResponse.json({ error: "This basket is already being checked out." }, { status: 409 });
      const orderIds: string[] = [];
      let claimedDrops: Array<{ id: string; quantity: number }> = [];
      const handBack = async () => {
        for (const orderId of orderIds) {
          await admin.from("third_party_delivery_requests").delete().eq("order_id", orderId);
          await admin.from("payments").delete().eq("order_id", orderId);
          await admin.from("order_items").delete().eq("order_id", orderId);
          await admin.from("notifications").delete().eq("recipient_id", profile.id).eq("entity_id", orderId);
          await admin.from("orders").delete().eq("id", orderId);
        }
        for (const claimed of claimedDrops) {
          const row = await admin.from("food_drops").select("remaining_quantity,total_quantity").eq("id", claimed.id).maybeSingle();
          if (row.data) await admin.from("food_drops").update({ remaining_quantity: Math.min(Number(row.data.total_quantity), Number(row.data.remaining_quantity) + claimed.quantity) }).eq("id", claimed.id);
          const claimRows = await admin.from("food_drop_claims").select("id").eq("drop_id", claimed.id).eq("customer_id", profile.id).order("created_at", { ascending: false }).limit(1);
          if (claimRows.data?.length) await admin.from("food_drop_claims").delete().eq("id", claimRows.data[0].id);
        }
        claimedDrops = [];
        await admin.from("commerce_carts").update({ status: "draft", updated_at: new Date().toISOString() }).eq("id", cartId).eq("customer_id", profile.id);
      };
      const refuse = async (message: string, status: number) => { await handBack(); return NextResponse.json({ error: message }, { status }); };
      try {
      const foodDropItems = [...grouped.values()].flat().filter((item) => Boolean(item.food_drop_id));
      if (foodDropItems.length) {
        const claims = await ctx.caller.rpc("claim_food_drops", {
          p_drop_ids: foodDropItems.map((item) => String(item.food_drop_id)),
          p_quantities: foodDropItems.map((item) => Number(item.quantity)),
        });
        if (claims.error) return refuse(claims.error.message || "Food Drops could not be reserved.", 409);
        claimedDrops = foodDropItems.map((item) => ({ id: String(item.food_drop_id), quantity: Number(item.quantity) }));
      }
      for (const [vendorId, items] of grouped.entries()) {
        const isFoodDrop = items.some((item) => Boolean(item.food_drop_id));
        const fulfilmentMode = isFoodDrop ? "self_pickup" : vendorFulfilments.get(vendorId);
        if (!fulfilmentMode) return refuse("This vendor's fulfilment settings could not be loaded.", 409);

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
          return refuse(billing.warningMessage || "Delivery address is beyond the vendor's service radius.", 400);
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
      } catch (error) {
        await handBack();
        throw error;
      }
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
      // A delivery needs an address; a pick-up does not. It is saved on the first order and copied to every later delivery of the schedule.
      const scheduleAddress = String(body.deliveryAddress || "").trim().slice(0, 500);
      if (fulfilmentMode !== "self_pickup" && scheduleAddress.length < 8) return NextResponse.json({ error: "Choose the delivery address for this schedule." }, { status: 400 });
      if (fulfilmentMode === "third_party_delivery" && requestedRecurrence !== "once") {
        return NextResponse.json({ error: "Third-party delivery is available for one-time plans only." }, { status: 400 });
      }
      if (fulfilmentMode === "third_party_delivery" && (!customerNotes || customerNotes.length > 1000)) {
        return NextResponse.json({ error: "Enter delivery instructions (up to 1,000 characters) for third-party delivery." }, { status: 400 });
      }
      const quantity = Math.max(0.001, Number(body.quantity || 1));
      // A plan is for whole packs: 1 or more, never a fraction or a negative.
      if (!Number.isFinite(quantity) || quantity < 1 || quantity > 99 || !Number.isInteger(quantity)) return NextResponse.json({ error: "Choose a quantity from 1 to 99." }, { status: 400 });
      const startDate = String(body.startDate || "");
      const endDate = body.endDate ? String(body.endDate) : "";
      if (!isFutureDate(startDate)) return NextResponse.json({ error: "Choose a first delivery date after today." }, { status: 400 });
      if (!withinOrderWindow(startDate)) return NextResponse.json({ error: `The first delivery can be at most ${ORDER_WINDOW_DAYS} days from today.` }, { status: 400 });
      if (endDate && (!isFutureDate(endDate) || endDate < startDate)) return NextResponse.json({ error: "Choose an end date on or after the first delivery date." }, { status: 400 });
      // The subscription is priced on the server, delivery by delivery, exactly like a cart order: product price (a home-food plan has
      // its own price per weekday), plus GST, plus the delivery fee. The browser's prices are never used.
      const weekdayNumbers: number[] = Array.isArray(body.weekdays) ? body.weekdays.map((d) => weekdayMap[String(d)]).filter((n) => Number.isInteger(n)) : [];
      if (requestedRecurrence === "custom") {
        if (!weekdayNumbers.length) return NextResponse.json({ error: "Choose at least one weekday." }, { status: 400 });
        const probe = scheduleDates({ start_date: startDate, end_date: endDate || null, recurrence: "custom", weekdays: weekdayNumbers });
        if (!weekdayNumbers.includes(new Date(`${probe[0]}T12:00:00Z`).getUTCDay())) return NextResponse.json({ error: "This schedule has no delivery dates. Adjust the dates or repeat pattern." }, { status: 400 });
      }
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
        fulfilment_mode: fulfilmentMode, delivery_address: fulfilmentMode === "self_pickup" ? "Store pickup" : scheduleAddress, scheduled_date: firstDelivery.date || startDate, // the first date that fits the pattern (a Mon/Wed/Fri plan that starts on a Saturday begins on Monday)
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
      await admin.from("notifications").insert({ recipient_id: profile.id, kind: "payment", title: "Complete payment", body: `${product.name} is reserved for ${firstDelivery.date || startDate}. Complete payment to send the order to the vendor.`, entity_type: "order", entity_id: orderInsert.data.id });
      await admin.from("communication_outbox").insert({ recipient_id: profile.id, channel: "in_app", template_key: "payment_reminder", payload: { orderId: orderInsert.data.id, orderNumber: orderInsert.data.order_number }, scheduled_for: new Date(Date.now() + 30 * 60 * 1000).toISOString() });
      return NextResponse.json({ ok: true, scheduleId: scheduleInsert.data.id, orderId: orderInsert.data.id, orderNumber: orderInsert.data.order_number });
    }

    if (action === "claim_food_drop") {
      // A Food Drop is claimed on its own, not through the basket: the units are taken at once (so the count on every screen goes
      // down), a pick-up order is created for today, and the customer gets a 6-digit pick-up code to show at the store.
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const dropId = String(body.dropId || "");
      const quantity = Number(body.quantity ?? 1);
      if (!dropId) return NextResponse.json({ error: "Choose a Food Drop to claim." }, { status: 400 });
      if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 20) return NextResponse.json({ error: "Choose between 1 and 20 units." }, { status: 400 });
      const dropResult = await admin.from("food_drops").select("id,product_id,vendor_id,title,drop_price,original_price,remaining_quantity,starts_at,ends_at,status").eq("id", dropId).maybeSingle();
      if (dropResult.error) throw dropResult.error;
      const drop = dropResult.data as Record<string, unknown> | null;
      if (!drop || !isFoodDropAvailable(drop, quantity, Date.now(), false)) return NextResponse.json({ error: "This Food Drop is no longer available." }, { status: 409 });
      const [productResult, vendorResult] = await Promise.all([
        admin.from("vendor_menu_items").select("id,vendor_id,name,unit,vendor_base_price,active").eq("id", String(drop.product_id)).maybeSingle(),
        admin.from("vendors").select("id,owner_id,name,verification_status,operational_status").eq("id", String(drop.vendor_id)).maybeSingle(),
      ]);
      const product = productResult.data as Record<string, unknown> | null;
      const vendor = vendorResult.data as Record<string, unknown> | null;
      if (!product || product.active === false || String(product.vendor_id) !== String(drop.vendor_id)) return NextResponse.json({ error: "The product in this Food Drop is no longer available." }, { status: 409 });
      if (!vendor || vendor.verification_status !== "verified" || vendor.operational_status !== "active") return NextResponse.json({ error: "This store is not taking claims right now." }, { status: 409 });
      // The database takes the units in one conditional update, so two customers can never take the last one.
      const claim = await ctx.caller.rpc("claim_food_drop", { p_drop_id: dropId, p_quantity: quantity });
      if (claim.error) return NextResponse.json({ error: claim.error.message || "This Food Drop could not be claimed." }, { status: 409 });
      const claimRow = (Array.isArray(claim.data) ? claim.data[0] : claim.data) as { id?: string } | null;
      let createdOrderId = "";
      try {
        const terms = await loadVendorBillingTerms(admin, String(drop.vendor_id));
        const customerCoords = await loadCustomerCoords(admin, profile.id, { latitude: body.customerLatitude, longitude: body.customerLongitude });
        const price = Math.max(0, Number(drop.drop_price));
        const base = Math.max(0, Number(product.vendor_base_price || 0));
        const itemName = `Food Drop: ${String(drop.title)} — ${String(product.name || "Product")}`;
        const billing = calculateBillingSummary({
          items: [{ name: itemName, price, quantity }], mode: "self_pickup", customerCoords,
          vendorCoords: { latitude: terms.latitude, longitude: terms.longitude }, serviceRadiusKm: terms.radiusKm, vendorCustomFee: terms.deliveryFeeOverride,
          gstMode: terms.gstMode, vendorCategory: terms.category, vendorPlan: terms.plan, commissionPercentOverride: terms.commissionPercent,
        });
        const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
        const today = new Date().toISOString().slice(0, 10);
        const baseOrder = {
          order_number: orderNumber(), customer_id: profile.id, vendor_id: String(drop.vendor_id), vendor_base_total: base * quantity,
          markup_total: Math.max(0, billing.subtotal - base * quantity), tax_amount: billing.gstAmount, delivery_fee: 0, customer_total: billing.totalAmount,
          delivery_address: "Pick up at the store", fulfilment_mode: "self_pickup", scheduled_date: today, scheduled_slot: "Food Drop pick-up (6 PM to 10 PM)", status: "confirmed",
        };
        const breakdown = {
          subtotal: billing.subtotal, gst_amount: billing.gstAmount, gst_rate: billing.gstRate, delivery_distance: 0,
          commission_percent: billing.commissionPercent, commission_amount: billing.commissionAmount, vendor_payout: billing.vendorPayout,
          invoice_type: billing.invoiceType, gst_mode: billing.gstMode, discount_amount: billing.discountAmount, total_amount: billing.totalAmount, currency: billing.currency,
        };
        let inserted = await admin.from("orders").insert({ ...baseOrder, ...breakdown }).select("id,order_number").single();
        if (inserted.error && (inserted.error.code === "42703" || inserted.error.code === "PGRST204" || /column .* (does not exist|of relation)|schema cache/i.test(inserted.error.message || ""))) {
          inserted = await admin.from("orders").insert(baseOrder).select("id,order_number").single();
        }
        if (inserted.error) throw inserted.error;
        createdOrderId = String(inserted.data.id);
        const itemInsert = await admin.from("order_items").insert({ order_id: createdOrderId, product_name: itemName, quantity, unit: String(product.unit || "pack"), vendor_base_price: base, markup_percent: base > 0 ? Math.max(0, ((price / base) - 1) * 100) : 0, customer_price: price });
        if (itemInsert.error) throw itemInsert.error;
        // The code is kept with the payment record. The customer's own copy shows it; the store's copy never does (see the snapshot).
        const payment = await admin.from("payments").insert({ order_id: createdOrderId, customer_id: profile.id, amount: billing.totalAmount, status: "pending", provider: "food_drop_pickup", provider_reference: `FOOD_DROP_CODE:${code}` });
        if (payment.error) throw payment.error;
        await admin.from("notifications").insert([
          { recipient_id: profile.id, kind: "order", title: "Food Drop claimed 🎉", body: `${inserted.data.order_number}: show pick-up code ${code} at ${String(vendor.name)} and pay there.`, entity_type: "order", entity_id: createdOrderId },
          ...(vendor.owner_id ? [{ recipient_id: String(vendor.owner_id), kind: "order", title: "Food Drop claimed", body: `${quantity} × ${String(drop.title)} was claimed (${inserted.data.order_number}). Ask the customer for their 6-digit code at pick-up.`, entity_type: "order", entity_id: createdOrderId }] : []),
        ]);
        const after = await admin.from("food_drops").select("remaining_quantity").eq("id", dropId).maybeSingle();
        return NextResponse.json({ success: true, orderId: createdOrderId, orderNumber: inserted.data.order_number, verificationCode: code, remainingQuantity: Number(after.data?.remaining_quantity ?? 0), snapshot: await commerceSnapshot(ctx) });
      } catch (error) {
        // Give the units back and remove anything half made, so a failed claim never costs the customer a unit or leaves a stray order.
        if (createdOrderId) {
          await admin.from("payments").delete().eq("order_id", createdOrderId);
          await admin.from("order_items").delete().eq("order_id", createdOrderId);
          await admin.from("notifications").delete().eq("entity_id", createdOrderId);
          await admin.from("orders").delete().eq("id", createdOrderId);
        }
        const row = await admin.from("food_drops").select("remaining_quantity,total_quantity").eq("id", dropId).maybeSingle();
        if (row.data) await admin.from("food_drops").update({ remaining_quantity: Math.min(Number(row.data.total_quantity), Number(row.data.remaining_quantity) + quantity) }).eq("id", dropId);
        if (claimRow?.id) await admin.from("food_drop_claims").delete().eq("id", claimRow.id);
        throw error;
      }
    }
    if (action === "verify_food_drop_pickup") {
      // The store types the 6-digit code the customer shows. A right code hands the order over and records the cash taken at pick-up.
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const code = String(body.code || "").trim();
      if (!/^\d{6}$/.test(code)) return NextResponse.json({ error: "Enter the 6-digit pick-up code." }, { status: 400 });
      const orderResult = await admin.from("orders").select("id,vendor_id,customer_id,order_number,status,payments(id,provider,provider_reference,status)").eq("id", orderId).maybeSingle();
      const order = orderResult.data as { id: string; vendor_id: string; customer_id: string; order_number: string; status: string; payments?: Array<{ id: string; provider?: string; provider_reference?: string; status?: string }> } | null;
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      if (order.vendor_id !== profile.vendor_id) return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
      const pay = (order.payments || []).find((row) => row.provider === "food_drop_pickup");
      if (!pay?.provider_reference?.startsWith("FOOD_DROP_CODE:")) return NextResponse.json({ error: "This is not a Food Drop order." }, { status: 400 });
      if (["completed", "delivered", "cancelled"].includes(order.status)) return NextResponse.json({ error: "This order has already been closed." }, { status: 409 });
      const tries = pickupAttempts.get(orderId) || { count: 0, since: Date.now() };
      if (Date.now() - tries.since > 30 * 60_000) { tries.count = 0; tries.since = Date.now(); }
      if (tries.count >= 5) return NextResponse.json({ error: "Too many wrong codes. Try again in 30 minutes or contact Operations." }, { status: 429 });
      if (pay.provider_reference.replace("FOOD_DROP_CODE:", "") !== code) {
        tries.count += 1; pickupAttempts.set(orderId, tries);
        return NextResponse.json({ error: `That code is not correct. ${Math.max(0, 5 - tries.count)} tries left.` }, { status: 400 });
      }
      pickupAttempts.delete(orderId);
      const done = await admin.from("orders").update({ status: "completed", updated_at: new Date().toISOString() }).eq("id", orderId);
      if (done.error) throw done.error;
      await admin.from("payments").update({ status: "paid" }).eq("id", pay.id);
      await admin.from("notifications").insert({ recipient_id: order.customer_id, kind: "order", title: "Food Drop collected", body: `${order.order_number} was handed over. Enjoy your meal!`, entity_type: "order", entity_id: orderId });
      return NextResponse.json({ ok: true, snapshot: await commerceSnapshot(ctx) });
    }
    if (action === "mark_paid") {
      if (process.env.NEXT_PUBLIC_DEMO_MODE === "false") {
        if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
          return NextResponse.json({ error: "Direct payment marking is disabled in live mode when Razorpay is configured. Complete checkout via Razorpay." }, { status: 403 });
        }
      }
      if (profile.role !== "customer") return NextResponse.json({ error: "Customer access required." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const { data: order } = await admin.from("orders").select("id,order_number,schedule_id,customer_id,vendor_id,customer_total,scheduled_date,scheduled_slot,fulfilment_mode,delivery_address,vendor_base_total,markup_total,tax_amount,delivery_fee,order_items(product_name,quantity,unit,vendor_base_price,markup_percent,customer_price),product_schedules(start_date,end_date,recurrence,weekdays)").eq("id", orderId).eq("customer_id", profile.id).maybeSingle();
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      const rawSchedule = Array.isArray(order.product_schedules) ? order.product_schedules[0] : order.product_schedules;
      if (order.fulfilment_mode === "third_party_delivery" && rawSchedule && String(rawSchedule.recurrence) !== "once") {
        return NextResponse.json({ error: "Third-party delivery is available for one-time plans only." }, { status: 400 });
      }
      const updated = await admin.from("payments").update({ status: "paid", provider: String(body.method || "checkout").toLowerCase(), provider_reference: String(body.reference || `SIM-${Date.now()}`), updated_at: new Date().toISOString() }).eq("order_id", order.id).eq("customer_id", profile.id);
      if (updated.error) throw updated.error;

      const secret = orderCodeSecret();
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
          customer_total: Number(order.customer_total || 0), fulfilment_mode: order.fulfilment_mode, scheduled_date: date, scheduled_slot: order.scheduled_slot, delivery_address: order.delivery_address ?? null, status: "confirmed",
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


    if (action === "staff_cancel_order") {
      // Operations / Super Admin cancel an order with a reason. A paid order also gets a refund record for Finance to pay out; no money moves here.
      if (profile.role !== "operations" && profile.role !== "admin") return NextResponse.json({ error: "Not authorised." }, { status: 403 });
      const staff = { role: profile.role, team: profile.staff_team, active: profile.staff_active };
      if (!canUpdateOrders(staff) && !canProcessCancellations(staff)) return NextResponse.json({ error: "Your team can view orders but not cancel them." }, { status: 403 });
      const orderId = String(body.orderId || "");
      const reason = String(body.reason || "").trim().slice(0, 500);
      if (reason.length < 5) return NextResponse.json({ error: "Give the reason for cancelling this order (at least a few words). It is kept in the audit log." }, { status: 400 });
      const { data: order } = await admin.from("orders").select("id,order_number,customer_id,vendor_id,status,customer_total,payments(id,status,amount,provider)").eq("id", orderId).maybeSingle();
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      if (["cancelled", "completed", "delivered"].includes(String(order.status))) return NextResponse.json({ error: `This order is already ${String(order.status).replace(/_/g, " ")} and cannot be cancelled.` }, { status: 409 });
      const pays = (Array.isArray(order.payments) ? order.payments : []) as Array<{ id: string; status?: string; amount?: number; provider?: string }>;
      const paidPayment = pays.find((p) => ["paid", "captured", "success"].includes(String(p.status || "").toLowerCase()));
      const now = new Date().toISOString();
      const updated = await admin.from("orders").update({ status: "cancelled", updated_at: now }).eq("id", orderId);
      if (updated.error) throw updated.error;
      await admin.from("payments").update({ status: "cancelled", updated_at: now }).eq("order_id", orderId).eq("status", "pending");
      let refundDue = 0;
      if (paidPayment) {
        refundDue = Number(paidPayment.amount || order.customer_total || 0);
        const req = await admin.from("cancellation_requests").insert({ order_id: orderId, customer_id: order.customer_id, reason, ai_decision: "cancelled_by_staff", status: "approved", operations_decision_by: profile.id, operations_note: reason, decided_at: now, recommended_refund: refundDue }).select("id").single();
        if (req.error) throw req.error;
        const reversal = await admin.from("payment_reversals").insert({ cancellation_id: req.data.id, payment_id: paidPayment.id, amount: refundDue, status: "pending", approved_by: profile.id });
        if (reversal.error) throw reversal.error;
      }
      const label = String(order.order_number || orderId.slice(0, 8));
      const { data: vendorRow } = await admin.from("vendors").select("owner_id").eq("id", order.vendor_id).maybeSingle();
      await admin.from("notifications").insert([
        { recipient_id: order.customer_id, kind: "order", title: "Your order was cancelled", body: `Order ${label} was cancelled by Sheplates support. ${refundDue ? `Your payment of ₹${refundDue.toFixed(2)} will be refunded to the original payment method.` : "Nothing was charged."}`, entity_type: "order", entity_id: orderId },
        ...(vendorRow?.owner_id ? [{ recipient_id: String(vendorRow.owner_id), kind: "order", title: "An order was cancelled", body: `Order ${label} was cancelled by Sheplates support. Reason: ${reason}`, entity_type: "order", entity_id: orderId }] : []),
      ]).then(() => undefined, () => undefined);
      await admin.from("audit_logs").insert({ actor_id: profile.id, actor_role: profile.role, action: "order_cancelled_by_staff", entity_type: "order", entity_id: orderId, before_data: { status: order.status, order_number: order.order_number }, after_data: { status: "cancelled", reason, refund_due: refundDue || null } }).then(() => undefined, () => undefined);
      return NextResponse.json({ ok: true, refundDue, snapshot: await commerceSnapshot(ctx) });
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

      // Operations: only the teams whose access allows it may change an order or cancel one (Customer Experience; the Super Admin).
      if (profile.role === "operations") {
        const allowedToChange = nextStatus === "cancelled" ? (canUpdateOrders({ role: profile.role, team: profile.staff_team, active: profile.staff_active }) || canProcessCancellations({ role: profile.role, team: profile.staff_team, active: profile.staff_active })) : canUpdateOrders({ role: profile.role, team: profile.staff_team, active: profile.staff_active });
        if (!allowedToChange) return NextResponse.json({ error: "Your team can view orders but not change them." }, { status: 403 });
      }
      if ((profile.role === "operations" || profile.role === "admin") && orderId) {
        const before = await admin.from("orders").select("status,order_number").eq("id", orderId).maybeSingle();
        await admin.from("audit_logs").insert({
          actor_id: profile.id, actor_role: profile.role, action: nextStatus === "cancelled" ? "order_cancelled_by_staff" : "order_status_changed_by_staff",
          entity_type: "order", entity_id: orderId, before_data: { status: before.data?.status ?? null, order_number: before.data?.order_number ?? null }, after_data: { status: nextStatus },
        }).then(() => undefined, () => undefined);
      }

      if (nextStatus === "cancelled") {
        const { data: order } = await admin.from("orders").select("id,vendor_id,customer_id,order_number,fulfilment_mode,scheduled_date,status,payments(id,status,provider)").eq("id", orderId).maybeSingle();
        if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
        if (profile.role === "customer" && order.customer_id !== profile.id) {
          return NextResponse.json({ error: "Not authorised." }, { status: 403 });
        }
        if (profile.role === "vendor" && order.vendor_id !== profile.vendor_id) {
          return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
        }
        // Customers and vendors may only cancel an unpaid order (or, for the customer, close a missed delivery): see lib/order-cancel-rules.ts.
        {
          const pays = Array.isArray(order.payments) ? order.payments : [];
          const allowed = canCancelOrder({
            role: profile.role,
            status: String(order.status || ""),
            paid: pays.some((p: { status?: string }) => ["paid", "captured", "success", "refunded"].includes(String(p.status || "").toLowerCase())),
            foodDrop: pays.some((p: { provider?: string }) => p.provider === "food_drop_pickup"),
            scheduledDate: order.scheduled_date ? String(order.scheduled_date) : null,
            today: new Date().toISOString().slice(0, 10),
          });
          if (!allowed) {
            return NextResponse.json({ error: "Only an unpaid order can be cancelled here. For a paid order, ask Operations for a cancellation review." }, { status: 409 });
          }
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

      const secret = orderCodeSecret();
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

      const secret = orderCodeSecret();
      if (!secret) return NextResponse.json({ error: "Order verification is not set up on this server." }, { status: 503 });
      const codeHash = hashOrderVerificationCode(orderId, rawCode, secret);

      // Who may try a code is decided here, before anything is counted: a store only for its own orders, and Operations only with write access
      // to Orders. (The database function counts wrong tries and locks the order, so it must never be reachable by anyone else.)
      const target = await admin.from("orders").select("id,vendor_id").eq("id", orderId).maybeSingle();
      if (target.error || !target.data) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      if (profile.role === "vendor" && target.data.vendor_id !== profile.vendor_id) return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
      if (profile.role === "operations" && !canUpdateOrders({ role: profile.role, team: profile.staff_team, active: profile.staff_active })) return NextResponse.json({ error: "Your team can look at orders but not change them." }, { status: 403 });

      // Try stored procedure first if migration was run
      try {
        const rpcRes = await admin.rpc("verify_order_verification_code", {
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
      if (profile.role === "operations" && !canUpdateOrders({ role: profile.role, team: profile.staff_team, active: profile.staff_active })) return NextResponse.json({ error: "Your team can look at orders but not change them." }, { status: 403 });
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

      // The reason is mandatory and must be on record: who completed which order without a code, and why.
      const auditWrite = await admin.from("audit_logs").insert({
        actor_id: profile.id,
        actor_role: profile.role,
        action: "operations_override_completion",
        entity_type: "orders",
        entity_id: orderId,
        before_data: { status: order.status },
        after_data: { status: nextStatus, reason, order_number: order.order_number, fulfilment_mode: order.fulfilment_mode, completed_via_override: true },
      });
      if (auditWrite.error) console.error("Could not write the override audit entry:", auditWrite.error.message);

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
      const staffProblem = nameProblem(row.full_name, "Staff name", LIMITS.person) || phoneProblem(row.phone);
      if (staffProblem) return NextResponse.json({ error: staffProblem }, { status: 400 });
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
      const { data: order } = await admin.from("orders").select("id,vendor_id,customer_id,fulfilment_mode").eq("id", orderId).maybeSingle();
      if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
      if (profile.role === "vendor" && order.vendor_id !== profile.vendor_id) return NextResponse.json({ error: "This order belongs to another store." }, { status: 403 });
      if (staffId && order.fulfilment_mode !== "vendor_delivery") return NextResponse.json({ error: "A delivery person can only be assigned to orders the store delivers itself, not to pick-ups or courier hand-overs." }, { status: 400 });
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
          updated_at: new Date().toISOString(),
        };
        const insRes = await admin.from("vendor_documents").insert(insertPayload);
        if (insRes.error && /file_name/i.test(insRes.error.message)) {
          delete insertPayload.file_name;
          await admin.from("vendor_documents").insert(insertPayload);
        }
      } else if (existing?.id) {
        // Update the current document
        const updatePayload: Record<string, unknown> = {
          document_number: documentNumber,
          expiry_date: expiryDate,
          updated_at: new Date().toISOString(),
        };
        if (docPath && docPath !== "pending-upload") updatePayload.storage_path = docPath;
        if (docFileName) updatePayload.file_name = docFileName;
        if (isResubmit) updatePayload.verification_status = "submitted";

        const updRes = await admin.from("vendor_documents").update(updatePayload).eq("id", existing.id);
        if (updRes.error && /file_name/i.test(updRes.error.message)) {
          delete updatePayload.file_name;
          await admin.from("vendor_documents").update(updatePayload).eq("id", existing.id);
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
          updated_at: new Date().toISOString(),
        };
        const insRes = await admin.from("vendor_documents").insert(insertPayload);
        if (insRes.error && /file_name/i.test(insRes.error.message)) {
          delete insertPayload.file_name;
          await admin.from("vendor_documents").insert(insertPayload);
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

    if (action === "vendor_markups") {
      // The vendor sees what Sheplates added on top of each of their own items, so the catalogue shows the price customers pay.
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const items = await admin.from("vendor_menu_items").select("id").eq("vendor_id", profile.vendor_id);
      if (items.error) throw items.error;
      const ids = (items.data || []).map((row) => row.id as string);
      const markups: Record<string, number> = {};
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = await admin.from("vendor_item_markups").select("menu_item_id,markup_percent").in("menu_item_id", ids.slice(i, i + 100));
        if (chunk.error) throw chunk.error;
        for (const row of chunk.data || []) markups[String(row.menu_item_id)] = Number(row.markup_percent || 0);
      }
      return NextResponse.json({ markups });
    }

    if (action === "list_outlets") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const result = await admin.from("vendor_outlets").select("id,name,address,latitude,longitude,service_radius_km,open_today,active,certificate_number,certificate_expiry").eq("vendor_id", profile.vendor_id).eq("active", true).order("created_at", { ascending: true });
      if (result.error) throw result.error;
      return NextResponse.json({ outlets: result.data || [] });
    }

    if (action === "create_outlet") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const name = String(body.name || "").trim().slice(0, 80);
      const address = String(body.address || "").trim().slice(0, 300);
      if (name.length < 2) return NextResponse.json({ error: "Enter the outlet or POS name." }, { status: 400 });
      if (address.length < 8) return NextResponse.json({ error: "Enter the complete outlet address." }, { status: 400 });
      const { data: home } = await admin.from("vendors").select("latitude,longitude,service_radius_km").eq("id", profile.vendor_id).maybeSingle();
      const latitude = Number.isFinite(Number(body.latitude)) ? Number(body.latitude) : Number(home?.latitude ?? 0);
      const longitude = Number.isFinite(Number(body.longitude)) ? Number(body.longitude) : Number(home?.longitude ?? 0);
      const inserted = await admin.from("vendor_outlets").insert({ vendor_id: profile.vendor_id, name, address, latitude, longitude, service_radius_km: Number(home?.service_radius_km || 5), open_today: false }).select("id,name,address,latitude,longitude,service_radius_km,open_today,active,certificate_number,certificate_expiry").single();
      if (inserted.error) throw inserted.error;
      const auditWrite = await admin.from("audit_logs").insert({ actor_id: profile.id, actor_role: profile.role, action: "vendor_outlet_created", entity_type: "vendor_outlets", entity_id: inserted.data.id, before_data: null, after_data: { name, address, vendor_id: profile.vendor_id } });
      if (auditWrite.error) console.error("Could not write the outlet audit entry:", auditWrite.error.message);
      return NextResponse.json({ ok: true, outlet: inserted.data });
    }

    if (action === "save_outlet_certificate") {
      if (profile.role !== "vendor" || !profile.vendor_id) return NextResponse.json({ error: "Vendor access required." }, { status: 403 });
      const outletId = String(body.outletId || "");
      const result = await admin.from("vendor_outlets").update({ certificate_number: String(body.certificateNumber || "") || null, certificate_expiry: body.certificateExpiry ? String(body.certificateExpiry) : null, updated_at: new Date().toISOString() }).eq("id", outletId).eq("vendor_id", profile.vendor_id);
      if (result.error) throw result.error;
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