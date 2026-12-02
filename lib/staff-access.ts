// Staff teams, levels and what each may do in each Operations module ("Access Levels & Permissions", Ops Dashboard, 9 Nov 2026).
//
// The same table lives in the database (supabase/V9_33_STAFF_ACCESS.sql, table staff_access_matrix) where it is enforced on every read and
// write. This file holds the table for the server routes and the screens, and a test checks the two stay identical.

export const STAFF_TEAMS = ["vendor_growth", "customer_experience", "finance"] as const;
export type StaffTeam = (typeof STAFF_TEAMS)[number];
export const STAFF_LEVELS = ["executive", "manager"] as const;
export type StaffLevel = (typeof STAFF_LEVELS)[number];

export const TEAM_LABEL: Record<StaffTeam, string> = {
  vendor_growth: "Vendor Growth",
  customer_experience: "Customer Experience",
  finance: "Finance",
};
export const LEVEL_LABEL: Record<StaffLevel, string> = { executive: "Executive", manager: "Manager" };

export const STAFF_MODULES = [
  "command_centre", "ai_insights", "p0_connect", "vendor_onboarding", "vendor_verification", "store_radius", "item_pricing",
  "rfq_desk", "orders", "cancellations", "vendor_payments", "reports", "stories_monitor", "ticket_centre",
] as const;
export type StaffModule = (typeof STAFF_MODULES)[number];

/** none: hidden. read: may look, cannot change. limited / custom: a reduced view. full: may change things. */
export type AccessLevel = "none" | "read" | "limited" | "custom" | "full";

/** The name of each module in the navigation. */
export const MODULE_LABEL: Record<StaffModule, string> = {
  command_centre: "Command centre", ai_insights: "AI insights", p0_connect: "P0 Connect vendors", vendor_onboarding: "Vendor onboarding",
  vendor_verification: "Vendor verification", store_radius: "Store & radius", item_pricing: "Item pricing", rfq_desk: "RFQ desk",
  orders: "Orders", cancellations: "Cancellations", vendor_payments: "Vendor payments", reports: "Reports",
  stories_monitor: "Stories monitor", ticket_centre: "Ticket centre",
};
export const MODULE_OF_NAV: Record<string, StaffModule> = Object.fromEntries(Object.entries(MODULE_LABEL).map(([module, label]) => [label, module as StaffModule]));

export const ACCESS_MATRIX: Record<StaffTeam, Record<StaffModule, AccessLevel>> = {
  vendor_growth: {
    command_centre: "custom", ai_insights: "limited", p0_connect: "full", vendor_onboarding: "full", vendor_verification: "full",
    store_radius: "full", item_pricing: "full", rfq_desk: "full", orders: "read", cancellations: "read", vendor_payments: "none",
    reports: "limited", stories_monitor: "full", ticket_centre: "limited",
  },
  customer_experience: {
    command_centre: "custom", ai_insights: "limited", p0_connect: "none", vendor_onboarding: "none", vendor_verification: "none",
    store_radius: "read", item_pricing: "read", rfq_desk: "read", orders: "full", cancellations: "full", vendor_payments: "none",
    reports: "limited", stories_monitor: "none", ticket_centre: "full",
  },
  finance: {
    command_centre: "custom", ai_insights: "full", p0_connect: "read", vendor_onboarding: "read", vendor_verification: "read",
    store_radius: "none", item_pricing: "read", rfq_desk: "none", orders: "read", cancellations: "read", vendor_payments: "full",
    reports: "full", stories_monitor: "none", ticket_centre: "limited",
  },
};

/** What the screens receive from the database function my_staff_access(). */
export type StaffAccess = {
  role: "operations" | "admin";
  team: StaffTeam | null;
  level: StaffLevel | null;
  active: boolean;
  /** the Super Admin, or an Operations user who has not been given a team yet (keeps today's full access) */
  unscoped: boolean;
  can_download: boolean;
  mfa_required: boolean;
  /** the Super Admin has switched the second sign-in step on */
  mfa_enforced?: boolean;
  /** false while the second step is missing or the sign-in is too old */
  security_ok?: boolean;
  session_hours?: number;
  idle_minutes?: number;
  modules: Partial<Record<StaffModule, AccessLevel>>;
};

/** The same answer as the database's staff_access(): used by the server routes. */
export function accessOf(person: { role: string; team?: string | null; active?: boolean | null }, module: StaffModule): AccessLevel {
  if (person.active === false) return "none";
  if (person.role === "admin") return "full";
  if (person.role !== "operations") return "none";
  if (!person.team) return "full"; // an Operations user with no team yet keeps today's access until the Super Admin assigns one
  return ACCESS_MATRIX[person.team as StaffTeam]?.[module] ?? "none";
}
export const canRead = (person: Parameters<typeof accessOf>[0], module: StaffModule) => accessOf(person, module) !== "none";
export const canWrite = (person: Parameters<typeof accessOf>[0], module: StaffModule) => accessOf(person, module) === "full";

/** Downloads: the Super Admin, unscoped Operations users and Managers. Executives cannot download reports. */
export function canDownload(person: { role: string; team?: string | null; level?: string | null; active?: boolean | null }): boolean {
  if (person.active === false) return false;
  if (person.role === "admin") return true;
  return person.role === "operations" && (!person.team || person.level === "manager");
}

/** Finance and the Super Admin must sign in with a second factor. */
export function mfaRequired(person: { role: string; team?: string | null; active?: boolean | null }): boolean {
  if (person.active === false) return false;
  return person.role === "admin" || (person.role === "operations" && person.team === "finance");
}

// ---- What each team sees of an order (applied on the server before anything reaches the browser) ---------------------------

type OrderRow = Record<string, unknown>;
const without = (row: OrderRow, keys: string[]) => { const copy = { ...row }; for (const key of keys) delete copy[key]; return copy; };

const COMMISSION_FIELDS = ["commission_percent", "commission_amount", "vendor_payout", "markup_total", "vendor_base_total"];
const CUSTOMER_FIELDS = ["customer_id", "delivery_address", "tracking_latitude", "tracking_longitude"];

function maskItems(order: OrderRow, dropVendorPrice: boolean): OrderRow {
  if (!Array.isArray(order.order_items)) return order;
  return { ...order, order_items: (order.order_items as OrderRow[]).map((item) => (dropVendorPrice ? without(item, ["vendor_base_price"]) : item)) };
}

/**
 * Vendor Growth: only deliveries due today and tomorrow, no customer information and no transaction or money details.
 * Customer Experience: customer information for tickets, but no commission, vendor payout, markup or transaction ids.
 * Finance: order values and transaction records, but no customer address or live location.
 * Everyone else with a team: nothing. Unscoped staff and the Super Admin see everything, as before.
 */
export function maskOrdersForStaff(orders: OrderRow[], person: { role: string; team?: string | null; active?: boolean | null }, todayIso: string, tomorrowIso: string): OrderRow[] {
  if (person.role === "admin" || !person.team) return orders;
  if (person.active === false || !canRead(person, "orders")) return [];
  if (person.team === "vendor_growth") {
    return orders
      .filter((order) => [todayIso, tomorrowIso].includes(String(order.scheduled_date || "")) && !["cancelled", "expired"].includes(String(order.status || "").toLowerCase()))
      .map((order) => maskItems(without(order, [...CUSTOMER_FIELDS, ...COMMISSION_FIELDS, "payments", "customer_total", "total_amount", "subtotal", "gst_amount", "gst_rate",
        "tax_amount", "delivery_fee", "discount_amount", "cancellation_fee", "invoice_type"]), true));
  }
  if (person.team === "customer_experience") {
    return orders.map((order) => {
      const payments = Array.isArray(order.payments) ? (order.payments as OrderRow[]).map((payment) => without(payment, ["amount", "provider_reference"])) : order.payments;
      return maskItems({ ...without(order, COMMISSION_FIELDS), ...(payments ? { payments } : {}) }, true);
    });
  }
  // finance
  return orders.map((order) => without(order, CUSTOMER_FIELDS));
}

/** Which order actions a person may take from the Operations screens. */
export function canUpdateOrders(person: Parameters<typeof accessOf>[0]) { return canWrite(person, "orders"); }
export function canProcessCancellations(person: Parameters<typeof accessOf>[0]) { return canWrite(person, "cancellations"); }

/** Which reports each team may open ("Reports" rows of the permission tables). Unscoped staff and the Super Admin see all of them. */
export const REPORTS_BY_TEAM: Record<StaffTeam, string[]> = {
  vendor_growth: ["vendors", "tickets"],
  customer_experience: ["orders", "tickets", "cancellations"],
  finance: ["orders", "zoho_orders", "payments", "cancellations", "vendors", "tickets"],
};
export function reportsFor(person: { role: string; team?: string | null }, all: string[]): string[] {
  if (person.role === "admin" || !person.team) return all;
  const allowed = REPORTS_BY_TEAM[person.team as StaffTeam] || [];
  return all.filter((key) => allowed.includes(key));
}
