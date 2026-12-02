import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { STAFF_LEVELS, STAFF_TEAMS, type StaffLevel, type StaffTeam } from "@/lib/staff-access";

/**
 * Super Admin only: see every staff member and set their team, level, employee id, or switch their access off or on.
 * The change is written with the Super Admin's own sign-in, so the database records who made it (before and after) in the audit trail.
 * Switching a person off also stops them signing in again; their open sessions lose all access at once because every rule checks the flag.
 */
async function adminContext(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!url || !anon || !service) return { error: NextResponse.json({ error: "Not available in this deployment." }, { status: 500 }) };
  if (!token) return { error: NextResponse.json({ error: "Sign in as Super Admin." }, { status: 401 }) };
  const caller = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: authData, error: authError } = await caller.auth.getUser(token);
  if (authError || !authData.user) return { error: NextResponse.json({ error: "Unauthorised." }, { status: 401 }) };
  const { data: profile } = await caller.from("profiles").select("id,role,staff_active").eq("id", authData.user.id).maybeSingle();
  if (!profile || profile.role !== "admin" || profile.staff_active === false) return { error: NextResponse.json({ error: "Only Super Admin can manage staff access." }, { status: 403 }) };
  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  return { caller, admin, adminId: authData.user.id };
}

export async function GET(request: Request) {
  const ctx = await adminContext(request);
  if ("error" in ctx) return ctx.error;
  const { data, error } = await ctx.admin.from("profiles").select("id,full_name,role,staff_team,staff_level,staff_active,employee_id,created_at").in("role", ["operations", "admin"]).order("created_at", { ascending: true });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const staff = await Promise.all((data || []).map(async (row) => {
    const user = await ctx.admin.auth.admin.getUserById(row.id).catch(() => null);
    return { ...row, email: user?.data?.user?.email || "", lastSignInAt: user?.data?.user?.last_sign_in_at || null };
  }));
  return NextResponse.json({ staff });
}

export async function POST(request: Request) {
  const ctx = await adminContext(request);
  if ("error" in ctx) return ctx.error;
  let body: { userId?: string; team?: string | null; level?: string | null; active?: boolean; employeeId?: string | null };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid request." }, { status: 400 }); }
  const userId = String(body.userId || "");
  if (!userId) return NextResponse.json({ error: "Choose a person." }, { status: 400 });

  const { data: target } = await ctx.admin.from("profiles").select("id,role,staff_team,staff_level,staff_active,employee_id").eq("id", userId).maybeSingle();
  if (!target || !["operations", "admin"].includes(String(target.role))) return NextResponse.json({ error: "That person is not a staff member." }, { status: 404 });

  const patch: Record<string, unknown> = {};
  if ("team" in body) {
    if (target.role === "admin") return NextResponse.json({ error: "A Super Admin has no team." }, { status: 400 });
    if (body.team !== null && !STAFF_TEAMS.includes(body.team as StaffTeam)) return NextResponse.json({ error: "Choose Vendor Growth, Customer Experience or Finance." }, { status: 400 });
    patch.staff_team = body.team;
    if (body.team === null) patch.staff_level = null; // "full access" has no level
  }
  if ("level" in body) {
    if (body.level !== null && !STAFF_LEVELS.includes(body.level as StaffLevel)) return NextResponse.json({ error: "Choose Executive or Manager." }, { status: 400 });
    patch.staff_level = body.level;
  }
  if (typeof body.active === "boolean") {
    if (userId === ctx.adminId && body.active === false) return NextResponse.json({ error: "You cannot switch off your own access." }, { status: 400 });
    patch.staff_active = body.active;
  }
  if ("employeeId" in body) patch.employee_id = body.employeeId ? String(body.employeeId).trim().slice(0, 40) : null;
  const finalTeam = "staff_team" in patch ? patch.staff_team : target.staff_team;
  const finalLevel = "staff_level" in patch ? patch.staff_level : target.staff_level;
  if (target.role === "operations" && finalTeam && !finalLevel) return NextResponse.json({ error: "Choose Executive or Manager for a team member." }, { status: 400 });
  if (!Object.keys(patch).length) return NextResponse.json({ error: "Nothing to change." }, { status: 400 });

  // The Super Admin's own sign-in writes the change, so the audit trail names who made it.
  const updated = await ctx.caller.from("profiles").update(patch).eq("id", userId).select("id,full_name,role,staff_team,staff_level,staff_active,employee_id").single();
  if (updated.error) return NextResponse.json({ error: updated.error.message }, { status: 400 });

  if (typeof body.active === "boolean") {
    await ctx.admin.auth.admin.updateUserById(userId, { ban_duration: body.active ? "none" : "876000h" }).catch(() => undefined);
  }
  return NextResponse.json({ ok: true, staff: updated.data });
}
