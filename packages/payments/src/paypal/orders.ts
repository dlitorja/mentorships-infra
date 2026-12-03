import {
  OrderRequest,
  OrderApplicationContext,
  OrderApplicationContextUserAction,
  CheckoutPaymentIntent,
  OrdersController,
  Order,
} from "@paypal/paypal-server-sdk";
import { getPayPalClient } from "./client";
import type { PayPalOrderMetadata, PayPalOrderResult } from "./types";

/**
 * Create a PayPal order for a one-time payment
 * 
 * @param amount - Amount in dollars (e.g., "99.99")
 * @param currency - Currency code (e.g., "USD")
 * @param metadata - Metadata to include in order (userId, instructorId, etc.)
 * @param returnUrl - URL to redirect after successful payment
 * @param cancelUrl - URL to redirect if payment is canceled
 * @returns PayPal order with approval URL
 */
/**
 * PayPal SDK failures come in two shapes: a thrown error (OAuth, network) and a
 * non-2xx response object. Both carry the provider's `name` / `message` /
 * `debug_id`, but the thrown error's own `message` is often empty. Build one
 * typed error so callers (checkout, capture, observability) can read the code,
 * status, and provider body instead of logging "Error:".
 *
 * Exported for the regression test.
 */
export type PayPalOrderError = Error & {
  statusCode?: number | null;
  code?: string | null;
  result?: unknown;
  debugId?: string | null;
};

export function buildPayPalError(
  action: "create" | "capture" | "read",
  statusCode: number | null,
  result: Record<string, unknown> | null,
  fallbackMessage?: string
): PayPalOrderError {
  const debugId = (result?.debug_id as string | undefined) ?? null;
  const code =
    (result?.name as string | undefined) ??
    (result?.error as string | undefined) ??
    ((result?.details as Array<Record<string, unknown>> | undefined)?.[0]?.issue as
      | string
      | undefined) ??
    null;
  const message =
    (result?.message as string | undefined) ??
    (result?.error_description as string | undefined) ??
    fallbackMessage ??
    "Unknown PayPal error";

  const wrapped = new Error(
    `Failed to ${action} PayPal order${statusCode ? ` (HTTP ${statusCode})` : ""}` +
      `${code ? ` ${code}` : ""}: ${message}` +
      (debugId ? ` (debug_id=${debugId})` : "")
  ) as PayPalOrderError;
  wrapped.statusCode = statusCode;
  wrapped.code = code;
  wrapped.result = result;
  wrapped.debugId = debugId;
  return wrapped;
}

export function toPayPalOrderError(
  error: unknown,
  action: "create" | "capture" | "read" = "create"
): PayPalOrderError {
  const candidate = error as {
    statusCode?: number;
    status?: number;
    message?: string;
    code?: string;
    result?: Record<string, unknown>;
  };
  const statusCode = candidate?.statusCode ?? candidate?.status ?? null;
  const result = candidate?.result ?? null;

  // The SDK sometimes throws with an empty message but a populated result body;
  // prefer the provider's own message and keep the thrown one as a fallback.
  return buildPayPalError(action, statusCode, result, candidate?.message);
}

/**
 * PayPal rejects a capture when `invoice_id` duplicates an earlier transaction
 * and the merchant account requires unique invoice ids (our sandbox account
 * does). The pack's `paypalProductId` was used here, so every repeat purchase
 * of the same pack failed at capture with `DUPLICATE_INVOICE_ID`.
 *
 * Derive a per-order invoice id from the Convex order id instead. It is stable
 * across a retry of the same checkout (PayPal's `PayPal-Request-Id` returns the
 * original order) and unique for every new order. Exported for the test.
 */
export function resolvePayPalInvoiceId(
  metadata: Pick<PayPalOrderMetadata, "orderId" | "paypalProductId" | "attempt">
): string {
  const raw = metadata.orderId;

  if (raw) {
    let candidate = raw;
    try {
      const parsed = JSON.parse(raw) as { orderId?: unknown };
      if (typeof parsed?.orderId === "string" && parsed.orderId.length > 0) {
        candidate = parsed.orderId;
      }
    } catch {
      // Not JSON; use the raw value.
    }

    if (metadata.attempt && metadata.attempt > 0) {
      candidate = `${candidate}-${metadata.attempt}`;
    }

    // PayPal allows alphanumerics plus `-`, `_`, `.` (max 127 chars).
    if (/^[A-Za-z0-9._-]{1,127}$/.test(candidate)) return candidate;
  }

  // No order id (legacy/manual call): a random id is still unique per order.
  return (
    globalThis.crypto?.randomUUID?.() ??
    `order-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  ).replace(/[^A-Za-z0-9._-]/g, "");
}

export async function createPayPalOrder(
  amount: string,
  currency: string,
  metadata: PayPalOrderMetadata,
  returnUrl: string,
  cancelUrl: string,
  options?: { paypalRequestId?: string }
): Promise<PayPalOrderResult> {
  const client = getPayPalClient();

  // Validate and convert amount to PayPal format (string with 2 decimal places)
  const parsedAmount = parseFloat(amount);
  if (isNaN(parsedAmount) || parsedAmount < 0) {
    throw new Error(`Invalid amount: ${amount}`);
  }
  const amountValue = parsedAmount.toFixed(2);

  // Encode orderId and packId in customId as JSON (PayPal doesn't support metadata like Stripe)
  // If orderId is already JSON-encoded (from checkout route), use it directly
  // Otherwise, encode it with productId if available
  let customId: string | undefined;
  if (metadata.orderId) {
    // Check if it's already JSON-encoded
    try {
      JSON.parse(metadata.orderId);
      customId = metadata.orderId; // Already JSON, use as-is
    } catch {
      // Not JSON, encode with productId
      customId = JSON.stringify({
        orderId: metadata.orderId,
        packId: metadata.productId || "",
      });
    }
  } else if (metadata.productId) {
    // Only productId available, encode it
    customId = JSON.stringify({ packId: metadata.productId });
  }

  const applicationContext: OrderApplicationContext = {
    brandName: "Mentorship Platform",
    userAction: OrderApplicationContextUserAction.PayNow,
    returnUrl,
    cancelUrl,
  };

  const orderRequest: OrderRequest = {
    intent: CheckoutPaymentIntent.Capture,
    purchaseUnits: [
      {
        amount: {
          currencyCode: currency.toUpperCase(),
          value: amountValue,
        },
        customId,
        // Unique per order. See resolvePayPalInvoiceId: reusing the product id
        // here broke every repeat purchase with DUPLICATE_INVOICE_ID.
        invoiceId: resolvePayPalInvoiceId(metadata),
        description: "Mentorship Session Pack",
      },
    ],
    applicationContext,
  };

  const ordersController = new OrdersController(client);

  let response;
  try {
    response = await ordersController.createOrder({
      body: orderRequest,
      prefer: "return=representation",
      // PayPal stores this key for 6 hours and returns the original order for
      // a duplicate request, so a retried checkout cannot open a second
      // payment page against the same Convex order.
      paypalRequestId: options?.paypalRequestId,
    });
  } catch (error) {
    throw toPayPalOrderError(error);
  }

  if (response.statusCode !== 201 || !response.result) {
    throw buildPayPalError(
      "create",
      response.statusCode,
      (response.result as Record<string, unknown> | undefined) ?? null
    );
  }

  const order = response.result;
  const approvalUrl = order.links?.find((link: { rel?: string; href?: string }) => link.rel === "approve")?.href;

  if (!approvalUrl) {
    throw new Error("Failed to get approval URL from PayPal order");
  }

  if (!order.id) {
    throw new Error("PayPal order response missing order ID");
  }

  return {
    orderId: order.id,
    approvalUrl,
  };
}

/**
 * Capture a PayPal order after customer approval
 * 
 * @param orderId - PayPal order ID
 * @returns Captured order with payment details
 */
export async function capturePayPalOrder(orderId: string): Promise<Order> {
  const client = getPayPalClient();
  const ordersController = new OrdersController(client);

  let response;
  try {
    response = await ordersController.captureOrder({
      id: orderId,
      prefer: "return=representation",
    });
  } catch (error) {
    // A 422 INSTRUMENT_DECLINED / PAYER_ACTION_REQUIRED / ORDER_ALREADY_CAPTURED
    // arrives here with the provider body in `result`, not in `message`.
    throw toPayPalOrderError(error, "capture");
  }

  if (response.statusCode !== 201 || !response.result) {
    throw buildPayPalError(
      "capture",
      response.statusCode,
      (response.result as Record<string, unknown> | undefined) ?? null
    );
  }

  return response.result;
}

/**
 * Get PayPal order details
 * 
 * @param orderId - PayPal order ID
 * @returns Order details
 */
export async function getPayPalOrder(orderId: string): Promise<Order> {
  const client = getPayPalClient();
  const ordersController = new OrdersController(client);

  let response;
  try {
    response = await ordersController.getOrder({
      id: orderId,
    });
  } catch (error) {
    throw toPayPalOrderError(error, "read");
  }

  if (response.statusCode !== 200 || !response.result) {
    throw buildPayPalError(
      "read",
      response.statusCode,
      (response.result as Record<string, unknown> | undefined) ?? null
    );
  }

  return response.result;
}

