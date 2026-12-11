/**
 * Convex `_storage` documents created before content hashes were recorded do
 * not have a `sha256`. The 2026-12-10 one-time audit computed the hash from
 * the downloaded bytes; the daily task must do the same rather than refusing
 * to build a key. Returns `null` for anything that would not produce a valid
 * content-addressed key.
 */
export function normalizeSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null;
}
