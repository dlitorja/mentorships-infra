"use client";

export const dynamic = "force-dynamic";

import React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { convexQuery } from "@convex-dev/react-query";
import type { FunctionReturnType } from "convex/server";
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
import { Loader2 } from "lucide-react";

type QueueRow = FunctionReturnType<
  typeof api.firstContactSla.listFirstContactQueue
>[number];

function formatDate(value: number | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function daysAgo(value: number): number {
  return Math.floor((Date.now() - value) / (24 * 60 * 60 * 1000));
}

export default function FirstContactPage(): React.JSX.Element {
  const { data, isLoading, error } = useQuery(
    convexQuery(api.firstContactSla.listFirstContactQueue, {})
  );

  const rows: QueueRow[] = data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">First contact</h1>
        <p className="text-muted-foreground mt-1 max-w-3xl">
          Purchases introduce the student to their instructor in the mentorship
          workspace. If the instructor has not posted within 48 hours they are nudged;
          at 96 hours an admin message is posted in the thread and staff are notified.
        </p>
      </div>

      {isLoading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : error ? (
        <Card>
          <CardContent className="pt-6 text-sm text-destructive">
            Could not load the queue. {error instanceof Error ? error.message : null}
          </CardContent>
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Everyone has been introduced</CardTitle>
            <CardDescription>
              No open mentorship is waiting on an instructor first reply.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <div className="rounded-lg border overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left">
              <tr>
                <th className="px-4 py-3 font-medium">Student</th>
                <th className="px-4 py-3 font-medium">Instructor</th>
                <th className="px-4 py-3 font-medium">Purchased</th>
                <th className="px-4 py-3 font-medium">Nudged</th>
                <th className="px-4 py-3 font-medium">Escalated</th>
                <th className="px-4 py-3 font-medium text-right">Thread</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.followUpId} className="border-t align-top">
                  <td className="px-4 py-3 font-medium">{row.studentName}</td>
                  <td className="px-4 py-3">{row.instructorName}</td>
                  <td className="px-4 py-3">
                    {formatDate(row.kickoffAt)}
                    <div className="text-xs text-muted-foreground">
                      {daysAgo(row.kickoffAt)}d ago
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    {row.nudgedAt ? formatDate(row.nudgedAt) : "—"}
                  </td>
                  <td className="px-4 py-3">
                    {row.escalatedAt ? (
                      <Badge variant="destructive">Admin follow-up posted</Badge>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/admin/workspaces/${row.workspaceId}`}>
                        Open workspace
                      </Link>
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
