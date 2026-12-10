import type Stripe from "stripe";
import { inngest } from "../../client";
import { convexServerCall } from "@/lib/convex-server-call";
import { stripe } from "@/lib/stripe";
import { getKajabiStripe } from "@/lib/stripe-kajabi";
import { getBaseUrl } from "@/lib/email";
import { reportError, reportInfo } from "@/lib/observability";
import { sendOpsAlert } from "@/lib/ops-alerts";
import { failedPaymentTriggerData } from "@/lib/failed-payment-failure";

/**
 * Builds a failed-payment record and Discord ops alert from a Stripe
 * `invoice.payment_failed` event.
 *
 * Temporary: mentorships are moving to one-time payments, so this whole
 * function (and its table + admin page) is removed when Kajabi subscriptions
 * end. It creates a draft in Convex and a Discord alert. It never emails the
 * payer; an admin edits and sends the draft from `/admin/failed-payments`.
 */

const FAILURE_REASONS: Record<string, string> = {
  card_declined: "your card was declined",
  do_not_honor: "the bank declined the payment",
  insufficient_funds: "your card had insufficient funds",
  expired_card: "your card has expired",
  incorrect_cvc: "the card security code did not match",
  incorrect_number: "the card number did not match",
  incorrect_zip: "the billing ZIP code did not match",
  processing_error: "the bank could not process the payment",
  authentication_required: "the bank needs you to confirm the payment",
  card_not_supported: "your card does not support this type of payment",
  currency_not_supported: "your card does not support this currency",
  lost_card: "the card was reported lost",
  stolen_card: "the card was reported stolen",
  pickup_card: "the bank asked us to keep the card",
  restricted_card: "the card cannot be used for this payment",
  fraudulent: "the bank flagged the payment as suspicious",
  withdrawal_count_limit_exceeded: "the card reached its withdrawal limit",
};

function humanFailureReason(
  code: string | undefined,
  providerMessage: string | undefined
): string {
  if (code && FAILURE_REASONS[code]) return FAILURE_REASONS[code];
  const message = providerMessage?.trim();
  if (message) return message.replace(/\.$/, "");
  return "the payment did not go through";
}

function formatAmount(amountCents: number, currency: string): string {
  const amount = (amountCents / 100).toFixed(2);
  if (currency.toLowerCase() === "usd") return `$${amount}`;
  return `${amount} ${currency.toUpperCase()}`;
}

function formatRetryDate(unixSeconds: number | null): string | null {
  if (!unixSeconds) return null;
  return new Date(unixSeconds * 1000).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    // The business operates in US Central; a UTC server would otherwise show
    // the previous day for an evening retry.
    timeZone: "America/Chicago",
  });
}

function expanded<T>(value: unknown): T | null {
  return value && typeof value === "object" ? (value as T) : null;
}

function offerNameFor(
  subscription: Stripe.Subscription | null,
  invoice: Stripe.Invoice
): string {
  const metadata = subscription?.metadata ?? {};
  const fromMetadata = metadata.platform_product_name || metadata.product_name;
  if (fromMetadata) return fromMetadata;

  const subscriptionPrice = subscription?.items?.data?.[0]?.price;
  if (subscriptionPrice?.nickname) return subscriptionPrice.nickname;

  const line = invoice.lines?.data?.[0];
  if (line?.description) return line.description;
  if (line?.price?.nickname) return line.price.nickname;

  return "Mentorship subscription";
}

export const processStripeFailedPayment = inngest.createFunction(
  {
    id: "process-stripe-failed-payment",
    name: "Process Stripe Failed Payment",
    retries: 3,
    triggers: [{ event: "stripe/invoice.payment_failed" }],
    onFailure: async ({
      error,
      event,
    }: {
      error: unknown;
      event: { data?: unknown };
    }) => {
      // `onFailure` receives inngest/function.failed; the trigger payload is
      // nested at event.data.event.
      const trigger = failedPaymentTriggerData(event.data);
      const livemode = trigger.livemode === true;
      if (livemode !== true) {
        // Keep sandbox/staging failures out of the shared ops channel; the
        // normal path is log-only there too.
        console.error(
          "[failed-payment][dry-run] worker exhausted retries",
          error instanceof Error ? error.message : String(error)
        );
        return;
      }
      await sendOpsAlert({
        severity: "critical",
        event: "stripe.invoice.payment_failed.worker_failed",
        message:
          "Failed-payment worker exhausted its retries; check Stripe and the draft queue",
        source: "inngest:process-stripe-failed-payment",
        entityId: trigger.invoiceId ?? "unknown",
        context: {
          invoiceId: trigger.invoiceId ?? null,
          error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        },
      });
    },
  },
  async ({ event, step }) => {
    const { invoiceId, livemode } = event.data as {
      invoiceId: string;
      livemode: boolean;
    };

    const payment = await step.run("extract-failed-payment", async () => {
      // Kajabi subscriptions live on the connected live account; staging
      // test-mode events use the platform test key. Pick the matching client.
      const client = livemode ? getKajabiStripe() : stripe;
      const invoice = await client.invoices.retrieve(invoiceId, {
        expand: ["customer", "subscription", "payment_intent", "charge"],
      });

      const customer = expanded<Stripe.Customer>(invoice.customer);
      const subscription = expanded<Stripe.Subscription>(invoice.subscription);
      const paymentIntent = expanded<Stripe.PaymentIntent>(invoice.payment_intent);
      const charge = expanded<Stripe.Charge>(invoice.charge);

      const payerName =
        customer?.name?.trim() || invoice.customer_name?.trim() || "";
      const payerEmail =
        customer?.email?.trim() || invoice.customer_email?.trim() || "";

      const failureCode =
        charge?.failure_code ??
        paymentIntent?.last_payment_error?.code ??
        paymentIntent?.last_payment_error?.decline_code ??
        undefined;
      const providerMessage =
        charge?.failure_message ??
        paymentIntent?.last_payment_error?.message ??
        charge?.outcome?.seller_message ??
        undefined;
      const plainReason = humanFailureReason(failureCode, providerMessage);

      const cardBrand = charge?.payment_method_details?.card?.brand ?? undefined;
      const cardLast4 = charge?.payment_method_details?.card?.last4 ?? undefined;

      const amountDue = invoice.amount_due ?? 0;
      const currency = (invoice.currency ?? "usd").toLowerCase();
      const amountLabel = formatAmount(amountDue, currency);
      const offerName = offerNameFor(subscription, invoice);
      const retryDate = formatRetryDate(invoice.next_payment_attempt);
      const hostedInvoiceUrl = invoice.hosted_invoice_url ?? undefined;
      const attemptCount = invoice.attempt_count ?? undefined;
      const firstName = payerName.split(/\s+/)[0] || "there";

      const nextSentence = retryDate
        ? `We'll try again on ${retryDate}, and your mentorship stays active while we sort it out.`
        : "We'll try again automatically, and your mentorship stays active while we sort it out.";
      const fixSentence = hostedInvoiceUrl
        ? `You can fix it here: ${hostedInvoiceUrl}.`
        : "Just reply to this email and we'll send you a secure link to update your card.";

      const draftBody = [
        `Hi ${firstName}, your recent mentorship payment of ${amountLabel} didn't go through (${plainReason}).`,
        fixSentence,
        nextSentence,
        "If you already updated your card or added funds, you can ignore this.",
        "Questions? Just reply to this email or write to support@huckleberry.art.",
        "Thanks, Huckleberry Art Academy.",
      ].join(" ");

      return {
        payerName,
        payerEmail,
        invoiceNumber: invoice.number ?? undefined,
        amountDue,
        currency,
        subscriptionId: subscription?.id ?? undefined,
        offerName,
        failureCode,
        providerMessage,
        cardBrand,
        cardLast4,
        attemptCount,
        nextPaymentAttempt: invoice.next_payment_attempt ?? undefined,
        hostedInvoiceUrl,
        draftSubject: "Your Huckleberry mentorship payment didn't go through",
        draftBody,
        amountLabel,
        plainReason,
        retryDate,
      };
    });

    if (!payment.payerEmail) {
      await reportError({
        source: "inngest:process-stripe-failed-payment",
        error: new Error("No payer email on failed invoice"),
        message: "Failed-payment invoice has no payer email; recording without a recipient",
        level: "warn",
        context: { invoiceId, payerName: payment.payerName },
      });
    }

    const record = await step.run("record-failed-payment", async () =>
      convexServerCall<{ id: string; created: boolean; status: string }>(
        "/stripe-failed-payments/upsert",
        {
          invoiceId,
          payerName: payment.payerName,
          payerEmail: payment.payerEmail,
          invoiceNumber: payment.invoiceNumber,
          amountDue: payment.amountDue,
          currency: payment.currency,
          subscriptionId: payment.subscriptionId,
          offerName: payment.offerName,
          failureCode: payment.failureCode,
          failureMessage: payment.providerMessage,
          cardBrand: payment.cardBrand,
          cardLast4: payment.cardLast4,
          attemptCount: payment.attemptCount,
          nextPaymentAttempt: payment.nextPaymentAttempt,
          hostedInvoiceUrl: payment.hostedInvoiceUrl,
          draftSubject: payment.draftSubject,
          draftBody: payment.draftBody,
        }
      )
    );

    if (!record.created) {
      await reportInfo({
        source: "inngest:process-stripe-failed-payment",
        message: `Draft already exists for invoice ${invoiceId}; skipping duplicate alert`,
        context: { invoiceId, status: record.status },
      });
      return { invoiceId, created: false, draftId: record.id };
    }

    const cardLabel =
      payment.cardBrand && payment.cardLast4
        ? `${payment.cardBrand} ending ${payment.cardLast4}`
        : payment.cardBrand ??
          (payment.cardLast4 ? `ending ${payment.cardLast4}` : "not available");

    const alertMessage = [
      `Failed payment for ${payment.payerName || payment.payerEmail || "unknown payer"}`,
      `payer: ${payment.payerName || "(no name)"} <${payment.payerEmail || "(no email)"}>`,
      `mentorship: ${payment.offerName}`,
      `amount: ${payment.amountLabel}`,
      `reason: ${payment.plainReason}${payment.failureCode ? ` (${payment.failureCode})` : ""}`,
      `attempt: ${payment.attemptCount ?? "unknown"}`,
      `next retry: ${payment.retryDate ?? "not scheduled"}`,
      `card: ${cardLabel}`,
      `invoice: ${payment.hostedInvoiceUrl ?? invoiceId}`,
      `draft: ${getBaseUrl()}/admin/failed-payments`,
    ].join("\n");

    let alertSent: boolean | null = null;

    if (!livemode) {
      // Staging / test-mode deliveries stay log-only until the worker E2E is
      // green and the ops failure-alert route exists on staging. Production
      // live deliveries still post to the ops Discord channel.
      await reportInfo({
        source: "inngest:process-stripe-failed-payment",
        message: `[dry-run] ${alertMessage}`,
        context: {
          invoiceId,
          invoiceNumber: payment.invoiceNumber ?? null,
          attemptCount: payment.attemptCount ?? null,
          failureCode: payment.failureCode ?? null,
          dryRun: true,
        },
      });
      console.info(`[failed-payment][dry-run]\n${alertMessage}`);
    } else {
      const alertResult = await step.run("alert-ops", async () => {
        const result = await sendOpsAlert({
          severity: "warning",
          event: "stripe.invoice.payment_failed",
          message: alertMessage,
          source: "inngest:process-stripe-failed-payment",
          entityId: invoiceId,
          // One alert per invoice even when Stripe redelivers the event.
          dedupeKey: `stripe.invoice.payment_failed:${invoiceId}`,
          dedupeWindowMs: 7 * 24 * 60 * 60 * 1000,
          context: {
            draftId: record.id,
            invoiceNumber: payment.invoiceNumber ?? null,
            attemptCount: payment.attemptCount ?? null,
            failureCode: payment.failureCode ?? null,
          },
        });
        // `sendOpsAlert` reports delivery failure via its return value rather
        // than throwing. A failed step is retried; without this check a brief
        // Discord outage would silently lose the ops message forever.
        if (!result.sent && !result.deduped) {
          throw new Error(
            `Failed-payment ops alert was not delivered: ${result.reason ?? "unknown"}`
          );
        }
        return result;
      });
      alertSent = alertResult.sent;
    }

    await reportInfo({
      source: "inngest:process-stripe-failed-payment",
      message: `Recorded failed-payment draft for invoice ${invoiceId}`,
      context: {
        invoiceId,
        draftId: record.id,
        amountDue: payment.amountDue,
        currency: payment.currency,
        offerName: payment.offerName,
        failureCode: payment.failureCode ?? null,
        // Never log the address itself; presence is enough for diagnosis.
        payerEmailPresent: Boolean(payment.payerEmail),
        alertSent,
      },
    });

    return { invoiceId, created: true, draftId: record.id };
  }
);
