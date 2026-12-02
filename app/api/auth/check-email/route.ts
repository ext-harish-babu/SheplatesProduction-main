import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

// Tells the sign-up form whether an email already has an account, so it can say "sign in instead".
// It never reveals the account's role, it looks the address up directly instead of listing users, and it is rate limited
// per visitor address so it cannot be used to harvest a list of registered emails.
const attempts = new Map<string, { count: number; since: number }>();
const WINDOW_MS = 10 * 60_000;
const MAX_PER_WINDOW = 20;

function allowed(key: string) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now - entry.since > WINDOW_MS) {
    attempts.set(key, { count: 1, since: now });
    if (attempts.size > 5000) for (const [k, v] of attempts) if (now - v.since > WINDOW_MS) attempts.delete(k);
    return true;
  }
  entry.count += 1;
  return entry.count <= MAX_PER_WINDOW;
}

export async function POST(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !service) {
    return NextResponse.json({ exists: false });
  }

  const visitor = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
  if (!allowed(visitor)) {
    return NextResponse.json({ error: "Too many checks. Please wait a few minutes and try again." }, { status: 429 });
  }

  let body: { email?: string };
  try {
    body = (await request.json()) as { email?: string };
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const email = body.email?.trim().toLowerCase();
  if (!email || email.length > 254) {
    return NextResponse.json({ error: "Email is required." }, { status: 400 });
  }

  try {
    const admin = createClient(url, service, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await admin.rpc("auth_email_exists", { p_email: email });
    if (error) return NextResponse.json({ exists: false });
    if (data === true) {
      return NextResponse.json({ exists: true, error: "This email is already registered. Please sign in instead." });
    }
    return NextResponse.json({ exists: false });
  } catch {
    return NextResponse.json({ exists: false });
  }
}
