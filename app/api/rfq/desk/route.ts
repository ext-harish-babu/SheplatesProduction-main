import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

function formatParticipationStatus(invitationStatus: string, quoteStatus?: string | null): string {
  const q = (quoteStatus || "").toLowerCase();
  const inv = (invitationStatus || "").toLowerCase();
  if (q === "selected" || inv === "awarded") return "Accepted (Selected)";
  if (q === "not_selected") return "Not accepted";
  if (q === "submitted" || inv === "responded") return "Quoted (Pending decision)";
  if (inv === "declined") return "Declined";
  if (inv === "closed") return "Not accepted (Closed)";
  return "Invited (Awaiting response)";
}

export async function GET(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");

  if (!url || !anonKey || !serviceKey || !token) {
    return NextResponse.json({ error: "Sign in again to view RFQ desk details." }, { status: 401 });
  }

  const caller = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
  });
  const { data: authData, error: authError } = await caller.auth.getUser(token);
  if (authError || !authData.user) {
    return NextResponse.json({ error: "Sign in again to view RFQ desk details." }, { status: 401 });
  }

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: profile, error: profileError } = await admin
    .from("profiles")
    .select("role")
    .eq("id", authData.user.id)
    .maybeSingle();

  if (profileError || !profile || !["operations", "admin"].includes(profile.role)) {
    return NextResponse.json({ error: "Operations or Super Admin access is required." }, { status: 403 });
  }

  const { data: requirements, error: reqError } = await admin
    .from("customer_requirements")
    .select("id,title,locality,status,invited_count,delivery_date,quote_deadline,created_at,requirement_items(id)")
    .order("created_at", { ascending: false })
    .limit(60);

  if (reqError) {
    return NextResponse.json({ error: reqError.message }, { status: 500 });
  }

  const reqRows = (requirements || []) as Array<Record<string, unknown>>;
  const reqIds = reqRows.map((r) => String(r.id));

  if (!reqIds.length) {
    return NextResponse.json({ rfqs: [] });
  }

  const [invRes, quoteRes] = await Promise.all([
    admin
      .from("rfq_vendor_invitations")
      .select("requirement_id,vendor_id,status,invited_at,responded_at,viewed_at,vendors(id,name)")
      .in("requirement_id", reqIds)
      .order("invited_at", { ascending: true }),
    admin
      .from("vendor_quotes")
      .select("id,requirement_id,vendor_id,status,vendor_total,delivery_fee,submitted_at,created_at,vendors(id,name)")
      .in("requirement_id", reqIds)
      .neq("status", "draft"),
  ]);

  if (invRes.error) {
    return NextResponse.json({ error: invRes.error.message }, { status: 500 });
  }
  if (quoteRes.error) {
    return NextResponse.json({ error: quoteRes.error.message }, { status: 500 });
  }

  const invitations = (invRes.data || []) as Array<Record<string, unknown>>;
  const quotes = (quoteRes.data || []) as Array<Record<string, unknown>>;

  const rfqs = reqRows.map((r) => {
    const reqId = String(r.id);
    const reqInvitations = invitations.filter((i) => String(i.requirement_id) === reqId);
    const reqQuotes = quotes.filter((q) => String(q.requirement_id) === reqId);

    const quoteByVendor = new Map<string, Record<string, unknown>>();
    for (const q of reqQuotes) {
      quoteByVendor.set(String(q.vendor_id), q);
    }

    const seenVendorIds = new Set<string>();
    const vendors = reqInvitations.map((inv) => {
      const vendorId = String(inv.vendor_id);
      seenVendorIds.add(vendorId);
      const vendorObj = inv.vendors as { id?: string; name?: string } | null;
      const q = quoteByVendor.get(vendorId);
      const invitedAt = (inv.invited_at as string | null) || (r.created_at as string | null) || null;
      const respondedAt = (q?.submitted_at as string | null) || (inv.responded_at as string | null) || null;

      let responseMinutes: number | null = null;
      if (invitedAt && respondedAt) {
        const diffMs = new Date(respondedAt).getTime() - new Date(invitedAt).getTime();
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          responseMinutes = Math.round(diffMs / 60000);
        }
      }

      const vendorTotal = q ? Number(q.vendor_total ?? 0) : null;
      const deliveryFee = q ? Number(q.delivery_fee ?? 0) : null;
      const totalQuotedAmount = q && vendorTotal !== null && deliveryFee !== null ? vendorTotal + deliveryFee : null;
      const invitationStatus = String(inv.status || "invited");
      const quoteStatus = q ? String(q.status || "submitted") : null;

      return {
        vendorId,
        vendorName: vendorObj?.name || `Vendor ${vendorId.slice(0, 8)}`,
        invitationStatus,
        quoteStatus,
        participationStatus: formatParticipationStatus(invitationStatus, quoteStatus),
        invitedAt,
        respondedAt,
        responseMinutes,
        quotedAmount: vendorTotal,
        deliveryFee,
        totalQuotedAmount,
      };
    });

    // Include any quoted vendors that may not have a matching invitation row
    for (const q of reqQuotes) {
      const vendorId = String(q.vendor_id);
      if (seenVendorIds.has(vendorId)) continue;
      const vendorObj = q.vendors as { id?: string; name?: string } | null;
      const invitedAt = (r.created_at as string | null) || null;
      const respondedAt = (q.submitted_at as string | null) || (q.created_at as string | null) || null;
      let responseMinutes: number | null = null;
      if (invitedAt && respondedAt) {
        const diffMs = new Date(respondedAt).getTime() - new Date(invitedAt).getTime();
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          responseMinutes = Math.round(diffMs / 60000);
        }
      }
      const vendorTotal = Number(q.vendor_total ?? 0);
      const deliveryFee = Number(q.delivery_fee ?? 0);
      const quoteStatus = String(q.status || "submitted");
      vendors.push({
        vendorId,
        vendorName: vendorObj?.name || `Vendor ${vendorId.slice(0, 8)}`,
        invitationStatus: "responded",
        quoteStatus,
        participationStatus: formatParticipationStatus("responded", quoteStatus),
        invitedAt,
        respondedAt,
        responseMinutes,
        quotedAmount: vendorTotal,
        deliveryFee,
        totalQuotedAmount: vendorTotal + deliveryFee,
      });
    }

    return {
      id: reqId,
      title: String(r.title || ""),
      locality: String(r.locality || ""),
      status: String(r.status || ""),
      invited: Math.max(Number(r.invited_count ?? 0), reqInvitations.length),
      quotes: reqQuotes.length,
      deliveryDate: String(r.delivery_date || ""),
      quoteDeadline: String(r.quote_deadline || ""),
      items: ((r.requirement_items || []) as unknown[]).length,
      vendors,
    };
  });

  return NextResponse.json({ rfqs });
}
