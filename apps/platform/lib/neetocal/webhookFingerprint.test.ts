import { describe, expect, it } from "vitest";
import {
  NEETOCAL_WEBHOOK_POLICY,
  buildLatestBookingStatePath,
  canonicalizeJsonForFingerprint,
  computeNeetoCalPayloadFingerprint,
} from "./webhookFingerprint";

describe("NeetoCal webhook payload fingerprint", () => {
  it("is stable across JSON key order and whitespace-equivalent parsed payloads", () => {
    const a = JSON.parse(
      '{"webhook":{"method":"update","sid":"sid_1","id":"uuid_1","metadata":{"link_sid":"link_1","x":1}}}'
    );
    const b = JSON.parse(
      '{ "webhook": { "metadata": { "x": 1, "link_sid": "link_1" }, "id": "uuid_1", "sid": "sid_1", "method": "update" } }'
    );

    expect(canonicalizeJsonForFingerprint(a)).toBe(canonicalizeJsonForFingerprint(b));
    expect(computeNeetoCalPayloadFingerprint(a)).toBe(
      computeNeetoCalPayloadFingerprint(b)
    );
    expect(computeNeetoCalPayloadFingerprint(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when semantic payload values or array order change", () => {
    const base = {
      webhook: { method: "create", sid: "sid_1", id: "uuid_1", hosts: ["a", "b"] },
    };
    expect(computeNeetoCalPayloadFingerprint(base)).not.toBe(
      computeNeetoCalPayloadFingerprint({
        ...base,
        webhook: { ...base.webhook, method: "cancel" },
      })
    );
    expect(computeNeetoCalPayloadFingerprint(base)).not.toBe(
      computeNeetoCalPayloadFingerprint({
        ...base,
        webhook: { ...base.webhook, hosts: ["b", "a"] },
      })
    );
  });

  it("documents vendor webhook constraints without exposing payload data", () => {
    expect(NEETOCAL_WEBHOOK_POLICY).toEqual({
      approxRetryWindowHours: 5,
      deliveryOrdered: false,
      hasProviderEventId: false,
      requiresLatestBookingStateFetch: true,
      dedupeFields: ["bodyHash", "payloadFingerprint"],
    });
    const fingerprint = computeNeetoCalPayloadFingerprint({
      webhook: {
        method: "create",
        sid: "sid_sensitive",
        email: "student@example.test",
      },
    });
    expect(fingerprint).not.toContain("sid_sensitive");
    expect(fingerprint).not.toContain("student@example.test");
  });

  it("builds the latest booking state lookup path and rejects blank SIDs", () => {
    expect(buildLatestBookingStatePath("sid_1")).toBe("/bookings/sid_1");
    expect(buildLatestBookingStatePath(" sid/with space ")).toBe(
      "/bookings/sid%2Fwith%20space"
    );
    expect(() => buildLatestBookingStatePath("   ")).toThrow(/Booking SID/);
  });
});
