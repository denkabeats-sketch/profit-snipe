/**
 * Security validation helpers — strict input sanitization to prevent injection and abuse.
 */

const EMAIL_MAX_LEN = 254;
const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const SYMBOL_REGEX = /^[A-Z]{1,5}$/;
const PLAN_WHITELIST = new Set(["starter", "pro", "premium"]);

export function isValidEmail(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length <= EMAIL_MAX_LEN && EMAIL_REGEX.test(trimmed);
}

export function sanitizeEmail(value: unknown): string | null {
  if (!isValidEmail(value)) return null;
  return String(value).trim().toLowerCase();
}

export function isValidSymbol(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const upper = value.trim().toUpperCase();
  return upper.length >= 1 && upper.length <= 5 && SYMBOL_REGEX.test(upper);
}

export function sanitizeSymbol(value: unknown): string | null {
  if (!isValidSymbol(value)) return null;
  return String(value).trim().toUpperCase();
}

export function isValidPlan(value: unknown): value is "starter" | "pro" | "premium" {
  return typeof value === "string" && PLAN_WHITELIST.has(value.toLowerCase());
}

export function isValidId(value: unknown): value is number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= Number.MAX_SAFE_INTEGER;
}

export function sanitizeId(value: unknown): number | null {
  if (!isValidId(value)) return null;
  return Number(value);
}

export function isValidPassword(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const s = value.trim();
  return s.length >= 8 && s.length <= 256;
}
