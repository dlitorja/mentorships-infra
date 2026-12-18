"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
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

  const eventsQuery = convexQuery(
    api.neetocal.listWebhookEventsForAdmin,
    status === "all" ? { limit: 50 } : { status, limit: 50 }
  );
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

  const events = data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">NeetoCal webhooks</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            P1 scaffold ledger. Deliveries are verified and recorded only; this
            page never creates or edits a session. Requeue returns a
            quarantined/failed delivery to <code>received</code> for the later
            mapper.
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
          <div className="flex flex-wrap gap-2">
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
                    <th className="px-3 py-2 font-medium">Detail</th>
                    <th className="px-3 py-2 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <tr key={event.id} className="border-t align-top">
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
                        {event.status === "quarantined" ||
                        event.status === "failed" ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={requeueMutation.isPending}
                            onClick={() => {
                              if (
                                !window.confirm(
                                  "Requeue this delivery? It will return to received for the later mapper. No session is created now."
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
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                    </tr>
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
