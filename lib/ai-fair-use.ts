import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * AI features are free to use for every vendor. To keep the cost fair, each store has a daily limit (India time).
 * The limits are settings, not code: AI_FAIR_USE_DAILY_LIMIT (all AI actions together) and AI_FAIR_USE_IMAGE_LIMIT (picture actions).
 */
export type AiAction =
  | "product_image_generate"
  | "image_enhance"
  | "catalogue_import"
  | "nutrition_estimate"
  | "she_agent_chat"
  | "business_insights"
  | "quotation_assistant"
  | "food_attributes"
  | "general_ai";

const IMAGE_ACTIONS: AiAction[] = ["product_image_generate", "image_enhance"];
export const DEFAULT_DAILY_LIMIT = 300;
export const DEFAULT_IMAGE_LIMIT = 40;

function limitFrom(raw: string | undefined, fallback: number) {
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function fairUseLimits(env: Record<string, string | undefined> = process.env) {
  return { daily: limitFrom(env.AI_FAIR_USE_DAILY_LIMIT, DEFAULT_DAILY_LIMIT), images: limitFrom(env.AI_FAIR_USE_IMAGE_LIMIT, DEFAULT_IMAGE_LIMIT) };
}

/** 00:00 today in India time, as an ISO string. */
export function startOfIstDay(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 330 * 60_000).toISOString();
}

export type FairUseResult = { allowed: boolean; message?: string; used: number; limit: number };

/** Whether this store may use another AI action today. If the log cannot be read, the vendor is not blocked. */
export async function checkVendorAiUse(admin: SupabaseClient, vendorId: string, action: AiAction, now: Date = new Date()): Promise<FairUseResult> {
  const limits = fairUseLimits();
  try {
    const since = startOfIstDay(now);
    const all = await admin.from("vendor_ai_usage").select("id", { count: "exact", head: true }).eq("vendor_id", vendorId).gte("created_at", since);
    if (all.error) return { allowed: true, used: 0, limit: limits.daily };
    const used = all.count ?? 0;
    if (used >= limits.daily) {
      return { allowed: false, used, limit: limits.daily, message: "You have reached today's fair-use limit for AI features. It resets at midnight, and the rest of the app keeps working." };
    }
    if (IMAGE_ACTIONS.includes(action)) {
      const images = await admin.from("vendor_ai_usage").select("id", { count: "exact", head: true }).eq("vendor_id", vendorId).in("action", IMAGE_ACTIONS).gte("created_at", since);
      const imageCount = images.error ? 0 : images.count ?? 0;
      if (imageCount >= limits.images) {
        return { allowed: false, used: imageCount, limit: limits.images, message: "You have reached today's fair-use limit for AI pictures. It resets at midnight." };
      }
    }
    return { allowed: true, used, limit: limits.daily };
  } catch {
    return { allowed: true, used: 0, limit: limits.daily };
  }
}

/** Counts one finished AI action. Never throws: a logging problem must not break the feature the vendor just used. */
export async function recordVendorAiUse(admin: SupabaseClient, vendorId: string, action: AiAction): Promise<void> {
  try {
    const result = await admin.from("vendor_ai_usage").insert({ vendor_id: vendorId, action });
    if (result.error) console.warn("Could not record AI usage:", result.error.message);
  } catch (error) {
    console.warn("Could not record AI usage:", error);
  }
}
