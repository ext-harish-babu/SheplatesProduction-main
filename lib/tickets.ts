// Support tickets live in the database, so a ticket raised by a vendor or a customer reaches Operations and the Super Admin,
// and a ticket Operations resolves shows as resolved for everyone. Row-level security decides who can see and change which ticket.
import { getSupabaseBrowserClient } from "@/lib/supabase";

export type TicketStatus = "Open" | "In progress" | "Waiting on user" | "Resolved";
export type LiveTicket = {
  id: string; number: string; creatorEmail: string; creatorRole: "customer" | "vendor" | "operations" | "admin"; vendorId?: string;
  subject: string; category: string; priority: "Low" | "Normal" | "High" | "Urgent"; status: TicketStatus; description: string;
  attachmentName?: string; createdVia: "Portal" | "She Agent"; at: string;
};

const STATUS_FROM_DB: Record<string, TicketStatus> = { open: "Open", in_progress: "In progress", waiting_on_user: "Waiting on user", resolved: "Resolved", closed: "Resolved" };
const STATUS_TO_DB: Record<TicketStatus, string> = { Open: "open", "In progress": "in_progress", "Waiting on user": "waiting_on_user", Resolved: "resolved" };
const PRIORITY_FROM_DB: Record<string, LiveTicket["priority"]> = { low: "Low", normal: "Normal", high: "High", urgent: "Urgent" };

type Row = {
  id: string; ticket_number: string; created_by: string; creator_role: LiveTicket["creatorRole"]; vendor_id: string | null; subject: string; category: string; priority: string;
  status: string; created_via: string; created_at: string;
  creator?: { full_name?: string | null } | { full_name?: string | null }[] | null;
  support_ticket_messages?: Array<{ body: string; attachment_name: string | null; created_at: string }> | null;
};

function mapRow(row: Row, myId: string, myEmail: string): LiveTicket {
  const creator = Array.isArray(row.creator) ? row.creator[0] : row.creator;
  const first = [...(row.support_ticket_messages || [])].sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
  return {
    id: row.id, number: row.ticket_number,
    creatorEmail: row.created_by === myId ? myEmail : (creator?.full_name || row.creator_role),
    creatorRole: row.creator_role, vendorId: row.vendor_id || undefined, subject: row.subject, category: row.category,
    priority: PRIORITY_FROM_DB[row.priority] || "Normal", status: STATUS_FROM_DB[row.status] || "Open", description: first?.body || "",
    attachmentName: first?.attachment_name || undefined, createdVia: row.created_via === "she_agent" ? "She Agent" : "Portal",
    at: new Date(row.created_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }),
  };
}

async function me() {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) throw new Error("Tickets need a live account.");
  const { data } = await supabase.auth.getUser();
  if (!data.user) throw new Error("Please sign in again.");
  return { supabase, id: data.user.id, email: data.user.email || "" };
}

export async function loadLiveTickets(): Promise<LiveTicket[]> {
  const { supabase, id, email } = await me();
  const full = "id,ticket_number,created_by,creator_role,vendor_id,subject,category,priority,status,created_via,created_at,creator:profiles!support_tickets_created_by_fkey(full_name),support_ticket_messages(body,attachment_name,created_at)";
  const withCreator = await supabase.from("support_tickets").select(full).order("created_at", { ascending: false }).limit(200);
  // If the creator's profile cannot be read, still list the tickets.
  const result = withCreator.error
    ? await supabase.from("support_tickets").select(full.replace(",creator:profiles!support_tickets_created_by_fkey(full_name)", "")).order("created_at", { ascending: false }).limit(200)
    : withCreator;
  if (result.error) throw result.error;
  return ((result.data || []) as unknown as Row[]).map((row) => mapRow(row, id, email));
}

export async function createLiveTicket(input: { subject: string; description: string; category: string; role: LiveTicket["creatorRole"]; vendorId?: string; attachmentName?: string }): Promise<LiveTicket> {
  const { supabase, id, email } = await me();
  const inserted = await supabase.from("support_tickets").insert({
    created_by: id, creator_role: input.role, vendor_id: input.vendorId || null, subject: input.subject.trim().slice(0, 200), category: input.category.toLowerCase(), priority: "normal", status: "open", created_via: "portal",
  }).select("id,ticket_number,created_by,creator_role,vendor_id,subject,category,priority,status,created_via,created_at").single();
  if (inserted.error) throw inserted.error;
  const message = await supabase.from("support_ticket_messages").insert({ ticket_id: inserted.data.id, author_id: id, body: input.description.trim().slice(0, 4000), attachment_name: input.attachmentName || null });
  if (message.error) throw message.error;
  const ticket = mapRow({ ...(inserted.data as unknown as Row), support_ticket_messages: [{ body: input.description.trim(), attachment_name: input.attachmentName || null, created_at: new Date().toISOString() }] }, id, email);
  return ticket;
}

export async function setLiveTicketStatus(ticketId: string, status: TicketStatus) {
  const { supabase } = await me();
  const result = await supabase.from("support_tickets").update({ status: STATUS_TO_DB[status], updated_at: new Date().toISOString() }).eq("id", ticketId).select("id");
  if (result.error) throw result.error;
  if (!result.data?.length) throw new Error("You do not have permission to change this ticket.");
}
