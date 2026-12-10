import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { convexQuery } from "@convex-dev/react-query";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

export type FailedPaymentStatus = "draft" | "sending" | "sent" | "dismissed";

export type FailedPayment = {
  _id: Id<"stripeFailedPayments">;
  invoiceId: string;
  status: FailedPaymentStatus;
  payerName: string;
  payerEmail: string;
  invoiceNumber?: string;
  amountDue: number;
  currency: string;
  subscriptionId?: string;
  offerName?: string;
  failureCode?: string;
  failureMessage?: string;
  cardBrand?: string;
  cardLast4?: string;
  attemptCount?: number;
  nextPaymentAttempt?: number;
  hostedInvoiceUrl?: string;
  studentId?: Id<"users">;
  draftSubject: string;
  draftBody: string;
  sentAt?: number;
  resendMessageId?: string;
  createdAt: number;
  updatedAt: number;
};

export function useFailedPayments(
  status: FailedPaymentStatus
): UseQueryResult<FailedPayment[], Error> {
  return useQuery(convexQuery(api.stripeFailedPayments.list, { status }));
}
