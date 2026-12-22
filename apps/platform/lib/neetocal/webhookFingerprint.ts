import { createHash } from "node:crypto";

/**
 * Canonical payload fingerprint for NeetoCal webhook dedupe.
 *
 * Vendor-confirmed webhook behavior (Sagar Anadkat, 2026-12-21):
 *   - retries for ~5 hours
 *   - delivery is unordered
 *   - payloads have NO event id
 *
 * The raw-body SHA-256 remains the primary exact replay key. This canonical
 * fingerprint additionally ignores JSON object key order / whitespace so a
 * retry that reorders fields is not treated as a new event. It never includes
 * raw payload values in output — only a SHA-256 hex digest.
 */

export type NeetoCalWebhookPolicy = {
  approxRetryWindowHours: number;
  deliveryOrdered: false;
  hasProviderEventId: false;
  requiresLatestBookingStateFetch: true;
  dedupeFields: readonly ["bodyHash", "payloadFingerprint"];
};

export const NEETOCAL_WEBHOOK_POLICY: NeetoCalWebhookPolicy = Object.freeze({
  approxRetryWindowHours: 5,
  deliveryOrdered: false,
  hasProviderEventId: false,
  requiresLatestBookingStateFetch: true,
  dedupeFields: ["bodyHash", "payloadFingerprint"] as const,
});

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) =>
      entry === undefined ? null : canonicalize(entry)
    );
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      normalized[key] = canonicalize(entry);
    }
    return normalized;
  }
  return value;
}

export function canonicalizeJsonForFingerprint(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value));
  if (serialized === undefined) {
    throw new TypeError("Webhook payload cannot be serialized");
  }
  return serialized;
}

export function computeNeetoCalPayloadFingerprint(payload: unknown): string {
  return createHash("sha256")
    .update(canonicalizeJsonForFingerprint(payload), "utf8")
    .digest("hex");
}

/**
 * Path for fetching the latest vendor booking state after a webhook trigger.
 * NeetoCal retries are unordered and have no event ID, so payload order/age
 * must never be treated as authoritative booking state. Pure helper only — it
 * performs no network call itself.
 */
export function buildLatestBookingStatePath(bookingSid: string): string {
  const sid = bookingSid.trim();
  if (!sid) throw new RangeError("Booking SID is required");
  return `/bookings/${encodeURIComponent(sid)}`;
}
