import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AccessLevel, StaffAccess, StaffModule } from "@/lib/staff-access";

/**
 * Server-side check for routes that act with the service key on behalf of a signed-in staff member.
 * It asks the database for the person's access (the same answer the data rules use), so the screens, the routes and the tables agree.
 * Returns null when the person may continue, or the 403 response to send back.
 *
 * A Super Admin always passes. An Operations user with no team yet keeps today's full access until the Super Admin assigns one.
 * Other roles (vendors, customers) are not judged here: each route still does its own role check.
 */
export async function staffGuard(
  caller: SupabaseClient,
  rule: { module: StaffModule; need: "read" | "write" } | { unscopedOnly: true },
): Promise<NextResponse | null> {
  const { data, error } = await caller.rpc("my_staff_access");
  if (error) {
    // Before the access-level SQL has been applied the function does not exist: keep the previous behaviour instead of locking everyone out.
    if (/my_staff_access|PGRST202|42883|schema cache/i.test(`${error.code || ""} ${error.message || ""}`)) return null;
    return NextResponse.json({ error: "Your access could not be checked." }, { status: 403 });
  }
  const access = data as StaffAccess | null;
  if (!access) return null; // not staff (a vendor or customer): the route's own role check applies
  if (!access.active) return NextResponse.json({ error: "Your access has been switched off." }, { status: 403 });
  if (access.security_ok === false) return NextResponse.json({ error: "Complete your second sign-in step, or sign in again." }, { status: 403 });
  if (access.role === "admin" || access.unscoped) return null;
  if ("unscopedOnly" in rule) return NextResponse.json({ error: "Only the Super Admin can do this." }, { status: 403 });
  const level = (access.modules?.[rule.module] || "none") as AccessLevel;
  if (level === "none") return NextResponse.json({ error: "Your team does not have access to this area." }, { status: 403 });
  if (rule.need === "write" && level !== "full") return NextResponse.json({ error: "Your team can view this area but not change it." }, { status: 403 });
  return null;
}
