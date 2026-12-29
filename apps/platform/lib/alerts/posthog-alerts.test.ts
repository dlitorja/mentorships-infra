import { describe, expect, it, vi } from "vitest";
import {
  buildPostHogAlertDecision,
  dispatchPostHogAlertSignal,
  type PostHogAlertSignal,
} from "./posthog-alerts";
import { addDigestItem, DigestBatcher } from "./digest";

const productionBase: PostHogAlertSignal = {
  environment: "production",
  issueKind: "new",
  severity: "error",
  issueId: "issue_42",
  productId: "prod_42",
  requestId: "req-123",
  releaseSha: "abc123def456",
};

function decisionFor(overrides: PostHogAlertSignal = {}) {
  return buildPostHogAlertDecision(
    { ...productionBase, ...overrides },
    { now: 1_700_000_000_000, env: {} }
  );
}

describe("PostHog alert policy", () => {
  it("pages only for production new issue, regression, spike, and domain errors", () => {
    expect(decisionFor().route).toBe("page");
    expect(decisionFor({ issueKind: "regression" }).route).toBe("page");
    expect(decisionFor({ issueKind: "spike" }).route).toBe("page");
    for (const domain of ["checkout", "booking", "workspace", "payment"]) {
      const decision = decisionFor({
        issueKind: "error",
        domain,
        workspaceId: "ws_42",
      });
      expect(decision.route).toBe("page");
      if (decision.route === "page") {
        expect(decision.category).toBe(`${domain}_error`);
      }
    }
  });

  it("drops non-production signals and unrelated noise", () => {
    expect(decisionFor({ environment: "staging" })).toMatchObject({
      route: "drop",
      reason: "non_production",
    });
    expect(
      decisionFor({ issueKind: "error", domain: "marketing" })
    ).toMatchObject({ route: "ignore", reason: "unrelated_noise" });
  });

  it("digests low-severity relevant signals instead of paging per occurrence", () => {
    const decision = decisionFor({
      issueKind: "error",
      domain: "checkout",
      severity: "warning",
      workspaceId: "ws_42",
    });
    expect(decision.route).toBe("digest");
    if (decision.route === "digest") {
      expect(decision.digestItem.count).toBe(1);
      expect(decision.dedupeWindowMs).toBeGreaterThan(0);
    }
  });

  it.each([
    null,
    undefined,
    "",
    "   ",
    "null",
    "placeholder_product",
    "user@example.com",
  ])("drops alerts with invalid productId %p", (bad) => {
    const decision = decisionFor({ productId: bad, workspaceId: "ws_42" });
    expect(decision).toMatchObject({
      route: "drop",
      reason: "missing_or_invalid_product_id",
    });
  });

  it.each([
    null,
    undefined,
    "",
    "   ",
    "null",
    "undefined",
    "placeholder_ws",
    "user@example.com",
  ])("drops workspace/checkout/payment alerts with invalid workspaceId %p", (bad) => {
    const decision = decisionFor({
      issueKind: "error",
      domain: "payment",
      workspaceId: bad,
    });
    expect(decision).toMatchObject({
      route: "drop",
      reason: "missing_or_invalid_workspace_id",
    });
  });

  it("strips raw fields/secrets/PII from the Discord payload", () => {
    const signal = {
      ...productionBase,
      issueKind: "error",
      domain: "workspace",
      workspaceId: "ws_42",
      errorCode: "ERR_TOKEN_LEAK_CHECK",
      message: "buyer@example.com failed with sk_live_secret",
      email: "buyer@example.com",
      token: "sk_live_secret",
      signedUrl: "https://storage.example/signed?token=secret",
    } as PostHogAlertSignal;
    const decision = buildPostHogAlertDecision(signal);
    expect(decision.route).toBe("page");
    if (decision.route !== "page") return;
    const serialized = JSON.stringify(decision.opsAlertArgs);
    expect(serialized).toContain("prod_42");
    expect(serialized).toContain("ws_42");
    expect(serialized).toContain("req-123");
    expect(serialized).toContain("abc123def456");
    expect(serialized).not.toContain("buyer@example.com");
    expect(serialized).not.toContain("sk_live_secret");
    expect(serialized).not.toContain("storage.example");
    expect(decision.opsAlertArgs.context).toMatchObject({
      requestId: "req-123",
      releaseSha: "abc123def456",
      $app_version: expect.any(String),
    });
  });

  it("dedupes repeated occurrences with the same stable group key", () => {
    const first = decisionFor();
    const second = decisionFor({ occurrenceCount: 50 });
    expect(first.route).toBe("page");
    expect(second.route).toBe("page");
    if (first.route !== "page" || second.route !== "page") return;
    expect(first.dedupeKey).toBe(second.dedupeKey);
    expect(first.opsAlertArgs.dedupeWindowMs).toBeGreaterThanOrEqual(15 * 60 * 1000);
  });

  it("fails closed when disabled/dry-run and never calls sendAlert by default", async () => {
    const sendAlert = vi.fn();
    const disabled = await dispatchPostHogAlertSignal(productionBase, {
      env: {},
      sendAlert,
    });
    expect(disabled).toMatchObject({
      route: "page",
      delivered: false,
      dryRun: true,
      reason: "disabled",
    });

    const dryRun = await dispatchPostHogAlertSignal(productionBase, {
      env: {
        POSTHOG_ALERTS_ENABLED: "true",
        POSTHOG_ALERTS_DRY_RUN: "true",
        POSTHOG_ALERTS_DISCORD_ENABLED: "true",
        ALERT_WEBHOOK_URL: "https://discord.example/webhook",
      },
      sendAlert,
    });
    expect(dryRun).toMatchObject({
      route: "page",
      delivered: false,
      reason: "dry_run",
    });
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("delivers once through the existing ops alert helper only when all gates are open", async () => {
    const sendAlert = vi.fn().mockResolvedValue({ sent: true });
    const result = await dispatchPostHogAlertSignal(productionBase, {
      env: {
        POSTHOG_ALERTS_ENABLED: "true",
        POSTHOG_ALERTS_DRY_RUN: "false",
        POSTHOG_ALERTS_DISCORD_ENABLED: "true",
        ALERT_WEBHOOK_URL: "https://discord.example/webhook",
      },
      sendAlert,
    });
    expect(result).toMatchObject({ route: "page", delivered: true, dryRun: false });
    expect(sendAlert).toHaveBeenCalledTimes(1);
  });

  it("batches low-severity digest entries without per-occurrence sends", async () => {
    const signal: PostHogAlertSignal = {
      ...productionBase,
      issueKind: "error",
      domain: "checkout",
      severity: "warning",
      workspaceId: "ws_42",
    };
    const recordDigest = vi.fn();
    const sendAlert = vi.fn();
    const result = await dispatchPostHogAlertSignal(signal, {
      env: {
        POSTHOG_ALERTS_ENABLED: "true",
        POSTHOG_ALERTS_DRY_RUN: "false",
      },
      sendAlert,
      recordDigest,
    });
    expect(result).toMatchObject({ route: "digest", queued: true });
    expect(recordDigest).toHaveBeenCalledTimes(1);
    expect(sendAlert).not.toHaveBeenCalled();

    const batcher = new DigestBatcher();
    const first = batcher.add(
      {
        groupKey: "posthog:checkout_error:prod_42:ws_42:issue_42",
        event: "posthog.digest.checkout_error",
        occurredAt: 1000,
      },
      1000
    );
    const second = batcher.add(
      {
        groupKey: "posthog:checkout_error:prod_42:ws_42:issue_42",
        event: "posthog.digest.checkout_error",
        occurredAt: 2000,
      },
      2000
    );
    expect(first.entries[0].count).toBe(1);
    expect(second.entries[0].count).toBe(2);
    expect(second.message).toContain("2×");
    expect(batcher.flush()).toHaveLength(1);
  });

  it("trims padded digest keys before lookup so repeated items share one group", () => {
    let entries = addDigestItem(
      [],
      {
        groupKey: "  posthog:checkout_error:prod_42:ws_42:issue_42  ",
        event: "  posthog.digest.checkout_error  ",
        occurredAt: 1_000,
      },
      1_000
    );
    entries = addDigestItem(
      entries,
      {
        groupKey: "posthog:checkout_error:prod_42:ws_42:issue_42",
        event: "posthog.digest.checkout_error",
        occurredAt: 2_000,
      },
      2_000
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      groupKey: "posthog:checkout_error:prod_42:ws_42:issue_42",
      event: "posthog.digest.checkout_error",
      count: 2,
      firstSeenAt: 1_000,
      lastSeenAt: 2_000,
    });
  });
});
