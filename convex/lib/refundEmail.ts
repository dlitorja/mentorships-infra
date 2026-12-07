export type RefundEmailArgs = {
  studentName: string | null;
  instructorName: string;
  refundAmount: string;
  currency: string;
  reason: string;
  customReason: string | null;
  dashboardUrl: string;
  provider: "stripe" | "paypal";
  providerReference: string | null;
  /** The Convex order id, so support can match a receipt to its order. */
  orderId?: string | null;
  /** `partial` leaves the pack active; `full` closes it. */
  refundType?: "full" | "partial";
  /** What the student originally paid, before any refund. */
  originalAmount?: string | null;
  /** Total refunded including this one. */
  refundedTotal?: string | null;
  /** What is still refundable after this one. */
  remainingRefundable?: string | null;
  /**
   * Whether the full refund closed the pack. `undefined` means "not known at
   * send time" — used by the webhook echo path, where the close-out record is
   * not fetched.
   */
  packClosed?: boolean | null;
  workspaceEnded?: boolean | null;
};

export type RefundEmail = {
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
};

const SUPPORT_EMAIL = "support@huckleberry.art";

export function buildRefundEmail(args: RefundEmailArgs): RefundEmail {
  const subject = `Refund processed — ${args.instructorName} mentorship`;

  const greetingName = args.studentName?.trim() ? args.studentName.trim() : "there";
  const currency = args.currency.toUpperCase();

  const money = (value: string | null | undefined): string | null => {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return null;
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
    }).format(parsed);
  };

  const formattedAmount = money(args.refundAmount) ?? args.refundAmount;
  const formattedOriginal = money(args.originalAmount);
  const formattedRefundedTotal = money(args.refundedTotal);
  const formattedRemaining = money(args.remainingRefundable);

  const reasonText =
    args.reason === "Other" && args.customReason ? args.customReason : args.reason;

  const providerName = args.provider === "stripe" ? "Stripe" : "PayPal";

  // Provider-specific, because a generic "5-10 business days" is wrong for
  // PayPal balance refunds (instant) and vague for card refunds.
  const timeline =
    args.provider === "paypal"
      ? "Refunds to your PayPal balance are usually instant. If you paid by card or bank, the refund typically takes 3–5 business days and can take up to 30 days depending on your provider."
      : "Card refunds usually appear within 5–10 business days and can take up to 30 days depending on your bank. Stripe sends the refund immediately; the rest is your bank's processing time.";

  const refundType = args.refundType ?? "full";

  // Keep "closed", "kept open", and "unknown" separate. A rolled-over pack
  // closes while the newer pack and its shared workspace stay active, and a
  // failed close-out must not be described as carried sessions.
  const accessLine =
    refundType === "partial"
      ? "This is a partial refund. Your session pack, seat, and workspace stay active."
      : args.packClosed === true && args.workspaceEnded === true
        ? "This was a full refund. Your session pack has been closed, the seat released, and the workspace ended."
        : args.packClosed === true && args.workspaceEnded === false
          ? "This was a full refund. The refunded pack has been closed. Any sessions that moved into a newer pack keep that pack and its workspace available."
          : args.packClosed === true
            ? "This was a full refund. The session pack has been closed."
            : args.packClosed === false
              ? "This was a full refund. Any unused sessions carried into a later pack keep that pack open."
              : "This was a full refund.";

  const rows: Array<[string, string]> = [];
  rows.push(["Refund amount", formattedAmount]);
  if (formattedOriginal) {
    rows.push(["Original payment", `${formattedOriginal} via ${providerName}`]);
  }
  if (formattedRefundedTotal) {
    rows.push(["Refunded in total", formattedRefundedTotal]);
  }
  if (formattedRemaining && Number(args.remainingRefundable) > 0) {
    rows.push(["Still refundable", formattedRemaining]);
  }
  rows.push(["Reason", reasonText]);
  if (args.orderId) {
    rows.push(["Order", args.orderId]);
  }
  if (args.providerReference) {
    rows.push(["Reference", args.providerReference]);
  }

  const rowsHtml = rows
    .map(
      ([label, value]) =>
        `<li><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</li>`
    )
    .join("");

  const text = [
    `Hi ${greetingName},`,
    "",
    `We've processed a ${refundType === "partial" ? "partial " : ""}refund of ${formattedAmount} for your mentorship with ${args.instructorName}.`,
    "",
    "Refund details:",
    ...rows.map(([label, value]) => `- ${label}: ${value}`),
    "",
    `${accessLine}`,
    "",
    `Timing: ${timeline}`,
    "",
    `If the refund has not appeared after that window, reply to this email or contact ${SUPPORT_EMAIL} with the reference above.`,
  ].join("\n");

  const html = `
    <div style="font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial;max-width:640px;margin:0 auto;padding:24px;color:#111827">
      <div style="font-size:18px;font-weight:700;margin-bottom:12px">Huckleberry Mentorships</div>
      <div style="padding:16px;border:1px solid #E5E7EB;border-radius:12px">
        <div style="font-weight:700;margin-bottom:6px">Refund Processed</div>
        <div style="color:#374151;line-height:1.6;margin-bottom:12px">
          Hi ${escapeHtml(greetingName)}, we&apos;ve processed a
          ${refundType === "partial" ? "partial " : ""}refund of
          <strong>${escapeHtml(formattedAmount)}</strong> for your mentorship with
          <strong>${escapeHtml(args.instructorName)}</strong>.
        </div>

        <div style="margin:0 0 12px 0;color:#374151">
          <div style="font-weight:700;margin-bottom:6px">Refund details</div>
          <ul style="margin:0;padding-left:18px;line-height:1.7">
            ${rowsHtml}
          </ul>
        </div>

        <div style="padding:12px;border:1px solid #DBEAFE;border-radius:10px;background:#EFF6FF;margin-bottom:12px;color:#1E3A8A;line-height:1.6">
          ${escapeHtml(accessLine)}
        </div>

        <div style="padding:12px;border:1px solid #FEF3C7;border-radius:10px;background:#FFFBEB;margin-bottom:12px">
          <div style="font-weight:800;margin-bottom:6px">When it will arrive</div>
          <div style="color:#374151;line-height:1.6">${escapeHtml(timeline)}</div>
        </div>

        <p style="margin:16px 0 0 0;color:#6B7280;font-size:12px">
          If the refund has not appeared after that window, reply to this email
          or contact <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> with
          the reference above.
        </p>
      </div>
    </div>
  `.trim();

  return {
    subject,
    html,
    text,
    headers: {
      "X-Email-Type": "refund",
      ...(args.orderId ? { "X-Order-Id": args.orderId } : {}),
    },
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
