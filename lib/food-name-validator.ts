/**
 * Shared food-name validation utilities.
 * Used by the backend API routes and (via the /api/validate-food-name endpoint) by the frontend.
 *
 * Strategy:
 *  1. Fast keyword deny-list – runs synchronously, zero API cost.
 *  2. LLM classification – called only when the deny-list doesn't match, using the existing AI key.
 *
 * Both layers return { isFood: boolean, confidence: number, reason?: string }.
 */

// ---------------------------------------------------------------------------
// 1. Fast keyword deny-list
// ---------------------------------------------------------------------------

/** Words that definitively identify a non-food product regardless of category. */
const NON_FOOD_KEYWORDS: string[] = [
  // Only words that can never be part of a food or drink name. Words that appear in real food names (powder, cream, syrup,
  // seed, pot, ring, flower, plant, bag, tablet, table, key, rack, top, cap, iron, paper, game, coat ...) are deliberately NOT
  // here: those names go to the AI check instead, so "Turmeric Powder", "Ice Cream" or "Pot Biryani" are never refused.
  // Electronics
  "phone", "iphone", "ipad", "macbook", "mobile", "smartphone", "laptop", "computer", "desktop",
  "headphone", "headset", "earphone", "earbud", "earpod", "airpod", "speaker",
  "keyboard", "mouse", "charger", "cable", "adapter", "powerbank", "power bank", "usb", "hdmi", "monitor", "television",
  "camera", "projector", "printer", "scanner", "router", "modem", "smartwatch", "watch", "clock",
  // Clothing / fashion
  "shirt", "tshirt", "t-shirt", "blouse", "trouser", "jeans", "skirt", "saree", "kurta", "kurti", "lehenga", "blazer",
  "jacket", "sweater", "hoodie", "sweatshirt", "underwear", "sock", "shoe", "sandal", "slipper", "chappal", "scarf",
  "helmet", "wallet", "purse", "handbag", "backpack", "luggage",
  // Furniture / home
  "sofa", "chair", "desk", "mattress", "pillow", "blanket", "curtain", "carpet", "wardrobe", "cupboard", "almirah",
  "air conditioner", "refrigerator", "fridge", "washing machine", "microwave", "vacuum",
  // Stationery / office
  "pen", "pencil", "eraser", "ruler", "notebook", "stapler", "scissor", "envelope",
  // Toys
  "toy", "doll", "puzzle", "lego", "board game",
  // Vehicles
  "car", "bike", "bicycle", "scooter", "tyre", "tire",
  // Personal care and medicine
  "shampoo", "conditioner", "soap bar", "detergent", "toothbrush", "toothpaste", "deodorant", "perfume", "cologne",
  "lotion", "moisturizer", "sunscreen", "lipstick", "makeup", "cosmetic", "mascara", "face powder", "talcum powder",
  "baby powder", "medicine", "injection", "bandage",
  // Misc
  "earring", "necklace", "bracelet", "jewellery", "jewelry", "fertilizer", "paintbrush", "hammer", "drill", "screw",
];

/**
 * Words that appear inside real food names ("Table Butter", "Pot Biryani", "Onion Rings", "Tea Bag", "Seed Mix") but are
 * not a food when they are the WHOLE name. Only a name made of exactly one of these is refused by the quick check.
 */
const NON_FOOD_WHEN_ALONE: string[] = ["table", "pot", "ring", "bag", "cap", "key", "top", "iron", "tablet", "rack", "paper", "game", "flower", "plant", "bed", "tape", "book", "file", "belt", "tie", "lock", "fan", "ac", "tv", "pc", "wire", "nail", "rope", "paint", "brush", "canvas", "coat", "glove", "hat", "dress", "suit", "pant", "pants", "shorts", "boot", "bra", "stamp", "glue", "folder", "powder", "cream", "foundation", "capsule", "syrup"];

/** Minimum meaningful name length. */
export const MIN_NAME_LENGTH = 2;

export interface FoodValidationResult {
  isFood: boolean;
  confidence: number;   // 0–1
  reason?: string;
}

/**
 * Instant, synchronous keyword deny-list check.
 * Returns { isFood: false } when a non-food keyword is found.
 * Returns null when the name passes (needs LLM to confirm).
 */
export function quickDenyCheck(name: string): FoodValidationResult | null {
  const lower = name.toLowerCase().trim();
  if (!lower || lower.length < MIN_NAME_LENGTH) {
    return { isFood: false, confidence: 1, reason: "Name is too short or empty." };
  }
  for (const kw of NON_FOOD_KEYWORDS) {
    // whole-word match including optional plural 's' or 'es'
    const pattern = new RegExp(`(^|\\s|\\W)${kw}(?:s|es)?(\\s|\\W|$)`, "i");
    if (pattern.test(lower)) {
      return { isFood: false, confidence: 0.95, reason: `"${name}" appears to be a non-food product.` };
    }
  }
  // A name that is only one of the ambiguous words ("Table", "Pot", "Cream") is not a product; longer food names with them pass.
  const alone = lower.replace(/[^a-z\s]/g, "").trim();
  if (NON_FOOD_WHEN_ALONE.includes(alone)) {
    return { isFood: false, confidence: 0.9, reason: `"${name}" appears to be a non-food product.` };
  }
  // Names that are purely numeric / special characters
  if (/^[\d\s\-_.!@#$%^&*()+={}[\]|\\<>?/;:'"`,~]+$/.test(lower)) {
    return { isFood: false, confidence: 0.95, reason: "Name contains only numbers or special characters." };
  }
  // Obvious keyboard mash / gibberish: e.g. "asdf", "qwer", "zxcv", words >= 3 characters with 0 vowels
  const words = lower.split(/\s+/).filter(Boolean);
  for (const rawWord of words) {
    // Four letters or more with no vowel at all (not abbreviations such as BBQ, and not quantities such as "(500" or "ml)").
    const word = rawWord.replace(/[^a-z]/gi, "");
    if (word.length >= 4 && !/[aeiouy]/i.test(word)) {
      return { isFood: false, confidence: 0.9, reason: `"${name}" does not appear to be a genuine product name.` };
    }
  }
  if (lower === "asdf" || lower === "asdfg" || lower === "qwerty" || lower === "zxcv") {
    return { isFood: false, confidence: 0.95, reason: `"${name}" is not a valid product name.` };
  }
  return null; // inconclusive – let LLM decide
}

// ---------------------------------------------------------------------------
// 2. LLM classification (server-only)
// ---------------------------------------------------------------------------

const apiBase = () =>
  (process.env.AI_API_BASE || process.env.URUV_API_BASE || "https://api.uruv.ai/v1").replace(/\/$/, "");

const apiKey = () =>
  process.env.URUV_API_KEY ||
  process.env.URV_API_KEY ||
  process.env.AI_API_KEY ||
  
  "";

const FOOD_CLASSIFY_SYSTEM = `You are a food product validator for Sheplates, an Indian food delivery marketplace. 
Your task: decide whether a given product name is a genuine food or beverage item that could be sold on a food marketplace.

Rules:
- Food/beverage items → isFood: true  (e.g., "Idli", "Fresh Cow Milk 500ml", "Murukku", "Mango Lassi")
- Non-food items → isFood: false (e.g., "Earpods", "iPhone", "Shirt", "asdf", "123")
- Ambiguous food-adjacent items like spices, sauces, pickle → isFood: true
- Supplements like protein powder → isFood: true
- Completely random gibberish → isFood: false

Always reply ONLY with valid JSON:
{"isFood": true/false, "confidence": 0.0–1.0, "reason": "one sentence"}`;

/**
 * LLM-based food classification. Server-side only (uses API key env vars).
 * Falls back to { isFood: true } on network/API errors to avoid blocking vendors.
 */
export async function classifyFoodNameWithAI(
  name: string,
  category: string
): Promise<FoodValidationResult> {
  const key = apiKey();
  if (!key) {
    // No AI key → fail open
    return { isFood: true, confidence: 0.5, reason: "AI validation unavailable; allowed by default." };
  }
  try {
    const response = await fetch(`${apiBase()}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.AI_CHAT_MODEL || process.env.URUV_CHAT_MODEL || "uruv-light",
        messages: [
          { role: "system", content: FOOD_CLASSIFY_SYSTEM },
          { role: "user", content: `Product name: "${name}"\nCategory on platform: "${category}"` },
        ],
        max_tokens: 80,
        temperature: 0,
      }),
    });
    if (!response.ok) return { isFood: true, confidence: 0.5, reason: "AI validation failed; allowed by default." };
    const json = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const content = json.choices?.[0]?.message?.content?.trim() || "";
    // Extract JSON from the response (may be wrapped in ```json ... ```)
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { isFood: true, confidence: 0.5, reason: "AI response unparseable; allowed by default." };
    const parsed = JSON.parse(jsonMatch[0]) as { isFood?: boolean; confidence?: number; reason?: string };
    return {
      isFood: !!parsed.isFood,
      confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0.8,
      reason: parsed.reason,
    };
  } catch {
    // Network error or parse failure → fail open
    return { isFood: true, confidence: 0.5, reason: "AI validation error; allowed by default." };
  }
}

/**
 * Full validation: deny-list first, then LLM if inconclusive.
 * Safe to call from API routes.
 */
// Answers are remembered for a while so the same product name is never sent to the AI service twice.
const verdictCache = new Map<string, { at: number; result: FoodValidationResult }>();
const CACHE_MS = 6 * 60 * 60_000;

export async function validateFoodName(
  name: string,
  category: string
): Promise<FoodValidationResult> {
  const trimmed = name.trim();
  const quick = quickDenyCheck(trimmed);
  if (quick !== null) return quick; // deny-list matched (or empty name)
  const key = `${trimmed.toLowerCase()}|${category.trim().toLowerCase()}`;
  const hit = verdictCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;
  const result = await classifyFoodNameWithAI(trimmed, category);
  // Only a real AI answer is remembered, never the "allowed by default" answer given when the AI service failed.
  if (result.confidence !== 0.5 || !/default|unavailable|error|failed|unparseable/i.test(result.reason || "")) {
    if (verdictCache.size > 2000) verdictCache.clear();
    verdictCache.set(key, { at: Date.now(), result });
  }
  return result;
}
