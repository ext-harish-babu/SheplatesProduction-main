/**
 * One set of field rules for the whole app, used by the screens and repeated on the server where the server saves the value.
 * Each check returns a plain message or null. Limits come from the test workbook (names 60, phone 10 to 15 digits, notes 500).
 */
export const LIMITS = { name: 60, person: 60, slot: 40, phoneDigitsMin: 10, phoneDigitsMax: 15, note: 500, ticketSubject: 120, ticketDetails: 2000 } as const;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A business, product or kitchen name: not blank, at most 60 characters, and at least one letter or digit. */
export function nameProblem(value: string, label = "Name", max: number = LIMITS.name): string | null {
  const text = value.trim();
  if (!text) return `Enter the ${label.toLowerCase()}.`;
  if (text.length > max) return `${label} can be at most ${max} characters.`;
  if (!/[\p{L}\p{N}]/u.test(text)) return `${label} needs at least one letter or number.`;
  return null;
}

/** An optional "+" then 10 to 15 digits; spaces between digits are allowed. */
export function phoneProblem(value: string, required = true): string | null {
  const text = value.trim();
  if (!text) return required ? "Enter a phone number." : null;
  if (!/^\+?[0-9 ]+$/.test(text)) return "A phone number can only have digits, spaces and a leading +.";
  const digits = text.replace(/\D/g, "").length;
  if (digits < LIMITS.phoneDigitsMin || digits > LIMITS.phoneDigitsMax) return `A phone number has ${LIMITS.phoneDigitsMin} to ${LIMITS.phoneDigitsMax} digits.`;
  return null;
}

export function emailProblem(value: string, required = true): string | null {
  const text = value.trim();
  if (!text) return required ? "Enter an email address." : null;
  if (text.length > 320) return "That email address is too long.";
  if (!EMAIL.test(text)) return "Enter a valid email address, like name@example.com.";
  return null;
}

/** Free text such as notes and instructions. */
export function textLimitProblem(value: string, max: number, label = "This field"): string | null {
  return value.length > max ? `${label} can be at most ${max.toLocaleString("en-IN")} characters.` : null;
}
