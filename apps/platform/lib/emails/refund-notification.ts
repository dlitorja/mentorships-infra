import { resolveClerkClient } from "@/lib/clerk-magic-links";
import { buildRefundEmail } from "@/lib/emails/refund-email";
import { sendEmail } from "@/lib/email";
import { convexServerCall } from "@/lib/convex-server-call";
import { reportError } from "@/lib/observability";
import { sendOpsAlert } from "@/lib/ops-alerts";

type RefundNotificationInput = {
  /** Observability source, e.g. `inngest:process-paypal-refund`. */
  source: string;
  provider: "stripe" | "paypal";
  payment: {
    _id: string;
    orderId: string;
    currency?: string | null;
    refundedAmount?: string | null;
  };
  sessionPack: { instructorId?: string | null } | null;
  /** The amount returned by THIS refund, not the running total. */
  refundAmount: string;
  refundType?: "full" | "partial";
  /** The payment's original amount, before any refund. */
  originalAmount?: string | null;
  /** Total refunded including this one. */
  refundedTotal?: string | null;
  /** Still refundable after this one. */
  remainingRefundable?: string | null;
  /** Whether a full refund closed the pack (undefined when unknown). */
  packClosed?: boolean | null;
  workspaceEnded?: boolean | null;
  customReason: string;
  /** Provider refund / charge id for the student's records. */
  providerReference: string | null;
  /** The specific provider refund id, when known. Used for alert identity. */
  refundId?: string | null;
  /**
   * Stable key for this specific provider refund. The admin route and the
   * webhook echo must share it, and it must not depend on the payment's
   * current cumulative `refundedAmount` (a delayed echo of an older refund
   * would otherwise take a newer refund's key).
   */
  idempotencyKey?: string;
};

/**
 * Sends the student a refund receipt for a provider-initiated refund.
 *
 * Provider webhooks used to send nothing: only the admin route emailed the
 * student, so a refund issued from the Stripe/PayPal dashboard looked like the
 * money silently disappeared. Shared by both refund workers so the admin and
 * webhook paths cannot drift.
 *
 * Never throws: the refund is already recorded and must not be reported as
 * failed because an email failed.
 */
/**
 * Per-refund alert identity. A payment can have several partial refunds; a
 * successful receipt for one must not resolve a failure for another.
 *
 * The explicit provider refund id is the stable identity across every path
 * (admin route, webhook echo, manual resend — which deliberately uses a fresh
 * send idempotency key). `providerReference` is not reliable for this: the
 * Stripe worker passes a charge id on one path and a refund id on another.
 */
export function refundEmailAlertKey(input: {
  paymentId: string;
  refundId?: string | null;
  idempotencyKey?: string;
  providerReference: string | null;
  refundAmount: string;
}): string {
  const refundIdentity =
    input.refundId ??
    input.idempotencyKey ??
    input.providerReference ??
    `amount:${input.refundAmount}`;
  return `email.refund.failed:${input.paymentId}:${refundIdentity}`;
}

/**
 * Bump when the receipt body changes. Resend caches an idempotency key for
 * 24h and rejects a reused key with a different body; without a version a
 * template deploy makes every receipt for a recent refund fail with a 409.
 */
const RECEIPT_TEMPLATE_VERSION = "2026-12-07";

export async function sendRefundNotification({
  source,
  provider,
  payment,
  sessionPack,
  refundAmount,
  refundType,
  originalAmount,
  refundedTotal,
  remainingRefundable,
  packClosed,
  workspaceEnded,
  customReason,
  providerReference,
  refundId,
  idempotencyKey,
}: RefundNotificationInput): Promise<{
  sent: boolean;
  skipped?: string;
  deduped?: boolean;
}> {
  const alertKey = refundEmailAlertKey({
    paymentId: payment._id,
    refundId,
    idempotencyKey,
    providerReference,
    refundAmount,
  });

  let toDomain = "unknown";

  try {
    const order = await convexServerCall<{ userId?: string } | null>(
      "/orders/get-by-id-internal",
      { id: payment.orderId }
    );
    if (!order?.userId) return { sent: false, skipped: "no_order" };

    let email: string | null = null;
    let studentName: string | null = null;

    if (order.userId.startsWith("email:")) {
      email = order.userId.slice("email:".length).trim().toLowerCase();
    } else if (order.userId.startsWith("user_")) {
      const clerk = await resolveClerkClient();
      const user = await clerk.users.getUser(order.userId);
      email =
        (
          user.emailAddresses.find(
            (entry) => entry.id === user.primaryEmailAddressId
          )?.emailAddress ?? user.emailAddresses[0]?.emailAddress
        )
          ?.trim()
          .toLowerCase() ?? null;
      studentName =
        [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || null;
    }

    if (!email) return { sent: false, skipped: "no_email" };
    toDomain = email.includes("@") ? email.split("@")[1] : "unknown";

    const instructorName = sessionPack?.instructorId
      ? await convexServerCall<string | null>("/instructors/get-name-by-id", {
          id: sessionPack.instructorId,
        }).catch(() => null)
      : null;

    const baseUrl =
      process.env.NEXT_PUBLIC_URL ||
      (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://localhost:3000");

    const content = buildRefundEmail({
      studentName: studentName ?? email,
      instructorName: instructorName ?? "your instructor",
      refundAmount,
      refundType,
      originalAmount,
      refundedTotal,
      remainingRefundable,
      packClosed,
      workspaceEnded,
      currency: (payment.currency ?? "usd").toString(),
      reason: "Other",
      customReason,
      dashboardUrl: `${baseUrl}/dashboard`,
      provider,
      providerReference,
      orderId: payment.orderId,
    });

    const result = await sendEmail({
      to: email,
      subject: content.subject,
      html: content.html,
      text: content.text,
      headers: content.headers,
      kind: "transactional",
      idempotencyKey: `${
        idempotencyKey ??
        `refund-email:${payment._id}:${payment.refundedAmount}`
      }:v${RECEIPT_TEMPLATE_VERSION}`,
    });

    const failureText = "error" in result ? result.error : "";
    const isBodyMismatch =
      /idempotency key has been used/i.test(failureText) &&
      /(request body was modified|doesn't match the original request)/i.test(
        failureText
      );
    if (!result.ok && isBodyMismatch) {
      // The provider already accepted this exact key/body within 24h. That is
      // a successful delivery, not a failure; clear any earlier alert.
      await convexServerCall("/ops-alerts/resolve", {
        dedupeKey: alertKey,
      }).catch(() => undefined);
      return { sent: true, deduped: true };
    }

    if (!result.ok) {
      await reportError({
        source,
        error: result,
        message: "Refund email failed",
        level: "warn",
        context: { paymentId: payment._id, orderId: payment.orderId },
      });
      await sendOpsAlert({
        severity: "warning",
        event: "email.refund.failed",
        message: "Refund receipt email was not delivered",
        source,
        entityId: payment._id,
        dedupeKey: alertKey,
        context: {
          paymentId: payment._id,
          orderId: payment.orderId,
          provider,
          toDomain,
          error:
            "error" in result
              ? result.error.slice(0, 200)
              : "skipped:" + result.reason,
        },
      });
    }

    if (result.ok) {
      // A later path may have delivered after an earlier attempt failed (the
      // admin route and the webhook echo both send). Resolve the failure alert
      // so a recovered email does not keep looking active in Admin.
      await convexServerCall("/ops-alerts/resolve", {
        dedupeKey: alertKey,
      }).catch(() => undefined);
    }

    return { sent: result.ok };
  } catch (error) {
    await reportError({
      source,
      error,
      message: "Refund email threw; refund itself is recorded",
      level: "warn",
      context: { paymentId: payment._id },
    });
    await sendOpsAlert({
      severity: "warning",
      event: "email.refund.failed",
      message: "Refund receipt email threw; the refund itself is recorded",
      source,
      entityId: payment._id,
      dedupeKey: alertKey,
      context: {
        paymentId: payment._id,
        orderId: payment.orderId,
        provider,
        toDomain,
        error:
          error instanceof Error
            ? error.message.slice(0, 200)
            : "unknown_error",
      },
    });
    return { sent: false };
  }
}
