import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  sendVendorVerificationEmail,
  verifyVendorEmailTokenOrCode,
} from "@/lib/vendor-email-verification";

export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function adminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !service) return null;
  return createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function findUserByEmail(admin: NonNullable<ReturnType<typeof adminClient>>, email: string) {
  const normalized = email.trim().toLowerCase();
  const list = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  return list.data?.users?.find((u) => u.email?.toLowerCase() === normalized) || null;
}

export async function GET(request: Request) {
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "Verification service unavailable." }, { status: 500 });
  const { searchParams } = new URL(request.url);
  const token = searchParams.get("token") || "";
  const email = searchParams.get("email") || "";
  const result = await verifyVendorEmailTokenOrCode(admin, { token, email });
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }
  return NextResponse.json({ ok: true, email: result.email });
}

export async function POST(request: Request) {
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "Verification service unavailable." }, { status: 500 });

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const action = String(body.action || "");
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin;

  if (action === "verify") {
    const result = await verifyVendorEmailTokenOrCode(admin, {
      email: typeof body.email === "string" ? body.email : undefined,
      token: typeof body.token === "string" ? body.token : undefined,
      code: typeof body.code === "string" ? body.code : undefined,
    });
    if (!result.ok) {
      return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    }
    return NextResponse.json({ ok: true, email: result.email, message: "Email verified. Please sign in to continue." });
  }

  if (action === "resend") {
    const email = String(body.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
    const user = await findUserByEmail(admin, email);
    if (!user) return NextResponse.json({ error: "No vendor account found for that email." }, { status: 404 });
    if (user.email_confirmed_at) {
      return NextResponse.json({ error: "This email is already verified. Please sign in." }, { status: 409 });
    }
    try {
      const meta = await sendVendorVerificationEmail(admin, {
        userId: user.id,
        email,
        name: String(user.user_metadata?.full_name || ""),
        baseUrl,
        isResend: true,
      });
      return NextResponse.json({ ok: true, ...meta });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not resend email." }, { status: 429 });
    }
  }

  if (action === "change_email") {
    const oldEmail = String(body.oldEmail || "").trim().toLowerCase();
    const newEmail = String(body.newEmail || "").trim().toLowerCase();
    if (!EMAIL_RE.test(oldEmail) || !EMAIL_RE.test(newEmail)) {
      return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
    }
    const user = await findUserByEmail(admin, oldEmail);
    if (!user) return NextResponse.json({ error: "Account not found." }, { status: 404 });
    if (user.email_confirmed_at) {
      return NextResponse.json({ error: "Verified accounts cannot change email here." }, { status: 409 });
    }
    const updated = await admin.auth.admin.updateUserById(user.id, { email: newEmail, email_confirm: false });
    if (updated.error) {
      return NextResponse.json({ error: updated.error.message || "Could not update email." }, { status: 400 });
    }
    try {
      const meta = await sendVendorVerificationEmail(admin, {
        userId: user.id,
        email: newEmail,
        name: String(user.user_metadata?.full_name || ""),
        baseUrl,
      });
      return NextResponse.json({ ok: true, email: newEmail, ...meta });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not send verification email." }, { status: 429 });
    }
  }

  if (action === "check_status") {
    const email = String(body.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return NextResponse.json({ verified: true });
    const user = await findUserByEmail(admin, email);
    if (!user) return NextResponse.json({ verified: true });
    const role = user.user_metadata?.role;
    if (role !== "vendor") return NextResponse.json({ verified: true });
    return NextResponse.json({ verified: Boolean(user.email_confirmed_at) });
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 });
}
