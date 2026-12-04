import { inngest } from "../client";
import { convexServerCall } from "@/lib/convex-server-call";
import { sendOpsAlert } from "@/lib/ops-alerts";
import { reportError } from "@/lib/observability";

type StuckOrder = {
  id: string;
  userId: string;
  provider: string;
  totalAmount: string;
  currency: string;
  productId: string | null;
  providerOrderId: string | null;
  fulfilmentState: string | null;
  fulfilmentError: string | null;
  createdAt: number;
  fulfilmentUpdatedAt: number | null;
};

const STUCK_AFTER_MS = 10 * 60 * 1000;
const ONCE_PER_ORDER_MS = 24 * 60 * 60 * 1000;

/**
 * Paid orders whose fulfilment has not finished after the W4 grace period.
 *
 * The Admin banner already shows them, but nobody watches the dashboard at
 * 03:00. This cron is the push half: one Discord alert per order per day,
 * carrying the same state the banner shows. Re-alerting daily (rather than
 * hourly) keeps a known-stuck order visible without flooding the channel.
 */
export const opsStuckFulfilmentCheck = inngest.createFunction(
  {
    id: "ops-stuck-fulfilment-check",
    name: "Ops: stuck fulfilment check",
    retries: 1,
    triggers: [{ cron: "*/10 * * * *" }],
  },
  async ({ step }) => {
    // Page through every eligible order. Selecting only the oldest 50 would
    // keep re-alerting the same rows while order 51+ never reached the alert
    // path; dedupe happens after selection, so it cannot rescue them.
    const PAGE_SIZE = 50;
    const MAX_PAGES = 10;

    let offset = 0;
    let checked = 0;
    let alerted = 0;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const stuck = await step.run(`get-stuck-orders-${offset}`, async () => {
        try {
          return await convexServerCall<StuckOrder[]>(
            "/orders/stuck-for-alert",
            {
              olderThanMs: STUCK_AFTER_MS,
              limit: PAGE_SIZE,
              offset,
            }
          );
        } catch (error) {
          await reportError({
            source: "inngest:ops-stuck-fulfilment-check",
            error,
            message: "Could not list stuck orders",
            level: "warn",
          });
          return [];
        }
      });

      checked += stuck?.length ?? 0;

      for (const order of stuck ?? []) {
        const result = await step.run(`alert-${order.id}`, async () => {
          return await sendOpsAlert({
            severity: "critical",
            event: "fulfilment.stuck",
            message:
              "Paid order has not finished fulfilment; recover it from Admin",
            source: "inngest:ops-stuck-fulfilment-check",
            entityId: order.id,
            dedupeKey: `fulfilment.stuck:${order.id}`,
            dedupeWindowMs: ONCE_PER_ORDER_MS,
            context: {
              orderId: order.id,
              provider: order.provider,
              fulfilmentState: order.fulfilmentState,
              fulfilmentError: order.fulfilmentError,
              paidAt: order.createdAt,
              fulfilmentUpdatedAt: order.fulfilmentUpdatedAt,
            },
          });
        });

        if (result?.sent) alerted += 1;
      }

      if ((stuck?.length ?? 0) < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }

    return { checked, alerted };
  }
);
