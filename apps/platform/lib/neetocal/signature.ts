import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * NeetoCal signs webhook deliveries with HMAC-SHA256 over the raw request
 * body and sends the digest as `x-neeto-webhook-signature: sha256=<hex>`.
 *
 * Verify the exact bytes before JSON parsing. A parsed/re-serialized body can
 * differ in whitespace and fail every signature.
 */

const PREFIX = "sha256=";

export function computeNeetoSignature(rawBody: string, secret: string): string {
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `${PREFIX}${digest}`;
}

export function verifyNeetoSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !secret) return false;

  const provided = signatureHeader.trim();
  const providedHex = provided.startsWith(PREFIX)
    ? provided.slice(PREFIX.length)
    : provided;

  // A malformed hex string would make timingSafeEqual throw on length or
  // buffer creation; reject it as a normal signature failure.
  if (!/^[0-9a-f]+$/i.test(providedHex)) return false;

  const expectedHex = createHmac("sha256", secret)
    .update(rawBody, "utf8")
    .digest("hex");

  const providedBuffer = Buffer.from(providedHex, "hex");
  const expectedBuffer = Buffer.from(expectedHex, "hex");
  if (providedBuffer.length !== expectedBuffer.length) return false;

  return timingSafeEqual(providedBuffer, expectedBuffer);
}
