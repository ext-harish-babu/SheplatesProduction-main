import type { ClipboardEvent, KeyboardEvent, MouseEvent } from "react";

/**
 * Props for a date field that can only be set with the calendar: typing and pasting are blocked, so a half-typed or
 * out-of-range date can never be entered. Tab still moves on, and a click opens the calendar straight away.
 */
export const pickDateOnly = {
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => { if (event.key !== "Tab") event.preventDefault(); },
  onPaste: (event: ClipboardEvent<HTMLInputElement>) => event.preventDefault(),
  onClick: (event: MouseEvent<HTMLInputElement>) => { try { event.currentTarget.showPicker?.(); } catch { /* not every browser allows it */ } },
};

/** A filter number typed by hand: whole numbers only, never below 0 and never above the limit. */
export function clampFilter(raw: string, limit: number): number {
  const value = Math.floor(Number(raw));
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(limit, value);
}
