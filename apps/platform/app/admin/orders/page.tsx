"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { ApiFetchError, createAdminRefund, getAdminOrders } from "@/lib/queries/api-client";
import {
  Search,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Copy,
  AlertTriangle,
  Loader2,
  Eye,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";

type Order = {
  id: string;
  userId: string;
  userEmail: string | null;
  userName: string | null;
  status: string;
  provider: string;
  totalAmount: string;
  currency: string;
  productId?: string | null;
  providerOrderId?: string | null;
  providerStatus?: string | null;
  fulfilmentState?: string | null;
  fulfilmentError?: string | null;
  checkoutAttempt?: number | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  failureDebugId?: string | null;
  createdAt: string;
  payments: {
    id: string;
    provider: string;
    providerPaymentId: string;
    amount: string;
    currency: string;
    status: string;
    refundedAmount: string | null;
    providerRefundIds?: string[];
  }[];
  packs?: {
    id: string;
    instructorId: string;
    instructorName: string | null;
    instructorSlug: string | null;
    totalSessions: number;
    remainingSessions: number;
    status: string;
    expiresAt: number | null;
    seatId?: string | null;
    seatStatus?: string | null;
    workspaceId?: string | null;
    workspaceName?: string | null;
    workspaceEndedAt?: number | null;
  }[];
};

function formatCurrency(amount: string, currency: string = "usd"): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency.toUpperCase(),
  }).format(parseFloat(amount));
}

function formatDate(dateString: string): string {
  const date = new Date(dateString);
  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Buyer label for Admin surfaces. A paid order must never read as "Unknown":
 * prefer the resolved Clerk name, then the email, and only then a neutral
 * placeholder. Clerk ids stay out of the headline (see the Clerk ID display
 * convention in AGENTS.md).
 */
function buyerPrimary(order: Pick<Order, "userName" | "userEmail">): string {
  return order.userName || order.userEmail || "Buyer details pending";
}

function buyerSecondary(order: Pick<Order, "userName" | "userEmail">): string | null {
  return order.userName && order.userEmail ? order.userEmail : null;
}

function getStatusBadgeVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "paid":
    case "completed":
      return "default";
    case "pending":
      return "secondary";
    case "refunded":
    case "failed":
      return "destructive";
    default:
      return "outline";
  }
}

/**
 * Stripe dashboard link for a payment intent. The old inline expression dropped
 * the `payments/` segment in production, producing `dashboard.stripe.com/<pi_…>`.
 */
function stripeDashboardUrl(paymentIntentId: string): string {
  const isTest = process.env.NEXT_PUBLIC_VERCEL_ENV !== "production";
  return `https://dashboard.stripe.com/${isTest ? "test/" : ""}payments/${paymentIntentId}`;
}

function copyToClipboard(text: string) {
  navigator.clipboard.writeText(text);
}

/** Amount still refundable on a single payment. */
/**
 * A payment is refundable only once the money actually moved. A `failed` or
 * `pending` payment has a balance on paper but nothing to give back.
 */
function isRefundable(payment: { status: string; amount: string; refundedAmount: string | null }) {
  return payment.status === "completed" && refundableAmount(payment) > 0;
}

function refundableAmount(payment: { amount: string; refundedAmount: string | null }): number {
  const amount = parseFloat(payment.amount) || 0;
  const refunded = parseFloat(payment.refundedAmount || "0") || 0;
  // Money maths in cents avoids 0.1 + 0.2 drift in the cap check.
  return Math.max(0, Math.round((amount - refunded) * 100) / 100);
}

function RefundModal({
  order,
  onClose,
  onRefunded,
}: {
  order: Order;
  onClose: () => void;
  onRefunded: () => void;
}) {
  const refundablePayments = order.payments.filter(isRefundable);
  const [paymentId, setPaymentId] = useState(refundablePayments[0]?.id ?? "");
  const payment = order.payments.find((p) => p.id === paymentId) ?? refundablePayments[0];
  const [refundType, setRefundType] = useState<"full" | "partial">("full");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("Requested by customer");
  const [customReason, setCustomReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // Stable idempotency key for one refund intent. It changes when the inputs
  // change (a new intent) and is kept across retries of the same submission,
  // so a retry after a failed response returns the original provider refund
  // instead of issuing a second one.
  const [requestId, setRequestId] = useState("");
  useEffect(() => {
    setRequestId(
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `refund-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    );
  }, [paymentId, refundType, amount, reason, customReason]);
  const [receipt, setReceipt] = useState<{
    amount: string;
    provider: string;
    providerRefundId: string | null;
    bookingClosedOut: boolean;
    fullRefund: boolean;
  } | null>(null);

  const maxRefund = payment ? refundableAmount(payment) : 0;
  // "Paid" means money that actually moved: failed and pending payments are not
  // part of what can be refunded.
  const totalPaid = order.payments
    .filter((p) => p.status === "completed" || p.status === "refunded")
    .reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
  const totalRefunded = order.payments.reduce(
    (sum, p) => sum + (parseFloat(p.refundedAmount || "0") || 0),
    0
  );
  const partialValue = Number(amount);
  const partialValid =
    refundType === "full" ||
    (Number.isFinite(partialValue) && partialValue > 0 && partialValue <= maxRefund);
  const canSubmit = !!payment && maxRefund > 0 && partialValid && !loading;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payment || !canSubmit) return;
    setLoading(true);
    setError("");

    try {
      const result = await createAdminRefund({
        paymentId: payment.id,
        refundType,
        amount: refundType === "partial" ? amount : undefined,
        reason,
        customReason: reason === "Other" ? customReason : undefined,
        idempotencyKey:
          requestId ||
          (typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `refund-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`),
      });

      setReceipt({
        amount: result.refund?.amount ?? (refundType === "full" ? maxRefund.toFixed(2) : amount),
        provider: result.refund?.provider ?? payment.provider,
        providerRefundId: result.refund?.providerRefundId ?? null,
        bookingClosedOut: Boolean(result.refund?.bookingClosedOut),
        fullRefund: refundType === "full",
      });
      onRefunded();
    } catch (err) {
      if (err instanceof ApiFetchError && typeof err.data === "object" && err.data !== null && "error" in err.data && typeof err.data.error === "string") {
        setError(err.data.error);
      } else {
        setError(err instanceof Error ? err.message : "Failed to process refund");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Process refund</DialogTitle>
          <DialogDescription>
            {buyerPrimary(order)} · order {order.id.slice(0, 8)}…
          </DialogDescription>
        </DialogHeader>

        {receipt ? (
          <div className="space-y-4">
            <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm">
              <p className="font-medium">
                Refunded {formatCurrency(receipt.amount, order.currency)} via {receipt.provider}
              </p>
              <p className="mt-1 font-mono text-xs text-muted-foreground break-all">
                {receipt.providerRefundId
                  ? `refund id: ${receipt.providerRefundId}`
                  : "no provider refund id returned"}
              </p>
            </div>
            <p className="text-xs text-muted-foreground">
              Keep this id for reconciliation with {receipt.provider}.{" "}
              {receipt.bookingClosedOut
                ? "The pack was closed, one seat was returned to the instructor's inventory, the seat reservation was released, and the workspace was ended."
                : receipt.fullRefund
                  ? "The money was refunded. No pack was closed automatically (it may still carry unused sessions, or no pack was linked) — review the student's pack."
                  : "This was a partial refund: the pack, seat, and workspace stay active."}
            </p>
            <DialogFooter>
              <Button onClick={onClose}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="rounded-md border border-border bg-muted/40 p-3 text-sm">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
                <dt className="text-muted-foreground">Paid</dt>
                <dd className="text-right font-medium">
                  {formatCurrency(totalPaid.toFixed(2), order.currency)}
                </dd>
                <dt className="text-muted-foreground">Already refunded</dt>
                <dd className="text-right">
                  {formatCurrency(totalRefunded.toFixed(2), order.currency)}
                </dd>
                <dt className="text-muted-foreground">Refundable now</dt>
                <dd className="text-right font-medium">
                  {formatCurrency(
                    order.payments
                      .filter(isRefundable)
                      .reduce((sum, p) => sum + refundableAmount(p), 0)
                      .toFixed(2),
                    order.currency
                  )}
                </dd>
              </dl>
            </div>

            {order.packs && order.packs.length > 0 && (
              <div className="rounded-md border border-border bg-muted/40 p-3 text-sm">
                <p className="font-medium">What this order provided</p>
                <ul className="mt-1 space-y-1 text-muted-foreground">
                  {order.packs.map((pack) => (
                    <li key={pack.id}>
                      {pack.instructorName ?? "Instructor"} — {pack.totalSessions} sessions in pack,{" "}
                      {pack.remainingSessions} remaining
                      {pack.status !== "active" ? ` (pack ${pack.status})` : ""}
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-muted-foreground">
                  A full refund closes this pack, returns one seat to the instructor&apos;s
                  inventory, releases the seat reservation, and ends the workspace. A partial
                  refund leaves the pack, seat, and workspace active. Already-booked calls are not
                  cancelled automatically.
                </p>
              </div>
            )}

            {order.payments.length > 1 && (
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="refund-payment">
                  Payment
                </label>
                <Select
                  value={paymentId}
                  onValueChange={(value) => {
                    setPaymentId(value);
                    setAmount("");
                    setRefundType("full");
                  }}
                >
                  <SelectTrigger id="refund-payment" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {order.payments.map((p) => (
                      <SelectItem key={p.id} value={p.id} disabled={!isRefundable(p)}>
                        {p.provider} · {formatCurrency(p.amount, p.currency)} ·{" "}
                        {isRefundable(p)
                          ? `${formatCurrency(refundableAmount(p).toFixed(2), p.currency)} refundable`
                          : p.status === "completed"
                            ? "fully refunded"
                            : p.status}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div>
              <span className="text-sm font-medium">Refund type</span>
              <div className="mt-2 flex gap-4">
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="refundType"
                    value="full"
                    checked={refundType === "full"}
                    onChange={() => setRefundType("full")}
                  />
                  Full ({formatCurrency(maxRefund.toFixed(2), order.currency)})
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="refundType"
                    value="partial"
                    checked={refundType === "partial"}
                    onChange={() => setRefundType("partial")}
                  />
                  Partial
                </label>
              </div>
            </div>

            {refundType === "partial" && (
              <div>
                <label className="text-sm font-medium" htmlFor="refund-amount">
                  Amount
                </label>
                <Input
                  id="refund-amount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  max={maxRefund}
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder={`Up to ${maxRefund.toFixed(2)}`}
                  className="mt-1"
                />
                {!partialValid && (
                  <p className="mt-1 text-xs text-destructive">
                    Enter an amount between 0.01 and {formatCurrency(maxRefund.toFixed(2), order.currency)}.
                  </p>
                )}
              </div>
            )}

            <div>
              <label className="text-sm font-medium" htmlFor="refund-reason">
                Reason
              </label>
              <Select value={reason} onValueChange={setReason}>
                <SelectTrigger id="refund-reason" className="w-full mt-1">
                  <SelectValue placeholder="Select reason" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="Duplicate">Duplicate</SelectItem>
                  <SelectItem value="Fraudulent">Fraudulent</SelectItem>
                  <SelectItem value="Requested by customer">Requested by customer</SelectItem>
                  <SelectItem value="Other">Other</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {reason === "Other" && (
              <div>
                <label className="text-sm font-medium" htmlFor="refund-custom-reason">
                  Custom reason
                </label>
                <Input
                  id="refund-custom-reason"
                  value={customReason}
                  onChange={(e) => setCustomReason(e.target.value)}
                  placeholder="Enter reason..."
                  className="mt-1"
                />
              </div>
            )}

            {error && <div className="text-sm text-destructive">{error}</div>}

            <DialogFooter className="gap-2 sm:gap-0">
              <Button type="button" variant="outline" onClick={onClose} disabled={loading}>
                Cancel
              </Button>
              <Button type="submit" disabled={!canSubmit}>
                {loading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Processing...
                  </>
                ) : (
                  `Refund ${formatCurrency(
                    (refundType === "full" ? maxRefund : partialValue || 0).toFixed(2),
                    order.currency
                  )}`
                )}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default function AdminOrdersPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [detailOrder, setDetailOrder] = useState<Order | null>(null);
  const [detailMessage, setDetailMessage] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [resendingConfirmation, setResendingConfirmation] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [resendingPaymentId, setResendingPaymentId] = useState<string | null>(
    null
  );
  const [manualProviderId, setManualProviderId] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attention, setAttention] = useState<
    Array<{
      id: string;
      userId: string;
      provider: string;
      totalAmount: string;
      currency: string;
      fulfilmentState: string | null;
      fulfilmentError: string | null;
      createdAt: number;
    }>
  >([]);

  const fetchAttention = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/orders/needs-attention");
      if (!response.ok) return;
      const body = await response.json().catch(() => ({}));
      setAttention(Array.isArray(body?.items) ? body.items : []);
    } catch {
      // Non-blocking: the table still loads if this probe fails.
    }
  }, []);

  useEffect(() => {
    fetchAttention();
  }, [fetchAttention]);

  // Filtering is server-side: the search must match the whole dataset, not the
  // rows that happen to be on the current page.
  const debouncedSearch = useDebouncedValue(search, 300);

  const pageSize = 20;
  const totalPages = Math.ceil(total / pageSize);

  // Reset the page during render when the effective filters change, so the
  // first request after a search is already page 1. An effect-based reset
  // fetched the old page first, and a slow response could land last and paint
  // the wrong rows (Greptile P1).
  const filtersKey = JSON.stringify([debouncedSearch, statusFilter]);
  const lastFiltersKeyRef = useRef(filtersKey);
  if (lastFiltersKeyRef.current !== filtersKey) {
    lastFiltersKeyRef.current = filtersKey;
    if (page !== 1) setPage(1);
  }

  // Guards against out-of-order responses overwriting newer results.
  const requestIdRef = useRef(0);

  const fetchOrders = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await getAdminOrders({
        status: statusFilter || undefined,
        search: debouncedSearch || undefined,
        page,
        pageSize,
      });
      if (requestId !== requestIdRef.current) return;

      setOrders(data.items);
      setTotal(data.total);
      return data.items;
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      // Failure is not "no orders" — say so, and offer a retry.
      setError(err instanceof Error ? err.message : "Failed to load orders");
      setOrders([]);
      setTotal(0);
      return [] as Order[];
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [page, statusFilter, debouncedSearch]);

  useEffect(() => {
    fetchOrders();
  }, [fetchOrders]);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
  };

  const handleRefunded = () => {
    // Keep the modal open so the admin sees the receipt; it refreshes the list
    // behind it and closes on Done.
    fetchOrders();
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Orders</h1>
        <p className="text-muted-foreground mt-1">
          View and manage orders, process refunds
        </p>
      </div>

      {/* Filters */}
      <Card>
        <CardContent className="pt-6">
          <div className="flex flex-wrap gap-4">
            <form onSubmit={handleSearch} className="flex gap-2 flex-1 max-w-md">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  type="text"
                  placeholder="Search by email or order ID..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="pl-9"
                />
              </div>
              <Button type="submit" variant="secondary">Search</Button>
            </form>

            <Select value={statusFilter || "__all__"} onValueChange={(v) => { setStatusFilter(v === "__all__" ? "" : v); setPage(1); }}>
              <SelectTrigger className="w-[180px]">
                <SelectValue placeholder="All Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">All Status</SelectItem>
                <SelectItem value="paid">Paid</SelectItem>
                <SelectItem value="pending">Pending</SelectItem>
                <SelectItem value="refunded">Refunded</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
              </SelectContent>
            </Select>

            <Button 
              variant="outline" 
              onClick={() => {
                setRefreshing(true);
                fetchOrders().finally(() => setRefreshing(false));
              }}
              disabled={refreshing}
            >
              {refreshing ? "Refreshing..." : "Refresh"}
            </Button>
          </div>
        </CardContent>
      </Card>

      {attention.length > 0 ? (
        <Card className="border-amber-500/40 bg-amber-500/5">
          <CardContent className="pt-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 font-semibold text-amber-300">
                  <AlertTriangle className="h-4 w-4" />
                  {attention.length} paid order{attention.length === 1 ? "" : "s"} need{attention.length === 1 ? "s" : ""} attention
                </div>
                <p className="mt-1 text-xs text-amber-200/80">
                  Paid, but fulfilment has not completed after 10 minutes. Open the
                  order and use Re-send fulfilment to recover it.
                </p>
              </div>
              <Button size="sm" variant="outline" onClick={() => fetchAttention()}>
                Refresh
              </Button>
            </div>
            <ul className="mt-3 space-y-2">
              {attention.slice(0, 5).map((row) => (
                <li
                  key={row.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/20 bg-background/40 px-3 py-2 text-sm"
                >
                  <span className="font-mono text-xs">{row.id}</span>
                  <span className="text-muted-foreground">
                    {row.provider} · {formatCurrency(row.totalAmount, row.currency)}
                  </span>
                  <span className="max-w-[28ch] truncate text-xs text-amber-200/80">
                    {row.fulfilmentError ?? row.fulfilmentState ?? "incomplete"}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSearch(row.id);
                      // The row is paid; a pending/failed filter would hide it.
                      setStatusFilter("paid");
                      setPage(1);
                    }}
                  >
                    Review
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {/* Orders Table */}
      <Card>
        <CardContent className="p-0">
          {error ? (
            <div className="m-4 rounded-md border border-destructive/40 bg-destructive/10 p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-destructive">
                    Couldn&apos;t load orders
                  </p>
                  <p className="text-xs text-destructive/80 mt-1">{error}</p>
                </div>
                <Button size="sm" variant="outline" onClick={() => fetchOrders()}>
                  Retry
                </Button>
              </div>
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center py-12">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
            </div>
          ) : orders.length === 0 ? (
            <div className="text-center py-12">
              {search || statusFilter ? (
                <>
                  <p className="text-muted-foreground mb-2">
                    No orders match these filters
                  </p>
                  <p className="text-sm text-muted-foreground mb-4">
                    {search ? `Search: “${search}”` : null}
                    {search && statusFilter ? " · " : null}
                    {statusFilter ? `Status: ${statusFilter}` : null}
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSearch("");
                      setStatusFilter("");
                      setPage(1);
                    }}
                  >
                    Clear filters
                  </Button>
                </>
              ) : (
                <>
                  <p className="text-muted-foreground mb-2">No orders yet</p>
                  <p className="text-sm text-muted-foreground">
                    Orders will appear when customers make purchases
                  </p>
                </>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b">
                    <th className="text-left py-3 px-4 font-medium">Order ID</th>
                    <th className="text-left py-3 px-4 font-medium">Customer</th>
                    <th className="text-left py-3 px-4 font-medium">Amount</th>
                    <th className="text-left py-3 px-4 font-medium">Status</th>
                    <th className="text-left py-3 px-4 font-medium">Failure</th>
                    <th className="text-left py-3 px-4 font-medium">Provider</th>
                    <th className="text-left py-3 px-4 font-medium">Date</th>
                    <th className="text-left py-3 px-4 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => {
                      const payment = order.payments[0];
                      return (
                        <tr key={order.id} className="border-b hover:bg-muted/30">
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-sm">
                                {order.id.slice(0, 8)}...
                              </span>
                              {order.provider === "paypal" && (
                                <button
                                  onClick={() => copyToClipboard(order.id)}
                                  className="p-1 hover:bg-muted rounded"
                                  title="Copy Order ID"
                                >
                                  <Copy className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="py-3 px-4">
                            <div>{buyerPrimary(order)}</div>
                            {buyerSecondary(order) ? (
                              <div className="text-xs text-muted-foreground">
                                {buyerSecondary(order)}
                              </div>
                            ) : null}
                            {/* What was bought: instructor and sessions left. A
                                refund decision needs to know how much was
                                delivered. */}
                            {order.packs && order.packs.length > 0 && (
                              <div className="mt-0.5 text-xs text-muted-foreground">
                                {order.packs
                                  .map(
                                    (pack) =>
                                      `${pack.instructorName ?? "Instructor"}: ${pack.remainingSessions}/${pack.totalSessions} left${
                                        pack.status !== "active" ? ` (${pack.status})` : ""
                                      }`
                                  )
                                  .join(" · ")}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4">
                            {formatCurrency(order.totalAmount, order.currency)}
                          </td>
                          <td className="py-3 px-4">
                            <Badge variant={getStatusBadgeVariant(order.status)}>
                              {order.status}
                            </Badge>
                          </td>
                          <td className="py-3 px-4">
                            {order.failureCode || order.failureMessage ? (
                              <div className="max-w-[220px]">
                                <Badge variant="destructive">
                                  {order.failureCode ?? "error"}
                                </Badge>
                                {order.failureMessage ? (
                                  <div
                                    className="mt-1 text-xs text-muted-foreground line-clamp-3"
                                    title={order.failureMessage}
                                  >
                                    {order.failureMessage}
                                  </div>
                                ) : null}
                                {order.failureDebugId ? (
                                  <div className="mt-1 text-[10px] font-mono text-muted-foreground/70">
                                    debug: {order.failureDebugId}
                                  </div>
                                ) : null}
                              </div>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-2">
                              <span className="capitalize">{order.provider}</span>
                              {payment && payment.providerPaymentId && (
                                order.provider === "stripe" ? (
                                  <a
                                    href={stripeDashboardUrl(payment.providerPaymentId)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-blue-600 hover:text-blue-800"
                                    title={`View in Stripe ${process.env.NEXT_PUBLIC_VERCEL_ENV === "production" ? "(production)" : "(test)"}`}
                                  >
                                    <ExternalLink className="h-4 w-4" />
                                  </a>
                                ) : order.provider === "paypal" ? (
                                  <a
                                    href="https://www.paypal.com/myaccount/activity/"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-blue-600 hover:text-blue-800"
                                    title="View in PayPal (search by Order ID)"
                                  >
                                    <ExternalLink className="h-4 w-4" />
                                  </a>
                                ) : null
                              )}
                            </div>
                          </td>
                          <td className="py-3 px-4 text-sm">
                            {formatDate(order.createdAt)}
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setDetailOrder(order);
                                  setDetailMessage(null);
                                }}
                              >
                                <Eye className="mr-1 h-3 w-3" />
                                Details
                              </Button>
                              {order.status !== "canceled" &&
                                order.payments.some(isRefundable) && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setSelectedOrder(order)}
                                  >
                                    Refund
                                  </Button>
                                )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            Showing {((page - 1) * pageSize) + 1} to {Math.min(page * pageSize, total)} of {total} orders
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(page - 1)}
              disabled={page === 1}
              aria-label="Previous page"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(page + 1)}
              disabled={page >= totalPages}
              aria-label="Next page"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {/* Refund Modal */}
      {detailOrder && (
        <Dialog open onOpenChange={(open) => !open && setDetailOrder(null)}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Order details</DialogTitle>
              <DialogDescription>
                Provider: {detailOrder.provider} · {detailOrder.status}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">Order ID</div>
                <div className="font-mono text-xs break-all">{detailOrder.id}</div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-xs text-muted-foreground">Buyer</div>
                  <div>{buyerPrimary(detailOrder)}</div>
                  {buyerSecondary(detailOrder) ? (
                    <div className="text-xs text-muted-foreground">
                      {buyerSecondary(detailOrder)}
                    </div>
                  ) : null}
                  {!detailOrder.userName && !detailOrder.userEmail ? (
                    <div className="mt-1 text-[11px] text-muted-foreground">
                      No Convex buyer record yet — use “Repair buyer” below.
                    </div>
                  ) : null}
                  {/* Clerk id stays secondary, per the display convention. */}
                  <div className="mt-1 font-mono text-[10px] text-muted-foreground/70 break-all">
                    {detailOrder.userId}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Amount</div>
                  <div>{formatCurrency(detailOrder.totalAmount, detailOrder.currency)}</div>
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Provider order / session</div>
                <div className="font-mono text-xs break-all">
                  {detailOrder.providerOrderId || "—"}
                </div>
                {detailOrder.providerStatus ? (
                  <div className="text-xs text-muted-foreground">
                    Last provider status: {detailOrder.providerStatus}
                  </div>
                ) : null}
              </div>

              {detailOrder.failureCode || detailOrder.failureMessage ? (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3">
                  <div className="font-medium text-destructive">
                    {detailOrder.failureCode ?? "Provider error"}
                  </div>
                  {detailOrder.failureMessage ? (
                    <p className="mt-1 text-xs text-destructive/90">
                      {detailOrder.failureMessage}
                    </p>
                  ) : null}
                  {detailOrder.failureDebugId ? (
                    <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                      debug: {detailOrder.failureDebugId}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {detailOrder.fulfilmentState ? (
                <div
                  className={`rounded-md border p-3 ${
                    detailOrder.fulfilmentState === "failed"
                      ? "border-amber-500/40 bg-amber-500/10"
                      : "border-border"
                  }`}
                >
                  <div className="text-xs text-muted-foreground">Fulfilment</div>
                  <div className="font-medium">{detailOrder.fulfilmentState}</div>
                  {detailOrder.fulfilmentError ? (
                    <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                      {detailOrder.fulfilmentError}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div>
                <div className="text-xs text-muted-foreground">Payments</div>
                {detailOrder.payments.length === 0 ? (
                  <div className="text-muted-foreground">None recorded</div>
                ) : (
                  <ul className="space-y-1">
                    {detailOrder.payments.map((payment) => (
                      <li key={payment.id} className="font-mono text-xs break-all">
                        {payment.provider} · {payment.providerPaymentId} ·{" "}
                        {payment.status}
                        {payment.refundedAmount
                          ? ` · refunded ${payment.refundedAmount}`
                          : ""}
                        {Number(payment.refundedAmount ?? 0) > 0 ? (
                          <button
                            type="button"
                            className="ml-2 font-sans text-blue-600 hover:underline disabled:opacity-50"
                            disabled={resendingPaymentId === payment.id}
                            onClick={async () => {
                              if (!detailOrder) return;
                              if (
                                !window.confirm(
                                  `Re-send the refund receipt for ${formatCurrency(
                                    payment.refundedAmount ?? "0",
                                    detailOrder.currency
                                  )} to the buyer?`
                                )
                              ) {
                                return;
                              }
                              setResendingPaymentId(payment.id);
                              setDetailMessage(null);
                              try {
                                const response = await fetch(
                                  `/api/admin/orders/${detailOrder.id}/refunds/resend`,
                                  {
                                    method: "POST",
                                    headers: {
                                      "Content-Type": "application/json",
                                    },
                                    body: JSON.stringify({ paymentId: payment.id }),
                                  }
                                );
                                const body = await response
                                  .json()
                                  .catch(() => ({}));
                                setDetailMessage(
                                  response.ok
                                    ? "Refund receipt re-sent."
                                    : (body.error ??
                                        "Could not re-send the receipt")
                                );
                              } catch {
                                setDetailMessage("Could not re-send the receipt");
                              } finally {
                                setResendingPaymentId(null);
                              }
                            }}
                          >
                            {resendingPaymentId === payment.id
                              ? "Sending…"
                              : "Re-send refund receipt"}
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <div className="text-xs text-muted-foreground">Entitlement</div>
                {!detailOrder.packs || detailOrder.packs.length === 0 ? (
                  <div className="text-muted-foreground">No pack created</div>
                ) : (
                  <ul className="space-y-1">
                    {detailOrder.packs.map((pack) => (
                      <li key={pack.id}>
                        {pack.instructorName ?? "Instructor"}:{" "}
                        {pack.remainingSessions}/{pack.totalSessions} · {pack.status}
                        {pack.seatStatus ? (
                          <span className="text-muted-foreground">
                            {" "}· seat {pack.seatStatus}
                          </span>
                        ) : null}
                        {pack.workspaceId ? (
                          <span className="ml-2">
                            <a
                              className="text-blue-600 hover:underline"
                              href={`/admin/workspaces/${pack.workspaceId}`}
                            >
                              Workspace
                            </a>
                            {pack.workspaceEndedAt ? (
                              <span className="text-muted-foreground">
                                {" "}· ended{" "}
                                {new Date(pack.workspaceEndedAt).toLocaleDateString()}
                              </span>
                            ) : (
                              <span className="text-muted-foreground"> · active</span>
                            )}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {(detailOrder.status === "pending" ||
                detailOrder.status === "failed") &&
              !detailOrder.providerOrderId ? (
                <div>
                  <div className="text-xs text-muted-foreground">
                    Provider order id (paste from the PayPal/Stripe dashboard)
                  </div>
                  <input
                    className="mt-1 w-full rounded-md border px-2 py-1 font-mono text-xs"
                    value={manualProviderId}
                    onChange={(event) => setManualProviderId(event.target.value)}
                    placeholder={
                      detailOrder.provider === "paypal"
                        ? "PayPal order id"
                        : "Stripe checkout session id"
                    }
                  />
                </div>
              ) : null}

              {detailMessage ? (
                <p className="text-xs text-muted-foreground">{detailMessage}</p>
              ) : null}
            </div>
            <DialogFooter>
              {detailOrder.status === "paid" ? (
                <Button
                  variant="outline"
                  disabled={resendingConfirmation || reconciling}
                  onClick={async () => {
                    setResendingConfirmation(true);
                    setDetailMessage(null);
                    try {
                      const response = await fetch(
                        `/api/admin/orders/${detailOrder.id}/resend-confirmation`,
                        { method: "POST" }
                      );
                      const body = await response.json().catch(() => ({}));
                      setDetailMessage(
                        response.ok
                          ? "Confirmation re-sent with a fresh sign-in link."
                          : body.error ?? "Could not re-send the confirmation"
                      );
                    } catch {
                      setDetailMessage("Could not re-send the confirmation");
                    } finally {
                      setResendingConfirmation(false);
                    }
                  }}
                >
                  {resendingConfirmation
                    ? "Sending…"
                    : "Re-send confirmation"}
                </Button>
              ) : null}
              {detailOrder.status === "pending" ||
              detailOrder.status === "paid" ||
              detailOrder.status === "failed" ? (
                <Button
                  variant="secondary"
                  disabled={
                    reconciling ||
                    (detailOrder.status !== "paid" &&
                      !detailOrder.providerOrderId &&
                      !manualProviderId.trim())
                  }
                  onClick={async () => {
                    setReconciling(true);
                    setDetailMessage(null);
                    try {
                      const response = await fetch(
                        `/api/admin/orders/${detailOrder.id}/reconcile`,
                        {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            providerOrderId:
                              detailOrder.providerOrderId ??
                              manualProviderId.trim() ??
                              undefined,
                            // Paid orders are the recovery case: without this
                            // the route only reports state instead of re-running.
                            force: true,
                          }),
                        }
                      );
                      const body = await response.json().catch(() => ({}));
                      if (!response.ok) {
                        setDetailMessage(body.error ?? "Could not re-send fulfilment");
                      } else if (body.alreadyFulfilled) {
                        // Paid order: the worker exits before re-running, so
                        // this path only repairs the buyer and re-checks the
                        // entitlement.
                        setDetailMessage(
                          body.warning
                            ? body.warning
                            : body.buyerRepaired
                              ? "Buyer record repaired. The order was already fulfilled."
                              : "Already fulfilled."
                        );
                        const currentId = detailOrder.id;
                        const items = await fetchOrders();
                        const updated = items?.find((row) => row.id === currentId);
                        if (updated) {
                          setDetailOrder((current) =>
                            current && current.id === currentId ? updated : current
                          );
                        }
                      } else if (body.fulfilled) {
                        setDetailMessage(
                          "Fulfilled. The pack and workspace are now linked."
                        );
                        const currentId = detailOrder.id;
                        const items = await fetchOrders();
                        const updated = items?.find((row) => row.id === currentId);
                        if (updated) {
                          setDetailOrder((current) =>
                            current && current.id === currentId ? updated : current
                          );
                        }
                      } else if (body.warning) {
                        setDetailMessage(body.warning);
                        const currentId = detailOrder.id;
                        const items = await fetchOrders();
                        const updated = items?.find((row) => row.id === currentId);
                        if (updated) {
                          setDetailOrder((current) =>
                            current && current.id === currentId ? updated : current
                          );
                        }
                      } else {
                        setDetailMessage(
                          body.alreadyFulfilled
                            ? "Already fulfilled."
                            : "Fulfilment re-sent. Refresh in a moment."
                        );
                      }
                    } catch {
                      setDetailMessage("Could not re-send fulfilment");
                    } finally {
                      setReconciling(false);
                    }
                  }}
                >
                  {reconciling ? "Working…" : "Re-send fulfilment"}
                </Button>
              ) : null}
              {detailOrder.status === "pending" ? (
                <Button
                  variant="outline"
                  disabled={canceling || reconciling}
                  onClick={async () => {
                    if (
                      !window.confirm(
                        "Cancel this pending order? It has not been paid. This cannot be undone."
                      )
                    ) {
                      return;
                    }
                    setCanceling(true);
                    setDetailMessage(null);
                    try {
                      const response = await fetch(
                        `/api/admin/orders/${detailOrder.id}/cancel`,
                        { method: "POST" }
                      );
                      const body = await response.json().catch(() => ({}));
                      if (!response.ok) {
                        setDetailMessage(body.error ?? "Could not cancel the order");
                      } else {
                        setDetailMessage("Order canceled.");
                        const currentId = detailOrder.id;
                        // The list is filtered by status, so the canceled row
                        // may vanish from it; update the open details directly
                        // instead of relying on `fetchOrders`.
                        setDetailOrder((current) =>
                          current && current.id === currentId
                            ? { ...current, status: "canceled" }
                            : current
                        );
                        await fetchOrders();
                      }
                    } catch {
                      setDetailMessage("Could not cancel the order");
                    } finally {
                      setCanceling(false);
                    }
                  }}
                >
                  {canceling ? "Canceling…" : "Cancel order"}
                </Button>
              ) : null}
              <Button variant="outline" onClick={() => setDetailOrder(null)}>
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {selectedOrder && (
        <RefundModal
          order={selectedOrder}
          onClose={() => setSelectedOrder(null)}
          onRefunded={handleRefunded}
        />
      )}
    </div>
  );
}
