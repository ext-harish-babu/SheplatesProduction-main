import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { validateFoodName, quickDenyCheck, MIN_NAME_LENGTH } from "@/lib/food-name-validator";

/**
 * POST /api/validate-food-name
 * Body: { name: string; category: string }
 * Returns: { isFood: boolean; confidence: number; reason?: string }
 *
 * Used by the vendor product form before AI picture generation. Only a signed-in vendor, Operations or Admin can use it,
 * and each person is limited, because a name that passes the quick word check is sent to the paid AI service.
 */
const calls = new Map<string, { count: number; since: number }>();
const WINDOW_MS = 10 * 60_000;
const MAX_PER_WINDOW = 60;

function withinLimit(userId: string) {
  const now = Date.now();
  const entry = calls.get(userId);
  if (!entry || now - entry.since > WINDOW_MS) {
    calls.set(userId, { count: 1, since: now });
    if (calls.size > 5000) for (const [k, v] of calls) if (now - v.since > WINDOW_MS) calls.delete(k);
    return true;
  }
  entry.count += 1;
  return entry.count <= MAX_PER_WINDOW;
}

export async function POST(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");

  let body: { name?: string; category?: string };
  try {
    body = (await request.json()) as { name?: string; category?: string };
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  const name = String(body.name ?? "").trim().slice(0, 120);
  const category = String(body.category ?? "").trim().slice(0, 60);
  if (!name || name.length < MIN_NAME_LENGTH) {
    return NextResponse.json({ isFood: false, confidence: 1, reason: "Product name is too short or empty." });
  }

  // Demo build (no database configured): only the free word check runs, never the AI service.
  if (!url || !anon) {
    const quick = quickDenyCheck(name);
    return NextResponse.json(quick ?? { isFood: true, confidence: 0.5, reason: "Allowed in the demo." });
  }

  if (!token) return NextResponse.json({ error: "Sign in to check a product name." }, { status: 401 });
  const caller = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: authData, error: authError } = await caller.auth.getUser(token);
  if (authError || !authData.user) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const { data: profile } = await caller.from("profiles").select("role").eq("id", authData.user.id).maybeSingle();
  if (!profile || !["vendor", "operations", "admin"].includes(String(profile.role))) {
    return NextResponse.json({ error: "Not allowed for this account." }, { status: 403 });
  }
  if (!withinLimit(authData.user.id)) {
    return NextResponse.json({ error: "Too many checks. Please wait a few minutes." }, { status: 429 });
  }

  try {
    return NextResponse.json(await validateFoodName(name, category));
  } catch {
    // Fail open: a validation error must not block a vendor.
    return NextResponse.json({ isFood: true, confidence: 0.5, reason: "Validation error; allowed by default." });
  }
}
