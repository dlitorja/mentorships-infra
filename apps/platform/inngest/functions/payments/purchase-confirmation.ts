import { escapeHtml, formatPrice } from "../payments-helpers";

type PurchaseConfirmationInput = {
  instructorName: string;
  sessionsCount: number;
  pricePaid: string | null;
  currency: string;
  baseUrl: string;
  /** Convex order id, so a buyer/support can match the email to an order. */
  orderId?: string | null;
  /** Provider payment/capture id (PayPal capture, Stripe payment intent). */
  paymentReference?: string | null;
  paymentProvider?: "stripe" | "paypal";
  /**
   * Clerk sign-in ticket URL. When present the email signs the buyer in
   * directly, which is required for guest-checkout accounts: they are created
   * administratively (no password, never signed in), so a plain `/sign-in`
   * link leaves a paid pack attached to an account its owner cannot enter.
   */
  signInUrl: string | null;
};

/**
 * Shared purchase confirmation email for the Stripe and PayPal fulfilment
 * workers. Both providers previously had near-identical inline templates that
 * drifted; a single builder keeps the access instructions identical.
 */
export function buildPurchaseConfirmationEmail({
  instructorName,
  sessionsCount,
  pricePaid,
  currency,
  baseUrl,
  orderId,
  paymentReference,
  paymentProvider,
  signInUrl,
}: PurchaseConfirmationInput): { subject: string; html: string; hasSignInLink: boolean } {
  const hasSignInLink = Boolean(signInUrl);

  const table = `<table style="border-collapse:collapse;margin:0 0 16px">
              <tr>
                <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;color:#6b7280;width:120px">Instructor</td>
                <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;font-weight:500">${escapeHtml(instructorName)}</td>
              </tr>
              <tr>
                <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;color:#6b7280">Sessions</td>
                <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;font-weight:500">${sessionsCount} session${sessionsCount === 1 ? "" : "s"}</td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#6b7280">Total paid</td>
                <td style="padding:8px 0;font-weight:500">${formatPrice(pricePaid, currency)}</td>
              </tr>
            </table>`;

  const providerName = paymentProvider === "stripe" ? "Stripe" : "PayPal";
  const referenceParts = [
    orderId ? `Order ${orderId}` : null,
    paymentReference ? `${providerName} payment ${paymentReference}` : null,
  ].filter(Boolean);
  const referenceLine =
    referenceParts.length > 0
      ? `<p style="margin:16px 0 0;font-size:12px;color:#6b7280">${escapeHtml(
          referenceParts.join(" · ")
        )}</p>`
      : "";

  const html = hasSignInLink
    ? `<div style="font-family:Arial,sans-serif;color:#111">
            <h2 style="margin:0 0 12px">Your mentorship purchase is confirmed</h2>
            <p style="margin:0 0 16px">Use the button below to open your dashboard and book your first session. It signs you in automatically — no password needed.</p>
            ${table}
            <p style="margin:0 0 16px"><a href="${signInUrl}" style="background:#111;color:#fff;padding:10px 14px;border-radius:6px;text-decoration:none">Open my dashboard</a></p>
            <p style="margin:8px 0 0;font-size:14px">This link is valid for 30 days. If it has expired, request a new one at <a href="${baseUrl}/sign-in">${baseUrl}/sign-in</a> using this email address.</p>
            ${referenceLine}
          </div>`
    : `<div style="font-family:Arial,sans-serif;color:#111">
            <h2 style="margin:0 0 12px">Your mentorship purchase is confirmed</h2>
            <p style="margin:0 0 16px">Create your account with this email address to open your session pack. This also verifies your email address.</p>
            ${table}
            <p style="margin:0 0 16px"><a href="${baseUrl}/sign-up" style="background:#111;color:#fff;padding:10px 14px;border-radius:6px;text-decoration:none">Create your account</a></p>
            <p style="margin:8px 0 0;font-size:14px">Already have an account? <a href="${baseUrl}/sign-in">Sign in</a></p>
            ${referenceLine}
          </div>`;

  return {
    subject: "Your mentorship purchase is confirmed",
    html,
    hasSignInLink,
  };
}
