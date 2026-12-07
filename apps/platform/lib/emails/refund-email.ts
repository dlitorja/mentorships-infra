/**
 * The refund receipt template lives in `convex/lib/refundEmail.ts` so the
 * platform route (which sends it) and the legacy Convex refund action share one
 * copy. Re-exported here because the app imports `@/lib/emails/refund-email`.
 */
export type {
  RefundEmail,
  RefundEmailArgs,
} from "../../../../convex/lib/refundEmail";
export { buildRefundEmail } from "../../../../convex/lib/refundEmail";
