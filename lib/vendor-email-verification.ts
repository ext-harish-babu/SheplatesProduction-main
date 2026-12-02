import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getTransport } from "@/lib/email/transport";
import {
  EMAIL_VERIFY_CODE_MINUTES,
  EMAIL_VERIFY_LINK_HOURS,
  EMAIL_VERIFY_MAX_RESENDS_PER_HOUR,
} from "@/lib/vendor-onboarding-config";

function hashSecret(value: string, salt: string): string {
  return crypto.createHash("sha256").update(`${salt}:${value}`).digest("hex");
}

export function buildVerifyUrl(baseUrl: string, token: string, email: string): string {
  const origin = baseUrl.replace(/\/$/, "");
  return `${origin}/verify-email?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
}

export async function sendVendorVerificationEmail(
  admin: SupabaseClient,
  input: { userId: string; email: string; name?: string; baseUrl: string; isResend?: boolean },
): Promise<{ sent: boolean; resendCount: number; remainingResends: number; expiresInHours: number; codeExpiresInMinutes: number }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();

  const recent = await admin
    .from("vendor_email_verifications")
    .select("id, resend_count, verified_at")
    .eq("user_id", input.userId)
    .gte("created_at", hourAgo)
    .order("created_at", { ascending: false });

  const rows = (recent.data || []) as Array<{ id: string; resend_count: number; verified_at: string | null }>;
  if (rows.some((r) => Boolean(r.verified_at))) {
    throw new Error("This email address is already verified. Please sign in.");
  }
  if (rows.length >= EMAIL_VERIFY_MAX_RESENDS_PER_HOUR) {
    throw new Error("You have reached the resend limit. Please wait an hour or change your email.");
  }

  const rawToken = crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  const expiresAt = new Date(now + EMAIL_VERIFY_LINK_HOURS * 3_600_000).toISOString();

  const ins = await admin.from("vendor_email_verifications").insert({
    user_id: input.userId,
    email: normalizedEmail,
    token_hash: hashSecret(rawToken, input.userId),
    code_hash: "",
    expires_at: expiresAt,
    code_expires_at: expiresAt,
    resend_count: rows.length,
    last_sent_at: new Date(now).toISOString(),
  });
  if (ins.error) {
    throw new Error("Could not prepare verification email. Please try again.");
  }

  const verifyLink = buildVerifyUrl(input.baseUrl, rawToken, normalizedEmail);
  const greeting = input.name?.trim() ? `Hi ${input.name.trim()},` : "Hello,";

  await getTransport().send({
    to: normalizedEmail,
    subject: "Verify your Sheplates vendor email",
    text: `${greeting}\n\nVerify your email to continue vendor onboarding on Sheplates.\n\nClick this link (valid for ${EMAIL_VERIFY_LINK_HOURS} hours):\n${verifyLink}\n\nIf you did not create this account, you can ignore this email.`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#202827">
      <h2 style="color:#155F65;margin-bottom:8px">Verify your Sheplates vendor email</h2>
      <p>${greeting}</p>
      <p>Click the button below to verify your email address (link expires in ${EMAIL_VERIFY_LINK_HOURS} hours):</p>
      <p style="margin:24px 0"><a href="${verifyLink}" style="background:#155F65;color:#fff;padding:12px 22px;border-radius:12px;text-decoration:none;font-weight:bold">Verify Email Address</a></p>
      <p style="font-size:12px;color:#667">If you did not create this account, you can ignore this email.</p>
    </div>`,
  });

  const used = rows.length + 1;
  return {
    sent: true,
    resendCount: used,
    remainingResends: Math.max(0, EMAIL_VERIFY_MAX_RESENDS_PER_HOUR - used),
    expiresInHours: EMAIL_VERIFY_LINK_HOURS,
    codeExpiresInMinutes: EMAIL_VERIFY_CODE_MINUTES,
  };
}

export async function verifyVendorEmailTokenOrCode(
  admin: SupabaseClient,
  input: { email?: string; token?: string; code?: string },
): Promise<{ ok: true; email: string; userId: string } | { ok: false; status: number; error: string }> {
  const normalizedEmail = input.email?.trim().toLowerCase() || "";
  const token = input.token?.trim() || "";
  const code = input.code?.trim() || "";

  if (!token && !code) {
    return { ok: false, status: 400, error: "Provide a verification link token or 6-digit code." };
  }

  let query = admin
    .from("vendor_email_verifications")
    .select("id, user_id, email, token_hash, code_hash, expires_at, code_expires_at, verified_at")
    .order("created_at", { ascending: false })
    .limit(10);

  if (normalizedEmail) {
    query = query.ilike("email", normalizedEmail);
  }

  const res = await query;
  const rows = (res.data || []) as Array<{
    id: string;
    user_id: string;
    email: string;
    token_hash: string;
    code_hash: string;
    expires_at: string;
    code_expires_at: string;
    verified_at: string | null;
  }>;

  if (!rows.length) {
    return { ok: false, status: 400, error: "Verification request was not found. Request a new verification email." };
  }

  if (rows.some((r) => Boolean(r.verified_at))) {
    return { ok: false, status: 409, error: "This email is already verified. Please sign in to continue." };
  }

  const now = new Date();
  for (const row of rows) {
    if (token && hashSecret(token, row.user_id) === row.token_hash) {
      if (new Date(row.expires_at) < now) {
        return { ok: false, status: 400, error: "This verification link has expired. Request a new verification email." };
      }
      return await finalizeVerification(admin, row.id, row.user_id, row.email);
    }
    if (code && hashSecret(code, row.user_id) === row.code_hash) {
      if (new Date(row.code_expires_at) < now) {
        return { ok: false, status: 400, error: "This verification code has expired. Request a new verification email." };
      }
      return await finalizeVerification(admin, row.id, row.user_id, row.email);
    }
  }

  return { ok: false, status: 400, error: "Invalid verification link or code. Request a new verification email." };
}

async function finalizeVerification(
  admin: SupabaseClient,
  verificationId: string,
  userId: string,
  email: string,
): Promise<{ ok: true; email: string; userId: string } | { ok: false; status: number; error: string }> {
  const { data: userData } = await admin.auth.admin.getUserById(userId);
  if (userData?.user?.email_confirmed_at) {
    return { ok: false, status: 409, error: "This email is already verified. Please sign in to continue." };
  }

  const verifiedAt = new Date().toISOString();
  const mark = await admin
    .from("vendor_email_verifications")
    .update({ verified_at: verifiedAt })
    .eq("id", verificationId)
    .is("verified_at", null)
    .select("id");

  if (!mark.data?.length) {
    return { ok: false, status: 409, error: "This verification link has already been used." };
  }

  const confirmed = await admin.auth.admin.updateUserById(userId, { email_confirm: true });
  if (confirmed.error) {
    return { ok: false, status: 500, error: "Could not complete email verification. Please try again." };
  }

  await admin
    .from("vendor_onboarding_drafts")
    .upsert(
      { user_id: userId, onboarding_status: "email_verified", current_step: 1, updated_at: verifiedAt },
      { onConflict: "user_id" },
    );

  return { ok: true, email, userId };
}
