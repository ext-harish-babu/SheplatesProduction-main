/**
 * Vendor onboarding compliance documents: which documents exist, what each one asks for, and the checks that run
 * before anything is uploaded. Pure (no network, no React), so the rules are easy to test.
 *
 * Required to submit: the Food Safety Certificate (FSSAI), a Government ID proof, an Address proof and the Bank details. The other three
 * (PAN, business registration, catalogue) are optional, but Operations may ask for them.
 * Every document must be a PDF. The numbers a vendor types (PAN, bank account, registration) are stored with the
 * document in vendor_documents, which only the vendor and Operations/Super Admin can read, never on the public vendor row.
 */

export type VendorComplianceDocType = "food_certificate" | "pan" | "government_id" | "address_proof" | "bank_details" | "business_details" | "product_information";
export type OptionalComplianceKey = Exclude<VendorComplianceDocType, "food_certificate">;

export type VendorComplianceDocument = {
  id?: string;
  documentType: VendorComplianceDocType;
  title: string;
  documentNumber?: string;
  fileName?: string;
  fileSize?: number;
  storagePath?: string;
  expiryDate?: string;
  verificationStatus?: string;
  metadata?: Record<string, unknown>;
  isHistory?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export const VENDOR_TERMS_VERSION = "1.0";
export const VENDOR_TERMS_PDF = "/docs/sheplates-vendor-terms-v1.0.pdf";
export const VENDOR_TERMS_EFFECTIVE = "7 October 2026";
export const MAX_COMPLIANCE_PDF_BYTES = 15 * 1024 * 1024;

export const GOV_ID_TYPES = ["Aadhaar Card", "Voter ID", "Passport", "Driving License"] as const;
export const ADDRESS_PROOF_TYPES = ["Electricity Bill", "Water Bill", "Rent Agreement", "Property Tax Receipt", "Aadhaar Card"] as const;
export const BUSINESS_REG_TYPES = ["GSTIN Certificate", "Udyam / MSME Registration", "Shop & Establishment Act", "Trade License", "Partnership Deed / Incorporation"] as const;

export type ComplianceFields = {
  panNumber: string;
  govIdType: string; govIdNumber: string;
  addressProofType: string; addressProofRef: string;
  bankName: string; bankAccountNumber: string; bankIfsc: string;
  businessRegType: string; businessRegNumber: string;
  productInfoTitle: string;
};

export const EMPTY_COMPLIANCE_FIELDS: ComplianceFields = {
  panNumber: "", govIdType: GOV_ID_TYPES[0], govIdNumber: "", addressProofType: ADDRESS_PROOF_TYPES[0], addressProofRef: "",
  bankName: "", bankAccountNumber: "", bankIfsc: "", businessRegType: BUSINESS_REG_TYPES[0], businessRegNumber: "", productInfoTitle: "",
};

/** Documents a vendor must attach before the application can be sent (the FSSAI certificate has its own fields). */
export const REQUIRED_COMPLIANCE_KEYS: OptionalComplianceKey[] = ["government_id", "address_proof", "bank_details"];
export function isRequiredCompliance(key: OptionalComplianceKey): boolean { return REQUIRED_COMPLIANCE_KEYS.includes(key); }

export const COMPLIANCE_DOCS: Array<{ key: OptionalComplianceKey; order: number; title: string; short: string; hint: string; inputId: string; uploadLabel: string }> = [
  { key: "pan", order: 1, title: "PAN Card", short: "PAN Card", hint: "Permanent Account Number card of the proprietor or business", inputId: "pan-file-input", uploadLabel: "Upload PAN PDF" },
  { key: "government_id", order: 2, title: "Government Identity Proof", short: "Govt ID", hint: "Official government issued identity card", inputId: "govid-file-input", uploadLabel: "Upload ID PDF" },
  { key: "address_proof", order: 3, title: "Address Proof", short: "Address Proof", hint: "Utility bill, rent agreement or property tax receipt", inputId: "addressproof-file-input", uploadLabel: "Upload address proof PDF" },
  { key: "bank_details", order: 4, title: "Bank Details (Cheque / Passbook)", short: "Bank Details", hint: "Bank account and cancelled cheque or passbook, used for payouts", inputId: "bank-file-input", uploadLabel: "Upload bank proof PDF" },
  { key: "business_details", order: 5, title: "Business Details (GSTIN / MSME)", short: "Business Reg", hint: "GST certificate, MSME Udyam, Shop & Establishment or trade licence", inputId: "business-file-input", uploadLabel: "Upload registration PDF" },
  { key: "product_information", order: 6, title: "Product Information / Catalogue", short: "Product Info", hint: "Menu, product descriptions or a pricing sheet", inputId: "productinfo-file-input", uploadLabel: "Upload catalogue PDF" },
];

export function isPdfFile(file: Pick<File, "name" | "type">): boolean {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

/** Check if a PDF buffer has no pages or no printable content. Empty PDFs are accepted across all modules. */
export async function isPdfBlankOrEmpty(_data: ArrayBuffer | Uint8Array | Buffer): Promise<boolean> {
  return false;
}

/** The message to show when a file cannot be used, or null when it is fine. Empty PDFs are accepted across all modules. */
export function pdfProblem(file: Pick<File, "name" | "type" | "size">, label: string): string | null {
  if (!isPdfFile(file)) return `"${file.name}" is not a PDF. ${label} must be in PDF format (.pdf) only.`;
  if (file.size > MAX_COMPLIANCE_PDF_BYTES) return `"${file.name}" is larger than 15 MB.`;
  return null;
}

/** Async validation that inspects file metadata. Empty PDFs are accepted across all modules. */
export async function validatePdfDocument(file: File, label: string): Promise<string | null> {
  return pdfProblem(file, label);
}

export const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const BANK_ACCOUNT_PATTERN = /^\d{9,18}$/;
export const FSSAI_PATTERN = /^\d{14}$/;

/** Exactly 10 digits, first digit must be 6–9 (Indian mobile numbers). Numbers starting with 0-5 are invalid in India. */
export const INDIAN_MOBILE_PATTERN = /^[6-9]\d{9}$/;

/**
 * Normalize a raw phone/WhatsApp string into exactly 10 digits.
 * - Strips spaces, dashes, dots.
 * - Strips +91 / 0091 / leading 91 prefix when total is 12 digits.
 * Returns the 10-digit string, or null if it cannot be normalised.
 */
export function normalizeIndianMobile(raw: string): string | null {
  let s = raw.trim().replace(/[\s\-\.]/g, "");
  if (s.startsWith("+91")) s = s.slice(3);
  else if (s.startsWith("0091")) s = s.slice(4);
  else if (/^91\d{10}$/.test(s)) s = s.slice(2);
  return /^\d{10}$/.test(s) ? s : null;
}

/**
 * Returns an error message string when a phone/WhatsApp field value is invalid,
 * or null when it is acceptable.
 * Enforces:
 * - No alphabets or letters (digits only)
 * - Must be 10 digits (Indian mobile standard)
 * - Must NOT start with 5 (in India, mobile numbers start with 6, 7, 8, or 9)
 * @param raw   - value as typed/pasted by the user
 * @param label - "contact phone number" | "WhatsApp number" etc.
 * @param required - when false an empty value is accepted
 */
export function phoneFieldProblem(raw: string, label = "mobile number", required = true): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return required ? `Enter a 10-digit ${label}.` : null;

  // Reject any letters / alphabets immediately
  if (/[a-zA-Z]/.test(trimmed)) {
    return `${label.charAt(0).toUpperCase() + label.slice(1)} cannot contain letters or alphabets. Enter digits only.`;
  }

  const withoutCountryCode = trimmed.replace(/^(\+91|0091|91)/, "").replace(/[\s\-\.]/g, "");
  if (/[^\d]/.test(withoutCountryCode)) {
    return `${label.charAt(0).toUpperCase() + label.slice(1)} must contain digits only — no letters or symbols.`;
  }

  const digits = normalizeIndianMobile(trimmed);
  if (digits === null) {
    return `Enter a valid 10-digit ${label} (got ${withoutCountryCode.length} digit${withoutCountryCode.length === 1 ? "" : "s"}).`;
  }

  if (digits.startsWith("5")) {
    return `${label.charAt(0).toUpperCase() + label.slice(1)} cannot start with 5. In India, phone numbers must start with 6, 7, 8 or 9.`;
  }

  if (!INDIAN_MOBILE_PATTERN.test(digits)) {
    return `${label.charAt(0).toUpperCase() + label.slice(1)} must start with 6, 7, 8 or 9.`;
  }

  return null;
}

/** Format checks for the FSSAI licence number. */
export function fssaiFieldProblem(fssai: string, required = false): string | null {
  const value = fssai.trim();
  if (!value) {
    return required ? "FSSAI licence number is required." : null;
  }
  if (!/^\d+$/.test(value)) {
    return "FSSAI licence number must contain digits only.";
  }
  if (value.length !== 14) {
    return "FSSAI licence number must be 14 digits.";
  }
  return null;
}

export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
export const AADHAAR_PATTERN = /^\d{12}$/;

/** Format and required-field checks for an individual compliance document. */
export function getComplianceDocProblems(
  key: OptionalComplianceKey,
  fields: ComplianceFields,
  hasFile = false
): string[] {
  const problems: string[] = [];

  switch (key) {
    case "pan": {
      const pan = fields.panNumber.trim().toUpperCase();
      if (hasFile && !pan) {
        problems.push("Please enter your 10-character PAN number for the attached document.");
      } else if (pan && !PAN_PATTERN.test(pan)) {
        problems.push("PAN must be 10 characters like ABCDE1234F.");
      }
      break;
    }
    case "government_id": {
      const raw = fields.govIdNumber.trim();
      const clean = raw.replace(/\s+/g, "");
      const type = fields.govIdType;
      if (hasFile && !clean) {
        problems.push(`Please enter your ${type} number for the attached document.`);
      } else if (clean) {
        if (type === "Aadhaar Card" && !AADHAAR_PATTERN.test(clean)) {
          problems.push("Aadhaar number must be exactly 12 digits.");
        } else if (type === "Passport" && !/^[A-Za-z][0-9]{7}$/i.test(clean)) {
          problems.push("Passport number must be 8 characters (1 letter followed by 7 digits).");
        } else if (type === "Voter ID" && (clean.length < 6 || clean.length > 16 || /[^A-Za-z0-9/-]/.test(clean))) {
          problems.push("Enter a valid Voter ID (EPIC) number.");
        } else if (type === "Driving License" && (clean.length < 10 || clean.length > 20 || /[^A-Za-z0-9/-]/.test(clean))) {
          problems.push("Enter a valid Driving Licence number.");
        }
      }
      break;
    }
    case "address_proof": {
      const ref = fields.addressProofRef.trim();
      const clean = ref.replace(/\s+/g, "");
      const type = fields.addressProofType;
      if (hasFile && !clean) {
        problems.push(
          type === "Aadhaar Card"
            ? "Please enter your 12-digit Aadhaar number for the attached document."
            : `Please enter the reference / consumer number for ${type}.`
        );
      } else if (clean) {
        if (type === "Aadhaar Card") {
          if (!AADHAAR_PATTERN.test(clean)) {
            problems.push("Aadhaar number must be exactly 12 digits.");
          }
        } else if (type === "Electricity Bill") {
          if (clean.length < 5 || clean.length > 25 || /[^A-Za-z0-9/-]/.test(clean)) {
            problems.push("Enter a valid consumer / CA number for Electricity Bill (5 to 25 characters).");
          }
        } else if (type === "Water Bill") {
          if (clean.length < 4 || clean.length > 25 || /[^A-Za-z0-9/-]/.test(clean)) {
            problems.push("Enter a valid connection / consumer number for Water Bill (4 to 25 characters).");
          }
        } else if (type === "Rent Agreement") {
          if (clean.length < 3 || clean.length > 30 || /[^A-Za-z0-9/._-]/.test(clean)) {
            problems.push("Enter a valid Rent Agreement reference or registration number (3 to 30 characters).");
          }
        } else if (type === "Property Tax Receipt") {
          if (clean.length < 4 || clean.length > 30 || /[^A-Za-z0-9/._-]/.test(clean)) {
            problems.push("Enter a valid Property Tax assessment or receipt number (4 to 30 characters).");
          }
        } else if (clean.length < 2 || clean.length > 35 || /[^A-Za-z0-9\s/._-]/.test(ref)) {
          problems.push("Enter a valid document reference / consumer number (2 to 35 characters).");
        }
      }
      break;
    }
    case "bank_details": {
      const bankName = fields.bankName.trim();
      const account = fields.bankAccountNumber.replace(/\s+/g, "");
      const ifsc = fields.bankIfsc.trim().toUpperCase();

      if (hasFile && (!account || !ifsc)) {
        problems.push("Enter both the bank account number and the IFSC code for the attached bank proof.");
      }
      if (bankName && (bankName.length < 2 || /[^A-Za-z0-9\s.,&'-]/.test(bankName) || /^\d+$/.test(bankName))) {
        problems.push("Enter a valid bank name (e.g. HDFC Bank, SBI).");
      }
      if (account && !BANK_ACCOUNT_PATTERN.test(account)) {
        problems.push("Bank account number must be 9 to 18 digits.");
      }
      if (ifsc && !IFSC_PATTERN.test(ifsc)) {
        problems.push("IFSC must be 11 characters like HDFC0001234.");
      }
      if ((account && !ifsc) || (!account && ifsc)) {
        problems.push("Enter both the bank account number and the IFSC code.");
      }
      break;
    }
    case "business_details": {
      const reg = fields.businessRegNumber.trim().toUpperCase();
      const type = fields.businessRegType;
      if (hasFile && !reg) {
        problems.push(`Please enter the registration number / GSTIN for ${type}.`);
      } else if (reg) {
        if (type === "GSTIN Certificate" && !GSTIN_PATTERN.test(reg)) {
          problems.push("GSTIN must be 15 characters like 22AAAAA0000A1Z5.");
        } else if (reg.length < 4 || reg.length > 35 || /[^A-Za-z0-9/-]/.test(reg)) {
          problems.push("Enter a valid business registration number.");
        }
      }
      break;
    }
    case "product_information": {
      const title = fields.productInfoTitle.trim();
      if (hasFile && !title) {
        problems.push("Enter the catalogue or menu title for the attached file.");
      } else if (title && title.length < 2) {
        problems.push("Catalogue / menu title must be at least 2 characters.");
      }
      break;
    }
  }

  return problems;
}

/** Format checks for whatever the vendor typed. Empty values are fine because these fields are optional unless a file is attached. */
export function complianceFieldProblems(
  fields: ComplianceFields,
  files?: Partial<Record<OptionalComplianceKey, File | null>>
): string[] {
  const problems: string[] = [];
  for (const doc of COMPLIANCE_DOCS) {
    const hasFile = Boolean(files?.[doc.key]);
    problems.push(...getComplianceDocProblems(doc.key, fields, hasFile));
  }
  return problems;
}

export type RequiredComplianceProblem = { key: OptionalComplianceKey; message: string; inputId: string };

/**
 * What is still missing from the required documents. The first entry is the one to show. Every check here is a "must be filled" check;
 * the format checks (PAN, IFSC, account number) stay in complianceFieldProblems.
 */
export function requiredComplianceProblems(files: Partial<Record<OptionalComplianceKey, { name: string; size: number; type: string } | null | undefined>>, fields: ComplianceFields): RequiredComplianceProblem[] {
  const out: RequiredComplianceProblem[] = [];
  const add = (key: OptionalComplianceKey, message: string, inputId: string) => out.push({ key, message, inputId });
  if (!fields.govIdNumber.trim()) add("government_id", "Enter the number on your Government ID proof.", "govid-number-input");
  if (!files.government_id) add("government_id", "Attach your Government ID proof (PDF).", "govid-file-input");
  if (!files.address_proof) add("address_proof", "Attach your Address proof (PDF).", "addressproof-file-input");
  if (!fields.bankName.trim()) add("bank_details", "Enter your bank name.", "bank-name-input");
  if (!fields.bankAccountNumber.trim()) add("bank_details", "Enter your bank account number.", "bank-account-input");
  if (!fields.bankIfsc.trim()) add("bank_details", "Enter your bank IFSC code.", "bank-ifsc-input");
  if (!files.bank_details) add("bank_details", "Attach your bank proof, a cancelled cheque or passbook (PDF).", "bank-file-input");
  return out;
}

/** What is stored as the document's number and extra details, per document. Returns nothing the vendor did not type. */
export function documentEntry(key: OptionalComplianceKey, fields: ComplianceFields): { documentNumber?: string; metadata?: Record<string, unknown>; title: string } {
  const clean = (value: string) => value.trim() || undefined;
  switch (key) {
    case "pan": return { title: "PAN Card", documentNumber: clean(fields.panNumber.toUpperCase()) };
    case "government_id": return { title: `Government ID (${fields.govIdType})`, documentNumber: clean(fields.govIdNumber), metadata: { idType: fields.govIdType } };
    case "address_proof": return { title: `Address Proof (${fields.addressProofType})`, documentNumber: clean(fields.addressProofRef), metadata: { proofType: fields.addressProofType } };
    case "bank_details": {
      const account = fields.bankAccountNumber.replace(/\s+/g, "");
      return {
        title: "Bank Details (Cheque / Passbook)",
        documentNumber: account ? `A/C ${account} · ${fields.bankIfsc.trim().toUpperCase()}` : undefined,
        metadata: { bankName: clean(fields.bankName) ?? null, ifsc: clean(fields.bankIfsc.toUpperCase()) ?? null },
      };
    }
    case "business_details": return { title: `Business Details (${fields.businessRegType})`, documentNumber: clean(fields.businessRegNumber), metadata: { regType: fields.businessRegType } };
    case "product_information": return { title: "Product Information / Catalogue", documentNumber: clean(fields.productInfoTitle) };
  }
}

/** A title for a stored document, for lists that only have its type and number. */
export function documentTitle(type: string, metadata?: Record<string, unknown>): string {
  const detail = (key: string) => (typeof metadata?.[key] === "string" ? ` (${metadata[key] as string})` : "");
  switch (type) {
    case "food_certificate": return "Food Safety Certificate (FSSAI)";
    case "pan": return "PAN Card";
    case "government_id": return `Government ID${detail("idType")}`;
    case "address_proof": return `Address Proof${detail("proofType")}`;
    case "bank_details": return "Bank Details (Cheque / Passbook)";
    case "business_details": return `Business Details${detail("regType")}`;
    case "product_information": return "Product Information / Catalogue";
    default: return type.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
}

/** Hides all but the last four characters, for places that only need to recognise a number. */
export function maskNumber(value: string | undefined): string {
  if (!value) return "";
  const text = value.trim();
  return text.length <= 4 ? text : `${"•".repeat(Math.min(8, text.length - 4))}${text.slice(-4)}`;
}
