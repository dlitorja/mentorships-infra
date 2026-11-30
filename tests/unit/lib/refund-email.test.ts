import { describe, expect, it } from "vitest";
import { buildRefundEmail } from "../../../apps/platform/lib/emails/refund-email";

const base = {
  studentName: "Dustin Elle",
  instructorName: "Peter Mohrbacher",
  currency: "usd",
  reason: "Other",
  customReason: "Requested by customer",
  dashboardUrl: "https://app.example.com/dashboard",
};

describe("buildRefundEmail", () => {
  it("uses the PayPal timeline and explains a partial refund", () => {
    const email = buildRefundEmail({
      ...base,
      provider: "paypal",
      providerReference: "7RH52828TP211620S",
      refundAmount: "1.00",
      refundType: "partial",
      originalAmount: "5.00",
      refundedTotal: "1.00",
      remainingRefundable: "4.00",
      packClosed: false,
      workspaceEnded: false,
    });

    expect(email.text).toContain("3–5 business days");
    expect(email.text).toContain("partial refund of $1.00");
    expect(email.text).toContain("session pack, seat, and workspace stay active");
    expect(email.text).toContain("Still refundable: $4.00");
    expect(email.text).toContain("Original payment: $5.00 via PayPal");
    expect(email.text).toContain("Reference: 7RH52828TP211620S");
    expect(email.text).not.toContain("5–10 business days");
  });

  it("uses the Stripe timeline and states a full refund closed the pack", () => {
    const email = buildRefundEmail({
      ...base,
      provider: "stripe",
      providerReference: "re_3UhaiXA4l1a5LDm70DLhTwG7",
      refundAmount: "5.00",
      refundType: "full",
      originalAmount: "5.00",
      refundedTotal: "5.00",
      remainingRefundable: "0.00",
      packClosed: true,
      workspaceEnded: true,
    });

    expect(email.text).toContain("5–10 business days");
    expect(email.text).toContain("pack has been closed, the seat released, and the workspace ended");
    expect(email.text).toContain("Original payment: $5.00 via Stripe");
    // A zero remaining line is noise on a full refund.
    expect(email.text).not.toContain("Still refundable");
  });

  it("does not claim the workspace ended when a rolled-over pack stayed shared", () => {
    const email = buildRefundEmail({
      ...base,
      provider: "paypal",
      providerReference: "refund_rollover",
      refundAmount: "5.00",
      refundType: "full",
      originalAmount: "5.00",
      refundedTotal: "5.00",
      remainingRefundable: "0.00",
      packClosed: true,
      workspaceEnded: false,
    });

    expect(email.text).toContain("refunded pack has been closed");
    expect(email.text).toContain("newer pack keep that pack and its workspace available");
    expect(email.text).not.toContain("workspace ended");
  });

  it("does not guess the workspace state when it is unknown", () => {
    const email = buildRefundEmail({
      ...base,
      provider: "paypal",
      providerReference: "refund_unknown",
      refundAmount: "5.00",
      refundType: "full",
      originalAmount: "5.00",
      refundedTotal: "5.00",
      remainingRefundable: "0.00",
      packClosed: true,
      workspaceEnded: null,
    });

    expect(email.text).toContain("The session pack has been closed.");
    expect(email.text).not.toContain("workspace ended");
  });

  it("explains a kept-open pack when a full refund carries sessions", () => {
    const email = buildRefundEmail({
      ...base,
      provider: "stripe",
      providerReference: "re_kept_open",
      refundAmount: "5.00",
      refundType: "full",
      originalAmount: "5.00",
      refundedTotal: "5.00",
      remainingRefundable: "0.00",
      packClosed: false,
      workspaceEnded: false,
    });

    expect(email.text).toContain("carried into a later pack keep that pack open");
  });

  it("tells the student who to contact and when", () => {
    const email = buildRefundEmail({
      ...base,
      provider: "paypal",
      providerReference: null,
      refundAmount: "1.00",
      refundType: "partial",
    });

    expect(email.text).toContain("support@huckleberry.art");
    expect(email.text).toContain("has not appeared after that window");
  });
});
