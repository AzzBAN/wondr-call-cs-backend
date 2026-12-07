import { timingSafeEqual } from "node:crypto";

// Phone numbers as customers type them: "+62 812-3456-7890", "0812 3456 7890" and "6281234567890" are one number.

const MIN_NATIONAL_DIGITS = 6;
const MAX_DIGITS = 15; // E.164

/**
 * A canonical form to compare phones with, or null when there is nothing to compare (empty, no digits, too short
 * or too long). Indonesian numbers become `62` + the number without its leading 0 (`6281234567890`); another
 * country keeps a `+` and its own prefix (`+442079460958`), so it never equals an Indonesian number.
 * Never display or store this form: keep the phone as given.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 0) return null;

  let international: string;
  if (trimmed.startsWith("+")) international = digits;
  else if (digits.startsWith("00")) international = digits.slice(2);
  else if (digits.startsWith("0")) international = `62${digits.slice(1)}`;
  else if (digits.startsWith("62")) international = digits;
  else international = `62${digits}`; // typed without the 0: "812-3456-7890"

  if (international.startsWith("62")) {
    // "+62 0812…": people keep the trunk 0 after the country code.
    const national = international.slice(2).replace(/^0+/, "");
    if (national.length < MIN_NATIONAL_DIGITS || national.length + 2 > MAX_DIGITS) return null;
    return `62${national}`;
  }
  if (international.length < MIN_NATIONAL_DIGITS + 1 || international.length > MAX_DIGITS) return null;
  return `+${international}`;
}

/** Same number after normalising, compared in constant time. An empty or digit-less phone matches nothing, not even another one. */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizePhone(a);
  const right = normalizePhone(b);
  if (left === null || right === null) return false;
  const l = Buffer.from(left);
  const r = Buffer.from(right);
  return l.length === r.length && timingSafeEqual(l, r);
}
