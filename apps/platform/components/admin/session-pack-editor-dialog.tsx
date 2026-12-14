"use client";

import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateAdminSessionPack } from "@/lib/queries/api-client";
import {
  dateInputToUtcMillis,
  formatAccessReviewDate,
  toDateInputValue,
} from "@/lib/format-date";

export type EditableSessionPack = {
  id: string;
  instructorName?: string | null;
  totalSessions: number;
  remainingSessions: number;
  /** Epoch millis or ISO string; null when no access-review date is set. */
  expiresAt: number | string | null;
  status?: string;
};

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pack: EditableSessionPack | null;
  studentLabel?: string | null;
  onSaved?: () => void;
};

/**
 * HUC-194 admin pack editor.
 *
 * Edits counts and the access-review date. The date is a date-only value and
 * is sent as YYYY-MM-DD, never a browser-local instant, so the stored UTC
 * midnight cannot drift a day. A reason is required and the server writes an
 * audit row with before/after values.
 */
export function SessionPackEditorDialog({
  open,
  onOpenChange,
  pack,
  studentLabel,
  onSaved,
}: Props) {
  const [total, setTotal] = useState("");
  const [remaining, setRemaining] = useState("");
  const [accessReviewDate, setAccessReviewDate] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || !pack) return;
    setTotal(String(pack.totalSessions));
    setRemaining(String(pack.remainingSessions));
    setAccessReviewDate(toDateInputValue(pack.expiresAt));
    setReason("");
    setError("");
  }, [open, pack]);

  const mutation = useMutation({
    mutationFn: () => {
      if (!pack) throw new Error("No pack selected");

      const totalSessions = Number(total);
      const remainingSessions = Number(remaining);
      if (!Number.isInteger(totalSessions) || totalSessions < 0) {
        throw new Error("Total sessions must be a whole number of 0 or more");
      }
      if (!Number.isInteger(remainingSessions) || remainingSessions < 0) {
        throw new Error("Remaining sessions must be a whole number of 0 or more");
      }
      if (remainingSessions > totalSessions) {
        throw new Error("Remaining sessions cannot exceed total sessions");
      }
      if (accessReviewDate && dateInputToUtcMillis(accessReviewDate) === null) {
        throw new Error("Access review date is not a valid date");
      }
      if (reason.trim().length < 3) {
        throw new Error("Add a reason (at least 3 characters) for the audit log");
      }

      return updateAdminSessionPack(pack.id, {
        totalSessions,
        remainingSessions,
        expiresAt: accessReviewDate || null,
        expectedTotalSessions: pack.totalSessions,
        expectedRemainingSessions: pack.remainingSessions,
        expectedExpiresAt: pack.expiresAt === null
          ? null
          : typeof pack.expiresAt === "number"
            ? pack.expiresAt
            : Date.parse(pack.expiresAt),
        reason: reason.trim(),
      });
    },
    onSuccess: () => {
      toast.success("Session pack updated");
      onSaved?.();
      onOpenChange(false);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Failed to update session pack");
    },
  });

  const saving = mutation.isPending;

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit session pack</DialogTitle>
          <DialogDescription>
            {studentLabel ? `${studentLabel} · ` : ""}
            {pack?.instructorName ? `${pack.instructorName} · ` : ""}
            Change the counts or access-review date. This writes an audit entry.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="pack-total-sessions">Total sessions</Label>
              <Input
                id="pack-total-sessions"
                type="number"
                min="0"
                value={total}
                onChange={(e) => setTotal(e.target.value)}
                disabled={saving}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="pack-remaining-sessions">Sessions remaining</Label>
              <Input
                id="pack-remaining-sessions"
                type="number"
                min="0"
                value={remaining}
                onChange={(e) => setRemaining(e.target.value)}
                disabled={saving}
              />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="pack-access-review">Access review date</Label>
            <Input
              id="pack-access-review"
              type="date"
              value={accessReviewDate}
              onChange={(e) => setAccessReviewDate(e.target.value)}
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground">
              Leave blank for no date. The date is informational: sessions are
              never forfeited at access review. Currently{" "}
              {formatAccessReviewDate(pack?.expiresAt ?? null)}.
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="pack-edit-reason">Reason (required)</Label>
            <Input
              id="pack-edit-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Extending access after student request"
              maxLength={500}
              disabled={saving}
            />
          </div>

          {error && (
            <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
              {error}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={saving}>
            {saving ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Saving…
              </>
            ) : (
              "Save changes"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
