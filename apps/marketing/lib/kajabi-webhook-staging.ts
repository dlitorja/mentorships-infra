import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Fail-closed staging guard for the Kajabi webhook.
 *
 * Default mode is `off`, preserving the existing route behavior/tests. When
 * KAJABI_WEBHOOK_HARDENING_MODE is set to `shadow` or `enforce`, every write
 * path requires:
 *   - a configured shared secret (>=16 chars) supplied by header or query;
 *   - a configured source IP/CIDR allowlist that includes the request IP;
 *   - a Kajabi User-Agent;
 *   - vendor HMAC verification when a secret is configured, otherwise explicit
 *     risk acceptance via KAJABI_WEBHOOK_HMAC_UNAVAILABLE_ACKNOWLEDGED=1
 *     (omit that acknowledgement to fail closed with 503).
 *
 * In `shadow` mode no inventory/onboarding writes occur. In `enforce` mode
 * only the existing purchase events may write; refund/cancel/subscription and
 * manual lifecycle events are shadow/alert-only. Vendor HMAC support/plan
 * availability must be confirmed externally before provisioning secrets.
 */

export type KajabiWebhookHardeningMode = "off" | "shadow" | "enforce";

export type KajabiWebhookStagingConfig = {
  mode: KajabiWebhookHardeningMode;
  sharedSecret: string | null;
  allowedSourceIps: string[];
  hmacSecret: string | null;
  hmacHeader: string;
  hmacAcknowledgedUnavailable: boolean;
  configError: string | null;
};

export type KajabiWebhookEventClass =
  | "purchase"
  | "lifecycle_refund"
  | "lifecycle_cancel"
  | "lifecycle_subscription"
  | "manual"
  | "unknown";

export type KajabiWebhookPreflightResult =
  | {
      allowed: true;
      shadowOnly: boolean;
      flags: string[];
    }
  | {
      allowed: false;
      status: number;
      reason: string;
      flags: string[];
    };

export function getKajabiWebhookStagingConfig(
  env: Record<string, string | undefined> = process.env,
): KajabiWebhookStagingConfig {
  const rawMode = (env.KAJABI_WEBHOOK_HARDENING_MODE ?? "").trim().toLowerCase();
  let mode: KajabiWebhookHardeningMode = "off";
  let configError: string | null = null;
  if (rawMode.length > 0) {
    if (rawMode === "off" || rawMode === "shadow" || rawMode === "enforce") {
      mode = rawMode;
    } else {
      // Invalid nonempty configuration fails closed through the hardened
      // preflight path instead of falling back to legacy writes.
      mode = "enforce";
      configError = `invalid_hardening_mode:${rawMode}`;
    }
  }
  const sharedSecret = env.KAJABI_WEBHOOK_SECRET?.trim() || null;
  const hmacSecret =
    env.KAJABI_WEBHOOK_HMAC_SECRET?.trim() ||
    env.KAJABI_WEBHOOK_SIGNING_SECRET?.trim() ||
    null;
  const hmacHeader = (
    env.KAJABI_WEBHOOK_SIGNATURE_HEADER?.trim() || "x-kajabi-signature"
  ).toLowerCase();
  const allowedSourceIps = (env.KAJABI_WEBHOOK_ALLOWED_IPS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return {
    mode,
    sharedSecret,
    allowedSourceIps,
    hmacSecret,
    hmacHeader,
    hmacAcknowledgedUnavailable:
      env.KAJABI_WEBHOOK_HMAC_UNAVAILABLE_ACKNOWLEDGED === "1" ||
      env.KAJABI_WEBHOOK_HMAC_UNAVAILABLE_ACKNOWLEDGED === "true",
    configError,
  };
}

function parseIpv4(value: string): number | null {
  const parts = value.trim().split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result >>> 0;
}

export function isKajabiSourceAllowed(
  ip: string,
  allowlist: string[],
): boolean {
  const candidate = ip.trim();
  if (candidate.length === 0) return false;
  for (const entry of allowlist) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (trimmed === candidate) return true;
    const slash = trimmed.indexOf("/");
    if (slash === -1) continue;
    const network = parseIpv4(trimmed.slice(0, slash));
    const candidateV4 = parseIpv4(candidate);
    const prefix = Number(trimmed.slice(slash + 1));
    if (
      network === null ||
      candidateV4 === null ||
      !Number.isInteger(prefix) ||
      prefix < 0 ||
      prefix > 32
    ) {
      continue;
    }
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((network & mask) >>> 0 === (candidateV4 & mask) >>> 0) return true;
  }
  return false;
}

function constantTimeEquals(provided: string, expected: string): boolean {
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (
    providedBuffer.length === 0 ||
    providedBuffer.length !== expectedBuffer.length
  ) {
    return false;
  }
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

export function readProvidedKajabiWebhookSecret(input: {
  headerSecret: string | null;
  querySecret: string | null;
}): string | null {
  const value = input.headerSecret ?? input.querySecret;
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function isKajabiSharedSecretValid(
  providedSecret: string | null,
  configuredSecret: string | null,
): boolean {
  if (!configuredSecret || configuredSecret.length < 16) return false;
  if (!providedSecret) return false;
  return constantTimeEquals(providedSecret, configuredSecret);
}

export function verifyKajabiWebhookHmac(input: {
  rawBody: string;
  signatureHeader: string | null;
  secret: string;
}): boolean {
  if (!input.signatureHeader || input.secret.length === 0) return false;
  const header = input.signatureHeader.trim();
  const digest = createHmac("sha256", input.secret)
    .update(input.rawBody, "utf8")
    .digest();
  const expectedHex = digest.toString("hex");
  const expectedBase64 = digest.toString("base64");
  const candidates = header.startsWith("sha256=")
    ? [header.slice("sha256=".length).trim()]
    : header.includes(",")
      ? header
          .split(",")
          .map((part) => part.trim().replace(/^sha256=/, ""))
      : [header];
  for (const candidate of candidates) {
    if (/^[a-fA-F0-9]{64}$/.test(candidate)) {
      if (constantTimeEquals(candidate.toLowerCase(), expectedHex)) return true;
    } else if (constantTimeEquals(candidate, expectedBase64)) {
      return true;
    }
  }
  return false;
}

export function classifyKajabiWebhookEvent(
  eventName: string,
): KajabiWebhookEventClass {
  const name = eventName.trim().toLowerCase();
  if (
    name === "purchase.created" ||
    name === "payment.succeeded" ||
    name === "order.created"
  ) {
    return "purchase";
  }
  if (
    name.startsWith("refund.") ||
    name === "purchase.refunded" ||
    name === "payment.refunded"
  ) {
    return "lifecycle_refund";
  }
  if (
    name.startsWith("cancel.") ||
    name === "purchase.cancelled" ||
    name === "purchase.canceled" ||
    name === "subscription.cancelled" ||
    name === "subscription.canceled"
  ) {
    return "lifecycle_cancel";
  }
  if (name.startsWith("subscription.")) return "lifecycle_subscription";
  if (name.startsWith("manual.")) return "manual";
  return "unknown";
}

export function preflightKajabiWebhookStaging(input: {
  config: KajabiWebhookStagingConfig;
  rawBody: string;
  providedSecret: string | null;
  signatureHeader: string | null;
  ip: string;
  userAgent: string;
}): KajabiWebhookPreflightResult {
  const { config } = input;
  if (config.configError) {
    return {
      allowed: false,
      status: 503,
      reason: "Invalid webhook hardening configuration",
      flags: [config.configError],
    };
  }
  if (config.mode === "off") {
    return { allowed: true, shadowOnly: false, flags: ["hardening_off"] };
  }
  const flags: string[] = [];
  if (!input.userAgent.toLowerCase().includes("kajabi")) {
    return {
      allowed: false,
      status: 400,
      reason: "Invalid request: invalid User-Agent",
      flags: ["invalid_user_agent"],
    };
  }
  if (config.allowedSourceIps.length === 0) {
    return {
      allowed: false,
      status: 503,
      reason: "Webhook source allowlist not configured",
      flags: ["source_allowlist_not_configured"],
    };
  }
  if (!isKajabiSourceAllowed(input.ip, config.allowedSourceIps)) {
    return {
      allowed: false,
      status: 403,
      reason: "Webhook source not allowed",
      flags: ["source_not_allowed"],
    };
  }
  if (!config.sharedSecret || config.sharedSecret.length < 16) {
    return {
      allowed: false,
      status: 503,
      reason: "Webhook shared secret not configured",
      flags: ["shared_secret_not_configured"],
    };
  }
  if (!isKajabiSharedSecretValid(input.providedSecret, config.sharedSecret)) {
    return {
      allowed: false,
      status: 401,
      reason: "Invalid webhook secret",
      flags: ["invalid_webhook_secret"],
    };
  }
  if (config.hmacSecret) {
    if (
      !verifyKajabiWebhookHmac({
        rawBody: input.rawBody,
        signatureHeader: input.signatureHeader,
        secret: config.hmacSecret,
      })
    ) {
      return {
        allowed: false,
        status: 401,
        reason: "Invalid webhook signature",
        flags: ["invalid_webhook_signature"],
      };
    }
    flags.push("vendor_hmac_verified");
  } else if (config.hmacAcknowledgedUnavailable) {
    flags.push("vendor_hmac_unavailable_acknowledged");
  } else {
    return {
      allowed: false,
      status: 503,
      reason: "Vendor HMAC signing not configured",
      flags: ["vendor_hmac_not_configured"],
    };
  }
  return {
    allowed: true,
    shadowOnly: config.mode === "shadow",
    flags,
  };
}

export function resolveKajabiWebhookDisposition(input: {
  mode: KajabiWebhookHardeningMode;
  eventName: string;
}): {
  eventClass: KajabiWebhookEventClass;
  action: "legacy" | "shadow_only" | "process_write" | "ignored";
} {
  const eventClass = classifyKajabiWebhookEvent(input.eventName);
  if (input.mode === "off") return { eventClass, action: "legacy" };
  if (input.mode === "shadow") {
    return { eventClass, action: "shadow_only" };
  }
  if (eventClass === "purchase") {
    return { eventClass, action: "process_write" };
  }
  if (eventClass === "unknown") {
    return { eventClass, action: "ignored" };
  }
  return { eventClass, action: "shadow_only" };
}

export function buildLegacyKajabiInventoryPurchaseIds(input: {
  eventName: string;
  offerId: string;
  transactionId: string | null;
  memberEmail: string;
  canonicalPayload: string;
}): string[] {
  const offerId = input.offerId.trim();
  const memberEmail = input.memberEmail;
  const transactionId = input.transactionId?.trim() ?? "";
  if (transactionId.length > 0) {
    return Array.from(
      new Set(
        ["purchase.created", "payment.succeeded", "order.created"].map((name) =>
          ["kajabi", name, offerId, transactionId, memberEmail]
            .filter((part) => part !== "")
            .join(":"),
        ),
      ),
    );
  }
  const hash = createHash("sha256")
    .update(input.canonicalPayload)
    .digest("hex")
    .slice(0, 32);
  return [`kajabi:${input.eventName}:${offerId}:hash:${hash}`];
}

export function buildHardenedKajabiPurchaseIdentity(input: {
  eventName: string;
  offerId: string;
  transactionId: string | null;
  paymentTransactionId: string | null;
  canonicalPayload: string;
}): {
  purchaseId: string;
  aliases: string[];
  identityKind: "transaction" | "payment" | "payload_hash";
  flags: string[];
} {
  const offerId = input.offerId.trim();
  const transactionId = input.transactionId?.trim() ?? "";
  const paymentTransactionId = input.paymentTransactionId?.trim() ?? "";
  const aliases = [
    ...(transactionId.length > 0
      ? [`kajabi:txn:${offerId}:${transactionId}`]
      : []),
    ...(paymentTransactionId.length > 0
      ? [`kajabi:pay:${offerId}:${paymentTransactionId}`]
      : []),
  ];
  if (transactionId.length > 0) {
    return {
      purchaseId: `kajabi:txn:${offerId}:${transactionId}`,
      aliases,
      identityKind: "transaction",
      flags: [],
    };
  }
  if (paymentTransactionId.length > 0) {
    return {
      purchaseId: `kajabi:pay:${offerId}:${paymentTransactionId}`,
      aliases,
      identityKind: "payment",
      flags: [],
    };
  }
  const hash = createHash("sha256")
    .update(input.eventName)
    .update("|")
    .update(offerId)
    .update("|")
    .update(input.canonicalPayload)
    .digest("hex")
    .slice(0, 32);
  const purchaseId = `kajabi:hash:${offerId}:${hash}`;
  return {
    purchaseId,
    aliases: [purchaseId],
    identityKind: "payload_hash",
    flags: ["missing_transaction_or_payment_identity"],
  };
}
