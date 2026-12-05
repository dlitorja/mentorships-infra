"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

type State = "idle" | "sending" | "sent" | "error";

/**
 * Fires one real ops alert through the same record → Discord → mark-delivered
 * path as production incidents, so the operator can verify delivery on demand.
 */
export function SendTestAlertButton(): React.JSX.Element {
  const router = useRouter();
  const [state, setState] = useState<State>("idle");
  const [message, setMessage] = useState<string | null>(null);

  async function send(): Promise<void> {
    setState("sending");
    setMessage(null);
    try {
      const response = await fetch("/api/admin/ops-alerts/test", {
        method: "POST",
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok && body?.sent === true) {
        setState("sent");
        setMessage("Test alert delivered.");
        return;
      }
      setState("error");
      setMessage(
        body?.reason
          ? `Delivery failed: ${body.reason}`
          : body?.error ?? "Test alert failed."
      );
    } catch {
      setState("error");
      setMessage("Test alert failed.");
    } finally {
      // The Operations card is a server component; refresh its summary so the
      // new alert/delivery result appears without a manual page reload.
      router.refresh();
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        onClick={send}
        disabled={state === "sending"}
      >
        {state === "sending" ? "Sending…" : "Send test alert"}
      </Button>
      {message ? (
        <span
          className={
            state === "sent"
              ? "text-xs text-emerald-600 dark:text-emerald-400"
              : "text-xs text-destructive"
          }
        >
          {message}
        </span>
      ) : null}
    </div>
  );
}
