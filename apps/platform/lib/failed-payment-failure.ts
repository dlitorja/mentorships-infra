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
