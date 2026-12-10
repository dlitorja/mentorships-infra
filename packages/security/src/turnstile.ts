import { z } from "zod";

const siteVerifySchema = z.object({
  success: z.boolean(),
  challenge_ts: z.string().optional(),
  hostname: z.string().optional(),
  "error-codes": z.array(z.string()).optional(),
  action: z.string().optional(),
  cdata: z.string().optional(),
});

export interface TurnstileVerificationResult {
  success: boolean;
  errorCodes?: string[];
  hostname?: string;
  action?: string;
}

/**
 * Siteverify error codes for which asking the client for a fresh challenge can
 * succeed. Everything else (missing/invalid secret, missing token, bad request,
 * action mismatch, unknown payload) is a configuration or client bug — retrying
 * the same flow would fail again.
 *
 * https://developers.cloudflare.com/turnstile/get-started/server-side-validation/#error-codes-reference
 */
const RETRYABLE_SITEVERIFY_ERROR_CODES = new Set([
  "invalid-input-response",
  "timeout-or-duplicate",
  "internal-error",
]);

export interface TurnstileFailureClassification {
  retryable: boolean;
  errorCodes: string[];
}

/**
 * Decide whether a failed verification is worth retrying with a brand-new
 * client challenge. Unknown codes are treated as NOT retryable: a code we do
 * not understand is more likely a configuration problem than a transient
 * challenge failure, and telling the client to hammer Turnstile hides it.
 */
export function classifyTurnstileFailure(
  errorCodes?: string[]
): TurnstileFailureClassification {
  const codes = (errorCodes ?? []).filter(
    (code): code is string => typeof code === "string" && code.length > 0
  );
  if (codes.length === 0) {
    return { retryable: false, errorCodes: [] };
  }
  return {
    retryable: codes.some((code) => RETRYABLE_SITEVERIFY_ERROR_CODES.has(code)),
    errorCodes: codes,
  };
}

export interface VerifyTurnstileTokenOptions {
  secretKey?: string;
  remoteIp?: string;
  /**
   * When provided, the verification fails unless Cloudflare's response includes
   * this exact action. Use this to prevent cross-widget token reuse.
   */
  action?: string;
}

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * Verify a Cloudflare Turnstile token.
 *
 * @param token The Turnstile response token from the client.
 * @param options Optional secret key (defaults to TURNSTILE_SECRET_KEY env var) and remote IP.
 * @returns The verification result, including success status and any error codes.
 */
export async function verifyTurnstileToken(
  token: string,
  options: VerifyTurnstileTokenOptions = {}
): Promise<TurnstileVerificationResult> {
  const secretKey = options.secretKey ?? process.env.TURNSTILE_SECRET_KEY;

  if (!token) {
    return { success: false, errorCodes: ["missing-input-response"] };
  }

  if (!secretKey) {
    return { success: false, errorCodes: ["missing-input-secret"] };
  }

  const formData = new FormData();
  formData.append("secret", secretKey);
  formData.append("response", token);

  if (options.remoteIp) {
    formData.append("remoteip", options.remoteIp);
  }

  try {
    const result = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body: formData,
    });

    const parsed = siteVerifySchema.safeParse(await result.json());
    if (!parsed.success) {
      return {
        success: false,
        errorCodes: ["invalid-siteverify-response"],
      };
    }

    const success =
      parsed.data.success === true &&
      (!options.action || parsed.data.action === options.action);

    const errorCodes = parsed.data["error-codes"];

    return {
      success,
      // A successful challenge whose action does not match the one this route
      // issued is a cross-widget/token-reuse signal. Surface it explicitly
      // instead of returning an empty error list.
      errorCodes:
        !success && parsed.data.success === true
          ? [...(errorCodes ?? []), "action-mismatch"]
          : errorCodes,
      hostname: parsed.data.hostname,
      action: parsed.data.action,
    };
  } catch {
    // Network/parse failures are transient from the caller's point of view:
    // a fresh challenge is safe to request.
    return { success: false, errorCodes: ["internal-error"] };
  }
}

/**
 * Extract the client IP address from common proxy headers.
 */
export function getClientIp(req: Request): string | undefined {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    undefined
  );
}

/**
 * Convenience helper that returns `true` only when the token is verified.
 */
export async function isTurnstileTokenValid(
  token: string,
  options?: VerifyTurnstileTokenOptions
): Promise<boolean> {
  const result = await verifyTurnstileToken(token, options);
  return result.success === true;
}
