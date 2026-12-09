"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { captureClientException } from "@/lib/posthog-client";

export default function AdminError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    captureClientException(error);
  }, [error]);

  return (
    <div className="flex flex-col items-center justify-center min-h-[400px] space-y-4">
      <div className="text-muted-foreground">
        {error?.message || "Failed to load admin data. Please try again."}
      </div>
      <Button variant="outline" onClick={reset}>
        Refresh Page
      </Button>
    </div>
  );
}
