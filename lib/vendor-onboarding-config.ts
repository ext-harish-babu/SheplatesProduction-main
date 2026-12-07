import { PLAN_LIMITS, normalizePlanCode, type PlanCode } from "./plans";

export type VendorOnboardingStatus =
  | "registered"
  | "email_verified"
  | "details_complete"
  | "plan_selected"
  | "agreement_signed"
  | "awaiting_payment"
  | "paid"
  | "under_review"
  | "live";

export const ONBOARDING_STATUS_ORDER: VendorOnboardingStatus[] = [
  "registered",
  "email_verified",
  "details_complete",
  "plan_selected",
  "agreement_signed",
  "awaiting_payment",
  "paid",
  "under_review",
  "live",
];

export const EMAIL_VERIFY_LINK_HOURS = 24;
export const EMAIL_VERIFY_CODE_MINUTES = 10;
export const EMAIL_VERIFY_MAX_RESENDS_PER_HOUR = 5;

export function getGstRatePercent(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.SHEPLATES_GST_PERCENT ?? env.NEXT_PUBLIC_SHEPLATES_GST_PERCENT ?? 18);
  return Number.isFinite(raw) && raw >= 0 && raw <= 50 ? raw : 18;
}

export function getAgreementVersion(env: Record<string, string | undefined> = process.env): string {
  return (env.SHEPLATES_AGREEMENT_VERSION || "1.0").trim() || "1.0";
}

export type PlanOffering = {
  code: PlanCode;
  name: string;
  monthlyFeeInr: number;
  gstPercent: number;
  gstAmountInr: number;
  totalAmountInr: number;
  includedAiCredits: number;
  commissionPercent: number;
  moduleName: string;
  highlights: string[];
};

export function getConfigurablePlans(gstPercent = getGstRatePercent()): PlanOffering[] {
  const codes: PlanCode[] = ["taster", "crave", "thrive", "crown"];
  return codes.map((code) => {
    const p = PLAN_LIMITS[code];
    const gstAmountInr = Math.round(p.monthlyPrice * (gstPercent / 100) * 100) / 100;
    const totalAmountInr = Math.round((p.monthlyPrice + gstAmountInr) * 100) / 100;
    const highlights: string[] = [
      p.maxProducts === Infinity ? "Unlimited catalogue products" : `Up to ${p.maxProducts} catalogue products`,
      `${p.includedAiCredits} AI credits included / month`,
      p.whatsappLeads ? "Direct WhatsApp customer leads (0% commission)" : `${p.defaultCommissionPercent}% platform commission on orders`,
      p.ordering ? "Online ordering & scheduled deliveries" : "Store listing & enquiry leads",
      p.maxFoodDrops > 0 ? `Up to ${p.maxFoodDrops} Food Drops` : "No Food Drops",
      p.maxFoodShortsPerDay > 0 ? `${p.maxFoodShortsPerDay} Food Shorts / day` : "No Food Shorts",
      p.rfqAccess ? "Monthly RFQ quotations with AI assistance" : "Standard discovery",
    ];
    return {
      code,
      name: p.name,
      monthlyFeeInr: p.monthlyPrice,
      gstPercent,
      gstAmountInr,
      totalAmountInr,
      includedAiCredits: p.includedAiCredits,
      commissionPercent: p.defaultCommissionPercent,
      moduleName: code === "taster" ? "Listing Module — Taster Plan" : `Ordering Module — ${p.name} Plan`,
      highlights,
    };
  });
}

export function calculatePlanBilling(planCode: string, gstPercent = getGstRatePercent()) {
  const code = normalizePlanCode(planCode);
  const plan = PLAN_LIMITS[code];
  const baseInr = plan.monthlyPrice;
  const gstInr = Math.round(baseInr * (gstPercent / 100) * 100) / 100;
  const totalInr = Math.round((baseInr + gstInr) * 100) / 100;
  return {
    planCode: code,
    planName: plan.name,
    baseInr,
    gstPercent,
    gstInr,
    totalInr,
    totalPaise: Math.round(totalInr * 100),
    commissionPercent: plan.defaultCommissionPercent,
    includedAiCredits: plan.includedAiCredits,
  };
}

export type VendorOnboardingDetails = {
  businessName: string;
  category: string;
  ownerName: string;
  ownerRole?: string;
  phone: string;
  email: string;
  address: string;
  cityPincode?: string;
  latitude?: number;
  longitude?: number;
  radiusKm: number;
  delivery: boolean;
  pickup: boolean;
  fssaiNumber: string;
  fssaiExpiry: string;
  certificateName?: string;
  bio?: string;
};

export type AgreementFieldSource = {
  key: string;
  label: string;
  value: string;
  source: string;
};

/** Extracts city and 6-digit Indian pincode from address if not explicitly supplied. */
export function deriveCityAndPincode(details: Partial<VendorOnboardingDetails>): string {
  if (details.cityPincode && details.cityPincode.trim()) return details.cityPincode.trim();
  const addr = (details.address || "").trim();
  if (!addr) return "";
  const pinMatch = addr.match(/\b(\d{6})\b/);
  const parts = addr.split(",").map((s) => s.trim()).filter(Boolean);
  const lastIsPin = parts.length > 0 && /^\d{6}$/.test(parts[parts.length - 1]);
  const cityCandidate = lastIsPin && parts.length >= 3
    ? parts[parts.length - 3]
    : parts.length >= 2
      ? parts[parts.length - 2]
      : parts[0] || "";
  if (pinMatch && cityCandidate && !cityCandidate.includes(pinMatch[1])) {
    return `${cityCandidate} - ${pinMatch[1]}`;
  }
  if (pinMatch) return pinMatch[1];
  return cityCandidate;
}

export function validateAgreementDetails(details: Partial<VendorOnboardingDetails>): {
  ok: boolean;
  missingFields: string[];
} {
  const missing: string[] = [];
  if (!details.ownerName?.trim()) missing.push("Vendor full name");
  if (!details.businessName?.trim()) missing.push("Business name");
  if (!details.category?.trim()) missing.push("Business category");
  if (!details.address?.trim()) missing.push("Store address");
  if (!deriveCityAndPincode(details)) missing.push("City / pincode");
  if (!details.phone?.trim()) missing.push("Phone number");
  if (!details.email?.trim()) missing.push("Email address");
  if (!details.fssaiNumber?.trim()) missing.push("FSSAI licence number");
  if (!details.fssaiExpiry?.trim()) missing.push("FSSAI expiry date");
  return { ok: missing.length === 0, missingFields: missing };
}

function deterministicHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (c << 1), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (c + (i << 2)), 0x27d4eb2f) >>> 0;
  }
  const part = (n: number) => n.toString(16).padStart(8, "0");
  return `${part(h1)}${part(h2)}${part(h3)}${part(h4)}${part(h1 ^ h3)}${part(h2 ^ h4)}${part(h1 + h2)}${part(h3 + h4)}`;
}

export function computeAgreementFingerprint(
  details: Partial<VendorOnboardingDetails>,
  planCode: string,
  agreementVersion = getAgreementVersion(),
): string {
  const payload = {
    agreementVersion,
    planCode: normalizePlanCode(planCode),
    ownerName: (details.ownerName || "").trim(),
    businessName: (details.businessName || "").trim(),
    category: (details.category || "").trim(),
    address: (details.address || "").trim(),
    cityPincode: deriveCityAndPincode(details),
    phone: (details.phone || "").trim(),
    email: (details.email || "").trim().toLowerCase(),
    fssaiNumber: (details.fssaiNumber || "").trim(),
    fssaiExpiry: (details.fssaiExpiry || "").trim(),
  };
  return deterministicHex64(JSON.stringify(payload));
}

export function buildFilledAgreement(
  details: VendorOnboardingDetails,
  planCode: string,
  options?: {
    todayDate?: string;
    startDate?: string;
    agreementVersion?: string;
    gstPercent?: number;
  },
): {
  title: string;
  version: string;
  text: string;
  fields: AgreementFieldSource[];
  fingerprint: string;
} {
  const todayDate = options?.todayDate || new Date().toISOString().slice(0, 10);
  const startDate = options?.startDate || todayDate;
  const version = options?.agreementVersion || getAgreementVersion();
  const gstPercent = options?.gstPercent ?? getGstRatePercent();
  const billing = calculatePlanBilling(planCode, gstPercent);
  const cityPincode = deriveCityAndPincode(details);

  const fields: AgreementFieldSource[] = [
    { key: "ownerName", label: "Vendor's Full Name", value: details.ownerName.trim(), source: "Details Step 1 (Representative / Owner Name)" },
    { key: "businessName", label: "Business Name", value: details.businessName.trim(), source: "Details Step 1 (Business Name)" },
    { key: "category", label: "Vendor Category", value: details.category.trim(), source: "Details Step 1 (Category)" },
    { key: "address", label: "Business Address", value: details.address.trim(), source: "Details Step 2 (Store Address)" },
    { key: "cityPincode", label: "City & Pincode", value: cityPincode, source: "Details Step 2 (Derived from Store Address / City & PIN)" },
    { key: "phone", label: "Phone Number", value: details.phone.trim(), source: "Details Step 1 (Contact Phone / WhatsApp)" },
    { key: "email", label: "Email Address", value: details.email.trim(), source: "Step 1 Account Sign-Up Email" },
    { key: "fssaiNumber", label: "FSSAI Licence Number", value: details.fssaiNumber.trim(), source: "Details Step 4 (FSSAI Licence Number)" },
    { key: "fssaiExpiry", label: "FSSAI Expiry Date", value: details.fssaiExpiry.trim(), source: "Details Step 4 (FSSAI Expiry Date)" },
    { key: "planName", label: "Selected Plan", value: billing.planName, source: "Step 5 Plan Selection" },
    { key: "monthlyFee", label: "Monthly Fee (excl. GST)", value: `₹${billing.baseInr.toFixed(2)}`, source: "Plan Configuration (lib/plans.ts)" },
    { key: "gst", label: `GST (${billing.gstPercent}%)`, value: `₹${billing.gstInr.toFixed(2)} (Total ₹${billing.totalInr.toFixed(2)}/month)`, source: "GST Configuration" },
    { key: "startDate", label: "Plan Start Date", value: startDate, source: "Selected Effective Start Date" },
    { key: "todayDate", label: "Agreement Date", value: todayDate, source: "Server Current Date" },
    { key: "agreementVersion", label: "Agreement Version", value: `v${version}`, source: "Agreement Configuration" },
  ];

  const text = `SHEPLATES VENDOR PARTNERSHIP AGREEMENT & TERMS AND CONDITIONS (Version ${version})

This Vendor Partnership Agreement ("Agreement") and Terms & Conditions are entered into on ${todayDate} ("Effective Date"), with subscription start date ${startDate}, between Sheplates Private Limited, a company having its registered office at No.1/4, Vijayalakshmi Nagar, 7th Street, Kattuppakkam, Chennai, Tamil Nadu - 600056, India ("Platform" / "Sheplates"), and the Vendor identified below:

Vendor Full Name: ${details.ownerName.trim()}
Business Name: ${details.businessName.trim()}
Vendor Category: ${details.category.trim()}
Business Address: ${details.address.trim()}
City & Pincode: ${cityPincode}
Phone: ${details.phone.trim()}
Email: ${details.email.trim()}
FSSAI Licence Number: ${details.fssaiNumber.trim()} (Valid until: ${details.fssaiExpiry.trim()})

1. Definitions & Purpose
"Platform" means the Sheplates digital platform operated by Sheplates Private Limited. "Vendor" means the business identified above offering food products through the Platform. This Agreement governs listing, ordering, commercial terms, compliance, and mutual obligations.

2. Selected Plan & Commercial Terms
Selected Subscription Plan: ${billing.planName} (${billing.planCode === "taster" ? "Listing Module" : "Ordering Module"})
Monthly Subscription Fee: ₹${billing.baseInr.toFixed(2)} per month (exclusive of GST)
Applicable GST (${billing.gstPercent}%): ₹${billing.gstInr.toFixed(2)}
Total Monthly Payable: ₹${billing.totalInr.toFixed(2)}
Platform Commission: ${billing.commissionPercent}%${billing.planCode === "taster" ? " (Listing only via WhatsApp leads)" : " on completed online orders"}
Included AI Credits: ${billing.includedAiCredits} credits per month
Subscription Start Date: ${startDate}

3. Vendor Eligibility & FSSAI Compliance
The Vendor confirms that FSSAI Licence ${details.fssaiNumber.trim()} (expiring ${details.fssaiExpiry.trim()}) is valid and active, and agrees to maintain timely renewal. Sheplates may suspend listings if compliance lapses.

4. Order Fulfilment, Cancellations & Settlements
Orders placed via Sheplates must be fulfilled within committed time slots using verified handover codes. Settlements are processed weekly (every Wednesday for completed Monday-Sunday orders), subject to agreed commissions, refunds, and applicable deductions.

5. Data Privacy, AI Insights & Intellectual Property
Customer information is used solely for order fulfilment in compliance with applicable Indian laws. Platform software and branding remain the property of Sheplates.

6. Term, Plan Changes & Termination
This Agreement takes effect on ${todayDate} and applies to the ${billing.planName} plan from ${startDate}. Upgrades take effect immediately upon payment confirmation; downgrades take effect from the 1st of the following calendar month. Either party may terminate subject to applicable notice and settlement of outstanding dues.

7. Governing Law & Jurisdiction
Governed by the laws of India, with exclusive jurisdiction of the courts in Chennai, Tamil Nadu.

Vendor Declaration:
I, ${details.ownerName.trim()} (${details.ownerRole || "Authorised Representative"}) of ${details.businessName.trim()}, confirm that I have read, understood, and agree to the Sheplates Vendor Partnership Agreement and Terms & Conditions (v${version}) on ${todayDate}.`;

  return {
    title: "Sheplates Vendor Partnership Agreement & Terms",
    version,
    text,
    fields,
    fingerprint: computeAgreementFingerprint(details, planCode, version),
  };
}

export function canReachOnboardingStatus(
  current: VendorOnboardingStatus,
  required: VendorOnboardingStatus,
): boolean {
  return ONBOARDING_STATUS_ORDER.indexOf(current) >= ONBOARDING_STATUS_ORDER.indexOf(required);
}
