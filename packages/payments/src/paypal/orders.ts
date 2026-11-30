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
 * OAuth failures (e.g. `invalid_client`) are thrown by the SDK before a
 * response object exists, and the bare error message is often empty. Keep the
 * provider's code/status so the checkout route can store a usable
 * `orders.failureCode` instead of logging "Error:".
 *
 * Exported for the regression test.
 */
export function toPayPalOrderError(error: unknown): Error & {
  statusCode?: number | null;
  code?: string | null;
  result?: unknown;
} {
  const candidate = error as {
    statusCode?: number;
    status?: number;
    message?: string;
    code?: string;
    result?: Record<string, unknown>;
  };
  const statusCode = candidate?.statusCode ?? candidate?.status ?? null;
  const result = candidate?.result ?? null;
  const code =
    (result?.name as string | undefined) ??
    (result?.error as string | undefined) ??
    ((result?.details as Array<Record<string, unknown>> | undefined)?.[0]?.issue as
      | string
      | undefined) ??
    candidate?.code ??
    null;
  const message =
    (result?.message as string | undefined) ??
    (result?.error_description as string | undefined) ??
    candidate?.message ??
    "Unknown PayPal error";

  const wrapped = new Error(
    `Failed to create PayPal order${statusCode ? ` (HTTP ${statusCode})` : ""}` +
      `${code ? ` ${code}` : ""}: ${message}`
  ) as Error & {
    statusCode?: number | null;
    code?: string | null;
    result?: unknown;
  };
  wrapped.statusCode = statusCode;
  wrapped.code = code;
  wrapped.result = result;
  return wrapped;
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
        invoiceId: metadata.paypalProductId,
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
    const debugId = (response.result as { debug_id?: string } | undefined)?.debug_id;
    const errorName = (response.result as { name?: string } | undefined)?.name;
    const errorMessage = (response.result as { message?: string } | undefined)?.message;
    const wrapped = new Error(
      `Failed to create PayPal order: ${response.statusCode}` +
        `${errorName ? ` ${errorName}` : ""}` +
        `${errorMessage ? `: ${errorMessage}` : ""}` +
        (debugId ? ` (debug_id=${debugId})` : "")
    ) as Error & {
      statusCode?: number | null;
      code?: string | null;
      result?: unknown;
    };
    wrapped.statusCode = response.statusCode;
    wrapped.code = errorName ?? null;
    wrapped.result = response.result;
    throw wrapped;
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

  const response = await ordersController.captureOrder({
    id: orderId,
    prefer: "return=representation",
  });

  if (response.statusCode !== 201 || !response.result) {
    const debugId = (response.result as { debug_id?: string } | undefined)?.debug_id;
    throw new Error(
      `Failed to capture PayPal order: ${response.statusCode}` +
      (debugId ? ` (debug_id=${debugId})` : "")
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

  const response = await ordersController.getOrder({
    id: orderId,
  });

  if (response.statusCode !== 200 || !response.result) {
    const debugId = (response.result as { debug_id?: string } | undefined)?.debug_id;
    throw new Error(
      `Failed to get PayPal order: ${response.statusCode}` +
      (debugId ? ` (debug_id=${debugId})` : "")
    );
  }

  return response.result;
}

