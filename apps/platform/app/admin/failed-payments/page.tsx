"use client";

import React, { useState } from "react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Loader2, Inbox, Mail, X } from "lucide-react";
import {
  useFailedPayments,
  type FailedPayment,
  type FailedPaymentStatus,
} from "@/lib/queries/convex/use-failed-payments";

const STATUS_TABS: Array<{ value: FailedPaymentStatus; label: string }> = [
  { value: "draft", label: "Drafts" },
  { value: "sending", label: "Sending" },
  { value: "sent", label: "Sent" },
  { value: "dismissed", label: "Dismissed" },
];

function formatDateTime(ms: number | undefined): string {
  if (!ms) return "-";
  return new Date(ms).toLocaleString();
}

function formatAmount(amountDue: number, currency: string): string {
  const amount = (amountDue / 100).toFixed(2);
  if (currency.toLowerCase() === "usd") return `$${amount}`;
  return `${amount} ${currency.toUpperCase()}`;
}

export default function AdminFailedPaymentsPage(): React.JSX.Element {
  const [status, setStatus] = useState<FailedPaymentStatus>("draft");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [payerEmail, setPayerEmail] = useState("");
  const [busy, setBusy] = useState<"save" | "send" | "dismiss" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const { data, isLoading, error, refetch } = useFailedPayments(status);
  const items = data ?? [];

  function open(row: FailedPayment): void {
    setExpandedId(row._id);
    setSubject(row.draftSubject);
    setBody(row.draftBody);
    setPayerEmail(row.payerEmail ?? "");
    setMessage(null);
  }

  function close(): void {
    setExpandedId(null);
    setSubject("");
    setBody("");
    setPayerEmail("");
    setMessage(null);
  }

  async function call(
    id: string,
    action: "save" | "send" | "dismiss",
    saveFirst = true
  ): Promise<void> {
    setBusy(action);
    setMessage(null);
    try {
      if (action === "send" && saveFirst) {
        // Persist what is on screen before sending. Otherwise Send emails the
        // last saved copy and silently drops the visible edits.
        const saveRes = await fetch(`/api/admin/failed-payments/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            draftSubject: subject,
            draftBody: body,
            payerEmail: payerEmail.trim() || undefined,
          }),
        });
        const saveJson = await saveRes.json().catch(() => ({}));
        if (!saveRes.ok) {
          setMessage(saveJson.error ?? "Could not save the draft");
          return;
        }
      }

      const url =
        action === "save"
          ? `/api/admin/failed-payments/${id}`
          : `/api/admin/failed-payments/${id}/${action}`;
      const res = await fetch(url, {
        method: action === "save" ? "PATCH" : "POST",
        headers: action === "save" ? { "Content-Type": "application/json" } : undefined,
        body:
          action === "save"
            ? JSON.stringify({
                draftSubject: subject,
                draftBody: body,
                payerEmail: payerEmail.trim() || undefined,
              })
            : undefined,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(json.error ?? "Request failed");
        return;
      }
      if (action === "send") {
        close();
        setMessage(
          json.alreadySent
            ? "This draft was already sent."
            : `Sent via Resend${json.resendMessageId ? ` (${json.resendMessageId})` : ""}.`
        );
      } else if (action === "dismiss") {
        close();
        setMessage("Draft dismissed.");
      } else {
        setMessage("Draft saved.");
      }
      await refetch();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Failed payments</h1>
        <p className="text-sm text-muted-foreground">
          Kajabi subscription payment failures. Review and edit the draft, then
          send it yourself. Nothing is emailed automatically.
        </p>
      </div>

      <div className="flex gap-2">
        {STATUS_TABS.map((tab) => (
          <Button
            key={tab.value}
            size="sm"
            variant={status === tab.value ? "default" : "outline"}
            onClick={() => {
              setStatus(tab.value);
              close();
            }}
          >
            {tab.label}
          </Button>
        ))}
      </div>

      {message ? (
        <p className="text-sm text-muted-foreground">{message}</p>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Inbox className="h-4 w-4" />
            {STATUS_TABS.find((tab) => tab.value === status)?.label}
          </CardTitle>
          <CardDescription>
            Each row is one Stripe invoice. Editing and sending is admin only.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading
            </div>
          ) : error ? (
            <p className="text-sm text-destructive">{error.message}</p>
          ) : items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No {status} failed payments.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="p-2">Failed</th>
                    <th className="p-2">Payer</th>
                    <th className="p-2">Offer</th>
                    <th className="p-2">Amount</th>
                    <th className="p-2">Reason</th>
                    <th className="p-2">Attempt</th>
                    <th className="p-2">Next retry</th>
                    <th className="p-2" />
                  </tr>
                </thead>
                <tbody>
                  {items.map((row) => (
                    <React.Fragment key={row._id}>
                      <tr className="border-b align-top last:border-0">
                        <td className="whitespace-nowrap p-2 text-muted-foreground">
                          {formatDateTime(row.createdAt)}
                        </td>
                        <td className="p-2">
                          <div className="font-medium">
                            {row.payerName || "Unnamed payer"}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {row.payerEmail || "No email found"}
                          </div>
                        </td>
                        <td className="p-2">{row.offerName ?? "Mentorship"}</td>
                        <td className="whitespace-nowrap p-2">
                          {formatAmount(row.amountDue, row.currency)}
                        </td>
                        <td className="p-2">
                          {row.failureMessage ?? row.failureCode ?? "-"}
                          {row.cardBrand && row.cardLast4 ? (
                            <div className="text-xs text-muted-foreground">
                              {row.cardBrand} ending {row.cardLast4}
                            </div>
                          ) : null}
                        </td>
                        <td className="p-2">{row.attemptCount ?? "-"}</td>
                        <td className="whitespace-nowrap p-2 text-muted-foreground">
                          {row.nextPaymentAttempt
                            ? new Date(row.nextPaymentAttempt * 1000).toLocaleDateString()
                            : "-"}
                        </td>
                        <td className="p-2 text-right">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              expandedId === row._id ? close() : open(row)
                            }
                          >
                            {expandedId === row._id ? "Close" : "Open"}
                          </Button>
                        </td>
                      </tr>
                      {expandedId === row._id ? (
                        <tr className="border-b last:border-0">
                          <td colSpan={8} className="bg-muted/30 p-4">
                            <div className="space-y-3">
                              <div>
                                <div className="text-xs text-muted-foreground">
                                  Invoice
                                </div>
                                <div className="font-mono text-xs">
                                  {row.invoiceNumber ?? row.invoiceId}
                                </div>
                                {row.hostedInvoiceUrl ? (
                                  <a
                                    className="text-xs underline"
                                    href={row.hostedInvoiceUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    Open hosted invoice
                                  </a>
                                ) : null}
                              </div>

                              <label className="block space-y-1">
                                <span className="text-xs text-muted-foreground">
                                  Recipient email
                                </span>
                                <input
                                  type="email"
                                  className="w-full rounded-md border bg-background p-2 text-sm"
                                  value={payerEmail}
                                  placeholder="payer@example.com"
                                  disabled={row.status !== "draft"}
                                  onChange={(event) =>
                                    setPayerEmail(event.target.value)
                                  }
                                />
                              </label>

                              <label className="block space-y-1">
                                <span className="text-xs text-muted-foreground">
                                  Subject
                                </span>
                                <input
                                  className="w-full rounded-md border bg-background p-2 text-sm"
                                  value={subject}
                                  disabled={row.status !== "draft"}
                                  onChange={(event) => setSubject(event.target.value)}
                                />
                              </label>

                              <label className="block space-y-1">
                                <span className="text-xs text-muted-foreground">
                                  Body
                                </span>
                                <textarea
                                  className="min-h-[160px] w-full rounded-md border bg-background p-2 text-sm"
                                  value={body}
                                  disabled={row.status !== "draft"}
                                  onChange={(event) => setBody(event.target.value)}
                                />
                              </label>

                              {row.status === "draft" ? (
                                <div className="flex flex-wrap gap-2">
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={busy !== null}
                                    onClick={() => void call(row._id, "save")}
                                  >
                                    {busy === "save" ? (
                                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                    ) : null}
                                    Save draft
                                  </Button>
                                  <Button
                                    size="sm"
                                    disabled={
                                      busy !== null || !payerEmail.trim()
                                    }
                                    onClick={() => void call(row._id, "send")}
                                  >
                                    {busy === "send" ? (
                                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                    ) : (
                                      <Mail className="mr-2 h-4 w-4" />
                                    )}
                                    Send to {payerEmail.trim() || "payer"}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={busy !== null}
                                    onClick={() => void call(row._id, "dismiss")}
                                  >
                                    <X className="mr-2 h-4 w-4" />
                                    Dismiss
                                  </Button>
                                </div>
                              ) : row.status === "sending" ? (
                                <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                                  <Badge variant="outline">sending</Badge>
                                  <span>
                                    Send in progress, or the outcome was not
                                    recorded. Retry after two minutes; the Resend
                                    key prevents a duplicate.
                                  </span>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={busy !== null || !row.payerEmail}
                                    onClick={() => void call(row._id, "send", false)}
                                  >
                                    {busy === "send" ? (
                                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                    ) : (
                                      <Mail className="mr-2 h-4 w-4" />
                                    )}
                                    Retry send
                                  </Button>
                                </div>
                              ) : (
                                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                  <Badge variant="outline">{row.status}</Badge>
                                  {row.sentAt
                                    ? `Sent ${formatDateTime(row.sentAt)}`
                                    : null}
                                  {row.resendMessageId ? (
                                    <span className="font-mono text-xs">
                                      {row.resendMessageId}
                                    </span>
                                  ) : null}
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
