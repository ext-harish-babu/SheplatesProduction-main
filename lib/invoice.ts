// Customer invoices and vendor settlement statements: what goes on the page, worked out from the order and the vendor's own details.
// Pure functions only (no database, no PDF), so every number can be tested. The PDF drawing is in lib/invoice-pdf.ts.

export type Seller = { legalName: string; address: string; gstin: string; pan: string; state: string; stateCode: string; email: string; phone: string; signatory: string };

/** Sheplates' own details, printed on every document. Set them in the environment; the defaults are placeholders until the legal entity details are supplied. */
export function sellerFromEnv(env: Record<string, string | undefined> = process.env): Seller {
  return {
    legalName: env.SHEPLATES_LEGAL_NAME || "Sheplates",
    address: env.SHEPLATES_ADDRESS || "Chennai, Tamil Nadu, India",
    gstin: env.SHEPLATES_GSTIN || "",
    pan: env.SHEPLATES_PAN || "",
    state: env.SHEPLATES_STATE || "Tamil Nadu",
    stateCode: env.SHEPLATES_STATE_CODE || "33",
    email: env.SHEPLATES_SUPPORT_EMAIL || "support@sheplates.com",
    phone: env.SHEPLATES_SUPPORT_PHONE || "9600037836",
    signatory: env.SHEPLATES_SIGNATORY_NAME || "Authorised Signatory",
  };
}

const cents = (n: unknown) => Math.round((Number(n) || 0) * 100);
const fromCents = (c: number) => c / 100;
export const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

// ---------------------------------------------------------------------------------------------------------------- words
const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
function below1000(n: number): string {
  const parts: string[] = [];
  if (n >= 100) { parts.push(`${ONES[Math.floor(n / 100)]} Hundred`); n %= 100; }
  if (n >= 20) { parts.push(TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : "")); } else if (n > 0) parts.push(ONES[n]);
  return parts.join(" ");
}
/** "Two Hundred Twenty Six Rupees Eighty One Paise Only" (Indian grouping: thousand, lakh, crore). */
export function amountInWords(amount: number): string {
  const total = Math.max(0, cents(amount));
  const rupees = Math.floor(total / 100), paise = total % 100;
  const groups: Array<[number, string]> = [[10_000_000, "Crore"], [100_000, "Lakh"], [1000, "Thousand"]];
  let rest = rupees; const words: string[] = [];
  for (const [size, name] of groups) { if (rest >= size) { words.push(`${below1000(Math.floor(rest / size))} ${name}`); rest %= size; } }
  if (rest > 0) words.push(below1000(rest));
  const rupeeText = rupees === 0 ? "Zero" : words.join(" ");
  return `${rupeeText} Rupees${paise ? ` ${below1000(paise)} Paise` : ""} Only`;
}

// ---------------------------------------------------------------------------------------------------------------- HSN and units
/** HSN / SAC code printed per category. Indicative defaults: confirm each with the accountant before relying on them. */
export const HSN_BY_CATEGORY: Record<string, string> = {
  "Home food": "996331", "Caterer": "996334", "Bakery": "1905", "Snacks": "2106", "Ready to cook": "2106", "Beverages": "2202",
  "Vegetables": "0709", "Fruits": "0810", "Meat & fish": "0207", "Milk & dairy": "0401", "Eggs": "0407", "Groceries": "2106", "Rice & staples": "1006", "Other": "2106",
};
export const hsnFor = (category?: string) => HSN_BY_CATEGORY[String(category || "")] || HSN_BY_CATEGORY.Other;

const UQC: Record<string, string> = { kg: "KGS", g: "GMS", gm: "GMS", l: "LTR", litre: "LTR", liter: "LTR", ml: "MLT", pack: "PAC", packs: "PAC", piece: "NOS", pieces: "NOS", pcs: "NOS", dozen: "DOZ", box: "BOX", plate: "NOS", meal: "NOS" };
export const unitCode = (unit?: string) => UQC[String(unit || "").trim().toLowerCase()] || "OTH";

// ---------------------------------------------------------------------------------------------------------------- customer invoice
export type GstMode = "none" | "vendor" | "platform";
export type InvoiceKind = "tax_invoice" | "bill_of_supply";

export type InvoiceOrder = {
  id: string; orderNumber: string; scheduledDate?: string | null; createdAt?: string | null;
  subtotal: number; gstRate: number; gstAmount: number; deliveryFee: number; discountAmount: number; totalAmount: number; gstMode: GstMode;
  deliveryAddress?: string | null; fulfilmentMode?: string | null;
};
export type InvoiceItem = { name: string; quantity: number; unit?: string; price: number };
export type InvoiceVendor = { id: string; name: string; category?: string; address?: string | null; gstin?: string | null; state?: string | null };
export type InvoiceCustomer = { name: string; address?: string | null; gstin?: string | null; state?: string | null };

export type InvoiceLine = { no: number; description: string; unit: string; quantity: number; unitPrice: number; amount: number; discount: number; net: number };
export type CustomerInvoice = {
  kind: InvoiceKind; title: string; invoiceNo: string; issuedOn: string; orderId: string; orderNumber: string;
  seller: Seller; vendor: InvoiceVendor; customer: InvoiceCustomer;
  placeOfSupply: string; serviceDescription: string; hsn: string; reverseCharge: "No";
  issuedByLine: string; taxNote: string;
  lines: InvoiceLine[]; subtotal: number;
  taxes: Array<{ name: string; rate: number; amount: number }>; totalTax: number; total: number; totalInWords: string;
  /** false when the stored order total differs from the lines (older orders): the invoice still adds up on its own */
  reconciles: boolean;
};

const rateOf = (invoiceRate: number) => (Number.isFinite(invoiceRate) && invoiceRate > 0 ? invoiceRate : 0);

/**
 * The invoice for one order. Item prices are the customer's prices; the discount is spread over the items in proportion; delivery is its own line.
 * Tax is split into CGST and SGST (half each) when the vendor and the customer are in the same state, otherwise it is IGST.
 */
export function buildCustomerInvoice(input: { invoiceNo: string; issuedOn: string; order: InvoiceOrder; items: InvoiceItem[]; vendor: InvoiceVendor; customer: InvoiceCustomer; seller?: Seller }): CustomerInvoice {
  const seller = input.seller || sellerFromEnv();
  const { order, vendor, customer } = input;
  const mode: GstMode = order.gstMode === "none" || order.gstMode === "platform" ? order.gstMode : "vendor";
  const taxCharged = mode !== "none" && cents(order.gstAmount) > 0;
  const itemCents = input.items.map((item) => cents(item.price) * Math.max(0.001, Number(item.quantity) || 1)).map(Math.round);
  const gross = itemCents.reduce((a, b) => a + b, 0);
  const discountTotal = Math.min(gross, cents(order.discountAmount));
  let allocated = 0;
  const lines: InvoiceLine[] = input.items.map((item, i) => {
    const share = i === input.items.length - 1 ? discountTotal - allocated : gross > 0 ? Math.round((discountTotal * itemCents[i]) / gross) : 0;
    allocated += share;
    const quantity = Math.max(0.001, Number(item.quantity) || 1);
    return { no: i + 1, description: item.name, unit: unitCode(item.unit), quantity, unitPrice: fromCents(cents(item.price)), amount: fromCents(itemCents[i]), discount: fromCents(share), net: fromCents(itemCents[i] - share) };
  });
  const deliveryCents = cents(order.deliveryFee);
  if (deliveryCents > 0) lines.push({ no: lines.length + 1, description: "Delivery charges", unit: "OTH", quantity: 1, unitPrice: fromCents(deliveryCents), amount: fromCents(deliveryCents), discount: 0, net: fromCents(deliveryCents) });
  const subtotalCents = lines.reduce((sum, l) => sum + cents(l.net), 0);

  const rate = taxCharged ? rateOf(order.gstRate) : 0;
  const gstCents = taxCharged ? cents(order.gstAmount) : 0;
  const customerState = (customer.state || seller.state).trim().toLowerCase();
  const supplierState = (vendor.state || seller.state).trim().toLowerCase();
  const intra = customerState === supplierState;
  const half = Math.floor(gstCents / 2);
  const taxes = !taxCharged ? [] : intra
    ? [{ name: "IGST", rate: 0, amount: 0 }, { name: "CGST", rate: rate / 2, amount: fromCents(half) }, { name: "SGST/UTGST", rate: rate / 2, amount: fromCents(gstCents - half) }]
    : [{ name: "IGST", rate, amount: fromCents(gstCents) }, { name: "CGST", rate: 0, amount: 0 }, { name: "SGST/UTGST", rate: 0, amount: 0 }];
  const totalCents = subtotalCents + gstCents;

  const kind: InvoiceKind = taxCharged ? "tax_invoice" : "bill_of_supply";
  const platform = mode === "platform";
  const category = vendor.category || "";
  const restaurantLike = category === "Home food" || category === "Caterer";
  return {
    kind, title: kind === "tax_invoice" ? "TAX INVOICE" : "BILL OF SUPPLY", invoiceNo: input.invoiceNo, issuedOn: input.issuedOn, orderId: order.id, orderNumber: order.orderNumber,
    seller, vendor, customer: { ...customer, gstin: customer.gstin || "Unregistered" },
    placeOfSupply: customer.state || seller.state,
    serviceDescription: restaurantLike ? "Restaurant Service" : "Supply of goods",
    hsn: hsnFor(category), reverseCharge: "No",
    issuedByLine: `Invoice issued by ${seller.legalName} on behalf of:`,
    taxNote: !taxCharged ? "No tax is charged on this supply (the vendor is not registered for GST or the goods are exempt)."
      : platform ? `GST on this supply is payable by ${seller.legalName} as the e-commerce operator under Section 9(5) of the CGST Act.` : "GST on this supply is the responsibility of the vendor named above.",
    lines, subtotal: fromCents(subtotalCents), taxes, totalTax: fromCents(gstCents), total: fromCents(totalCents), totalInWords: amountInWords(fromCents(totalCents)),
    reconciles: Math.abs(totalCents - cents(order.totalAmount)) <= 1,
  };
}

// ---------------------------------------------------------------------------------------------------------------- settlement statement
export type SettlementRow = { orderNumber: string; date: string; food: number; delivery: number; gstForVendor: number; commission: number; net: number; customerPaid?: number };
export type SettlementTotals = { orders: number; food: number; delivery: number; gstForVendor: number; commission: number; commissionGst: number; adjustments: number; net: number };
export type SettlementStatement = {
  statementNo: string; generatedOn: string; weekStart: string; weekEnd: string; payoutDate: string;
  seller: Seller; vendor: InvoiceVendor; category: string; commissionPercent: number; commissionSource: "category" | "vendor" | "plan"; gstMode: GstMode; commissionGstPercent: number;
  rows: SettlementRow[]; totals: SettlementTotals; totalInWords: string; notes: string[];
};

/**
 * The weekly statement for one vendor: every order paid out this week, what Sheplates held back as commission, and what is paid on Wednesday.
 * `commissionGstPercent` is 0 until the accountant confirms GST should be charged on the commission (then it is added to the deductions).
 */
export function buildSettlementStatement(input: {
  statementNo: string; generatedOn: string; weekStart: string; weekEnd: string; payoutDate: string; vendor: InvoiceVendor; category: string;
  commissionPercent: number; commissionSource: SettlementStatement["commissionSource"]; gstMode: GstMode; commissionGstPercent?: number; adjustments?: number; rows: SettlementRow[]; seller?: Seller;
}): SettlementStatement {
  const seller = input.seller || sellerFromEnv();
  const sum = (pick: (r: SettlementRow) => number) => fromCents(input.rows.reduce((total, r) => total + cents(pick(r)), 0));
  const commission = sum((r) => r.commission);
  const commissionGstPercent = Math.max(0, Number(input.commissionGstPercent) || 0);
  const commissionGst = fromCents(Math.round(cents(commission) * commissionGstPercent / 100));
  const adjustments = Number(input.adjustments) || 0; // refunds and recoveries, shown as a deduction
  const net = fromCents(cents(sum((r) => r.net)) - cents(commissionGst) - cents(adjustments));
  const totals: SettlementTotals = { orders: input.rows.length, food: sum((r) => r.food), delivery: sum((r) => r.delivery), gstForVendor: sum((r) => r.gstForVendor), commission, commissionGst, adjustments, net };
  const notes = [
    `Commission is ${input.commissionPercent}% of the food value (not GST, not delivery), ${input.commissionSource === "vendor" ? "a rate set for your store" : input.commissionSource === "plan" ? "nil on your plan" : `the rate for the ${input.category} category`}.`,
    input.gstMode === "vendor" ? "GST on your orders was collected for you and is included in your payout; you issue and pay it." : input.gstMode === "platform" ? "GST on your orders is paid by Sheplates under Section 9(5); it is not part of your payout." : "No GST was charged on your orders.",
    "Delivery fees collected for orders you delivered are paid to you in full.",
    `Paid on ${input.payoutDate} (Wednesday) to the bank account registered with Sheplates.`,
  ];
  return { statementNo: input.statementNo, generatedOn: input.generatedOn, weekStart: input.weekStart, weekEnd: input.weekEnd, payoutDate: input.payoutDate, seller, vendor: input.vendor, category: input.category, commissionPercent: input.commissionPercent, commissionSource: input.commissionSource, gstMode: input.gstMode, commissionGstPercent, rows: input.rows, totals, totalInWords: amountInWords(net), notes };
}

/** Indian financial year of a date, like "2026-27" (April to March). */
export function financialYear(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  const start = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}
export const formatDate = (iso?: string | null) => (iso ? new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }).replace(/\//g, "-") : "");
