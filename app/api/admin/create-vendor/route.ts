import { NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { staffGuard } from "@/lib/staff-guard";
import { REQUIRED_COMPLIANCE_KEYS, fssaiFieldProblem, normalizeIndianMobile } from "@/lib/vendor-compliance";

/**
 * Operations / Super Admin: create a complete vendor on the server, with its documents.
 *
 * Who owns the login: the owner. Operations enters the owner's name and email; the server creates the login through an invitation
 * email, so the owner chooses their own password and signs in to a store that already exists. Operations never holds the password.
 * The store is created exactly as a vendor's own application would be (submitted, inactive, hidden), so Operations still verifies it
 * and the owner still signs the Partnership Agreement. If any step fails, everything made so far is removed, so nothing is half-created.
 */
const MAX_BYTES = 10 * 1024 * 1024;
const DOC_TYPES = ["pan", "government_id", "address_proof", "bank_details", "business_details", "product_information"] as const;
type DocMeta = { documentType: string; documentNumber?: string; expiryDate?: string; metadata?: Record<string, unknown> };

const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });

async function pdfProblem(file: File, label: string): Promise<string | null> {
  if (file.size > MAX_BYTES) return `${label} must be under 10 MB.`;
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) return `${label} must be a PDF.`;
  // Empty PDFs are accepted across all modules (the team's rule in lib/vendor-compliance.ts), so no blank check here.
  return null;
}

export async function POST(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !anonKey || !serviceRoleKey) return fail("Vendor creation is not available in this deployment.", 500);
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return fail("Sign in as Operations or Super Admin to create a vendor.", 401);

  const caller = createClient(url, anonKey, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: authData, error: authError } = await caller.auth.getUser(token);
  if (authError || !authData.user) return fail("Unauthorised.", 401);
  const { data: callerProfile } = await caller.from("profiles").select("role").eq("id", authData.user.id).maybeSingle();
  if (!callerProfile || !["operations", "admin"].includes(callerProfile.role)) return fail("Only Operations or Super Admin can create vendors.", 403);
  const denied = await staffGuard(caller, { module: "vendor_onboarding", need: "write" });
  if (denied) return denied;

  const form = await request.formData();
  const text = (name: string) => String(form.get(name) ?? "").trim();
  const businessName = text("businessName").slice(0, 120);
  const ownerName = text("ownerName").slice(0, 100);
  const email = text("ownerEmail").toLowerCase();
  const category = text("category").slice(0, 80);
  const address = text("address").slice(0, 400);
  const fssaiNumber = text("fssaiNumber");
  const expiryDate = text("expiryDate");
  const latitude = Number(text("latitude")), longitude = Number(text("longitude"));
  const radiusKm = Math.min(100, Math.max(0.5, Number(text("radiusKm")) || 5));
  const delivery = text("delivery") !== "false", pickup = text("pickup") !== "false";
  const phoneRaw = text("phone");

  if (businessName.length < 2) return fail("Enter the business name.");
  if (ownerName.length < 2) return fail("Enter the owner's name.");
  if (!/^\S+@\S+\.\S+$/.test(email)) return fail("Enter the owner's email address. The invitation is sent there.");
  if (!category) return fail("Choose the business category.");
  if (address.length < 8) return fail("Enter the full store address.");
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return fail("Pin the store location on the map.");
  if (!delivery && !pickup) return fail("Switch on delivery or pickup.");
  const fssaiProblem = fssaiFieldProblem(fssaiNumber, true);
  if (fssaiProblem) return fail(fssaiProblem);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiryDate) || expiryDate < new Date().toISOString().slice(0, 10)) return fail("Enter an FSSAI expiry date that is today or later.");
  const phone = phoneRaw ? normalizeIndianMobile(phoneRaw) : null;
  if (phoneRaw && !phone) return fail("Enter a valid 10-digit contact phone number.");

  const certificate = form.get("certificate");
  if (!(certificate instanceof File)) return fail("Upload the FSSAI certificate (PDF).");
  const certificateProblem = await pdfProblem(certificate, "The FSSAI certificate");
  if (certificateProblem) return fail(certificateProblem);

  let metas: DocMeta[] = [];
  try { metas = JSON.parse(text("documents") || "[]") as DocMeta[]; } catch { return fail("The document details could not be read."); }
  const docs: Array<{ meta: DocMeta; file: File }> = [];
  for (const meta of metas) {
    if (!(DOC_TYPES as readonly string[]).includes(meta.documentType)) return fail(`Unknown document type: ${meta.documentType}.`);
    const file = form.get(`doc_${meta.documentType}`);
    if (!(file instanceof File)) continue;
    const problem = await pdfProblem(file, `The ${meta.documentType.replace(/_/g, " ")} document`);
    if (problem) return fail(problem);
    docs.push({ meta, file });
  }
  const have = new Set(docs.map((d) => d.meta.documentType));
  for (const required of REQUIRED_COMPLIANCE_KEYS) if (!have.has(required)) return fail(`Upload the ${String(required).replace(/_/g, " ")} document. It is required for every vendor.`);

  const admin: SupabaseClient = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const created = { userId: "", vendorId: "", paths: [] as string[] };
  const rollback = async () => {
    try { if (created.paths.length) await admin.storage.from("vendor-certificates").remove(created.paths); } catch { /* best effort */ }
    try { if (created.vendorId) { await admin.from("vendor_documents").delete().eq("vendor_id", created.vendorId); if (created.userId) await admin.from("profiles").update({ vendor_id: null }).eq("id", created.userId); await admin.from("vendors").delete().eq("id", created.vendorId); } } catch { /* best effort */ }
    try { if (created.userId) await admin.auth.admin.deleteUser(created.userId); } catch { /* best effort */ }
  };

  try {
    const origin = (process.env.NEXT_PUBLIC_APP_URL || request.headers.get("origin") || new URL(request.url).origin).replace(/\/$/, "");
    const invited = await admin.auth.admin.inviteUserByEmail(email, { redirectTo: `${origin}/reset-password`, data: { full_name: ownerName, role: "vendor", business_name: businessName } });
    if (invited.error || !invited.data?.user) {
      const message = invited.error?.message || "";
      return fail(/already|registered|exists/i.test(message) ? "A login with this email already exists. Ask that person to sign in, or use a different email." : `The invitation could not be sent: ${message || "try again"}`, /already|registered|exists/i.test(message) ? 409 : 502);
    }
    created.userId = invited.data.user.id;

    const profile = await admin.from("profiles").upsert({ id: created.userId, full_name: ownerName, role: "vendor", ...(phone ? { phone } : {}) }, { onConflict: "id" });
    if (profile.error) throw profile.error;

    const buckets = await admin.storage.listBuckets();
    if (!buckets.data?.some((bucket) => bucket.name === "vendor-certificates")) await admin.storage.createBucket("vendor-certificates", { public: false, fileSizeLimit: "10MB", allowedMimeTypes: ["application/pdf"] });
    const store = async (file: File) => {
      const path = `${created.userId}/${crypto.randomUUID()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
      const up = await admin.storage.from("vendor-certificates").upload(path, Buffer.from(await file.arrayBuffer()), { upsert: false, contentType: "application/pdf" });
      if (up.error) throw new Error(`A document could not be stored: ${up.error.message}`);
      created.paths.push(path);
      return path;
    };
    const certificatePath = await store(certificate);
    const docPaths: string[] = [];
    for (const doc of docs) docPaths.push(await store(doc.file));

    const vendor = await admin.from("vendors").insert({
      owner_id: created.userId, vendor_kind: "subscription", name: businessName, category, locality: address, address, latitude, longitude,
      service_radius_km: radiusKm, delivery_enabled: delivery, pickup_enabled: pickup, store_open_today: false,
      verification_status: "submitted", operational_status: "inactive", marketplace_visible: false, operating_hours: { duration_hours: 7 },
    }).select("id").single();
    if (vendor.error) throw vendor.error;
    created.vendorId = vendor.data.id;

    const rows = [
      { vendor_id: created.vendorId, document_type: "food_certificate", document_number: fssaiNumber, storage_path: certificatePath, file_name: certificate.name, file_size: certificate.size, mime_type: "application/pdf", expiry_date: expiryDate, verification_status: "submitted", metadata: {} },
      ...docs.map((doc, index) => ({ vendor_id: created.vendorId, document_type: doc.meta.documentType, document_number: doc.meta.documentNumber || null, storage_path: docPaths[index], file_name: doc.file.name, file_size: doc.file.size, mime_type: "application/pdf", expiry_date: doc.meta.expiryDate || null, verification_status: "submitted", metadata: doc.meta.metadata || {} })),
    ];
    let saved = await admin.from("vendor_documents").insert(rows);
    // A database that has not had the file-detail update has no such columns: save the documents without them.
    if (saved.error && /file_name|file_size|mime_type|metadata/i.test(saved.error.message || "")) {
      saved = await admin.from("vendor_documents").insert(rows.map(({ vendor_id, document_type, document_number, storage_path, expiry_date, verification_status }) => ({ vendor_id, document_type, document_number, storage_path, expiry_date, verification_status })));
    }
    if (saved.error) throw saved.error;

    const linked = await admin.from("profiles").update({ vendor_id: created.vendorId }).eq("id", created.userId).select("id").maybeSingle();
    if (linked.error || !linked.data) throw linked.error || new Error("The owner's login could not be linked to the store.");

    await admin.from("audit_logs").insert({
      actor_id: authData.user.id, actor_role: callerProfile.role, action: "operations_created_vendor", entity_type: "vendors", entity_id: created.vendorId,
      after_data: { business: businessName, owner_email: email, documents: rows.length, invited: true },
    });
    return NextResponse.json({ ok: true, vendorId: created.vendorId, ownerId: created.userId, email, documents: rows.length });
  } catch (error) {
    await rollback();
    const message = error instanceof Error ? error.message : (error as { message?: string })?.message || "The vendor could not be created.";
    return fail(`Nothing was created. ${message}`, 500);
  }
}
