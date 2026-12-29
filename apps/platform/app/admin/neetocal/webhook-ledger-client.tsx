"use client";

import { Fragment, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Loader2, RefreshCw, RotateCcw } from "lucide-react";

type StatusFilter = "all" | "received" | "processed" | "quarantined" | "failed";

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "quarantined", label: "Quarantined" },
  { value: "failed", label: "Failed" },
  { value: "received", label: "Received" },
  { value: "processed", label: "Processed" },
];

const REASON_FILTERS = [
  { value: "all", label: "All reasons" },
  { value: "missing_correlation", label: "Missing correlation" },
  { value: "unknown_booking_sid", label: "Unknown booking SID" },
  { value: "ambiguous_correlation", label: "Ambiguous correlation" },
  { value: "conflicting_booking_time", label: "Conflicting booking time" },
  { value: "unmapped_host", label: "Unmapped host" },
  { value: "unmapped_link", label: "Unmapped link" },
  { value: "unexpected_payment_event", label: "Unexpected payment event" },
  { value: "unrecognized_shape", label: "Unrecognized shape" },
  { value: "stale_or_out_of_order_event", label: "Stale / out of order" },
  { value: "vendor_error", label: "Vendor error" },
  { value: "internal_error", label: "Internal error" },
] as const;

type ReasonFilter = (typeof REASON_FILTERS)[number]["value"];

function formatTimestamp(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function statusVariant(
  status: string
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "processed":
      return "default";
    case "quarantined":
      return "destructive";
    case "failed":
      return "destructive";
    default:
      return "secondary";
  }
}

export default function NeetoCalWebhookLedgerClient(): React.JSX.Element {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<StatusFilter>("all");
  const [reason, setReason] = useState<ReasonFilter>("all");
  const [mappingEventId, setMappingEventId] = useState<string | null>(null);
  const [mapSessionId, setMapSessionId] = useState("");
  const [mapReason, setMapReason] = useState("");

  const eventsQuery = convexQuery(api.neetocal.listWebhookEventsForAdmin, {
    ...(status === "all" ? {} : { status }),
    ...(reason === "all" ? {} : { quarantineReasonCode: reason }),
    limit: 50,
  });
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    ...eventsQuery,
    refetchInterval: 30_000,
  });

  const requeueMutation = useMutation({
    mutationFn: useConvexMutation(api.neetocal.requeueWebhookEventForAdmin),
    onSuccess: () => {
      toast.success("Event requeued for processing");
      queryClient.invalidateQueries({ queryKey: eventsQuery.queryKey });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to requeue event");
    },
  });

  const manualMapMutation = useMutation({
    mutationFn: useConvexMutation(api.neetocal.manualMapWebhookEventForAdmin),
    onSuccess: () => {
      toast.success("Quarantined event manually mapped to existing session");
      setMappingEventId(null);
      setMapSessionId("");
      setMapReason("");
      queryClient.invalidateQueries({ queryKey: eventsQuery.queryKey });
    },
    onError: (err) => {
      toast.error(
        err instanceof Error ? err.message : "Failed to map quarantined event"
      );
    },
  });

  const events = data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">NeetoCal webhooks</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Quarantine/mapping guardrail ledger. Deliveries never create
            sessions or bookings. Quarantined/failed rows can be requeued to{" "}
            <code>received</code> or manually mapped to an existing session
            only (reason required + audited).
          </p>
        </div>
        <Button
          variant="outline"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          {isFetching ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="mr-2 h-4 w-4" />
          )}
          Refresh
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Delivery log</CardTitle>
          <CardDescription>
            Raw payloads are not shown. They are purged 30 days after receipt;
            the body hash remains for idempotency.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {STATUS_FILTERS.map((filter) => (
              <Button
                key={filter.value}
                size="sm"
                variant={status === filter.value ? "default" : "outline"}
                onClick={() => setStatus(filter.value)}
              >
                {filter.label}
              </Button>
            ))}
            <select
              aria-label="Filter by quarantine reason"
              className="h-8 rounded-md border border-input bg-background px-2 text-sm"
              value={reason}
              onChange={(changeEvent) =>
                setReason(changeEvent.target.value as ReasonFilter)
              }
            >
              {REASON_FILTERS.map((filter) => (
                <option key={filter.value} value={filter.value}>
                  {filter.label}
                </option>
              ))}
            </select>
          </div>

          {isLoading ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading deliveries…
            </div>
          ) : error ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm">
              <p className="font-medium text-destructive">
                Could not load the delivery log
              </p>
              <p className="mt-1 text-xs text-destructive/80">
                {error instanceof Error ? error.message : "The request failed."}
              </p>
              <Button
                size="sm"
                variant="outline"
                className="mt-3"
                onClick={() => void refetch()}
              >
                Retry
              </Button>
            </div>
          ) : events.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              No deliveries in this view. Send a signed test event with the
              HUC-209 smoke script.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-left">
                  <tr>
                    <th className="px-3 py-2 font-medium">Received</th>
                    <th className="px-3 py-2 font-medium">Type</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Booking SID</th>
                    <th className="px-3 py-2 font-medium">Reason</th>
                    <th className="px-3 py-2 font-medium">Mapping</th>
                    <th className="px-3 py-2 font-medium">Detail</th>
                    <th className="px-3 py-2 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <Fragment key={event.id}>
                      <tr className="border-t align-top">
                        <td className="px-3 py-2 whitespace-nowrap">
                          {formatTimestamp(event.receivedAt)}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs">
                          {event.type}
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant={statusVariant(event.status)}>
                            {event.status}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 font-mono text-xs">
                          {event.bookingSid ?? "—"}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs">
                          {event.quarantineReasonCode ?? "—"}
                        </td>
                        <td className="max-w-xs px-3 py-2 font-mono text-xs">
                          {event.mappingSessionId ? (
                            <>
                              <span className="text-muted-foreground">
                                {event.mappingSource === "admin_manual"
                                  ? "manual"
                                  : "rule"}
                                :{" "}
                              </span>
                              {event.mappingSessionId}
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="max-w-md px-3 py-2 text-xs text-muted-foreground">
                          {event.error ?? "—"}
                          {event.rawPayloadPurgedAt ? (
                            <div className="mt-1">
                              Payload purged{" "}
                              {formatTimestamp(event.rawPayloadPurgedAt)}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <div className="flex flex-col items-end gap-2">
                            {event.status === "quarantined" ||
                            event.status === "failed" ? (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={requeueMutation.isPending}
                                onClick={() => {
                                  if (
                                    !window.confirm(
                                      "Requeue this delivery? It will return to received. No session is created now."
                                    )
                                  ) {
                                    return;
                                  }
                                  requeueMutation.mutate({
                                    id: event.id,
                                    note: "Requeued from admin NeetoCal webhook log",
                                  });
                                }}
                              >
                                <RotateCcw className="mr-1 h-3.5 w-3.5" />
                                Requeue
                              </Button>
                            ) : null}
                            {event.status === "quarantined" ? (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setMappingEventId(
                                    mappingEventId === event.id ? null : event.id
                                  );
                                  setMapSessionId("");
                                  setMapReason("");
                                }}
                              >
                                Manual map
                              </Button>
                            ) : null}
                            {event.status !== "quarantined" &&
                            event.status !== "failed" ? (
                              <span className="text-xs text-muted-foreground">
                                —
                              </span>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                      {mappingEventId === event.id ? (
                        <tr className="border-t bg-muted/30">
                          <td colSpan={8} className="px-3 py-3">
                            <form
                              className="flex flex-wrap items-end gap-2"
                              onSubmit={(submitEvent) => {
                                submitEvent.preventDefault();
                                const trimmedSessionId = mapSessionId.trim();
                                const trimmedReason = mapReason.trim();
                                if (!trimmedSessionId || !trimmedReason) return;
                                if (
                                  !window.confirm(
                                    "Map this quarantined delivery to the existing session? No session or booking will be created."
                                  )
                                ) {
                                  return;
                                }
                                manualMapMutation.mutate({
                                  id: event.id,
                                  sessionId: trimmedSessionId as Id<"sessions">,
                                  reason: trimmedReason,
                                });
                              }}
                            >
                              <label className="flex flex-col gap-1 text-xs">
                                Existing session ID
                                <input
                                  className="h-8 w-72 rounded-md border border-input bg-background px-2 font-mono text-xs"
                                  value={mapSessionId}
                                  onChange={(changeEvent) =>
                                    setMapSessionId(changeEvent.target.value)
                                  }
                                  placeholder="Existing sessions row ID only"
                                  required
                                />
                              </label>
                              <label className="flex flex-col gap-1 text-xs">
                                Reason (required)
                                <input
                                  className="h-8 w-72 rounded-md border border-input bg-background px-2 text-xs"
                                  value={mapReason}
                                  onChange={(changeEvent) =>
                                    setMapReason(changeEvent.target.value)
                                  }
                                  placeholder="Why this existing session is the match"
                                  required
                                />
                              </label>
                              <Button
                                size="sm"
                                type="submit"
                                disabled={
                                  manualMapMutation.isPending ||
                                  !mapSessionId.trim() ||
                                  !mapReason.trim()
                                }
                              >
                                Map to existing session
                              </Button>
                              <Button
                                size="sm"
                                type="button"
                                variant="outline"
                                onClick={() => setMappingEventId(null)}
                              >
                                Cancel
                              </Button>
                            </form>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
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
