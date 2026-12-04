export type EmailKind = "transactional" | "marketing" | "staging";

/**
 * Sender kind for calls that do not pass one explicitly.
 *
 * Staging deployments must never send from the production transactional
 * sender: a Resend bounce/complaint there damages the domain reputation real
 * receipts depend on. Vercel sets `VERCEL_ENV` to the custom environment name
 * (`staging`) for a branch-bound custom environment.
 */
export function defaultEmailKind(
  env: Record<string, string | undefined> = process.env
): EmailKind {
  return env.VERCEL_ENV === "staging" ? "staging" : "transactional";
}

export function resolveFrom(kind: EmailKind): string | null {
  // Environment wins over the caller's purpose: a staging deployment must
  // never send from a production sender, including purchase receipts that
  // explicitly pass `kind: "transactional"`.
  if (process.env.VERCEL_ENV === "staging") {
    return process.env.EMAIL_FROM_STAGING ?? process.env.EMAIL_FROM ?? null;
  }
  if (kind === "marketing") {
    return process.env.EMAIL_FROM_MARKETING ?? process.env.EMAIL_FROM ?? null;
  }
  if (kind === "staging") {
    return process.env.EMAIL_FROM_STAGING ?? process.env.EMAIL_FROM ?? null;
  }
  return process.env.EMAIL_FROM_TRANSACTIONAL ?? process.env.EMAIL_FROM ?? null;
}
