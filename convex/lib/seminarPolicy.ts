/**
 * Shared pure policy helpers for Tech Queue #23 Seminar MVP.
 *
 * No server/provider imports so Convex functions, Next route handlers and
 * unit tests can share the same validation/normalization rules. The MVP is
 * staging-first and gated by the exact string flag SEMINAR_MVP_ENABLED=true.
 */

export const SEMINAR_MVP_ENABLED_FLAG = "SEMINAR_MVP_ENABLED" as const;
export const SEMINAR_MIN_CAPACITY = 1;
export const SEMINAR_MAX_CAPACITY = 300;
export const SEMINAR_DEFAULT_CAPACITY = 100;
export const SEMINAR_SLUG_MAX_LENGTH = 120;
export const SEMINAR_TITLE_MAX_LENGTH = 160;
export const SEMINAR_NAME_MAX_LENGTH = 120;
export const SEMINAR_EMAIL_MAX_LENGTH = 254;
export const SEMINAR_DESCRIPTION_MAX_LENGTH = 5000;
export const SEMINAR_HOST_NAME_MAX_LENGTH = 120;
export const SEMINAR_TIMEZONE_MAX_LENGTH = 80;

export const SEMINAR_STATUSES = ["draft", "published", "canceled"] as const;
export type SeminarStatus = (typeof SEMINAR_STATUSES)[number];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isSeminarMvpEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env[SEMINAR_MVP_ENABLED_FLAG] === "true";
}

export function normalizeSeminarSlug(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (
    trimmed.length === 0 ||
    trimmed.length > SEMINAR_SLUG_MAX_LENGTH ||
    !SLUG_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function slugifySeminarTitle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SEMINAR_SLUG_MAX_LENGTH)
    .replace(/-+$/g, "");
}

export function normalizeSeminarTitle(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0 || trimmed.length > SEMINAR_TITLE_MAX_LENGTH) {
    return null;
  }
  return trimmed;
}

export function normalizeSeminarName(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0 || trimmed.length > SEMINAR_NAME_MAX_LENGTH) {
    return null;
  }
  return trimmed;
}

export function normalizeSeminarEmail(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (
    trimmed.length === 0 ||
    trimmed.length > SEMINAR_EMAIL_MAX_LENGTH ||
    !EMAIL_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function normalizeOptionalSeminarText(
  raw: string | undefined,
  maxLength: number
): string | undefined | null {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) return null;
  return trimmed;
}

export function isValidSeminarCapacity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= SEMINAR_MIN_CAPACITY &&
    value <= SEMINAR_MAX_CAPACITY
  );
}
