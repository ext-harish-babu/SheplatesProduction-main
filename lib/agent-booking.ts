// What She Agent may hand to the customer when they want to book a repeating delivery ("every morning for the next 5 days").
// The agent never creates the schedule or takes payment. It only opens the normal schedule form with these values filled in;
// the customer reviews the delivery details and pays on the payment page, exactly as if they had filled the form themselves.

export const BOOKING_WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export type BookingWeekday = (typeof BOOKING_WEEKDAYS)[number];
export type BookingRecurrence = "Once" | "Daily" | "Weekly" | "Custom";

export type AgentBooking = {
  productId: string;
  quantity: number;
  recurrence: BookingRecurrence;
  weekdays: BookingWeekday[];
  /** first delivery, YYYY-MM-DD, never earlier than tomorrow */
  startDate: string;
  /** last delivery, YYYY-MM-DD, empty when the plan has no end date */
  endDate: string;
};

/** A customer can only book this many days ahead (the same limit the checkout enforces). */
export const BOOKING_WINDOW_DAYS = 15;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function tomorrowISO(todayIso: string): string {
  return addDaysISO(todayIso, 1);
}

/**
 * Checks a booking proposed by the model (or the rule-based fallback) against what the customer is really allowed to book.
 * Anything out of range is corrected to the nearest valid value, and a booking for a product that is not available to this
 * customer is dropped (returns null).
 */
export function validateBooking(
  raw: Partial<AgentBooking> | null | undefined,
  allowedProductIds: Set<string>,
  todayIso: string,
): AgentBooking | null {
  if (!raw || typeof raw !== "object") return null;
  const productId = String(raw.productId || "");
  if (!productId || !allowedProductIds.has(productId)) return null;

  const quantity = Math.min(99, Math.max(1, Math.round(Number(raw.quantity) || 1)));
  const recurrence: BookingRecurrence = (["Once", "Daily", "Weekly", "Custom"] as const).includes(raw.recurrence as BookingRecurrence) ? (raw.recurrence as BookingRecurrence) : "Once";
  const weekdays = [...new Set((Array.isArray(raw.weekdays) ? raw.weekdays : []).map(String))].filter((d): d is BookingWeekday => (BOOKING_WEEKDAYS as readonly string[]).includes(d));

  const earliest = tomorrowISO(todayIso);
  const latest = addDaysISO(todayIso, BOOKING_WINDOW_DAYS);
  let startDate = ISO.test(String(raw.startDate || "")) ? String(raw.startDate) : earliest;
  if (startDate < earliest) startDate = earliest;
  if (startDate > latest) startDate = latest;

  let endDate = ISO.test(String(raw.endDate || "")) ? String(raw.endDate) : "";
  if (recurrence === "Once") endDate = "";
  if (endDate && endDate < startDate) endDate = startDate;
  // A plan can run for at most a year.
  if (endDate && endDate > addDaysISO(startDate, 365)) endDate = addDaysISO(startDate, 365);

  // A "Custom" plan needs weekdays; a "Weekly" plan repeats on the start day's weekday when none are given.
  if (recurrence === "Custom" && !weekdays.length) return { productId, quantity, recurrence: "Daily", weekdays: [], startDate, endDate };
  return { productId, quantity, recurrence, weekdays: recurrence === "Custom" ? weekdays : [], startDate, endDate };
}

const DAY_WORDS: Array<[RegExp, BookingWeekday]> = [
  [/\bmon(day)?s?\b/i, "Mon"], [/\btue(s|sday)?s?\b/i, "Tue"], [/\bwed(nesday)?s?\b/i, "Wed"], [/\bthu(r|rs|rsday)?s?\b/i, "Thu"],
  [/\bfri(day)?s?\b/i, "Fri"], [/\bsat(urday)?s?\b/i, "Sat"], [/\bsun(day)?s?\b/i, "Sun"],
];
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fourteen: 14, fifteen: 15 };

/**
 * Reads a repeating-delivery request from plain words, for the rule-based fallback:
 * "every morning for the next 5 days", "daily for a week", "every Monday and Thursday", "weekdays for two weeks".
 * Returns null when the sentence is not asking for a repeating delivery.
 */
export function parseRepeatPhrase(message: string, todayIso: string): Pick<AgentBooking, "recurrence" | "weekdays" | "startDate" | "endDate"> | null {
  const text = message.toLowerCase();
  const startDate = /\bday after tomorrow\b/.test(text) ? addDaysISO(todayIso, 2) : tomorrowISO(todayIso);

  // How long: "for the next 5 days", "for 5 days", "for a week", "for two weeks", "for the next 10 days"
  let lengthDays: number | null = null;
  const dayCount = text.match(/\b(?:for|next|over)\s+(?:the\s+)?(?:next\s+)?(\d{1,3}|[a-z]+)\s+days?\b/);
  const weekCount = text.match(/\b(?:for|next|over)\s+(?:the\s+)?(?:next\s+)?(a|an|one|two|three|\d{1,2})\s+weeks?\b/);
  if (dayCount) {
    const n = /^\d+$/.test(dayCount[1]) ? parseInt(dayCount[1], 10) : NUMBER_WORDS[dayCount[1]];
    if (n) lengthDays = n;
  }
  if (!lengthDays && weekCount) {
    const w = /^\d+$/.test(weekCount[1]) ? parseInt(weekCount[1], 10) : weekCount[1] === "a" || weekCount[1] === "an" ? 1 : NUMBER_WORDS[weekCount[1]];
    if (w) lengthDays = w * 7;
  }
  if (!lengthDays && /\b(for\s+)?(a|the next|this)\s+week\b/.test(text) && /\b(every|daily|each)\b/.test(text)) lengthDays = 7;
  if (!lengthDays && /\b(for\s+)?(a|the next|this)\s+month\b/.test(text) && /\b(every|daily|each)\b/.test(text)) lengthDays = 30;

  const pickedDays = DAY_WORDS.filter(([re]) => re.test(text)).map(([, d]) => d);
  const everyDay = /\b(every\s+(morning|evening|day|afternoon|night)|daily|each\s+day|everyday)\b/.test(text);
  const weekdaysOnly = /\bweek\s?days\b|\bmonday\s+to\s+friday\b|\bmon\s*-\s*fri\b/.test(text);
  const everyNamedDay = /\bevery\s+(mon|tue|wed|thu|fri|sat|sun)/.test(text) || (pickedDays.length > 0 && /\b(every|each|weekly)\b/.test(text));

  let recurrence: BookingRecurrence | null = null;
  let weekdays: BookingWeekday[] = [];
  if (weekdaysOnly) { recurrence = "Custom"; weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri"]; }
  else if (everyNamedDay && pickedDays.length) { recurrence = "Custom"; weekdays = pickedDays; }
  else if (everyDay) recurrence = "Daily";
  else if (/\bweekly\b|\bevery\s+week\b/.test(text)) recurrence = "Weekly";
  else if (lengthDays && lengthDays > 1) recurrence = "Daily"; // "for the next 5 days" with no other pattern means every day
  if (!recurrence) return null;

  const endDate = lengthDays ? addDaysISO(startDate, lengthDays - 1) : "";
  return { recurrence, weekdays, startDate, endDate };
}

/** A short, human line describing the plan, used in the agent's reply. */
export function describeBooking(b: Pick<AgentBooking, "recurrence" | "weekdays" | "startDate" | "endDate">): string {
  const pattern = b.recurrence === "Daily" ? "every day" : b.recurrence === "Weekly" ? "every week" : b.recurrence === "Custom" ? `every ${b.weekdays.join(", ")}` : "once";
  const range = b.endDate && b.endDate !== b.startDate ? `from ${b.startDate} to ${b.endDate}` : `starting ${b.startDate}`;
  return `${pattern}, ${range}`;
}

/** A quantity from plain words: "2 of them", "two packs", "3 please". Numbers that are days, weeks or rupees are ignored. */
export function quantityFromMessage(message: string): number | null {
  const text = message.toLowerCase().replace(/(\d+)\s*(days?|weeks?|months?|rs\.?|rupees?|inr|₹|am|pm|km|ml|g|kg|kcal|cal)\b/g, " ").replace(/₹\s*\d+/g, " ");
  const digits = text.match(/\b(\d{1,2})\b/);
  if (digits) { const n = parseInt(digits[1], 10); if (n >= 1 && n <= 99) return n; }
  const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, couple: 2 };
  for (const [word, n] of Object.entries(words)) if (new RegExp(`\\b${word}\\b`).test(text)) return n;
  return null;
}

/** True when the sentence agrees with what the agent just proposed ("yes", "ok book it", "go ahead"). */
export function isAgreement(message: string): boolean {
  return /^\s*(yes|yeah|yep|yup|ok|okay|sure|confirm|go ahead|do it|proceed|please do|book it|order it|that one|this one)\b/i.test(message) || /\b(book|order) (it|that|this|them)\b/i.test(message);
}

/** True when the customer is asking to book, order, buy or check out (as opposed to just browsing). */
export function wantsToCheckOut(message: string): boolean {
  return /\b(book|booking|order|buy|checkout|check out|pay|place)\b/i.test(message) || isAgreement(message);
}
