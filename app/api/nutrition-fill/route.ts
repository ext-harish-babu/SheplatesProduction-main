import { NextResponse } from "next/server";
import { adminClient, callerFromRequest } from "@/lib/product-image-server";
import { uruvApiKey, uruvChat } from "@/lib/uruv-ai";
import { nutritionLooksConsistent } from "@/lib/nutrition";

export const maxDuration = 120;

/** Shown on customer screens next to the numbers. It is added to the product's dietary tags and removed when a vendor or Operations verifies the values. */
export const AI_ESTIMATE_TAG = "ai-estimate";

type Item = { id: string; vendor_id: string; name: string; category: string; unit: string | null; pack_size: string | null; pack_amount: number | null; pack_measure: string | null; dietary_tags: string[] | null };

const SELECT = "id,vendor_id,name,category,unit,pack_size,pack_amount,pack_measure,dietary_tags";

async function estimate(item: Item) {
  const pack = item.pack_size || item.unit || (item.pack_amount ? `${item.pack_amount} ${item.pack_measure || ""}` : "1 serving");
  const data = await uruvChat({
    model: process.env.AI_MODEL || process.env.URUV_MODEL || "uruv-light",
    messages: [
      { role: "system", content: "You are a food nutrition reference. Reply with JSON only. Give a typical, honest estimate for ONE selling pack of the named food as it is usually made and sold in India. If the text is not a food, set isFood to false." },
      { role: "user", content: `Product: ${item.name}\nCategory: ${item.category}\nSelling pack: ${pack}\nReturn calories (kcal), protein, carbs, fat and fibre (grams) for exactly that one pack, a confidence from 0 to 1, and one short sentence on the basis (for example "typical home-style recipe").` },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "nutrition_estimate", strict: true,
        schema: { type: "object", additionalProperties: false, properties: { isFood: { type: "boolean" }, calories: { type: "number" }, protein: { type: "number" }, carbs: { type: "number" }, fat: { type: "number" }, fibre: { type: "number" }, confidence: { type: "number" }, basis: { type: "string" } }, required: ["isFood", "calories", "protein", "carbs", "fat", "fibre", "confidence", "basis"] },
      },
    },
  }, { timeoutMs: 45000 });
  const text = data?.choices?.[0]?.message?.content || "";
  const parsed = JSON.parse(text) as { isFood: boolean; calories: number; protein: number; carbs: number; fat: number; fibre: number; confidence: number; basis: string };
  if (!parsed.isFood) return null;
  const nutrition = { calories: Math.round(parsed.calories), protein: Math.round(parsed.protein * 10) / 10, carbs: Math.round(parsed.carbs * 10) / 10, fat: Math.round(parsed.fat * 10) / 10, fibre: Math.round(parsed.fibre * 10) / 10 };
  if (!(nutrition.calories > 0) || !nutritionLooksConsistent(nutrition)) return null;
  return { nutrition, confidence: Math.min(1, Math.max(0, parsed.confidence || 0.5)), basis: parsed.basis };
}

/** How many products still have no nutrition (a store sees its own; Operations and Super Admin see all). */
export async function GET(request: Request) {
  const caller = await callerFromRequest(request);
  if (!caller || !["vendor", "operations", "admin"].includes(caller.role)) return NextResponse.json({ error: "Vendor, Operations or Super Admin access is required." }, { status: 403 });
  const admin = adminClient();
  if (!admin) return NextResponse.json({ error: "Storage is unavailable." }, { status: 503 });
  let query = admin.from("vendor_menu_items").select("id", { count: "exact", head: true }).lte("calories_per_unit", 0);
  if (caller.role === "vendor") { if (!caller.vendorId) return NextResponse.json({ products: 0 }); query = query.eq("vendor_id", caller.vendorId); }
  const { count, error } = await query;
  if (error) return NextResponse.json({ error: "Could not count products." }, { status: 500 });
  return NextResponse.json({ products: count ?? 0 });
}

/**
 * Fills the nutrition of a few products that have none, with an AI estimate that is clearly labelled as one (status "estimated",
 * a note, and the ai-estimate tag). A store can only fill its own products. Values a person entered or verified are never touched.
 */
export async function POST(request: Request) {
  try {
    const caller = await callerFromRequest(request);
    if (!caller || !["vendor", "operations", "admin"].includes(caller.role)) return NextResponse.json({ error: "Vendor, Operations or Super Admin access is required." }, { status: 403 });
    if (!uruvApiKey()) return NextResponse.json({ error: "AI estimates are temporarily unavailable." }, { status: 503 });
    const admin = adminClient();
    if (!admin) return NextResponse.json({ error: "Storage is unavailable." }, { status: 503 });
    const body = await request.json().catch(() => ({})) as { productIds?: string[]; limit?: number; skip?: string[] };
    const limit = Math.min(4, Math.max(1, Math.floor(Number(body.limit) || 3)));
    const skip = new Set(Array.isArray(body.skip) ? body.skip.map(String) : []);
    let query = admin.from("vendor_menu_items").select(SELECT).lte("calories_per_unit", 0).limit(200);
    if (caller.role === "vendor") { if (!caller.vendorId) return NextResponse.json({ filled: 0, failed: 0, failedIds: [], remaining: 0 }); query = query.eq("vendor_id", caller.vendorId); }
    if (Array.isArray(body.productIds) && body.productIds.length) query = query.in("id", body.productIds.slice(0, 20));
    const { data, error } = await query;
    if (error) throw error;
    const todo = ((data ?? []) as Item[]).filter((item) => !skip.has(item.id)).slice(0, limit);
    let filled = 0; const failedIds: string[] = [];
    for (const item of todo) {
      try {
        const result = await estimate(item);
        if (!result) { failedIds.push(item.id); continue; }
        const tags = [...new Set([...(item.dietary_tags ?? []), AI_ESTIMATE_TAG])];
        const update = await admin.from("vendor_menu_items").update({
          calories_per_unit: result.nutrition.calories, protein_g: result.nutrition.protein, carbs_g: result.nutrition.carbs, fat_g: result.nutrition.fat, fibre_g: result.nutrition.fibre,
          dietary_tags: tags, nutrition_status: "estimated", nutrition_confidence: Math.round(result.confidence * 100) / 100,
          nutrition_note: `AI estimate (${result.basis}). Not verified: the store or Operations can replace it with label values.`,
        }).eq("id", item.id);
        if (update.error && /nutrition_status|nutrition_confidence|nutrition_note/i.test(update.error.message || "")) {
          // A database without the nutrition columns still gets the numbers and the label tag.
          const basic = await admin.from("vendor_menu_items").update({ calories_per_unit: result.nutrition.calories, protein_g: result.nutrition.protein, carbs_g: result.nutrition.carbs, fat_g: result.nutrition.fat, fibre_g: result.nutrition.fibre, dietary_tags: tags }).eq("id", item.id);
          if (basic.error) throw basic.error;
        } else if (update.error) throw update.error;
        filled += 1;
      } catch { failedIds.push(item.id); }
    }
    const remainingQuery = admin.from("vendor_menu_items").select("id", { count: "exact", head: true }).lte("calories_per_unit", 0);
    const remaining = await (caller.role === "vendor" && caller.vendorId ? remainingQuery.eq("vendor_id", caller.vendorId) : remainingQuery);
    return NextResponse.json({ filled, failed: failedIds.length, failedIds, remaining: Math.max(0, (remaining.count ?? 0) - skip.size - failedIds.length) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Nutrition could not be filled." }, { status: 500 });
  }
}
