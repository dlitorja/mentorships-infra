/**
 * Shared context for `email.purchase_confirmation.failed` ops alerts.
 *
 * Provider errors can echo the recipient address. The operator needs the
 * domain to diagnose sender/domain problems, but never the mailbox. Keep the
 * domain in its own field so `sanitizeAlertContext` can preserve it while it
 * redacts any full address that appears in `error`.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function recipientDomainFromEmail(
  email: string | null | undefined
): string | null {
  const normalized = email?.trim().toLowerCase();
  if (!normalized || !EMAIL_PATTERN.test(normalized)) return null;
  const at = normalized.lastIndexOf("@");
  const domain = normalized.slice(at + 1).trim();
  return domain.length > 0 ? domain : null;
}

export function purchaseConfirmationFailureContext(args: {
  orderId: string;
  provider: "stripe" | "paypal";
  email: string | null | undefined;
  errorReason: string | null | undefined;
}): {
  orderId: string;
  provider: "stripe" | "paypal";
  error: string | null;
  recipientDomain: string | null;
} {
  return {
    orderId: args.orderId,
    provider: args.provider,
    error: args.errorReason ?? null,
    recipientDomain: recipientDomainFromEmail(args.email),
  };
}
