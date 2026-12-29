import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildHardenedKajabiPurchaseIdentity,
  buildLegacyKajabiInventoryPurchaseIds,
  classifyKajabiWebhookEvent,
  getKajabiWebhookStagingConfig,
  isKajabiSourceAllowed,
  isKajabiSharedSecretValid,
  preflightKajabiWebhookStaging,
  readProvidedKajabiWebhookSecret,
  resolveKajabiWebhookDisposition,
  verifyKajabiWebhookHmac,
} from "./kajabi-webhook-staging";

const SECRET = "synthetic-shared-secret-16chars";
const HMAC_SECRET = "synthetic-hmac-secret-16chars";
const BODY = JSON.stringify({ event: "purchase.created", offer: { id: "9000000901" } });

function hmacHeader(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("Kajabi webhook staging hardening config", (): void => {
  it("defaults to off so existing route/tests stay unchanged", (): void => {
    const config = getKajabiWebhookStagingConfig({});
    expect(config).toMatchObject({
      mode: "off",
      sharedSecret: null,
      allowedSourceIps: [],
      hmacSecret: null,
      hmacHeader: "x-kajabi-signature",
      hmacAcknowledgedUnavailable: false,
      configError: null,
    });
  });

  it("parses shadow/enforce config and rejects invalid mode values", (): void => {
    const config = getKajabiWebhookStagingConfig({
      KAJABI_WEBHOOK_HARDENING_MODE: "enforce",
      KAJABI_WEBHOOK_SECRET: SECRET,
      KAJABI_WEBHOOK_HMAC_SECRET: HMAC_SECRET,
      KAJABI_WEBHOOK_ALLOWED_IPS: "203.0.113.10, 198.51.100.0/24",
      KAJABI_WEBHOOK_SIGNATURE_HEADER: "X-Custom-Signature",
    });
    expect(config).toMatchObject({
      mode: "enforce",
      sharedSecret: SECRET,
      hmacSecret: HMAC_SECRET,
      hmacHeader: "x-custom-signature",
      allowedSourceIps: ["203.0.113.10", "198.51.100.0/24"],
      configError: null,
    });
    const invalid = getKajabiWebhookStagingConfig({
      KAJABI_WEBHOOK_HARDENING_MODE: "sometimes",
    });
    expect(invalid.configError).toBe("invalid_hardening_mode:sometimes");
    expect(invalid.mode).toBe("enforce");
    expect(
      preflightKajabiWebhookStaging({
        config: invalid,
        rawBody: BODY,
        providedSecret: null,
        signatureHeader: null,
        ip: "203.0.113.10",
        userAgent: "Kajabi/1.0",
      }),
    ).toEqual({
      allowed: false,
      status: 503,
      reason: "Invalid webhook hardening configuration",
      flags: ["invalid_hardening_mode:sometimes"],
    });
  });

  it("matches exact IPs and IPv4 CIDR ranges", (): void => {
    expect(isKajabiSourceAllowed("203.0.113.10", ["203.0.113.10"])).toBe(true);
    expect(isKajabiSourceAllowed("203.0.113.11", ["203.0.113.10"])).toBe(false);
    expect(isKajabiSourceAllowed("198.51.100.42", ["198.51.100.0/24"])).toBe(true);
    expect(isKajabiSourceAllowed("198.51.101.42", ["198.51.100.0/24"])).toBe(false);
    expect(isKajabiSourceAllowed("2001:db8::1", ["2001:db8::1"])).toBe(true);
    expect(isKajabiSourceAllowed("2001:db8::2", ["2001:db8::1"])).toBe(false);
  });

  it("validates shared secrets and HMAC signatures with timing-safe checks", (): void => {
    expect(isKajabiSharedSecretValid(SECRET, SECRET)).toBe(true);
    expect(isKajabiSharedSecretValid("wrong-secret", SECRET)).toBe(false);
    expect(isKajabiSharedSecretValid(SECRET, "short")).toBe(false);
    expect(isKajabiSharedSecretValid(null, SECRET)).toBe(false);
    expect(
      readProvidedKajabiWebhookSecret({
        headerSecret: "header-value",
        querySecret: "query-value",
      }),
    ).toBe("header-value");
    expect(
      readProvidedKajabiWebhookSecret({
        headerSecret: null,
        querySecret: "query-value",
      }),
    ).toBe("query-value");

    const signature = hmacHeader(BODY, HMAC_SECRET);
    expect(
      verifyKajabiWebhookHmac({
        rawBody: BODY,
        signatureHeader: signature,
        secret: HMAC_SECRET,
      }),
    ).toBe(true);
    expect(
      verifyKajabiWebhookHmac({
        rawBody: `${BODY} `,
        signatureHeader: signature,
        secret: HMAC_SECRET,
      }),
    ).toBe(false);
    expect(
      verifyKajabiWebhookHmac({
        rawBody: BODY,
        signatureHeader: null,
        secret: HMAC_SECRET,
      }),
    ).toBe(false);
  });
});

describe("Kajabi webhook staging preflight and lifecycle disposition", (): void => {
  const baseConfig = getKajabiWebhookStagingConfig({
    KAJABI_WEBHOOK_HARDENING_MODE: "enforce",
    KAJABI_WEBHOOK_SECRET: SECRET,
    KAJABI_WEBHOOK_HMAC_SECRET: HMAC_SECRET,
    KAJABI_WEBHOOK_ALLOWED_IPS: "203.0.113.0/24",
  });

  const validInput = {
    config: baseConfig,
    rawBody: BODY,
    providedSecret: SECRET,
    signatureHeader: hmacHeader(BODY, HMAC_SECRET),
    ip: "203.0.113.10",
    userAgent: "Kajabi/1.0",
  };

  it("allows an authenticated, allowlisted, signed request in enforce mode", (): void => {
    expect(preflightKajabiWebhookStaging(validInput)).toEqual({
      allowed: true,
      shadowOnly: false,
      flags: ["vendor_hmac_verified"],
    });
    const shadow = getKajabiWebhookStagingConfig({
      KAJABI_WEBHOOK_HARDENING_MODE: "shadow",
      KAJABI_WEBHOOK_SECRET: SECRET,
      KAJABI_WEBHOOK_HMAC_SECRET: HMAC_SECRET,
      KAJABI_WEBHOOK_ALLOWED_IPS: "203.0.113.0/24",
    });
    expect(
      preflightKajabiWebhookStaging({ ...validInput, config: shadow }),
    ).toMatchObject({ allowed: true, shadowOnly: true });
  });

  it("fails closed on missing config, source, secret, or signature", (): void => {
    const noAllowlist = getKajabiWebhookStagingConfig({
      KAJABI_WEBHOOK_HARDENING_MODE: "enforce",
      KAJABI_WEBHOOK_SECRET: SECRET,
      KAJABI_WEBHOOK_HMAC_SECRET: HMAC_SECRET,
    });
    expect(
      preflightKajabiWebhookStaging({ ...validInput, config: noAllowlist }),
    ).toMatchObject({ allowed: false, status: 503 });

    const noSecret = getKajabiWebhookStagingConfig({
      KAJABI_WEBHOOK_HARDENING_MODE: "enforce",
      KAJABI_WEBHOOK_ALLOWED_IPS: "203.0.113.0/24",
      KAJABI_WEBHOOK_HMAC_SECRET: HMAC_SECRET,
    });
    expect(
      preflightKajabiWebhookStaging({ ...validInput, config: noSecret }),
    ).toMatchObject({
      allowed: false,
      status: 503,
      flags: ["shared_secret_not_configured"],
    });

    expect(
      preflightKajabiWebhookStaging({ ...validInput, ip: "198.51.100.5" }),
    ).toMatchObject({ allowed: false, status: 403, flags: ["source_not_allowed"] });
    expect(
      preflightKajabiWebhookStaging({ ...validInput, userAgent: "curl/8" }),
    ).toMatchObject({ allowed: false, status: 400 });
    expect(
      preflightKajabiWebhookStaging({ ...validInput, providedSecret: "wrong" }),
    ).toMatchObject({
      allowed: false,
      status: 401,
      flags: ["invalid_webhook_secret"],
    });
    expect(
      preflightKajabiWebhookStaging({
        ...validInput,
        signatureHeader: hmacHeader(`${BODY}x`, HMAC_SECRET),
      }),
    ).toMatchObject({
      allowed: false,
      status: 401,
      flags: ["invalid_webhook_signature"],
    });
  });

  it("fails closed when vendor HMAC is absent unless risk acceptance is explicit", (): void => {
    const noHmac = getKajabiWebhookStagingConfig({
      KAJABI_WEBHOOK_HARDENING_MODE: "enforce",
      KAJABI_WEBHOOK_SECRET: SECRET,
      KAJABI_WEBHOOK_ALLOWED_IPS: "203.0.113.0/24",
    });
    expect(
      preflightKajabiWebhookStaging({
        ...validInput,
        config: noHmac,
        signatureHeader: null,
      }),
    ).toMatchObject({
      allowed: false,
      status: 503,
      flags: ["vendor_hmac_not_configured"],
    });
    const acknowledged = getKajabiWebhookStagingConfig({
      KAJABI_WEBHOOK_HARDENING_MODE: "enforce",
      KAJABI_WEBHOOK_SECRET: SECRET,
      KAJABI_WEBHOOK_ALLOWED_IPS: "203.0.113.0/24",
      KAJABI_WEBHOOK_HMAC_UNAVAILABLE_ACKNOWLEDGED: "1",
    });
    expect(
      preflightKajabiWebhookStaging({
        ...validInput,
        config: acknowledged,
        signatureHeader: null,
      }),
    ).toEqual({
      allowed: true,
      shadowOnly: false,
      flags: ["vendor_hmac_unavailable_acknowledged"],
    });
  });

  it("classifies purchase vs refund/cancel/subscription/manual lifecycle events", (): void => {
    expect(classifyKajabiWebhookEvent("purchase.created")).toBe("purchase");
    expect(classifyKajabiWebhookEvent("payment.succeeded")).toBe("purchase");
    expect(classifyKajabiWebhookEvent("order.created")).toBe("purchase");
    expect(classifyKajabiWebhookEvent("refund.created")).toBe("lifecycle_refund");
    expect(classifyKajabiWebhookEvent("purchase.canceled")).toBe("lifecycle_cancel");
    expect(classifyKajabiWebhookEvent("subscription.renewed")).toBe(
      "lifecycle_subscription",
    );
    expect(classifyKajabiWebhookEvent("manual.adjustment")).toBe("manual");
    expect(classifyKajabiWebhookEvent("something.else")).toBe("unknown");

    expect(
      resolveKajabiWebhookDisposition({ mode: "shadow", eventName: "purchase.created" }),
    ).toEqual({ eventClass: "purchase", action: "shadow_only" });
    expect(
      resolveKajabiWebhookDisposition({ mode: "enforce", eventName: "purchase.created" }),
    ).toEqual({ eventClass: "purchase", action: "process_write" });
    for (const eventName of [
      "refund.created",
      "purchase.canceled",
      "subscription.renewed",
      "manual.adjustment",
    ]) {
      expect(
        resolveKajabiWebhookDisposition({ mode: "enforce", eventName }).action,
      ).toBe("shadow_only");
    }
    expect(
      resolveKajabiWebhookDisposition({ mode: "enforce", eventName: "unknown.event" })
        .action,
    ).toBe("ignored");
    expect(
      resolveKajabiWebhookDisposition({ mode: "off", eventName: "purchase.created" })
        .action,
    ).toBe("legacy");
  });

  it("builds transaction/payment dedupe identities independent of event name", (): void => {
    const first = buildHardenedKajabiPurchaseIdentity({
      eventName: "purchase.created",
      offerId: "9000000901",
      transactionId: "tx-1",
      paymentTransactionId: null,
      canonicalPayload: "{}",
    });
    const second = buildHardenedKajabiPurchaseIdentity({
      eventName: "payment.succeeded",
      offerId: "9000000901",
      transactionId: "tx-1",
      paymentTransactionId: null,
      canonicalPayload: "{}",
    });
    expect(first.purchaseId).toBe("kajabi:txn:9000000901:tx-1");
    expect(second.purchaseId).toBe(first.purchaseId);
    expect(first.identityKind).toBe("transaction");

    const payment = buildHardenedKajabiPurchaseIdentity({
      eventName: "payment.succeeded",
      offerId: "9000000901",
      transactionId: null,
      paymentTransactionId: "pay-1",
      canonicalPayload: "{}",
    });
    expect(payment.purchaseId).toBe("kajabi:pay:9000000901:pay-1");
    expect(payment.flags).toEqual([]);

    const fallback = buildHardenedKajabiPurchaseIdentity({
      eventName: "purchase.created",
      offerId: "9000000901",
      transactionId: null,
      paymentTransactionId: null,
      canonicalPayload: "{}",
    });
    expect(fallback.identityKind).toBe("payload_hash");
    expect(fallback.flags).toContain("missing_transaction_or_payment_identity");

    expect(
      buildLegacyKajabiInventoryPurchaseIds({
        eventName: "purchase.created",
        offerId: "9000000901",
        transactionId: "tx-1",
        memberEmail: "buyer@example.com",
        canonicalPayload: "{}",
      }),
    ).toEqual([
      "kajabi:purchase.created:9000000901:tx-1:buyer@example.com",
      "kajabi:payment.succeeded:9000000901:tx-1:buyer@example.com",
      "kajabi:order.created:9000000901:tx-1:buyer@example.com",
    ]);
    expect(
      buildLegacyKajabiInventoryPurchaseIds({
        eventName: "purchase.created",
        offerId: "9000000901",
        transactionId: null,
        memberEmail: "",
        canonicalPayload: "{}",
      })[0],
    ).toMatch(/^kajabi:purchase\.created:9000000901:hash:/);
  });
});
