"use client";

import React, { useState, useCallback } from "react";
import { useAuth } from "@clerk/nextjs";
import { Download, Loader2, AlertCircle } from "lucide-react";
import { withDriveBasePath } from "@/lib/drive-urls";
import { navigateToDownload } from "@/lib/download-navigation";

interface SharedDownloadButtonProps {
  token: string;
  /** Optional URL for the Worker endpoint. Defaults to the local Next.js API route. */
  workerUrl?: string;
}

export function SharedDownloadButton({
  token,
  workerUrl,
}: SharedDownloadButtonProps): React.ReactElement {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { getToken, isLoaded, isSignedIn } = useAuth();

  const handleDownload = useCallback(async () => {
    if (!isLoaded || !isSignedIn) {
      setError("Please sign in to download this file.");
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const convexToken = await getToken({ template: "convex" });
      if (!convexToken) {
        setError("Please sign in again to download this file.");
        return;
      }

      const endpoint = workerUrl
        ? `${workerUrl.replace(/\/$/, "")}/shared/${encodeURIComponent(token)}`
        : withDriveBasePath(`/api/shared/${encodeURIComponent(token)}`);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ convexToken }),
      });

      if (response.status === 401) {
        setError("Your session expired. Please sign in and try again.");
        return;
      }

      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        setError(data.error ?? "Download failed. Please try again.");
        return;
      }

      const payload = (await response.json()) as {
        downloadUrl?: string;
      };
      if (payload.downloadUrl) {
        navigateToDownload(payload.downloadUrl);
        return;
      }

      setError("Download failed. Please try again.");
    } catch (err) {
      console.error("Download error:", err);
      setError("Download failed. Please try again.");
    } finally {
      setIsLoading(false);
    }
  }, [getToken, isLoaded, isSignedIn, token, workerUrl]);

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={handleDownload}
        disabled={isLoading || !isLoaded || !isSignedIn}
        className="w-full px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-800/50 disabled:text-emerald-400/50 text-white rounded-lg font-medium transition-colors flex items-center justify-center gap-2"
        aria-label="Download file"
      >
        {isLoading ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin" />
            Preparing download...
          </>
        ) : (
          <>
            <Download className="w-4 h-4" />
            Download
          </>
        )}
      </button>

      {error && (
        <div className="flex items-center gap-2 text-rose-400 text-sm">
          <AlertCircle className="w-4 h-4" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}
