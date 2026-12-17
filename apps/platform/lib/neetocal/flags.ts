import { PostHog } from "posthog-node";
import { POSTHOG_FLAGS } from "@/lib/posthog-flags";
import {
  isNeetoCalEnvEnabled,
  isNeetoCalSyncEnvEnabled,
  isNeetoCalWebhookEnvEnabled,
} from "@/lib/neetocal/config";

/**
 * Server-side NeetoCal phase gates.
 *
 * Two locks must both be open:
 *   1. The PostHog phase flag (default off in production, on in staging).
 *   2. The environment kill switch (`NEETOCAL_ENABLED`, plus
 *      `NEETOCAL_WEBHOOK_ENABLED` for inbound deliveries).
 *
 * Writes must call this on the server. The browser must never be the source
 * of truth for whether a vendor write is allowed.
 */

export type NeetoCalPhase =
  | "scaffold"
  | "sync"
  | "booking-write"
  | "booking-read"
  | "webhooks"
  | "booking-enabled";

const PHASE_FLAGS: Record<NeetoCalPhase, string> = {
  scaffold: POSTHOG_FLAGS.neetocalP1Scaffold,
  sync: POSTHOG_FLAGS.neetocalSync,
  "booking-write": POSTHOG_FLAGS.neetocalBookingWrite,
  "booking-read": POSTHOG_FLAGS.neetocalBookingRead,
  webhooks: POSTHOG_FLAGS.neetocalWebhooks,
  "booking-enabled": POSTHOG_FLAGS.neetocalBookingEnabled,
};

const CACHE_TTL_MS = 30_000;
const FLAG_TIMEOUT_MS = 1_500;

type CacheEntry = { value: boolean; expiresAt: number };
const flagCache = new Map<string, CacheEntry>();

/** Test-only: clear the in-process flag cache between cases. */
export function __resetNeetoCalFlagCacheForTests(): void {
  flagCache.clear();
}

function isStagingHost(): boolean {
  const url = process.env.NEXT_PUBLIC_URL ?? "";
  return url.includes("staging.");
}

/**
 * Default when PostHog has no value (or is not configured): off in
 * production, on in staging. `NEETOCAL_FLAGS_DEFAULT` overrides for local
 * work and incident response.
 */
export function defaultNeetoCalFlagValue(): boolean {
  const explicit = (process.env.NEETOCAL_FLAGS_DEFAULT ?? "").trim().toLowerCase();
  if (explicit === "on" || explicit === "true" || explicit === "1") return true;
  if (explicit === "off" || explicit === "false" || explicit === "0") return false;

  if (isStagingHost()) return true;
  return false;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("PostHog flag timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function readFlag(
  flagKey: string,
  distinctId: string,
  fallback: boolean
): Promise<boolean> {
  const cacheKey = `${flagKey}:${distinctId}`;
  const cached = flagCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const posthogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const posthogHost = process.env.NEXT_PUBLIC_POSTHOG_HOST;
  if (!posthogKey || !posthogHost) {
    flagCache.set(cacheKey, { value: fallback, expiresAt: Date.now() + CACHE_TTL_MS });
    return fallback;
  }

  let client: PostHog | null = null;
  try {
    client = new PostHog(posthogKey, {
      host: posthogHost,
      flushAt: 1,
      flushInterval: 0,
    });

    const result = await withTimeout(
      client.getFeatureFlag(flagKey, distinctId),
      FLAG_TIMEOUT_MS
    );

    const enabled =
      typeof result === "boolean"
        ? result
        : typeof result === "string"
          ? result === "true"
          : fallback;

    flagCache.set(cacheKey, { value: enabled, expiresAt: Date.now() + CACHE_TTL_MS });
    return enabled;
  } catch {
    // Flag infrastructure must never turn a write on or off incorrectly.
    // Fall back to the environment default and cache it briefly.
    flagCache.set(cacheKey, { value: fallback, expiresAt: Date.now() + CACHE_TTL_MS });
    return fallback;
  } finally {
    if (client) {
      try {
        await client.shutdown();
      } catch {
        // best-effort flush
      }
    }
  }
}

export async function isNeetoCalPhaseEnabled(
  phase: NeetoCalPhase,
  distinctId: string = "server"
): Promise<boolean> {
  if (!isNeetoCalEnvEnabled()) return false;
  if (phase === "webhooks" && !isNeetoCalWebhookEnvEnabled()) return false;

  return await readFlag(PHASE_FLAGS[phase], distinctId, defaultNeetoCalFlagValue());
}

/** Convenience guard for the inbound route. */
export async function isNeetoCalWebhookEnabled(): Promise<boolean> {
  return await isNeetoCalPhaseEnabled("webhooks");
}

/**
 * Convenience guard for P1 outbound provisioning/sync scaffolds.
 *
 * Requires BOTH the PostHog "sync" phase flag and the dedicated
 * `NEETOCAL_SYNC_ENABLED` kill switch. Even when this returns true, the P1
 * scaffold execution helper remains dry-run/non-writing until the provisioning
 * phase is promoted.
 */
export async function isNeetoCalSyncEnabled(
  distinctId: string = "server"
): Promise<boolean> {
  if (!isNeetoCalEnvEnabled()) return false;
  if (!isNeetoCalSyncEnvEnabled()) return false;
  return await isNeetoCalPhaseEnabled("sync", distinctId);
}
