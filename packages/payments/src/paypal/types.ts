/**
 * Metadata to include in PayPal order
 * These values are passed through webhooks for pack creation
 */
export interface PayPalOrderMetadata {
  userId: string; // Clerk user ID
  instructorId: string; // Instructor UUID
  productId?: string; // Mentorship product UUID (optional)
  /**
   * PayPal catalog product id for this pack (`products.paypalProductId`).
   * Retained for callers/reporting; it is NOT used as `invoice_id` any more
   * (that must be unique per order — see `resolvePayPalInvoiceId`).
   */
  paypalProductId?: string;
  orderId?: string; // Order UUID (optional, if order created before checkout)
  /**
   * Checkout attempt for this Convex order. PayPal rejects a reused
   * `invoice_id`; a retry after a failed fulfilment gets a fresh attempt and
   * therefore a fresh invoice/request id.
   */
  attempt?: number;
}

/**
 * Result of creating a PayPal order
 */
export interface PayPalOrderResult {
  orderId: string; // PayPal order ID
  approvalUrl: string; // Redirect URL for customer to approve payment
}

/**
 * PayPal webhook event types we handle
 */
export type PayPalWebhookEventType =
  | "PAYMENT.CAPTURE.COMPLETED"
  | "PAYMENT.CAPTURE.REFUNDED";

/**
 * Extended PayPal webhook event with parsed data
 */
export interface ParsedPayPalEvent {
  id: string;
  eventType: PayPalWebhookEventType | string;
  resourceType: string;
  summary: string;
  resource: Record<string, unknown>;
  metadata: Record<string, string>;
}

