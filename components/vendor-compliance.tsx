"use client";
// Vendor onboarding, step 4: the Food Safety Certificate, six optional compliance documents (PDF only), and the Terms &
// Conditions with a built-in viewer. Also exports the viewer and a PDF preview so the vendor's Verification page can reuse them.
import { useEffect, useState, type ReactNode } from "react";
import { AGREEMENT_DOCUMENTS } from "@/lib/agreements";
import { toast } from "sonner";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Eye, FileText, ShieldCheck, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/error-message";
import { signedVendorDocumentUrl } from "@/lib/supabase";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  ADDRESS_PROOF_TYPES, BUSINESS_REG_TYPES, COMPLIANCE_DOCS, GOV_ID_TYPES, GSTIN_PATTERN, VENDOR_TERMS_EFFECTIVE, VENDOR_TERMS_PDF, VENDOR_TERMS_VERSION,
  complianceFieldProblems, fssaiFieldProblem, getComplianceDocProblems, pdfProblem, validatePdfDocument, type ComplianceFields, type OptionalComplianceKey, type VendorComplianceDocument,
} from "@/lib/vendor-compliance";

const fieldInput = "h-11 w-full min-w-0 rounded-xl border border-stone-200 bg-white px-3.5 text-sm outline-none focus:border-[#155F65] focus:ring-2 focus:ring-[#155F65]/10";

function Labelled({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return <div className="min-w-0"><label htmlFor={htmlFor} className="mb-1.5 block text-xs font-black uppercase tracking-[.12em] text-stone-500">{label}</label>{children}</div>;
}

/** Shows a PDF held in the browser (an upload the vendor just chose) or one with a web address. */
export function PdfPreviewDialog({ doc, onClose }: { doc: { title: string; fileName: string; url: string } | null; onClose: () => void }) {
  return <Dialog open={Boolean(doc)} onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[94vh] w-[95vw] max-w-4xl overflow-hidden rounded-[28px] p-0 sm:max-w-4xl">
      <div className="flex h-[85vh] flex-col">
<div className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-stone-200 bg-white px-5 py-4 pr-14">
          <div className="min-w-0"><DialogTitle className="truncate text-lg font-black text-[#202827]">{doc?.title || "Document preview"}</DialogTitle><DialogDescription className="truncate font-mono text-xs text-stone-500">{doc?.fileName || "document.pdf"}</DialogDescription></div>
          {doc?.url && <a href={doc.url} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-stone-200 px-3 py-1.5 text-xs font-bold text-[#202827] hover:bg-stone-50"><ExternalLink className="size-3.5 text-[#155F65]" />Open in new tab</a>}
        </div>
        <div className="min-h-0 flex-1 bg-stone-100">{doc?.url ? <iframe src={`${doc.url}#toolbar=1&navpanes=0`} title={doc.title || "PDF document"} className="h-full w-full border-0" /> : <div className="grid h-full place-items-center p-8 text-center"><div><FileText className="mx-auto size-14 text-red-500" /><p className="mt-3 font-black text-[#202827]">{doc?.title}</p><p className="mx-auto mt-2 max-w-sm text-sm text-stone-600">Uploaded files are kept on the live site only. In the live app this opens the vendor’s PDF here.</p></div></div>}</div>
      </div>
    </DialogContent>
  </Dialog>;
}

/** Document viewer dialog for Terms & Conditions or Privacy Policy. `onAccept` adds an "Accept & close" button. */
export function TermsViewerDialog({
  open,
  onClose,
  onAccept,
  title = "Sheplates Vendor Terms & Conditions",
  docUrl = "/docs/sheplates-vendor-terms-v1.0.txt",
  version = VENDOR_TERMS_VERSION,
  effectiveDate = VENDOR_TERMS_EFFECTIVE,
}: {
  open: boolean;
  onClose: () => void;
  onAccept?: () => void;
  title?: string;
  docUrl?: string;
  version?: string;
  effectiveDate?: string;
}) {
    const [termsText, setTermsText] = useState("");

  useEffect(() => {
    if (!open) return;

    let active = true;

    fetch(docUrl)
      .then((response) => {
        if (!response.ok) throw new Error("Failed to load document");
        return response.text();
      })
      .then((text) => {
        if (active) setTermsText(text);
      })
      .catch(() => {
        if (active) toast.error(`Could not load ${title}`);
      });

    return () => {
      active = false;
    };
  }, [open, docUrl, title]);
  return <Dialog open={open} onOpenChange={(value) => { if (!value) onClose(); }}>
    <DialogContent data-testid="terms-viewer" className="max-h-[94vh] w-[95vw] max-w-4xl overflow-hidden rounded-[28px] p-0 sm:max-w-4xl">
      <div className="flex h-[85vh] flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-stone-200 bg-white px-5 py-4 pr-14">
          <div className="flex min-w-0 items-center gap-3"><div className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#EAF4F2] text-[#155F65]"><FileText className="size-5" /></div>
            <div className="min-w-0"><DialogTitle className="text-lg font-black text-[#202827]">{title}</DialogTitle><DialogDescription className="text-xs text-stone-500">Version {version} · Effective Date: {effectiveDate}</DialogDescription></div></div>
        </div>
<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-white px-5 py-5 sm:px-8">
  <h2 className="mb-2 text-xl font-black text-[#155F65]">
    {title}
  </h2>

  <p className="mb-5 text-xs text-stone-500">
    Version {version} · Effective Date: {effectiveDate}
  </p>

  <div className="whitespace-pre-wrap break-words text-sm leading-7 text-[#2F3C3F]">
    {termsText || `Loading ${title}...`}
  </div>
</div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200 bg-white px-5 py-3">
          <div className="flex gap-2"><Button type="button" variant="outline" size="sm" onClick={onClose} className="rounded-xl font-bold">Close</Button>
            {onAccept && <Button type="button" size="sm" onClick={onAccept} className="rounded-xl bg-[#155F65] font-bold text-white hover:bg-[#0F4A4F]"><Check className="size-4" />Accept &amp; close</Button>}</div>
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}

/** In-app viewer for the Sheplates Privacy Policy. */
export function PrivacyPolicyDialog({ open, onClose, onAccept }: { open: boolean; onClose: () => void; onAccept?: () => void }) {
  return (
    <TermsViewerDialog
      open={open}
      onClose={onClose}
      onAccept={onAccept}
      title="Sheplates Privacy Policy"
      docUrl="/docs/sheplates-privacy-policy-v1.0.txt"
    />
  );
}

type UploadProps = { inputId: string; label: string; file: File | null; setFile: (file: File | null) => void; uploadLabel: string; onPreview: (file: File, title: string) => void; previewTitle: string };

function PdfUpload({ inputId, label, file, setFile, uploadLabel, onPreview, previewTitle }: UploadProps) {
  async function choose(next: File | null) {
    if (!next) return;
    const problem = await validatePdfDocument(next, label);
    if (problem) return void toast.error(problem);
    setFile(next);
    toast.success(`${label} attached in PDF format`);
  }
  if (file) return <div className="flex items-center justify-between gap-2 rounded-xl border border-[#C5E3E4] bg-[#EAF4F2] p-3">
    <div className="flex min-w-0 items-center gap-2"><span className="rounded bg-red-100 px-1.5 py-0.5 font-mono text-[10px] font-black text-red-700">PDF</span><span className="truncate text-xs font-bold text-[#202827]">{file.name}</span><span className="shrink-0 font-mono text-[10px] text-stone-500">({(file.size / 1024).toFixed(1)} KB)</span></div>
    <div className="flex shrink-0 items-center gap-1"><button type="button" aria-label={`Preview ${file.name}`} onClick={() => onPreview(file, previewTitle)} className="grid size-8 place-items-center rounded-lg text-stone-600 hover:bg-white"><Eye className="size-4" /></button><button type="button" aria-label={`Remove ${file.name}`} onClick={() => setFile(null)} className="grid size-8 place-items-center rounded-lg text-red-600 hover:bg-white"><Trash2 className="size-4" /></button></div>
  </div>;
  return <label htmlFor={inputId} className="grid min-h-20 cursor-pointer place-items-center rounded-xl border border-dashed border-stone-300 bg-white p-3 text-center transition hover:border-[#155F65]">
    <input id={inputId} type="file" accept=".pdf,application/pdf" className="sr-only" onChange={(event) => { choose(event.target.files?.[0] || null); event.target.value = ""; }} />
    <span className="flex items-center gap-1.5 text-xs font-bold text-stone-700"><Upload className="size-3.5 text-stone-400" />{uploadLabel}</span>
  </label>;
}

export type ComplianceStepProps = {
  fssai: string; setFssai: (value: string) => void;
  expiry: string; setExpiry: (value: string) => void; minExpiry: string;
  certificate: File | null; setCertificate: (file: File | null) => void;
  fields: ComplianceFields; setField: <K extends keyof ComplianceFields>(key: K, value: ComplianceFields[K]) => void;
  files: Partial<Record<OptionalComplianceKey, File | null>>; setFile: (key: OptionalComplianceKey, file: File | null) => void;
  termsAccepted: boolean; setTermsAccepted: (value: boolean) => void;
  fssaiError?: string;
  expiryError?: string;
  certificateError?: string;
  fssaiInputRef?: React.Ref<HTMLInputElement>;
  expiryInputRef?: React.Ref<HTMLInputElement>;
};

export function ComplianceStep(p: ComplianceStepProps) {
  const [preview, setPreview] = useState<{ title: string; fileName: string; url: string } | null>(null);
  const [termsOpen, setTermsOpen] = useState(false);
  const [activeDocKey, setActiveDocKey] = useState<OptionalComplianceKey>("pan");
  const [gstRegistered, setGstRegistered] = useState(() => Boolean(p.files.business_details && p.fields.businessRegType === "GSTIN Certificate"));
  useEffect(() => () => { if (preview?.url.startsWith("blob:")) URL.revokeObjectURL(preview.url); }, [preview]);
  const openPreview = (file: File, title: string) => setPreview({ title, fileName: file.name, url: URL.createObjectURL(file) });
  const uploaded = COMPLIANCE_DOCS.filter((doc) => p.files[doc.key]).length;

  const select = (id: string, value: string, options: readonly string[], onChange: (value: string) => void) => <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={fieldInput}>{options.map((option) => <option key={option} value={option}>{option}</option>)}</select>;
  const text = (id: string, value: string, onChange: (value: string) => void, placeholder: string, extra?: { maxLength?: number; inputMode?: "numeric" | "text"; ref?: React.Ref<HTMLInputElement> }) => <input id={id} ref={extra?.ref} value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} maxLength={extra?.maxLength} inputMode={extra?.inputMode} className={fieldInput} />;

  const getDocProblems = (key: OptionalComplianceKey) =>
    getComplianceDocProblems(key, p.fields, Boolean(p.files[key]));

  const docProblems = getDocProblems(activeDocKey);
  const err = (message?: string | null) => message ? <p role="alert" data-testid="field-error" className="mt-1 text-xs font-semibold text-[#b42332]">{message}</p> : null;

  function focusFirstDocError(key: OptionalComplianceKey) {
    setTimeout(() => {
      let el: HTMLElement | null = null;
      switch (key) {
        case "pan":
          el = document.getElementById("pan-number-input");
          break;
        case "government_id":
          el = document.getElementById("govid-number-input");
          break;
        case "address_proof":
          el = document.getElementById("addressproof-ref-input");
          break;
        case "bank_details": {
          const probs = getDocProblems("bank_details");
          if (probs.some((m) => m.includes("bank name"))) {
            el = document.getElementById("bank-name-input");
          } else if (probs.some((m) => m.includes("Bank account"))) {
            el = document.getElementById("bank-account-input");
          } else {
            el = document.getElementById("bank-ifsc-input");
          }
          break;
        }
        case "business_details":
          el = document.getElementById("business-reg-input");
          break;
        case "product_information":
          el = document.getElementById("productinfo-title-input");
          break;
      }
      el?.focus();
    }, 50);
  }

  function handleSelectDoc(targetKey: OptionalComplianceKey) {
    if (targetKey === activeDocKey) return;
    const currentProblems = getDocProblems(activeDocKey);
    if (currentProblems.length > 0) {
      toast.error(`Please correct the field errors before moving to next document: ${currentProblems[0]}`);
      focusFirstDocError(activeDocKey);
      return;
    }
    setActiveDocKey(targetKey);
  }

  const body: Record<OptionalComplianceKey, ReactNode> = {
    pan: (
      <Labelled label="PAN Number" htmlFor="pan-number-input">
        {text("pan-number-input", p.fields.panNumber, (v) => p.setField("panNumber", v.toUpperCase()), "ABCDE1234F", { maxLength: 10 })}
        {err(docProblems.find((m) => m.includes("PAN")))}
      </Labelled>
    ),
    government_id: (
      <div className="grid gap-3 sm:grid-cols-2">
        <Labelled label="ID Type" htmlFor="govid-type-input">
          {select("govid-type-input", p.fields.govIdType, GOV_ID_TYPES, (v) => p.setField("govIdType", v))}
        </Labelled>
        <Labelled label="ID Number" htmlFor="govid-number-input">
          {text("govid-number-input", p.fields.govIdNumber, (v) => p.setField("govIdNumber", v), "e.g. 1234 5678 9012")}
          {err(docProblems.find((m) => m.includes("Aadhaar") || m.includes("Passport") || m.includes("Voter") || m.includes("Driving") || m.includes("number for the attached")))}
        </Labelled>
      </div>
    ),
    address_proof: (
      <div className="grid gap-3 sm:grid-cols-2">
        <Labelled label="Document Type" htmlFor="addressproof-type-input">
          {select("addressproof-type-input", p.fields.addressProofType, ADDRESS_PROOF_TYPES, (v) => p.setField("addressProofType", v))}
        </Labelled>
        <Labelled
          label={
            p.fields.addressProofType === "Aadhaar Card"
              ? "Aadhaar Number"
              : p.fields.addressProofType === "Electricity Bill"
              ? "Consumer / CA Number"
              : p.fields.addressProofType === "Water Bill"
              ? "Connection / Consumer Number"
              : p.fields.addressProofType === "Rent Agreement"
              ? "Agreement / Registration Ref"
              : p.fields.addressProofType === "Property Tax Receipt"
              ? "Assessment / Receipt Number"
              : "Bill / Doc Ref"
          }
          htmlFor="addressproof-ref-input"
        >
          {text(
            "addressproof-ref-input",
            p.fields.addressProofRef,
            (v) => {
              if (p.fields.addressProofType === "Aadhaar Card") {
                p.setField("addressProofRef", v.replace(/[^\d ]/g, ""));
              } else {
                p.setField("addressProofRef", v);
              }
            },
            p.fields.addressProofType === "Aadhaar Card"
              ? "12-digit Aadhaar number (e.g. 1234 5678 9012)"
              : p.fields.addressProofType === "Electricity Bill"
              ? "e.g. Consumer # 100234567"
              : p.fields.addressProofType === "Water Bill"
              ? "e.g. Connection # 894521"
              : p.fields.addressProofType === "Rent Agreement"
              ? "e.g. Agreement # 2024/789"
              : "e.g. Tax Assessment # 45210",
            p.fields.addressProofType === "Aadhaar Card"
              ? { maxLength: 14, inputMode: "numeric" }
              : { maxLength: 30 }
          )}
          {err(docProblems[0])}
        </Labelled>
      </div>
    ),
    bank_details: (
      <div className="grid gap-3 sm:grid-cols-2">
        <Labelled label="Bank Name" htmlFor="bank-name-input">
          {text("bank-name-input", p.fields.bankName, (v) => p.setField("bankName", v), "e.g. HDFC Bank")}
          {err(docProblems.find((m) => m.includes("bank name")))}
        </Labelled>
        <Labelled label="Account Number" htmlFor="bank-account-input">
          {text("bank-account-input", p.fields.bankAccountNumber, (v) => p.setField("bankAccountNumber", v.replace(/[^\d ]/g, "")), "Bank Account Number", { inputMode: "numeric", maxLength: 22 })}
          {err(docProblems.find((m) => m.includes("Bank account") || m.includes("both the bank account")))}
        </Labelled>
        <div className="sm:col-span-2">
          <Labelled label="IFSC Code" htmlFor="bank-ifsc-input">
            {text("bank-ifsc-input", p.fields.bankIfsc, (v) => p.setField("bankIfsc", v.toUpperCase()), "e.g. HDFC0001234", { maxLength: 11 })}
            {err(docProblems.find((m) => m.includes("IFSC") || m.includes("both the bank account")))}
          </Labelled>
        </div>
      </div>
    ),
    business_details: (
      <div className="grid gap-3 sm:grid-cols-2">
        <Labelled label="Registration Type" htmlFor="business-type-input">
          {select("business-type-input", p.fields.businessRegType, BUSINESS_REG_TYPES, (v) => p.setField("businessRegType", v))}
        </Labelled>
        <Labelled label="Reg Number / GSTIN" htmlFor="business-reg-input">
          {text("business-reg-input", p.fields.businessRegNumber, (v) => p.setField("businessRegNumber", v.toUpperCase()), "Registration Number")}
          {err(docProblems.find((m) => m.includes("GSTIN") || m.includes("business registration") || m.includes("registration number")))}
        </Labelled>
      </div>
    ),
    product_information: (
      <Labelled label="Catalogue / Menu Name" htmlFor="productinfo-title-input">
        {text("productinfo-title-input", p.fields.productInfoTitle, (v) => p.setField("productInfoTitle", v), "e.g. Signature Meals & Daily Specials Menu")}
        {err(docProblems.find((m) => m.includes("catalogue") || m.includes("menu")))}
      </Labelled>
    ),
  };

  return <div className="mt-7 space-y-6">
    <div className="flex items-start gap-3 rounded-2xl border border-[#C5E3E4] bg-[#EAF4F2] p-4 text-xs font-semibold text-[#202827]">
      <div className="grid size-8 shrink-0 place-items-center rounded-xl bg-white text-[#155F65]"><FileText className="size-4" /></div>
      <div><p className="font-bold">Strict Document Format Requirement: PDF Only</p><p className="font-normal text-[#55656A]">All onboarding certificates and proofs must be uploaded as a PDF (.pdf). Save scanned images or photos as a PDF first. Documents are private: only you and Sheplates Operations can open them.</p></div>
    </div>

    <section aria-label="Food Safety Certificate" className="rounded-3xl border border-stone-200 bg-white p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-3">
        <div className="flex items-center gap-2"><div className="grid size-8 place-items-center rounded-lg bg-[#EAF4F2] text-[#155F65]"><ShieldCheck className="size-4" /></div><div><h3 className="text-sm font-black text-[#202827]">Food Safety Certificate (FSSAI)</h3><p className="text-xs text-stone-500">Government food hygiene and licence certificate</p></div></div>
        <div className="flex items-center gap-1.5"><span className="rounded-full bg-red-100 px-2.5 py-0.5 text-[10px] font-black text-red-700">Required</span><span className="rounded-full bg-stone-200 px-2 py-0.5 text-[10px] font-bold text-stone-700">PDF only</span></div>
      </div>
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <Labelled label="Food certificate / FSSAI number" htmlFor="fssai-number-input">
          {text("fssai-number-input", p.fssai, p.setFssai, "14-digit FSSAI Licence Number", { maxLength: 14, inputMode: "numeric", ref: p.fssaiInputRef })}
          {err(p.fssaiError || fssaiFieldProblem(p.fssai))}
        </Labelled>
        <Labelled label="Expiry date" htmlFor="fssai-expiry-input">
          <input id="fssai-expiry-input" ref={p.expiryInputRef} type="date" min={p.minExpiry} value={p.expiry} onChange={(event) => p.setExpiry(event.target.value)} className={fieldInput} />
          {err(p.expiryError)}
        </Labelled>
        <div className="md:col-span-2">
          <PdfUpload inputId="fssai-file-input" label="Food Safety Certificate" file={p.certificate} setFile={p.setCertificate} uploadLabel="Upload FSSAI certificate PDF" onPreview={openPreview} previewTitle="Food Safety Certificate (FSSAI)" />
          {err(p.certificateError)}
        </div>
        <div className="md:col-span-2 space-y-3 border-t border-stone-200 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-black uppercase tracking-[.12em] text-stone-600">Are you GST-registered?</p>
              <p className="text-xs text-stone-500">If yes, upload your GST registration certificate PDF.</p>
            </div>
            <div className="inline-flex rounded-xl border border-stone-200 bg-stone-50 p-1" role="group" aria-label="Are you GST-registered?">
              <button
                type="button"
                aria-pressed={gstRegistered}
                onClick={() => {
                  setGstRegistered(true);
                  p.setField("businessRegType", "GSTIN Certificate");
                }}
                className={`rounded-lg px-4 py-1.5 text-xs font-bold transition ${gstRegistered ? "bg-[#155F65] text-white shadow-xs" : "text-stone-600 hover:text-stone-900"}`}
              >
                Yes
              </button>
              <button
                type="button"
                aria-pressed={!gstRegistered}
                onClick={() => {
                  setGstRegistered(false);
                  if (p.fields.businessRegType === "GSTIN Certificate") {
                    p.setField("businessRegNumber", "");
                    p.setFile("business_details", null);
                  }
                }}
                className={`rounded-lg px-4 py-1.5 text-xs font-bold transition ${!gstRegistered ? "bg-[#155F65] text-white shadow-xs" : "text-stone-600 hover:text-stone-900"}`}
              >
                No
              </button>
            </div>
          </div>
          {gstRegistered && (
            <div className="space-y-3 rounded-2xl border border-[#C5E3E4] bg-[#F7FAFA] p-4">
              <Labelled label="GSTIN Number" htmlFor="gst-number-input">
                {text("gst-number-input", p.fields.businessRegNumber, (v) => { p.setField("businessRegType", "GSTIN Certificate"); p.setField("businessRegNumber", v.toUpperCase()); }, "15-character GSTIN (e.g. 29ABCDE1234F1Z5)", { maxLength: 15 })}
                {err(p.fields.businessRegNumber.trim() && !GSTIN_PATTERN.test(p.fields.businessRegNumber.trim()) ? "Enter a valid 15-character GSTIN (for example 29ABCDE1234F1Z5)." : p.files.business_details && !p.fields.businessRegNumber.trim() ? "Enter the 15-character GSTIN for the attached GST certificate." : null)}
              </Labelled>
              <div>
                <PdfUpload
                  inputId="gst-certificate-file-input"
                  label="GST Certificate"
                  file={p.files.business_details || null}
                  setFile={(next) => {
                    p.setField("businessRegType", "GSTIN Certificate");
                    p.setFile("business_details", next);
                  }}
                  uploadLabel="Upload GST certificate PDF"
                  onPreview={openPreview}
                  previewTitle="GST Certificate"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </section>

    <section aria-label="Required compliance documents" className="rounded-3xl border border-stone-200 bg-white p-5 sm:p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-baseline justify-between gap-2 border-b border-stone-100 pb-3">
        <div>
          <h3 className="text-sm font-black text-[#202827]">
            Required compliance documents
          </h3>
          <p className="mt-0.5 text-xs text-stone-500">Fill in the details and attach your PDF for PAN Card, Address Proof, and Bank Details.</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-[#EAF4F2] px-3 py-1 text-xs font-bold text-[#155F65]">
            {uploaded} of {COMPLIANCE_DOCS.length} required attached
          </span>
        </div>
      </div>

      <div className="space-y-4 rounded-2xl bg-[#F7FAFA] p-4 border border-stone-200/80">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <label htmlFor="compliance-doc-select" className="mb-1 block text-xs font-black uppercase tracking-[.12em] text-stone-600">
              Select Document to Fill &amp; Upload
            </label>
            <div className="relative">
              <select
                id="compliance-doc-select"
                aria-label="Select document to upload"
                value={activeDocKey}
                onChange={(e) => handleSelectDoc(e.target.value as OptionalComplianceKey)}
                className="h-11 w-full rounded-xl border border-stone-300 bg-white px-3.5 pr-8 text-sm font-bold text-[#202827] outline-none transition focus:border-[#155F65] focus:ring-2 focus:ring-[#155F65]/10"
              >
                {COMPLIANCE_DOCS.map((doc) => {
                  const hasFile = Boolean(p.files[doc.key]);
                  const hasDocError = getDocProblems(doc.key).length > 0;
                  return (
                    <option key={doc.key} value={doc.key}>
                      {doc.order}. {doc.title} {hasFile ? "✓ (Attached)" : "— (Required)"} {hasDocError ? "⚠️ (Errors)" : ""}
                    </option>
                  );
                })}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-1 md:pt-4">
            {COMPLIANCE_DOCS.map((doc) => {
              const isSelected = activeDocKey === doc.key;
              const hasFile = Boolean(p.files[doc.key]);
              const hasDocError = getDocProblems(doc.key).length > 0;
              return (
                <button
                  key={doc.key}
                  type="button"
                  onClick={() => handleSelectDoc(doc.key)}
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold transition ${
                    isSelected
                      ? "bg-[#155F65] text-white shadow-sm"
                      : hasDocError
                      ? "bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100"
                      : hasFile
                      ? "bg-[#EAF4F2] text-[#155F65] border border-[#C5E3E4]"
                      : "bg-white text-stone-600 border border-stone-200 hover:bg-stone-50"
                  }`}
                >
                  <span>{doc.short}</span>
                  {hasFile && <Check className="size-3 text-emerald-600" />}
                  {hasDocError && <span className="size-1.5 rounded-full bg-rose-500" />}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          {COMPLIANCE_DOCS.map((doc, idx) => {
            const isActive = doc.key === activeDocKey;
            const prevDoc = idx > 0 ? COMPLIANCE_DOCS[idx - 1] : null;
            const nextDoc = idx < COMPLIANCE_DOCS.length - 1 ? COMPLIANCE_DOCS[idx + 1] : null;

            return (
              <article
                key={doc.key}
                data-doc={doc.key}
                className={isActive ? "min-w-0 space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-sm" : "hidden"}
              >
                <div className="flex items-start justify-between gap-2 border-b border-stone-100 pb-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[#155F65] text-xs font-black text-white">
                      {doc.order}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h4 className="text-base font-black text-[#202827]">{doc.title}</h4>
                        {p.files[doc.key] && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                            <Check className="size-3" /> Attached
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-stone-500 mt-0.5">{doc.hint}</p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="rounded-full bg-red-100 px-2.5 py-0.5 text-[10px] font-black text-red-700">
                      Required
                    </span>
                    <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-[10px] font-bold text-stone-700">
                      PDF only
                    </span>
                  </div>
                </div>

                {body[doc.key]}

                <div className="pt-1">
                  <PdfUpload
                    inputId={doc.inputId}
                    label={doc.title}
                    file={p.files[doc.key] ?? null}
                    setFile={(file) => p.setFile(doc.key, file)}
                    uploadLabel={doc.uploadLabel}
                    onPreview={openPreview}
                    previewTitle={doc.title}
                  />
                </div>

                <div className="flex items-center justify-between border-t border-stone-100 pt-3 text-xs">
                  {prevDoc ? (
                    <button
                      type="button"
                      onClick={() => handleSelectDoc(prevDoc.key)}
                      className="inline-flex items-center gap-1 font-bold text-stone-600 hover:text-[#155F65]"
                    >
                      <ChevronLeft className="size-3.5" /> Previous: {prevDoc.short}
                    </button>
                  ) : <span />}
                  {nextDoc && (() => {
                    const currentProblems = getDocProblems(doc.key);
                    const isValid = currentProblems.length === 0;
                    return (
                      <button
                        type="button"
                        onClick={() => handleSelectDoc(nextDoc.key)}
                        className={`inline-flex items-center gap-1 font-bold transition ${
                          isValid
                            ? "text-[#155F65] hover:underline cursor-pointer"
                            : "text-amber-700 bg-amber-50 px-2.5 py-1 rounded-lg border border-amber-200 hover:bg-amber-100 cursor-pointer"
                        }`}
                        title={isValid ? `Move to ${nextDoc.short}` : `Fix errors in ${doc.title} before moving to next document`}
                      >
                        Next: {nextDoc.short} <ChevronRight className="size-3.5" />
                      </button>
                    );
                  })()}
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </section>

    <section aria-label="Partnership Agreement" className="rounded-3xl border border-stone-200 bg-white p-5 sm:p-6">
      <div className="rounded-2xl bg-[#EEF7F4] p-4 text-sm leading-6 text-[#2F3C3F]" data-testid="agreement-next-step">
        <b>Next: sign your Partnership Agreement.</b> After you submit, you will sign the Vendor Partnership Agreement and these Terms from your Verification page, either <b>online</b> (two minutes) or by <b>downloading, signing by hand and uploading</b> a scan or photo. Operations approves your store once both are signed.
        <div className="mt-2 flex flex-wrap gap-3 text-xs font-bold text-[#155F65]"><a href={AGREEMENT_DOCUMENTS[0].url} target="_blank" rel="noreferrer" className="underline">Read the Vendor Partnership Agreement</a><a href={AGREEMENT_DOCUMENTS[0].url} download className="underline">Download it</a></div>
      </div>
    </section>

    <PdfPreviewDialog doc={preview} onClose={() => setPreview(null)} />
  </div>;
}

/** Operations / Super Admin: the documents a vendor submitted, each openable as a real PDF (a short-lived private link). */
export function ComplianceDocumentList({ vendor, checkedKeys, onToggleDoc, selectable = false }: {
  vendor: { documents?: VendorComplianceDocument[]; certificateName?: string; fssaiNumber?: string; expiryDate?: string };
  checkedKeys?: Set<string>;
  onToggleDoc?: (key: string) => void;
  selectable?: boolean;
}) {
  const [open, setOpen] = useState<{ title: string; fileName: string; url: string } | null>(null);
  const [busyId, setBusyId] = useState("");
  // A vendor saved before documents were listed (or in the demo) still has its certificate details on the vendor row.
  const certificateOnly: VendorComplianceDocument[] = vendor.fssaiNumber || vendor.certificateName
    ? [{ documentType: "food_certificate", title: "Food Safety Certificate (FSSAI)", documentNumber: vendor.fssaiNumber && !/^(verified|submitted)$/i.test(vendor.fssaiNumber) ? vendor.fssaiNumber : undefined, fileName: vendor.certificateName && !/^private/i.test(vendor.certificateName) ? vendor.certificateName : "fssai-certificate.pdf", expiryDate: vendor.expiryDate && vendor.expiryDate !== "—" ? vendor.expiryDate : undefined }]
    : [];
  const docs = vendor.documents?.length ? vendor.documents : certificateOnly;
  const activeDocs = docs.filter((d) => !d.isHistory);
  const historyDocs = docs.filter((d) => d.isHistory);
  async function inspect(doc: VendorComplianceDocument, key: string) {
    if (!doc.storagePath) return void setOpen({ title: doc.title, fileName: doc.fileName || "document.pdf", url: "" });
    setBusyId(key);
    try { setOpen({ title: doc.title, fileName: doc.fileName || doc.storagePath.split("/").pop() || "document.pdf", url: await signedVendorDocumentUrl(doc.storagePath) }); }
    catch (error) { toast.error(errorMessage(error, "The document could not be opened")); }
    finally { setBusyId(""); }
  }
  return <section aria-label="Submitted compliance documents" data-testid="compliance-documents" className="rounded-2xl bg-white p-4">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2"><FileText className="size-4 text-[#155F65]" /><span className="text-xs font-black uppercase tracking-wider text-[#202827]">Submitted Compliance Documents (PDF) · {activeDocs.length}</span></div>
      {selectable && activeDocs.length > 0 && (
        <span className="text-xs font-bold text-[#155F65]">
          {activeDocs.filter((_, idx) => checkedKeys?.has(activeDocs[idx].id || `${activeDocs[idx].documentType}-${idx}`)).length} of {activeDocs.length} verified
        </span>
      )}
    </div>
    {activeDocs.length ? <div className="grid gap-2 sm:grid-cols-2">{activeDocs.map((doc, index) => {
      const key = doc.id || `${doc.documentType}-${index}`;
      const isChecked = checkedKeys?.has(key) ?? false;
      return <div key={key} className={`flex items-center justify-between gap-2 rounded-xl border p-2.5 text-xs transition ${isChecked ? "border-[#155F65] bg-[#EAF4F2]/50" : "border-stone-200 bg-[#F7FAFA]"}`}>
        <div className="flex min-w-0 items-start gap-2">
          {selectable && (
            <input
              type="checkbox"
              id={`check-doc-${key}`}
              aria-label={`Verify ${doc.title}`}
              checked={isChecked}
              onChange={() => onToggleDoc?.(key)}
              className="mt-0.5 size-4 rounded border-stone-300 text-[#155F65] accent-[#155F65] cursor-pointer"
            />
          )}
          <div className="min-w-0"><div className="flex items-center gap-1.5"><span className="rounded bg-red-100 px-1 font-mono text-[10px] font-black text-red-700">PDF</span><label htmlFor={selectable ? `check-doc-${key}` : undefined} className={`truncate font-black text-[#202827] ${selectable ? "cursor-pointer" : ""}`}>{doc.title}</label></div>{doc.documentNumber && <div className="mt-0.5 truncate font-mono text-[11px] text-stone-600">{doc.documentNumber}</div>}{doc.expiryDate && <div className="text-[10px] text-stone-500">Expires {doc.expiryDate}</div>}{doc.fileName && <div className="truncate text-[10px] text-stone-400">{doc.fileName}</div>}</div>
        </div>
        <Button type="button" variant="ghost" size="sm" disabled={busyId === key} onClick={() => void inspect(doc, key)} aria-label={`Inspect ${doc.title}`} className="h-8 shrink-0 rounded-lg px-2 text-xs font-bold"><Eye className="size-3.5 text-[#155F65]" />{busyId === key ? "Opening…" : "Inspect"}</Button>
      </div>;
    })}</div> : <p className="text-xs text-stone-500">No documents on record for this vendor{vendor.certificateName ? ` besides the certificate file (${vendor.certificateName})` : ""}.</p>}

    {historyDocs.length > 0 && (
      <div className="mt-3 border-t border-stone-100 pt-3">
        <details className="group">
          <summary className="flex cursor-pointer items-center justify-between text-xs font-bold text-stone-500 hover:text-stone-800">
            <span>Previous Document Versions ({historyDocs.length})</span>
            <span className="text-[10px] text-stone-400 group-open:rotate-180 transition-transform">▼</span>
          </summary>
          <div className="mt-2 space-y-1.5">
            {historyDocs.map((doc, index) => (
              <div key={doc.id || `hist-${index}`} className="flex items-center justify-between gap-2 rounded-xl border border-dashed border-stone-200 bg-stone-50/60 p-2 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-stone-200 px-1 font-mono text-[9px] font-bold text-stone-600">PREVIOUS</span>
                    <span className="truncate font-semibold text-stone-700">{doc.title}</span>
                  </div>
                  {doc.documentNumber && <div className="mt-0.5 truncate font-mono text-[11px] text-stone-500">No. {doc.documentNumber}</div>}
                  {doc.expiryDate && <div className="text-[10px] text-stone-400">Expires {doc.expiryDate}</div>}
                  {doc.fileName && <div className="truncate text-[10px] text-stone-400">{doc.fileName}</div>}
                </div>
                <Button type="button" variant="ghost" size="sm" disabled={busyId === (doc.id || `hist-${index}`)} onClick={() => void inspect(doc, doc.id || `hist-${index}`)} className="h-7 shrink-0 rounded-lg px-2 text-[11px]">
                  <Eye className="size-3 text-stone-500 mr-1" />Inspect
                </Button>
              </div>
            ))}
          </div>
        </details>
      </div>
    )}
    <PdfPreviewDialog doc={open} onClose={() => setOpen(null)} />
  </section>;
}
