/**
 * Inngest's `onFailure` receives an `inngest/function.failed` event, not the
 * original trigger: the trigger payload is nested at `event.data.event`.
 * Reading `event.data.livemode` directly therefore always sees undefined, and
 * live failures were logged as dry-run instead of paging ops.
 *
 * Keep the fallback to the flat shape for direct unit tests / older payloads.
 */
export type FailedPaymentTriggerData = {
  invoiceId?: string;
  livemode?: boolean;
};

type FailureEventData = FailedPaymentTriggerData & {
  event?: { data?: FailedPaymentTriggerData };
};

export function failedPaymentTriggerData(
  data: unknown
): FailedPaymentTriggerData {
  const failure = (data ?? {}) as FailureEventData;
  const original = failure.event?.data ?? failure;
  return {
    invoiceId:
      typeof original?.invoiceId === "string" ? original.invoiceId : undefined,
    livemode: original?.livemode === true,
  };
}

import type { OpsAlertArgs, OpsAlertResult } from "@/lib/ops-alerts";
import { sendOpsAlert } from "@/lib/ops-alerts";

type SendAlert = (args: OpsAlertArgs) => Promise<OpsAlertResult>;

/**
 * Shared onFailure body so it can be tested directly. Inngest's failure event
 * nests the trigger; `failedPaymentTriggerData` unwraps it. Non-live failures
 * stay log-only; live failures page ops.
 */
export async function handleFailedPaymentFailure({
  error,
  event,
  sendAlert = sendOpsAlert,
  logError = console.error,
}: {
  error: unknown;
  event: { data?: unknown };
  sendAlert?: SendAlert;
  logError?: (...args: unknown[]) => void;
}): Promise<void> {
  const trigger = failedPaymentTriggerData(event?.data);
  if (trigger.livemode !== true) {
    logError(
      "[failed-payment][dry-run] worker exhausted retries",
      error instanceof Error ? error.message : String(error)
    );
    return;
  }

  await sendAlert({
    severity: "critical",
    event: "stripe.invoice.payment_failed.worker_failed",
    message:
      "Failed-payment worker exhausted its retries; check Stripe and the draft queue",
    source: "inngest:process-stripe-failed-payment",
    entityId: trigger.invoiceId ?? "unknown",
    context: {
      invoiceId: trigger.invoiceId ?? null,
      error:
        error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
    },
  });
}
