import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { convexServerCall } from "@/lib/convex-server-call";
import { isNeetoCalWebhookEnabled } from "@/lib/neetocal/flags";
import {
  getNeetoCalWebhookSecret,
  hasNeetoCalWebhookConfig,
} from "@/lib/neetocal/config";
import { verifyNeetoSignature } from "@/lib/neetocal/signature";
import { computeNeetoCalPayloadFingerprint } from "@/lib/neetocal/webhookFingerprint";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256_000;

const processWebhookResponseSchema = z.object({
  status: z.string(),
  processed: z.boolean(),
  quarantineReasonCode: z.string().nullable().optional(),
});

const failWebhookResponseSchema = z.object({
  updated: z.boolean(),
});

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function pick(obj: JsonRecord | null, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = readString(obj[key]);
    if (value) return value;
  }
  return undefined;
}

function nested(obj: JsonRecord | null, keys: string[]): JsonRecord | null {
  if (!obj) return null;
  for (const key of keys) {
    const value = asRecord(obj[key]);
    if (value) return value;
  }
  return null;
}

/**
 * Best-effort ledger labeling for the scaffold row.
 *
 * The guardrail processor (convex/lib/neetocalWebhook.ts) makes the mapping vs
 * quarantine decision. These values only populate the ledger row so a captured
 * payload can be classified; they never write sessions.
 */
function classify(payload: unknown): {
  type: string;
  providerEventId?: string;
  bookingSid?: string;
} {
  const root = asRecord(payload);
  const data = nested(root, ["data", "payload"]);
  const webhook = nested(root, ["webhook"]);
  const booking = nested(root, ["booking"]) ?? nested(data, ["booking"]);
  const bookingData = nested(data, ["booking"]);

  // P0 captured the live NeetoCal shape as:
  //   { webhook: { source, method, id, sid, details?, ... } }
  // where `method` is create/update/cancel and `id` is the booking UUID shared
  // across all three deliveries (not a per-event id). Prefer root event fields,
  // then fall back to the webhook wrapper; dedupe for wrapper payloads relies
  // on the raw-body hash rather than treating the booking id as an event id.
  const rootEventId = pick(root, ["id", "event_id", "eventId"]);
  const rootEventType = pick(root, [
    "type",
    "event",
    "event_type",
    "eventType",
    "event_name",
  ]);

  if (webhook) {
    // Step 52 wrapper: method is the event label, providerEventId is absent
    // (the shared booking UUID id is never an event id), and sid is the only
    // correlation key. Never fall back to root/booking_id fields for a
    // wrapper delivery.
    return {
      type: pick(webhook, ["method"]) ?? "unknown",
      providerEventId: undefined,
      bookingSid: pick(webhook, ["sid"]),
    };
  }

  return {
    type: rootEventType ?? "unknown",
    providerEventId:
      rootEventId ?? pick(data, ["id", "event_id", "eventId"]),
    bookingSid:
      pick(root, ["booking_sid", "bookingSid", "booking_id"]) ??
      pick(booking, ["sid", "id"]) ??
      pick(bookingData, ["sid", "id"]) ??
      pick(data, ["booking_sid", "bookingSid"]),
  };
}

function bodyHash(rawBody: string): string {
  return createHash("sha256").update(rawBody, "utf8").digest("hex");
}

/**
 * Read at most `limit` bytes. Returns null as soon as the next chunk would
 * exceed the limit, cancelling the stream instead of buffering the whole body.
 */
async function readBoundedBody(
  request: NextRequest,
  limit: number
): Promise<Uint8Array | null> {
  const body = request.body;
  if (!body) return new Uint8Array();

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * POST /api/webhooks/neetocal
 *
 * Verify the HMAC, record/dedupe a ledger row, then run the N2-A guardrail
 * processor. Existing sessions may be mapped/no-op only; everything else is
 * quarantined with a sanitized reason code. No session or booking is ever
 * created by this route, and no live vendor call is made.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!(await isNeetoCalWebhookEnabled())) {
    return NextResponse.json({ ok: true, ignored: "neetocal_disabled" });
  }

  if (!hasNeetoCalWebhookConfig()) {
    return NextResponse.json(
      { error: "NeetoCal webhook is not configured" },
      { status: 503 }
    );
  }

  const bodyBytes = await readBoundedBody(request, MAX_BODY_BYTES);
  if (bodyBytes === null) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }
  if (bodyBytes.byteLength === 0) {
    return NextResponse.json({ error: "Empty body" }, { status: 400 });
  }
  const rawBody = new TextDecoder().decode(bodyBytes);

  const signature = request.headers.get("x-neeto-webhook-signature");
  const secret = getNeetoCalWebhookSecret();

  if (!verifyNeetoSignature(rawBody, signature, secret)) {
    // Do not parse or record an unverified body.
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const classified = classify(payload);
  const hash = bodyHash(rawBody);
  const payloadFingerprint = computeNeetoCalPayloadFingerprint(payload);

  try {
    const recorded = await convexServerCall<{
      duplicate: boolean;
      id: string;
      status: string;
    }>("/neetocal/webhook-events/record", {
      providerEventId: classified.providerEventId,
      bodyHash: hash,
      payloadFingerprint,
      type: classified.type,
      bookingSid: classified.bookingSid,
      receivedAt: Date.now(),
      signatureValid: true,
      rawPayload: rawBody,
    });

    if (recorded.duplicate) {
      return NextResponse.json({ ok: true, duplicate: true, id: recorded.id });
    }

    try {
      const rawProcessed = await convexServerCall<unknown>(
        "/neetocal/webhook-events/process",
        { id: recorded.id }
      );
      const parsedProcessed =
        processWebhookResponseSchema.safeParse(rawProcessed);
      if (!parsedProcessed.success) {
        throw new Error("Invalid process response");
      }
      const processed = parsedProcessed.data;

      return NextResponse.json({
        ok: true,
        id: recorded.id,
        processed: processed.processed,
        status: processed.status,
        ...(processed.quarantineReasonCode
          ? { quarantineReasonCode: processed.quarantineReasonCode }
          : {}),
      });
    } catch {
      // The delivery is recorded. Best-effort conditional failure mark (only
      // still-received rows) with a static sanitized reason; never log
      // payload/error objects or ask the vendor to redeliver a body we already
      // accepted. If /process committed before the response was lost, /fail
      // returns updated:false and leaves the completed outcome untouched.
      let failedUpdated = false;
      try {
        const rawFailed = await convexServerCall<unknown>(
          "/neetocal/webhook-events/fail",
          { id: recorded.id }
        );
        const parsedFailed = failWebhookResponseSchema.safeParse(rawFailed);
        failedUpdated = parsedFailed.success && parsedFailed.data.updated;
      } catch {
        // Failure mark failed too; the row remains received for ops review.
      }
      console.error("[neetocal] failed to process webhook event (internal_error)");
      return NextResponse.json({
        ok: true,
        id: recorded.id,
        processed: false,
        status: failedUpdated ? "failed" : "unconfirmed",
        ...(failedUpdated ? { quarantineReasonCode: "internal_error" } : {}),
      });
    }
  } catch {
    // A ledger write failure is transient: return 5xx so the vendor retries.
    // Log only a static code — never raw payload/PII or error objects.
    console.error("[neetocal] failed to record webhook event (internal_error)");
    return NextResponse.json(
      { error: "Failed to record webhook event" },
      { status: 500 }
    );
  }
}
