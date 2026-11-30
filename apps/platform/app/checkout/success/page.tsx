"use client";

export const dynamic = "force-dynamic";

import React, { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { AlertCircle, CheckCircle2, Clock, Loader2 } from "lucide-react";
import Link from "next/link";
import { queryKeys } from "@/lib/queries/query-keys";
import { getCheckoutStatus } from "@/lib/queries/api-client";
import { useUser } from "@clerk/nextjs";
import { resolveCheckoutParams } from "./params";
import {
  clearCaptureError,
  effectiveCheckoutPhase,
  readCaptureError,
  shouldAutoCapture,
  writeCaptureError,
  type CheckoutPhase,
} from "./display";

type Phase = CheckoutPhase;

const POLL_INTERVAL_MS = 2000;
const GIVE_UP_MS = 60_000;

async function capturePayPalOrder(payload: {
  orderId: string;
  checkoutOrderId?: string;
}): Promise<{ success: boolean; error?: string; code?: string }> {
  const response = await fetch("/api/checkout/paypal/capture", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    return {
      success: false,
      error: body?.error ?? "Capture failed",
      code: body?.code ?? undefined,
    };
  }
  return { success: true };
}

/**
 * A provider code is safe to act on; the raw PayPal body is not. Map the known
 * capture failures to copy the buyer can use, and keep the generic message for
 * everything else (the code/debug id are on the order for support).
 */
function captureFailureMessage(result: { error?: string; code?: string }): string {
  switch (result.code) {
    case "INSTRUMENT_DECLINED":
      return "PayPal declined this payment method. Please try again with a different funding source — don't pay again until we confirm this order.";
    case "PAYER_ACTION_REQUIRED":
      return "PayPal needs one more action from you. Please retry the payment confirmation.";
    case "ORDER_ALREADY_CAPTURED":
      return "This payment was already captured. We're checking your order — please don't pay again.";
    case "DUPLICATE_INVOICE_ID":
      return "This payment matched an earlier transaction, so PayPal refused it. Please contact support with the reference below — don't pay again.";
    case "UNPROCESSABLE_ENTITY":
      return "PayPal could not complete this payment. Please contact support with the reference below — don't pay again.";
    default:
      return result.error ?? "We could not complete the PayPal payment.";
  }
}

function CheckoutSuccessContent(): React.JSX.Element {
  const searchParams = useSearchParams();

  const {
    orderId,
    paypalOrderId,
    isPayPalReturn,
    isNew,
    isGuest,
    magicLinkFailed,
  } = resolveCheckoutParams(searchParams);

  const { isSignedIn } = useUser();
  const [phase, setPhase] = useState<Phase>("processing");
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [attemptsExhausted, setAttemptsExhausted] = useState(false);
  const captureStarted = useRef(false);
  const [deadlineAt, setDeadlineAt] = useState(() => Date.now() + GIVE_UP_MS);

  function storage(): Storage | null {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  }

  const capture = useMutation({
    mutationFn: capturePayPalOrder,
    onError: () => {
      const message = "We could not complete the PayPal payment.";
      setCaptureError(message);
      if (paypalOrderId) writeCaptureError(storage(), paypalOrderId, message);
    },
    onSuccess: (result) => {
      if (!result.success) {
        const message = captureFailureMessage(result);
        setCaptureError(message);
        if (paypalOrderId) writeCaptureError(storage(), paypalOrderId, message);
        return;
      }
      setCaptureError(null);
      if (paypalOrderId) clearCaptureError(storage(), paypalOrderId);
    },
  });

  // A reload must still show the failure (not "Check your email") even before
  // the order's own failure fields are read back from the status poll.
  useEffect(() => {
    if (!paypalOrderId) return;
    const stored = readCaptureError(storage(), paypalOrderId);
    if (stored) setCaptureError((current) => current ?? stored);
  }, [paypalOrderId]);

  // PayPal returns an APPROVED order; it is not paid until captured. Capture
  // once per tab/order, then let the status poll observe fulfilment. A reload
  // must NOT re-attempt capture (it creates a second provider call and, before
  // #1088's fix, a second debug id); the buyer can retry explicitly.
  useEffect(() => {
    if (!isPayPalReturn || !paypalOrderId || captureStarted.current) return;
    captureStarted.current = true;

    if (
      !shouldAutoCapture({
        isPayPalReturn,
        paypalOrderId,
        storage: storage(),
      })
    ) {
      return;
    }

    // Failure is derived from `captureError` in `effectiveCheckoutPhase`; do
    // not also overwrite `phase` here. A late failure callback could otherwise
    // clobber a `ready` phase the status poll already confirmed.
    capture.mutate({
      orderId: paypalOrderId,
      checkoutOrderId: orderId ?? undefined,
    });
    // `capture` is stable for the lifetime of this component; re-running on
    // identity changes would double-capture the order.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPayPalReturn, paypalOrderId]);

  const {
    data: status,
    isError: statusError,
    refetch: refetchStatus,
  } = useQuery({
    queryKey: queryKeys.checkout.status(orderId ?? ""),
    queryFn: () => getCheckoutStatus(orderId!),
    enabled: Boolean(orderId),
    retry: 2,
    refetchInterval: (query) => {
      const current = query.state.data;

      if (current) {
        const ready =
          current.orderStatus === "paid" &&
          current.paymentStatus === "completed" &&
          current.packStatus === "active" &&
          current.hasWorkspace &&
          (current.seatStatus === "active" || current.seatStatus === "grace");
        const closed =
          current.packStatus === "refunded" ||
          current.packStatus === "expired" ||
          current.orderStatus === "refunded" ||
          current.seatStatus === "released";
        if (ready || closed) return false;
        if (current.orderStatus === "failed" || current.orderStatus === "canceled") return false;
      }
      if (Date.now() > deadlineAt) {
        return false;
      }
      return POLL_INTERVAL_MS;
    },
  });

  useEffect(() => {
    if (!status) return;

    // Ready means the whole funnel finished: paid, captured, active pack,
    // workspace, and a usable seat. Checking only `packStatus` declared
    // success while the seat/workspace steps were still pending — or after a
    // refund had closed the pack.
    const ready =
      status.orderStatus === "paid" &&
      status.paymentStatus === "completed" &&
      status.packStatus === "active" &&
      status.hasWorkspace &&
      (status.seatStatus === "active" || status.seatStatus === "grace");

    if (ready) {
      setPhase("ready");
      return;
    }

    const closed =
      status.packStatus === "refunded" ||
      status.packStatus === "expired" ||
      status.orderStatus === "refunded" ||
      status.seatStatus === "released";
    if (closed) {
      setPhase("closed");
      return;
    }

    if (status.orderStatus === "failed" || status.orderStatus === "canceled") {
      setPhase("failed");
      return;
    }
    if (Date.now() > deadlineAt) {
      setPhase("timeout");
      setAttemptsExhausted(true);
      return;
    }
    setPhase("processing");
  }, [status, deadlineAt]);

  useEffect(() => {
    if (!statusError) return;
    setPhase((current) =>
      current === "ready" || current === "closed" ? current : "failed"
    );
  }, [statusError]);

  // Polling stops at the deadline, so a timeout has to be raised independently
  // of the next status response. Restart it for every retry window.
  useEffect(() => {
    const remaining = Math.max(0, deadlineAt - Date.now());
    const timer = setTimeout(() => {
      setPhase((current) => (current === "processing" ? "timeout" : current));
    }, remaining);
    return () => clearTimeout(timer);
  }, [deadlineAt]);

  const missingOrder = !orderId;
  const canRetry = isPayPalReturn;

  // Cross-tab reload: the order carries the recorded failure. Ignore it once
  // this page has captured successfully — the worker may not have cleared it
  // yet, and the poll is the authority then.
  const serverFailure =
    status?.failureCode && capture.data?.success !== true
      ? captureFailureMessage({
          code: status.failureCode,
          error: status.failureMessage ?? undefined,
        })
      : null;
  const displayError = captureError ?? serverFailure;

  const effectivePhase = effectiveCheckoutPhase({
    captureError: displayError,
    capturePending: capture.isPending,
    phase,
  });

  // An explicit retry is the only path that may capture more than once. It
  // restarts the status poll, which may have stopped at the timeout deadline.
  function retryCapture(): void {
    if (!paypalOrderId) return;
    setCaptureError(null);
    setAttemptsExhausted(false);
    setPhase("processing");
    setDeadlineAt(Date.now() + GIVE_UP_MS);
    capture.mutate(
      { orderId: paypalOrderId, checkoutOrderId: orderId ?? undefined },
      { onSettled: () => refetchStatus() }
    );
  }

  return (
    <Card className="max-w-md w-full">
      <CardHeader className="text-center">
        {missingOrder ? (
          <>
            <AlertCircle className="h-12 w-12 mx-auto mb-4 text-destructive" />
            <CardTitle>We couldn&apos;t find your order</CardTitle>
            <CardDescription>
              This link is missing the order reference. If you were charged, contact
              support and we&apos;ll find it for you.
            </CardDescription>
          </>
        ) : effectivePhase === "processing" ? (
          <>
            <Loader2 className="h-12 w-12 mx-auto mb-4 animate-spin text-primary" />
            <CardTitle>Check your email</CardTitle>
            <CardDescription>
              {capture.isPending
                ? "Confirming your payment with PayPal. Your confirmation and sign-in link will be emailed to you as soon as it is done."
                : "Payment received. We're setting up your session pack and emailing your confirmation and sign-in link to the address you used at checkout."}
            </CardDescription>
          </>
        ) : effectivePhase === "ready" ? (
          <>
            <CheckCircle2 className="h-12 w-12 mx-auto mb-4 text-green-500" />
            <CardTitle>You&apos;re all set</CardTitle>
            <CardDescription>
              Your session pack is active
              {status?.totalSessions ? ` — ${status.totalSessions} sessions ready to book` : ""}
            </CardDescription>
          </>
        ) : effectivePhase === "closed" ? (
          <>
            <AlertCircle className="h-12 w-12 mx-auto mb-4 text-muted-foreground" />
            <CardTitle>This purchase is closed</CardTitle>
            <CardDescription>
              This order was refunded or its access has ended. If you think that is
              wrong, contact support and we&apos;ll check it.
            </CardDescription>
          </>
        ) : effectivePhase === "timeout" ? (
          <>
            <Clock className="h-12 w-12 mx-auto mb-4 text-amber-500" />
            <CardTitle>Still setting things up</CardTitle>
            <CardDescription>
              This is taking longer than usual, but your payment is recorded. You&apos;ll
              get an email as soon as access is ready.
            </CardDescription>
          </>
        ) : (
          <>
            <AlertCircle className="h-12 w-12 mx-auto mb-4 text-destructive" />
            <CardTitle>Something needs attention</CardTitle>
            <CardDescription>
              {displayError ??
                (statusError
                  ? "We couldn't read your order status."
                  : "We couldn't complete this purchase.")}
            </CardDescription>
          </>
        )}
      </CardHeader>

      <CardContent className="space-y-4">
        {!missingOrder && effectivePhase === "processing" && (
          <div className="bg-muted/50 p-4 rounded-lg space-y-2 text-sm text-muted-foreground">
            <p>
              You can safely close this page. The email contains your receipt,
              your sign-in link, and what to do next.
            </p>
            <p className="text-xs">
              It usually arrives within a minute. Check spam if you don&apos;t see
              it. Do not pay again.
            </p>
          </div>
        )}

        {!missingOrder && effectivePhase === "ready" && (
          <>
            {magicLinkFailed && (
              <div className="bg-destructive/10 border border-destructive/20 text-destructive text-sm p-3 rounded-lg">
                We couldn&apos;t send your login link automatically. Sign in or create an
                account with the email you used at checkout.
              </div>
            )}

            <div className="bg-muted/50 p-4 rounded-lg space-y-2 text-sm">
              <p className="font-medium">What&apos;s next</p>
              <ul className="list-disc list-inside space-y-1 text-muted-foreground">
                <li>Check your email for the confirmation and onboarding invite</li>
                <li>Complete the short questionnaire so your instructor knows where to start</li>
                <li>Book your first session from the dashboard</li>
              </ul>
            </div>

            <div className="flex flex-col gap-2">
              {!isSignedIn ? (
                isNew && !isGuest ? (
                  <>
                    <div className="text-sm text-muted-foreground">
                      {magicLinkFailed ? (
                        <p>Sign in or create an account to open your pack.</p>
                      ) : (
                        <p>
                          Check your email — we&apos;ve sent you a login link to open your
                          pack.
                        </p>
                      )}
                    </div>
                    <Button asChild className="w-full">
                      <Link href="/sign-in">
                        {magicLinkFailed ? "Sign In" : "Check your email for login link"}
                      </Link>
                    </Button>
                    <Button asChild variant="outline" className="w-full">
                      <Link href="/sign-up">Create an account instead</Link>
                    </Button>
                  </>
                ) : isGuest ? (
                  <>
                    <div className="text-sm text-muted-foreground">
                      <p>
                        Check your email — we&apos;ve sent you a login link to open your
                        pack.
                      </p>
                    </div>
                    <Button asChild className="w-full">
                      <Link href="/sign-in">Sign In</Link>
                    </Button>
                    <Button asChild variant="outline" className="w-full">
                      <Link href="/sign-up">Create an account instead</Link>
                    </Button>
                  </>
                ) : (
                  <>
                    <Button asChild className="w-full">
                      <Link href="/sign-in">Sign In to Your Account</Link>
                    </Button>
                    <Button asChild variant="outline" className="w-full">
                      <Link href="/sign-up">Create an Account</Link>
                    </Button>
                  </>
                )
              ) : (
                <Button asChild className="w-full">
                  <Link href="/dashboard">Go to Dashboard</Link>
                </Button>
              )}
            </div>
          </>
        )}

        {!missingOrder && effectivePhase === "closed" && (
          <div className="flex flex-col gap-2">
            <Button asChild className="w-full">
              <a href="mailto:support@huckleberry.art">Contact support</a>
            </Button>
          </div>
        )}

        {!missingOrder && effectivePhase === "failed" && (
          <div className="flex flex-col gap-2">
            {canRetry && !attemptsExhausted && (
              <Button
                className="w-full"
                disabled={capture.isPending}
                onClick={retryCapture}
              >
                {capture.isPending ? "Retrying…" : "Retry payment confirmation"}
              </Button>
            )}
            <Button asChild variant="outline" className="w-full">
              <a href="mailto:support@huckleberry.art">Contact support</a>
            </Button>
            <p className="text-xs text-muted-foreground text-center">
              Please don&apos;t pay again until we confirm this order.
              {orderId ? ` Reference: ${orderId.slice(-8)}` : ""}
            </p>
          </div>
        )}

        {!missingOrder && effectivePhase === "timeout" && (
          <div className="flex flex-col gap-2">
            <div className="bg-muted/50 p-4 rounded-lg text-sm text-muted-foreground">
              Check your inbox (including spam) for the confirmation and sign-in
              link. If it doesn&apos;t arrive within a few minutes, contact support
              with the reference below — don&apos;t pay again.
            </div>
            {canRetry ? (
              <Button
                className="w-full"
                disabled={capture.isPending}
                onClick={retryCapture}
              >
                {capture.isPending ? "Retrying…" : "Retry payment confirmation"}
              </Button>
            ) : null}
            <Button asChild variant="outline" className="w-full">
              <a href="mailto:support@huckleberry.art">Contact support</a>
            </Button>
            {orderId ? (
              <p className="text-xs text-muted-foreground text-center">
                Reference: {orderId.slice(-8)}
              </p>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function CheckoutSuccessPage(): React.JSX.Element {
  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4">
      <Suspense
        fallback={
          <Card className="max-w-md w-full">
            <CardHeader className="text-center">
              <Loader2 className="h-12 w-12 mx-auto mb-4 animate-spin text-primary" />
              <CardTitle>Loading…</CardTitle>
              <CardDescription>Checking your order</CardDescription>
            </CardHeader>
          </Card>
        }
      >
        <CheckoutSuccessContent />
      </Suspense>
    </div>
  );
}
