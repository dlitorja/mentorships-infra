export type EmailKind = "transactional" | "marketing" | "staging";

/**
 * Deployment environment name.
 *
 * `VERCEL_ENV` only reports `production`, `preview`, or `development`. A
 * branch-bound custom environment exposes its name (`staging`) in
 * `VERCEL_TARGET_ENV`; prefer that and keep `VERCEL_ENV` as a fallback for
 * older deployments and callers/tests that set it directly.
 */
function deploymentEnvironment(
  env: Record<string, string | undefined>
): string | undefined {
  return env.VERCEL_TARGET_ENV ?? env.VERCEL_ENV;
}

/**
 * Sender kind for calls that do not pass one explicitly.
 *
 * Staging deployments must never send from the production transactional
 * sender: a Resend bounce/complaint there damages the domain reputation real
 * receipts depend on.
 */
export function defaultEmailKind(
  env: Record<string, string | undefined> = process.env
): EmailKind {
  return deploymentEnvironment(env) === "staging"
    ? "staging"
    : "transactional";
}

export function resolveFrom(kind: EmailKind): string | null {
  // Environment wins over the caller's purpose: a staging deployment must
  // never send from a production sender, including purchase receipts that
  // explicitly pass `kind: "transactional"`.
  if (deploymentEnvironment(process.env) === "staging") {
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
