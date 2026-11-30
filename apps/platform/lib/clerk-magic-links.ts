import { clerkClient } from "@clerk/nextjs/server";
import { reportError, reportInfo } from "@/lib/observability";

// Test-only override for unit tests; declared at module scope for TypeScript ambient rules
declare global {
  var __TEST_CLERK_CLIENT__: Awaited<ReturnType<typeof clerkClient>> | undefined;
}

/**
 * Returns the backend Clerk client, honouring the test override.
 *
 * Centralised so every caller that needs to look a user up (magic links,
 * fulfilment buyer upsert, refund receipts) resolves the same client and the
 * same test hook.
 */
export async function resolveClerkClient(): Promise<
  Awaited<ReturnType<typeof clerkClient>>
> {
  return globalThis.__TEST_CLERK_CLIENT__ ?? (await clerkClient());
}

/**
 * Creates a single-use Clerk sign-in token and returns the ticket URL the
 * recipient can click to be signed in.
 *
 * Unlike {@link sendEmailLinkForUser}, which asks Clerk to send its own email,
 * this returns a URL we can embed in our own transactional email. That matters
 * for checkout confirmations: the buyer's account is created administratively
 * (no password, never signed in), so a plain `/sign-in` link leaves a paid pack
 * attached to an account its owner cannot enter.
 *
 * The returned URL already points at Clerk's ticket endpoint; `redirectUrl` is
 * appended so the buyer lands on their dashboard instead of the sign-in page.
 * Never throws.
 */
export async function createSignInUrlForUser(
  userId: string,
  redirectUrl: string,
  expiresInSeconds = 60 * 60 * 24 * 30
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  if (process.env.ENABLE_MAGIC_LINKS === "false") {
    await reportInfo({
      source: "clerk/magic-links",
      message: "Sign-in URL creation skipped by flag",
      context: { userId, redirectUrl },
    });
    return { ok: false, error: "disabled" };
  }

  try {
    const client = await resolveClerkClient();
    const token = await client.signInTokens.createSignInToken({
      userId,
      expiresInSeconds,
    });

    const url = new URL(token.url);
    url.searchParams.set("redirect_url", redirectUrl);
    return { ok: true, url: url.toString() };
  } catch (error: unknown) {
    await reportError({
      source: "clerk/magic-links",
      error,
      message: "Failed to create sign-in token",
      level: "warn",
      context: { userId, redirectUrl },
    });
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to create sign-in token",
    };
  }
}

/**
 * Send a Clerk email-link verification to an existing user's primary email address.
 *
 * Notes:
 * - Uses the backend client; does not modify Clerk config.
 * - Non-blocking usage is recommended from API routes (fire-and-forget).
 */
export async function sendEmailLinkForUser(
  userId: string,
  redirectUrl: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Feature flag: allow disabling in local dev/tests without code changes
  // ENABLE_MAGIC_LINKS=false will skip sending; default is enabled.
  if (process.env.ENABLE_MAGIC_LINKS === "false") {
    await reportInfo({
      source: "clerk/magic-links",
      message: "Magic link send skipped by flag",
      context: { userId, redirectUrl },
    });
    return { ok: true };
  }

  // Validate redirectUrl formatting and origin for basic safety. Never throw; only log.
  try {
    const url = new URL(redirectUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      await reportInfo({
        source: "clerk/magic-links",
        level: "warn",
        message: "Unexpected redirectUrl protocol",
        context: { userId, redirectUrl },
      });
    }
    // If NEXT_PUBLIC_URL/VERCEL_URL are set, warn on cross-origin
    const allowed = process.env.NEXT_PUBLIC_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined);
    if (allowed) {
      try {
        const allowedOrigin = new URL(allowed).origin;
        if (url.origin !== allowedOrigin) {
          await reportInfo({
            source: "clerk/magic-links",
            level: "warn",
            message: "redirectUrl origin mismatch",
            context: { userId, redirectUrl, allowedOrigin },
          });
        }
      } catch {
        // ignore bad allowed URL
      }
    }
  } catch {
    await reportInfo({
      source: "clerk/magic-links",
      level: "warn",
      message: "Invalid redirectUrl",
      context: { userId, redirectUrl },
    });
  }

  // Small exponential backoff with jitter for transient Clerk hiccups
  const maxAttempts = 3;
  const baseDelayMs = 200; // initial backoff

  // During unit tests, allow overriding the Clerk client without requiring real env
  const client = await resolveClerkClient();

  // Fetch user once; reuse primary email address id across retries
  let emailId: string | null = null;
  try {
    const user = await client.users.getUser(userId);
    type MinimalEmail = { id: string };
    type MaybeMinimalUser = unknown;
    const isMinimalUser = (u: MaybeMinimalUser): u is { primaryEmailAddressId?: string; emailAddresses?: MinimalEmail[] } => {
      if (typeof u !== "object" || u === null) return false;
      const obj = u as Record<string, unknown>;
      const pea = obj["primaryEmailAddressId"];
      const emails = obj["emailAddresses"];
      const emailsValid = emails == null || (Array.isArray(emails) && emails.every((e) => e && typeof e === "object" && typeof (e as any).id === "string"));
      const peaValid = pea == null || typeof pea === "string";
      return emailsValid && peaValid;
    };

    if (!isMinimalUser(user)) {
      return { ok: false, error: "Unexpected user shape from Clerk" };
    }

    const emails: MinimalEmail[] = Array.isArray(user.emailAddresses) ? user.emailAddresses : [];
    const primaryId = typeof user.primaryEmailAddressId === "string" ? user.primaryEmailAddressId : undefined;
    const emailAddress = (primaryId ? emails.find((e) => e.id === primaryId) : undefined) ?? emails[0];
    if (!emailAddress || !emailAddress.id) {
      return { ok: false, error: "User has no email address" };
    }
    emailId = emailAddress.id;
  } catch (error: unknown) {
    await reportError({
      source: "clerk/magic-links",
      error,
      message: "Failed to load user before sending magic link",
      level: "error",
      context: { userId },
    });
    const message = typeof error === "object" && error && "message" in (error as any) && typeof (error as any).message === "string" ? (error as any).message : "Failed to load user";
    return { ok: false, error: message };
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // Prefer the backend EmailAddress prepareVerification with email_link strategy
      // Clerk backend typed API supports preparing verification on email address objects
      // Cast to any for cross-version compatibility; some Clerk SDK versions expose this on emailAddresses
      await (client as any).emailAddresses.prepareVerification(emailId!, {
        strategy: "email_link",
        redirectUrl,
      } as any);

      await reportInfo({
        source: "clerk/magic-links",
        message: "Magic link sent",
        context: { userId, emailId, attempt },
      });
      return { ok: true };
    } catch (error: any) {
      const status = error?.status || error?.statusCode;
      const message = error?.message || String(error);

      // Do not retry on 4xx except 429 which can be retried
      const isTooMany = status === 429;
      const isRetryable = status == null || status >= 500 || isTooMany;

      await reportError({
        source: "clerk/magic-links",
        error,
        message: "Magic link send failed",
        level: isRetryable && attempt < maxAttempts ? "warn" : "error",
        context: { userId, attempt, status, retryable: isRetryable },
      });

      if (!isRetryable || attempt === maxAttempts) {
        return { ok: false, error: message };
      }

      // Exponential backoff with jitter
      const jitter = Math.floor(Math.random() * 100);
      const delay = baseDelayMs * Math.pow(2, attempt - 1) + jitter;
      await new Promise((res) => setTimeout(res, delay));
    }
  }

  // Should not reach here
  return { ok: false, error: "Unknown error" };
}
