type Role = "customer" | "vendor" | "operations" | "admin";

type AgentHistoryItem = { role: "user" | "agent"; text: string; productIds?: string[] };

export type BasketItem = {
  productId: string;
  quantity: number;
};

export type KitchenConflict = {
  currentVendorName: string;
  requestedVendorName: string;
  conflictingProductId: string;
  requestedQuantity: number;
};

import type { SelectableOrder } from "@/lib/ai-conversation-server";
import type { AgentBooking } from "@/lib/agent-booking";

export type CommerceResult = {
  reply: string;
  intent: "browse" | "recommend" | "add_to_basket" | "remove_from_basket" | "view_basket" | "track" | "navigate" | "support" | "quality_issue" | "clarify" | "answer" | "other";
  budget: number;
  selectedProductIds: string[];
  basketProductIds: string[];
  basketItems?: BasketItem[];
  /** A repeating delivery the customer asked for. The app opens the schedule form with these values; the customer confirms and pays. */
  booking?: AgentBooking | null;
  removeProductIds: string[];
  navigateTo: "" | "Marketplace" | "Cart" | "My schedule" | "Monthly requirement" | "My quotations" | "Orders" | "Profile & food" | "Ticket centre";
  clarifyingQuestion: string;
  requiresPhoto: boolean;
  targetOrderId: string;
  selectableOrders?: SelectableOrder[];
  createTicket: boolean;
  ticketSubject: string;
  ticketCategory: "Order" | "Payment" | "Vendor" | "Delivery" | "Other";
  ticketPriority: "Low" | "Normal" | "High" | "Urgent";
  memoryUpdates?: Array<{ key: string; value: string; confidence: number }>;
  conversationId?: string;
  kitchenConflict?: KitchenConflict;
};

type UruvChoiceMessage = {
  role?: string;
  content?: string | Array<{ type?: string; text?: string; refusal?: string }> | null;
  refusal?: string | null;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
};

type UruvChatResponse = {
  id?: string;
  status?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: UruvChoiceMessage;
    delta?: { content?: string | null };
  }>;
  error?: { message?: string; code?: string; type?: string } | null;
};

type ToolDefinition = 
  | {
      type: "function";
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      strict?: true;
    }
  | {
      type: "function";
      function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
        strict?: true;
      };
    };

function normalizeTool(tool: ToolDefinition) {
  if ("function" in tool && tool.function) return { type: "function", function: tool.function };
  const flat = tool as { type: "function"; name: string; description: string; parameters: Record<string, unknown>; strict?: true };
  return {
    type: "function",
    function: {
      name: flat.name,
      description: flat.description,
      parameters: flat.parameters,
      strict: flat.strict,
    },
  };
}

type ToolCall = { callId: string; name: string; args: Record<string, unknown> };

const MEMORY_KEYS = ["preferred_budget", "dietary_preference", "favorite_categories", "favorite_products", "disliked_items", "calorie_target", "protein_preference", "delivery_window", "household_preference"] as const;

function asObjects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")) : [];
}

function text(value: unknown) { return String(value ?? "").trim(); }
function number(value: unknown, fallback = 0) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : fallback; }

function productId(row: Record<string, unknown>) { return text(row.item_id || row.id); }
function productName(row: Record<string, unknown>) { return text(row.item_name || row.name || "Product"); }
function productPrice(row: Record<string, unknown>) { return number(row.customer_price ?? row.vendorPrice ?? row.vendor_base_price, 0); }
function productCalories(row: Record<string, unknown>) { return number(row.calories_per_unit ?? row.calories, 0); }
function productProtein(row: Record<string, unknown>) { return number(row.protein_g ?? row.protein, 0); }
function productDistance(row: Record<string, unknown>) { return number(row.distance_km ?? row.liveDistanceKm, 0); }
function productDietaryTags(row: Record<string, unknown>) {
  const value = row.dietary_tags ?? row.dietaryTags;
  return Array.isArray(value) ? value.map(text).filter(Boolean) : text(value).split(",").map((item) => item.trim()).filter(Boolean);
}

function compactProduct(row: Record<string, unknown>) {
  return {
    item_id: productId(row),
    name: productName(row),
    vendor_id: text(row.vendor_id || row.vendorId),
    vendor_name: text(row.vendor_name || row.vendorName || row.businessName),
    category: text(row.category),
    unit: text(row.unit || row.baseUnit),
    price: productPrice(row),
    stock: number(row.stock_quantity ?? row.stock, 0),
    calories: productCalories(row),
    protein_g: productProtein(row),
    carbs_g: number(row.carbs_g ?? row.carbs, 0),
    fat_g: number(row.fat_g ?? row.fat, 0),
    fibre_g: number(row.fibre_g ?? row.fibre, 0),
    nutrition_available: productCalories(row) > 0 && text(row.nutrition_status).toLowerCase() !== "pending_review",
    dietary_tags: productDietaryTags(row),
    distance_km: productDistance(row),
    delivery_enabled: Boolean(row.delivery_enabled ?? row.delivery),
    pickup_enabled: Boolean(row.pickup_enabled ?? row.pickup),
  };
}

function customerTools(): ToolDefinition[] {
  return [
    {
      type: "function", name: "search_catalogue",
      description: "Search the signed-in customer's currently serviceable Sheplates catalogue. Use this whenever the customer asks what is available, nearby, cheaper, healthier, lower calorie, higher protein, from a category, from a vendor, or suitable for a budget. Returns only real currently serviceable items.",
      parameters: {
        type: "object", additionalProperties: false,
        properties: {
          query: { type: "string", description: "Optional product/vendor/category words to match. Use an empty string when filters alone express the request." },
          category: { type: "string", description: "Optional exact or partial category." },
          vendor: { type: "string", description: "Optional vendor name." },
          max_price: { type: "number", description: "Maximum price for one item when the request implies one. Use 0 when there is no price limit." },
          max_calories: { type: "number", description: "Maximum calories per selling pack. Use 0 when there is no limit." },
          min_protein: { type: "number", description: "Minimum protein grams per selling pack." },
          dietary_tags: { type: "array", items: { type: "string" }, description: "Dietary tags the item should match." },
          max_distance_km: { type: "number", description: "Optional maximum distance in kilometres. Use 0 when there is no limit." },
          sort_by: { type: "string", enum: ["relevance", "price_low", "calories_low", "protein_high", "distance_low"] },
          limit: { type: "integer", minimum: 1, maximum: 12 },
        },
        required: ["query", "category", "vendor", "max_price", "max_calories", "min_protein", "dietary_tags", "max_distance_km", "sort_by", "limit"],
      }, strict: true,
    },
    {
      type: "function", name: "get_customer_context",
      description: "Get the signed-in customer's own food preferences and remembered commerce preferences. Use when personalization is useful. Never returns another customer's information.",
      parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true,
    },
    {
      type: "function", name: "get_current_cart",
      description: "Get the signed-in customer's current review basket.",
      parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true,
    },
    {
      type: "function", name: "build_cart",
      description: "Validate a proposed basket against the current serviceable catalogue and calculate the live total. This is read-only and never checks out or charges the customer. Use before proposing a multi-item basket or when the customer asks to add a set of items.",
      parameters: {
        type: "object", additionalProperties: false,
        properties: {
          items: { type: "array", minItems: 1, maxItems: 12, items: { type: "object", additionalProperties: false, properties: { item_id: { type: "string" }, quantity: { type: "number", minimum: 0.001 } }, required: ["item_id", "quantity"] } },
          budget: { type: "number", description: "Use -1 when no overall basket budget was stated." },
        },
        required: ["items", "budget"],
      }, strict: true,
    },
    {
      type: "function", name: "get_order_history",
      description: "Get recent orders belonging only to the signed-in customer. Use for repeat-order, purchase-history and order questions.",
      parameters: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 20 } }, required: ["limit"] }, strict: true,
    },
    {
      type: "function", name: "get_order_status",
      description: "Get one order belonging to the signed-in customer. Use when the customer refers to an order number or asks about a specific or next order.",
      parameters: { type: "object", additionalProperties: false, properties: { order_reference: { type: "string" } }, required: ["order_reference"] }, strict: true,
    },
    {
      type: "function", name: "get_schedules",
      description: "Get the signed-in customer's own recurring product schedules.",
      parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true,
    },
    {
      type: "function", name: "get_quotations",
      description: "Get the signed-in customer's own monthly requirements and vendor quotations.",
      parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true,
    },
    {
      type: "function", name: "list_vendors",
      description: "List verified kitchens, home chefs, and vendors currently available to the signed-in customer. Use whenever the customer asks to list or show vendors/kitchens.",
      parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true,
    },
  ];
}

function vendorTools(): ToolDefinition[] {
  return [
    { type: "function", name: "get_vendor_workspace", description: "Get the signed-in vendor's own store profile and operational status.", parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true },
    { type: "function", name: "search_vendor_catalogue", description: "Search only the signed-in vendor's own catalogue and stock.", parameters: { type: "object", additionalProperties: false, properties: { query: { type: "string" }, low_stock_only: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: 30 } }, required: ["query", "low_stock_only", "limit"] }, strict: true },
    { type: "function", name: "get_vendor_orders", description: "Get only orders assigned to the signed-in vendor.", parameters: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["limit"] }, strict: true },
    { type: "function", name: "get_quote_opportunities", description: "Get RFQ opportunities visible to the signed-in vendor and that vendor's own quotations.", parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true },
    { type: "function", name: "get_vendor_payouts", description: "Get only the signed-in vendor's payouts and settlement records.", parameters: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["limit"] }, strict: true },
  ];
}

function operationsTools(admin: boolean): ToolDefinition[] {
  const base: ToolDefinition[] = [
    { type: "function", name: "get_operational_summary", description: "Get a compact operational summary across the records authorised for Operations.", parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true },
    { type: "function", name: "search_operational_orders", description: "Search authorised platform orders by status, vendor/customer reference or free text.", parameters: { type: "object", additionalProperties: false, properties: { query: { type: "string" }, status: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["query", "status", "limit"] }, strict: true },
    { type: "function", name: "search_vendors", description: "Search authorised vendor operational records. Use verification_status to list vendors by their verification state: 'submitted' means waiting for verification (pending review), 'verified' means approved, 'draft' means not yet submitted, 'rejected' means turned down. Use an empty string for any state.", parameters: { type: "object", additionalProperties: false, properties: { query: { type: "string", description: "Words to match in the vendor name, category, area or any field. Empty for no text filter." }, verification_status: { type: "string", description: "One of: submitted, verified, draft, rejected, or empty for any." }, operational_status: { type: "string", description: "One of: active, inactive, paused, or empty for any." }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["query", "verification_status", "operational_status", "limit"] }, strict: true },
    { type: "function", name: "get_operational_exceptions", description: "Get cancellations, payment/payout states and open support tickets that may need operational attention.", parameters: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["limit"] }, strict: true },
  ];
  if (admin) base.push(
    { type: "function", name: "get_campaigns", description: "Get Super Admin campaign and merchandising context.", parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true },
    { type: "function", name: "get_governance_summary", description: "Get Super Admin-only governance, settings, vendor-plan and audit context.", parameters: { type: "object", additionalProperties: false, properties: {}, required: [] }, strict: true },
  );
  return base;
}

function toolsForRole(role: Role) {
  const defined = role === "customer" ? customerTools() : role === "vendor" ? vendorTools() : operationsTools(role === "admin");
  // The chat endpoint expects each tool as { type, function: { name, ... } }; the flat form is rejected with a 422,
  // and She Agent would then silently fall back to its simple rule-based answers.
  return defined.map((tool) => normalizeTool(tool));
}

function filterSearch(products: Record<string, unknown>[], args: Record<string, unknown>) {
  const query = text(args.query).toLowerCase();
  const askedCategory = text(args.category).toLowerCase();
  const askedVendor = text(args.vendor).toLowerCase();
  // The model sometimes puts a dish word in the category or vendor field ("tiffin" as a category). A category or vendor that does not
  // exist in the catalogue is treated as ordinary search words instead of a filter that would hide everything.
  const knownCategories = products.map((row) => compactProduct(row).category.toLowerCase());
  const knownVendors = products.map((row) => compactProduct(row).vendor_name.toLowerCase());
  const category = askedCategory && knownCategories.some((c) => c.includes(askedCategory)) ? askedCategory : "";
  const vendor = askedVendor && knownVendors.some((v) => v.includes(askedVendor)) ? askedVendor : "";
  const terms = [query, askedCategory && !category ? askedCategory : "", askedVendor && !vendor ? askedVendor : ""].join(" ").split(/\s+/).filter((term) => term.length > 1);
  const maxPrice = number(args.max_price, -1);
  const maxCalories = number(args.max_calories, -1);
  const minProtein = number(args.min_protein, -1);
  const maxDistance = number(args.max_distance_km, -1);
  const tags = Array.isArray(args.dietary_tags) ? args.dietary_tags.map((tag) => text(tag).toLowerCase()).filter(Boolean) : [];
  const sortBy = text(args.sort_by) || "relevance";
  const limit = Math.max(1, Math.min(12, Math.floor(number(args.limit, 8))));
  const scored = products.map((row) => {
    const compact = compactProduct(row);
    const haystack = `${compact.name} ${compact.vendor_name} ${compact.category} ${compact.dietary_tags.join(" ")}`.toLowerCase();
    const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
    return { row, compact, score, haystack };
  }).filter(({ compact, score, haystack }) => {
    if (terms.length && score === 0) return false;
    if (category && !compact.category.toLowerCase().includes(category)) return false;
    if (vendor && !compact.vendor_name.toLowerCase().includes(vendor)) return false;
    // The model's answer format forces every field, so it sends 0 to mean "no limit". Only a positive number is a real limit.
    if (maxPrice > 0 && compact.price > maxPrice) return false;
    if (maxCalories > 0 && (!compact.nutrition_available || compact.calories > maxCalories)) return false;
    if (minProtein > 0 && compact.protein_g < minProtein) return false;
    if (maxDistance > 0 && compact.distance_km > maxDistance) return false;
    if (tags.length && !tags.every((tag) => haystack.includes(tag))) return false;
    return true;
  });
  scored.sort((a, b) => {
    if (sortBy === "price_low") return a.compact.price - b.compact.price;
    if (sortBy === "calories_low") return (a.compact.nutrition_available ? a.compact.calories : Number.POSITIVE_INFINITY) - (b.compact.nutrition_available ? b.compact.calories : Number.POSITIVE_INFINITY);
    if (sortBy === "protein_high") return b.compact.protein_g - a.compact.protein_g;
    if (sortBy === "distance_low") return a.compact.distance_km - b.compact.distance_km;
    return b.score - a.score || a.compact.distance_km - b.compact.distance_km || a.compact.price - b.compact.price;
  });
  return scored.slice(0, limit).map(({ compact }) => compact);
}

function executeTool(role: Role, context: Record<string, unknown>, name: string, args: Record<string, unknown>) {
  if (role === "customer") {
    const products = asObjects(context.availableProducts);
    if (name === "search_catalogue") {
      const items = filterSearch(products, args);
      const locationSet = context.locationSet !== false;
      return { count: items.length, items, source: "current_serviceable_marketplace", location_set: locationSet, ...(items.length === 0 && !locationSet ? { note: "The customer has not saved a delivery location, so nearby items cannot be found yet. Ask them to confirm their delivery location." } : {}) };
    }
    if (name === "get_customer_context") return { preferences: context.preferences || null, remembered_preferences: context.memory || [], delivery_location_saved: context.locationSet !== false };
    if (name === "get_current_cart") {
      const productMap = new Map<string, ReturnType<typeof compactProduct>>();
      for (const row of products) {
        const id = productId(row);
        if (id) productMap.set(id, compactProduct(row));
      }
      const items = asObjects(context.cartItems).map((row) => ({
        ...row,
        product: productMap.get(text(row.menu_item_id)) || null,
        line_total: Math.round(number(row.unit_price, 0) * number(row.quantity, 1) * 100) / 100,
      }));
      return { items, total: Math.round(items.reduce((sum, item) => sum + number(item.line_total, 0), 0) * 100) / 100 };
    }
    if (name === "build_cart") {
      const allowed = new Map<string, Record<string, unknown>>();
      for (const row of products) {
        const id = productId(row);
        if (id) allowed.set(id, row);
      }
      const requested = Array.isArray(args.items) ? args.items.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")) : [];
      const budget = number(args.budget, -1);
      let total = 0;
      const items = requested.map((request) => {
        const id = text(request.item_id); const quantity = Math.max(0.001, number(request.quantity, 1)); const row = allowed.get(id);
        if (!row) return { item_id: id, quantity, valid: false, reason: "Item is not currently serviceable" };
        const compact = compactProduct(row); const lineTotal = Math.round(compact.price * quantity * 100) / 100; total += lineTotal;
        return { ...compact, quantity, line_total: lineTotal, valid: true };
      });
      total = Math.round(total * 100) / 100;
      return { items, total, currency: "INR", within_budget: budget <= 0 || total <= budget + 0.001, budget: budget <= 0 ? null : budget, requires_customer_confirmation: true };
    }
    if (name === "get_order_history") {
      const limit = Math.max(1, Math.min(20, Math.floor(number(args.limit, 10))));
      const orders = [...asObjects(context.orders)].sort((a, b) => text(b.created_at).localeCompare(text(a.created_at)));
      return { orders: orders.slice(0, limit) };
    }
    if (name === "get_order_status") {
      const ref = text(args.order_reference).toLowerCase();
      const orders = asObjects(context.orders);
      const activeOrders = orders.filter((row) => !["cancelled", "completed", "delivered", "expired", "failed"].includes(text(row.status).toLowerCase()));
      const latestOrder = [...orders].sort((a, b) => text(b.created_at || b.date).localeCompare(text(a.created_at || a.date)))[0];
      const latestActive = [...activeOrders].sort((a, b) => text(b.created_at || b.date).localeCompare(text(a.created_at || a.date)))[0];
      const order = orders.find((row) => text(row.id).toLowerCase() === ref || text(row.order_number).toLowerCase() === ref || text(row.orderNumber).toLowerCase() === ref) ||
        orders.find((row) => text(row.description).toLowerCase().includes(ref)) ||
        (ref === "next" || ref === "active" ? (latestActive || latestOrder) : undefined) ||
        (["latest", "last", "recent", "order", "food", "parcel", "delivery"].includes(ref) ? (latestActive || latestOrder) : undefined);
      return order ? { order, otherActiveOrders: activeOrders.filter((o) => o !== order) } : (latestActive || latestOrder ? { order: latestActive || latestOrder, note: `Could not find an order specifically for '${ref}'. Showing your active order instead.` } : { error: "No matching order exists in this customer account." });
    }
    if (name === "get_schedules") return { schedules: context.schedules || [] };
    if (name === "get_quotations") return { requirements: context.requirements || [], quotations: context.quotations || [] };
    if (name === "list_vendors") {
      const directVendors = asObjects(context.vendors);
      if (directVendors.length > 0) {
        return { count: directVendors.length, vendors: directVendors.map((v) => ({ id: v.id, name: v.businessName || v.name, category: v.category })) };
      }
      const vendorMap = new Map<string, { id: string; name: string; categories: string[] }>();
      for (const row of products) {
        const vId = text(row.vendor_id || row.vendorId);
        const vName = text(row.vendor_name || row.vendorName || row.businessName);
        if (vName && vName !== "Verified kitchen") {
          const entry = vendorMap.get(vId) || { id: vId || vName, name: vName, categories: [] };
          if (row.category && !entry.categories.includes(text(row.category))) entry.categories.push(text(row.category));
          vendorMap.set(entry.id, entry);
        }
      }
      return { count: vendorMap.size, vendors: Array.from(vendorMap.values()) };
    }
  }

  if (role === "vendor") {
    if (name === "get_vendor_workspace") return { vendor: context.vendor || null };
    if (name === "search_vendor_catalogue") {
      const query = text(args.query).toLowerCase(); const lowStock = Boolean(args.low_stock_only); const limit = Math.max(1, Math.min(30, Math.floor(number(args.limit, 20))));
      const products = asObjects(context.products).filter((row) => {
        const hay = `${text(row.name)} ${text(row.category)} ${text(row.unit)}`.toLowerCase();
        if (query && !query.split(/\s+/).every((term) => hay.includes(term))) return false;
        if (lowStock && number(row.stock_quantity, 0) > 10) return false;
        return true;
      }).slice(0, limit);
      return { count: products.length, products };
    }
    if (name === "get_vendor_orders") return { orders: asObjects(context.orders).slice(0, Math.max(1, Math.min(50, Math.floor(number(args.limit, 20))))) };
    if (name === "get_quote_opportunities") return { opportunities: context.quoteOpportunities || context.quoteInvitations || [], quotations: context.quotations || [] };
    if (name === "get_vendor_payouts") return { payouts: asObjects(context.payouts).slice(0, Math.max(1, Math.min(50, Math.floor(number(args.limit, 20))))) };
  }

  if (role === "operations" || role === "admin") {
    if (name === "get_operational_summary") return {
      customers: asObjects(context.customers).length, vendors: asObjects(context.vendors).length, products: asObjects(context.products).length,
      orders: asObjects(context.orders).length, open_cancellations: asObjects(context.cancellations).filter((row) => !["approved", "rejected", "refunded"].includes(text(row.status).toLowerCase())).length,
      open_tickets: asObjects(context.tickets).filter((row) => !["resolved", "closed"].includes(text(row.status).toLowerCase())).length,
    };
    if (name === "search_operational_orders") {
      const query = text(args.query).toLowerCase(); const status = text(args.status).toLowerCase(); const limit = Math.max(1, Math.min(50, Math.floor(number(args.limit, 20))));
      const rows = asObjects(context.orders).filter((row) => {
        const hay = Object.values(row).map(text).join(" ").toLowerCase();
        return (!query || hay.includes(query)) && (!status || text(row.status).toLowerCase().includes(status));
      }).slice(0, limit);
      return { count: rows.length, orders: rows };
    }
    if (name === "search_vendors") {
      const query = text(args.query).toLowerCase(); const limit = Math.max(1, Math.min(50, Math.floor(number(args.limit, 20))));
      const verification = text(args.verification_status).toLowerCase(); const operational = text(args.operational_status).toLowerCase();
      const all = asObjects(context.vendors).filter((row) => (!verification || text(row.verification_status).toLowerCase() === verification) && (!operational || text(row.operational_status).toLowerCase() === operational));
      const rows = all.filter((row) => !query || Object.values(row).map(text).join(" ").toLowerCase().includes(query)).slice(0, limit);
      return { count: rows.length, vendors: rows };
    }
    if (name === "get_operational_exceptions") {
      const limit = Math.max(1, Math.min(50, Math.floor(number(args.limit, 20))));
      return { cancellations: asObjects(context.cancellations).slice(0, limit), payments: asObjects(context.payments).slice(0, limit), payouts: asObjects(context.payouts).slice(0, limit), tickets: asObjects(context.tickets).slice(0, limit) };
    }
    if (role === "admin" && name === "get_campaigns") return { campaigns: context.campaigns || [], platformSettings: context.platformSettings || [] };
    if (role === "admin" && name === "get_governance_summary") return { audit: asObjects(context.audit).slice(0, 50), vendorPlans: context.vendorPlans || [], assistantActions: asObjects(context.assistantActions).slice(0, 50) };
  }
  return { error: "Tool is not available in this role workspace.", available_tools: toolsForRole(role).map((tool) => (tool as { function?: { name?: string } }).function?.name).filter(Boolean) };
}

function functionCalls(response: UruvChatResponse): ToolCall[] {
  return (response.choices?.[0]?.message?.tool_calls || []).map((item) => {
    let args: Record<string, unknown> = {};
    const fnName = item.function?.name || "";
    try { args = JSON.parse(item.function?.arguments || "{}") as Record<string, unknown>; } catch { args = {}; }
    return { callId: item.id || fnName || "call", name: fnName, args };
  });
}

function extractOutputText(response: UruvChatResponse) {
  const message = response.choices?.[0]?.message;
  if (typeof message?.content === "string" && message.content.trim()) return message.content.trim();
  if (Array.isArray(message?.content)) {
    const chunks: string[] = [];
    for (const part of message.content) {
      if (typeof part === "object" && part && typeof (part as Record<string, unknown>).text === "string") chunks.push(String((part as Record<string, unknown>).text));
    }
    return chunks.join("\n").trim();
  }
  return "";
}

function extractRefusal(response: UruvChatResponse) {
  const message = response.choices?.[0]?.message as Record<string, unknown> | undefined;
  const refusal = message?.refusal;
  return typeof refusal === "string" ? refusal : "";
}

function finalSchema(role: Role) {
  const properties: Record<string, unknown> = {
    reply: { type: "string" },
    intent: { type: "string", enum: ["browse", "recommend", "add_to_basket", "remove_from_basket", "view_basket", "track", "navigate", "support", "quality_issue", "clarify", "answer", "other"] },
    budget: { type: "number" },
    selectedProductIds: { type: "array", items: { type: "string" }, maxItems: 8 },
    basketProductIds: { type: "array", items: { type: "string" }, maxItems: 8 },
    removeProductIds: { type: "array", items: { type: "string" }, maxItems: 8 },
    navigateTo: { type: "string", enum: ["", "Marketplace", "Cart", "My schedule", "Monthly requirement", "My quotations", "Orders", "Profile & food", "Ticket centre"] },
    clarifyingQuestion: { type: "string" }, requiresPhoto: { type: "boolean" }, targetOrderId: { type: "string" }, createTicket: { type: "boolean" },
    ticketSubject: { type: "string" }, ticketCategory: { type: "string", enum: ["Order", "Payment", "Vendor", "Delivery", "Other"] }, ticketPriority: { type: "string", enum: ["Low", "Normal", "High", "Urgent"] },
  };
  const required = ["reply", "intent", "budget", "selectedProductIds", "basketProductIds", "removeProductIds", "navigateTo", "clarifyingQuestion", "requiresPhoto", "targetOrderId", "createTicket", "ticketSubject", "ticketCategory", "ticketPriority"];
  if (role === "customer") {
    // Quantities for the basket, and a repeating delivery (booking). The app, not the model, performs both: the basket is saved
    // and the schedule form is opened pre-filled, and the customer pays on the payment page.
    properties.basketItems = { type: "array", maxItems: 8, items: { type: "object", additionalProperties: false, properties: { productId: { type: "string" }, quantity: { type: "number" } }, required: ["productId", "quantity"] } };
    properties.booking = {
      type: "object", additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["none", "repeat"] },
        productId: { type: "string" }, quantity: { type: "number" },
        recurrence: { type: "string", enum: ["Once", "Daily", "Weekly", "Custom"] },
        weekdays: { type: "array", items: { type: "string", enum: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] } },
        startDate: { type: "string" }, endDate: { type: "string" },
      },
      required: ["kind", "productId", "quantity", "recurrence", "weekdays", "startDate", "endDate"],
    };
    required.push("basketItems", "booking");
    properties.memoryUpdates = { type: "array", maxItems: 5, items: { type: "object", additionalProperties: false, properties: { key: { type: "string", enum: [...MEMORY_KEYS] }, value: { type: "string" }, confidence: { type: "number" } }, required: ["key", "value", "confidence"] } };
    required.push("memoryUpdates");
  }
  return { type: "object", additionalProperties: false, properties, required };
}

const apiBase = (_apiKey?: string) => {
  if (process.env.AI_API_BASE) return process.env.AI_API_BASE.replace(/\/$/, "");
  if (process.env.URUV_API_BASE) return process.env.URUV_API_BASE.replace(/\/$/, "");
  return "https://api.uruv.ai/v1";
};

/** Latency settings for the reasoning model family: minimal reasoning effort and short answers. A shopping
 * assistant that picks tools and writes two sentences does not need deep reasoning, and each reasoning
 * token is waiting time for the customer. Models that do not accept the settings get the plain request. */
let fastParamsSupported = true;
function withFastParams(_model: string, payload: Record<string, unknown>) {
  return payload;
}
function withoutFastParams(payload: Record<string, unknown>) {
  return payload;
}

/** One model call may take this long (including reading its stream). A hung provider then fails quickly and falls back to the grounded copilot instead of leaving the chat on "Working on the best options". */
const MODEL_CALL_TIMEOUT_MS = Number(process.env.AGENT_MODEL_TIMEOUT_MS || 75000);

async function postResponses(apiKey: string, payload: Record<string, unknown>) {
  const response = await fetch(`${apiBase()}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS),
  });
  const raw = await response.text();
  let data: UruvChatResponse = {};
  try { data = JSON.parse(raw) as UruvChatResponse; } catch { /* handled below */ }
  if (!response.ok) {
    const message = data.error?.message || raw.slice(0, 500) || `Assistant request failed with ${response.status}`;
    const error = new Error(message) as Error & { status?: number; code?: string };
    error.status = response.status; error.code = data.error?.code;
    throw error;
  }
  return data;
}

export function extractPartialReply(partial: string): string {
  const key = partial.indexOf('"reply"');
  if (key < 0) return "";
  const colon = partial.indexOf(":", key + 7);
  const open = colon < 0 ? -1 : partial.indexOf('"', colon + 1);
  if (open < 0) return "";
  let out = "";
  for (let i = open + 1; i < partial.length; i++) {
    const ch = partial[i];
    if (ch === '"') return out;
    if (ch !== "\\") { out += ch; continue; }
    const next = partial[i + 1];
    if (next === undefined) return out;
    if (next === "u") { const hex = partial.slice(i + 2, i + 6); if (hex.length < 4) return out; out += String.fromCharCode(parseInt(hex, 16)); i += 5; continue; }
    out += next === "n" ? "\n" : next === "t" ? "\t" : next; i += 1;
  }
  return out;
}

type StreamedToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

/**
 * Folds one streamed chunk of tool calls into the calls collected so far. Providers send the tool name differently: some once, some in
 * pieces, and the gateway repeats the whole name in later chunks. Adding every repeat made "search_catalogue" into "search_cataloguesearch_catalogue",
 * which no tool matched, so the agent could not search and answered "I can't check the catalogue" (only when the reply was streamed).
 * The arguments are always sent in pieces, so those are joined.
 */
export function mergeToolCallDeltas(
  acc: StreamedToolCall[],
  deltas: Array<{ index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>,
) {
  for (const tc of deltas) {
    const idx = tc.index ?? acc.length;
    if (!acc[idx]) acc[idx] = { id: tc.id || "", type: "function", function: { name: "", arguments: "" } };
    const call = acc[idx];
    if (tc.id) call.id = tc.id;
    const name = tc.function?.name;
    if (name && name !== call.function.name && !call.function.name.endsWith(name)) call.function.name = name.startsWith(call.function.name) ? name : call.function.name + name;
    if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
  }
  return acc;
}

async function postResponsesStream(apiKey: string, payload: Record<string, unknown>, onText: (textSoFar: string) => void) {
  const response = await fetch(`${apiBase()}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ ...payload, stream: true }),
    signal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    const raw = await response.text();
    let data: UruvChatResponse = {};
    try { data = JSON.parse(raw) as UruvChatResponse; } catch { /* not json */ }
    const error = new Error(data.error?.message || raw.slice(0, 500) || `Assistant request failed with ${response.status}`) as Error & { status?: number; code?: string };
    error.status = response.status; error.code = data.error?.code;
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  const toolCallsAcc: StreamedToolCall[] = [];
  let finished: UruvChatResponse | null = null;
  const handle = (block: string) => {
    const dataLine = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
    if (!dataLine || dataLine === "[DONE]") return;
    let event: {
      type?: string;
      choices?: Array<{
        delta?: {
          content?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            type?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      error?: { message?: string; code?: string };
      message?: string;
    };
    try { event = JSON.parse(dataLine); } catch { return; }
    const deltaText = event.choices?.[0]?.delta?.content;
    if (typeof deltaText === "string") { text += deltaText; onText(text); }
    const deltaCalls = event.choices?.[0]?.delta?.tool_calls;
    if (Array.isArray(deltaCalls)) mergeToolCallDeltas(toolCallsAcc, deltaCalls);
    if (event.choices?.[0]?.finish_reason) {
      finished = {
        choices: [
          {
            finish_reason: event.choices[0].finish_reason,
            message: {
              role: "assistant",
              content: text || null,
              tool_calls: toolCallsAcc.length > 0 ? toolCallsAcc : undefined,
            },
          },
        ],
      } as UruvChatResponse;
    }
    if (event.error) {
      const failure = new Error(event.error.message || event.message || "The assistant stream failed") as Error & { code?: string };
      failure.code = event.error.code;
      throw failure;
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n")) >= 0) {
      handle(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 1);
    }
  }
  if (buffer.trim()) handle(buffer);
  if (!finished && (text || toolCallsAcc.length > 0)) {
    finished = {
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: text || null,
            tool_calls: toolCallsAcc.length > 0 ? toolCallsAcc : undefined,
          },
        },
      ],
    } as UruvChatResponse;
  }
  if (!finished) throw new Error("The assistant stream ended before a result arrived");
  return finished as UruvChatResponse;
}
async function callResponses(apiKey: string, payload: Record<string, unknown>, onText?: (textSoFar: string) => void) {
  const model = String(payload.model || "");
  const fast = withFastParams(model, payload);
  const send = (body: Record<string, unknown>) => (onText ? postResponsesStream(apiKey, body, onText) : postResponses(apiKey, body));
  try { return await send(fast); }
  catch (error) {
    const typed = error as Error & { status?: number };
    // a 400 that mentions the latency settings means this model rejects them: remember it and retry plainly
    if (fast !== payload && typed.status === 400 && /reasoning|verbosity|unsupported|not supported|unknown parameter/i.test(typed.message)) { fastParamsSupported = false; return send(withoutFastParams(payload)); }
    throw error;
  }
}

function instructionsForRole(role: Role) {
  const shared = `You are She Agent, Sheplates' natural agentic-commerce assistant. Understand normal human language semantically; never require command phrases. You achieve commerce outcomes by using the available business tools whenever current Sheplates facts are needed. Never invent a product, price, vendor, availability, nutrition value, order, schedule, quotation, payment state or business fact. Do not answer a current-data question from memory when a relevant business tool can verify it. Keep responses concise, natural and useful. Do not mention internal implementation, databases, APIs, model providers, tool protocols or developer configuration. Consequential actions remain human-confirmed.`;
  if (role === "customer") return `${shared} You are scoped to this signed-in customer only. Support English and Tamil naturally (e.g. பால், முட்டை, கூடையில் சேர், ஆர்டர் செய்). For product discovery, use search_catalogue to return verified, active and open vendor products within service radius. When the customer asks to list or view vendors, kitchens, sellers or home chefs, call list_vendors to present the verified kitchens and their offerings; do not return product IDs in selectedProductIds for vendor-listing questions. If the customer request is unclear (e.g. 'Add an item'), ask which product they would like and offer suggestions in selectedProductIds. If multiple products match (e.g. 'Add eggs'), return the matching candidates in selectedProductIds and ask the customer to choose. When adding products with specific quantities (e.g. 'Add 3 packs of A2 milk'), validate stock availability and return the requested quantity. Understand the one-kitchen-per-order rule: if current cart already has items from Kitchen A and the customer requests Kitchen B, explain the restriction and offer to keep current cart or start a new cart, never replacing without confirmation. For out-of-stock or not-found items, explain unavailability clearly and suggest alternatives. For 'Place my order' or checkout, validate the cart and set navigateTo to Cart. For a multi-item recommendation, normally search first and then validate the proposed basket with build_cart. Use get_current_cart before answering basket/cart questions. When the customer naturally asks you to add, order, buy, keep, put, or remove products, use the catalogue/cart tools as needed and return the exact live product IDs in basketProductIds/removeProductIds; basketProductIds means the app should persist those items into the customer's saved cart, and navigateTo should normally be Cart when the customer wants to review or checkout. Do not claim that something was added unless the IDs are returned for the app to persist. Use get_customer_context for personalization when useful, not as a substitute for live catalogue search. Use get_order_history for previous/recent purchases and get_order_status for a specific/next/latest order; never invent past food names. Use get_schedules and get_quotations for those questions. If the user says 'near me', 'available', 'low calorie', 'under a budget', 'healthy', 'something for me', or any equivalent natural wording, infer the constraints and call the appropriate tools rather than asking the user to reformulate. Never treat missing nutrition as zero calories or zero protein; nutrition_available=false means nutrition is pending and must not be ranked as a low-calorie or high-protein choice. Use exact item IDs returned by tools in selectedProductIds/basketProductIds. BOOKING AND PAYMENT: when the customer wants to book, order or buy something, help them finish quickly. Find the product with search_catalogue; if several match, ask which one; if the quantity is not stated, ask how many (default 1 only when they said "one" or "a"). Once the product and quantity are clear, return it in basketItems with the exact product id and quantity (and in basketProductIds), set intent to add_to_basket and navigateTo to Cart, and tell the customer in one or two sentences that you added it and they only need to review the delivery details and tap pay on the payment page. For a repeating delivery ("every morning", "daily for 5 days", "every Monday and Thursday", "for a week"), do not use the basket: set booking.kind to "repeat" with the product id, quantity, recurrence (Once, Daily, Weekly or Custom with weekdays), startDate (default tomorrow, never today or earlier, at most 15 days ahead) and endDate (empty if none), set intent to navigate, and tell the customer you have opened the schedule form filled in for them to review and pay. Use booking.kind "none" with empty values otherwise. You never place the order, never take payment and never say the order is placed, booked or paid: the customer always does the final confirmation and the payment themselves. Treat "yes", "ok", "book it", "go ahead" as agreement with the product and quantity you just proposed. DELIVERY LOCATION: if search_catalogue returns no items and location_set is false (or get_customer_context says delivery_location_saved is false), the customer has not confirmed a delivery location. Say that plainly (ask them to confirm their delivery location using the location button at the top of the page) and do NOT say that nothing is available in their area. If a search returns nothing and the location is saved, say nothing matches right now and offer to search differently. ALLERGIES AND REAL PRODUCTS: before recommending, adding or booking food, check the customer's allergies and dislikes with get_customer_context. Never suggest, add or book an item whose name, description or tags contain one of the customer's allergens; if they ask for such an item, warn them clearly and offer a safe alternative from the search results. Every product you name anywhere in your reply or clarifyingQuestion must be a product that a tool returned in this conversation: never invent or guess product names such as 'similar snacks', and when nothing matches, say so and offer to search again. Never reveal another customer's data. memoryUpdates may contain only stable, non-sensitive shopping preferences that the customer explicitly states or repeatedly confirms.`;
  if (role === "vendor") return `${shared} You are scoped to this signed-in vendor only. Use vendor tools to answer about this store, its catalogue, stock, own orders, RFQs, staff and payouts. Never reveal another vendor's private records.`;
  if (role === "operations") return `${shared} You are scoped to authorised operational records. You may analyse cross-platform operational data through Operations tools, but do not claim Super Admin governance access.`;
  return `${shared} You are scoped to authorised Super Admin records. You may use operational and governance tools to analyse the platform, while leaving consequential actions for explicit human confirmation.`;
}

export async function runToolDrivenCommerceAgent(args: {
  apiKey: string;
  model: string;
  role: Role;
  message: string;
  history: AgentHistoryItem[];
  /** May still be loading: the first model call does not need it, only the tools do. */
  context: Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Called with the reply text so far while the model is still writing it. */
  onReply?: (replySoFar: string) => void;
}) {
  const tools = toolsForRole(args.role);
  const instructions = instructionsForRole(args.role);
  const recent = args.history.slice(-12).map((item) => ({ role: item.role === "agent" ? "assistant" : "user", content: item.text, shown_product_ids: item.productIds || [] }));
  const schema = finalSchema(args.role);
  const onText = args.onReply ? (textSoFar: string) => { const reply = extractPartialReply(textSoFar); if (reply) args.onReply?.(reply); } : undefined;
  const initialPayload = (model: string) => {
    const payload: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: `Recent conversation: ${JSON.stringify(recent)}\nCurrent user message: ${args.message}` },
      ],
      tools,
      tool_choice: "auto",
      parallel_tool_calls: true,
      response_format: { type: "json_schema", json_schema: { name: "sheplates_commerce_result", strict: true, schema } },
    };
    payload.parallel_tool_calls = true;
    payload.response_format = { type: "json_schema", json_schema: { name: "sheplates_commerce_result", strict: true, schema } };
    return payload;
  };
  let activeModel = args.model || process.env.AI_MODEL || process.env.URUV_MODEL || "uruv-light";
  let response: UruvChatResponse;
  try {
    response = await callResponses(args.apiKey, initialPayload(activeModel), onText);
  } catch (error) {
    const typed = error as Error & { status?: number };
    const fallbackModel = process.env.AI_MODEL || process.env.URUV_MODEL || "uruv-light";
    if (activeModel !== fallbackModel && (typed.status === 400 || typed.status === 404)) {
      activeModel = fallbackModel;
      response = await callResponses(args.apiKey, initialPayload(activeModel), onText);
    } else throw error;
  }

  // The conversation the model sees grows with every round: each round adds the model's tool calls and their results, so what it found
  // in round 1 is still there in round 2 and 3. (Sending only the latest round made the model forget earlier lookups, loop, and give up.)
  const transcript: Array<Record<string, unknown>> = [
    { role: "system", content: instructions },
    { role: "user", content: `Recent conversation: ${JSON.stringify(recent)}\nCurrent user message: ${args.message}` },
  ];
  const runToolRound = async (calls: ToolCall[]) => {
    const toolContext = await args.context;
    transcript.push({ role: "assistant", tool_calls: calls.map((call) => ({ id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) });
    for (const call of calls) {
      const output = executeTool(args.role, toolContext, call.name, call.args);
      if (process.env.AI_DEBUG) console.info("[She Agent] tool", call.name, JSON.stringify(call.args).slice(0, 160), "->", JSON.stringify(output).slice(0, 160));
      transcript.push({ role: "tool", tool_call_id: call.callId, content: JSON.stringify(output) });
    }
  };
  const answerFormat = { type: "json_schema", json_schema: { name: "sheplates_commerce_result", strict: true, schema } };

  for (let round = 0; round < 6; round++) {
    const calls = functionCalls(response);
    if (process.env.AI_DEBUG) console.info("[She Agent] round", round, "model asked for", calls.map((c) => c.name).join(",") || "no tools", "| streaming:", Boolean(onText));
    if (!calls.length) break;
    await runToolRound(calls);
    const roundPayload: Record<string, unknown> = { model: activeModel, messages: [...transcript], tools, tool_choice: "auto", parallel_tool_calls: true, response_format: answerFormat };
    response = await callResponses(args.apiKey, roundPayload, onText);
  }
  // Still asking for tools after the last round: run them and make the model answer with what it has, instead of ending with no answer.
  const pending = functionCalls(response);
  if (pending.length) {
    await runToolRound(pending);
    response = await callResponses(args.apiKey, { model: activeModel, messages: [...transcript], tools, tool_choice: "none", response_format: answerFormat }, onText);
  }

  const refusal = extractRefusal(response);
  if (refusal) throw new Error("The assistant could not answer that request.");
  const output = extractOutputText(response);
  if (!output) throw new Error("The assistant returned no usable response.");
  let parsed: CommerceResult;
  try { parsed = JSON.parse(output) as CommerceResult; } catch { throw new Error("The assistant returned an unreadable response."); }
  if (!parsed || typeof parsed.reply !== "string" || !parsed.intent || !Array.isArray(parsed.selectedProductIds) || !Array.isArray(parsed.basketProductIds) || !Array.isArray(parsed.removeProductIds)) throw new Error("The assistant returned an incomplete response.");
  return parsed;
}











