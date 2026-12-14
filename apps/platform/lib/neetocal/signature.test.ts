import { describe, expect, it } from "vitest";
import {
  computeNeetoSignature,
  verifyNeetoSignature,
} from "./signature";

const SECRET = "whsec_test";
const BODY = JSON.stringify({
  event: "booking_confirmed",
  data: { booking: { sid: "bk_123" } },
});

describe("NeetoCal webhook signature", () => {
  it("accepts a valid sha256-prefixed signature over the raw body", () => {
    const signature = computeNeetoSignature(BODY, SECRET);
    expect(signature.startsWith("sha256=")).toBe(true);
    expect(verifyNeetoSignature(BODY, signature, SECRET)).toBe(true);
  });

  it("also accepts a bare hex digest", () => {
    const signature = computeNeetoSignature(BODY, SECRET).slice("sha256=".length);
    expect(verifyNeetoSignature(BODY, signature, SECRET)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const signature = computeNeetoSignature(BODY, SECRET);
    const tampered = BODY.replace("bk_123", "bk_999");
    expect(verifyNeetoSignature(tampered, signature, SECRET)).toBe(false);
  });

  it("rejects the wrong secret", () => {
    const signature = computeNeetoSignature(BODY, SECRET);
    expect(verifyNeetoSignature(BODY, signature, "whsec_other")).toBe(false);
  });

  it("rejects missing, empty, and malformed headers", () => {
    expect(verifyNeetoSignature(BODY, null, SECRET)).toBe(false);
    expect(verifyNeetoSignature(BODY, "", SECRET)).toBe(false);
    expect(verifyNeetoSignature(BODY, "sha256=not-hex", SECRET)).toBe(false);
    expect(verifyNeetoSignature(BODY, "sha256=", SECRET)).toBe(false);
    expect(verifyNeetoSignature(BODY, computeNeetoSignature(BODY, SECRET), "")).toBe(false);
  });
});
