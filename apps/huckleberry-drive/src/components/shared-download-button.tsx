"use client";

import React, { useState, useCallback, useRef } from "react";
import { Turnstile, type TurnstileInstance } from "@marsidev/react-turnstile";
import { useAuth } from "@clerk/nextjs";
import { Download, Loader2, AlertCircle } from "lucide-react";
import { withDriveBasePath } from "@/lib/drive-urls";

interface SharedDownloadButtonProps {
  token: string;
  siteKey: string;
  /** Optional URL for the Worker endpoint. Defaults to the local Next.js API route. */
  workerUrl?: string;
}

export function SharedDownloadButton({
  token,
  siteKey,
  workerUrl,
}: SharedDownloadButtonProps): React.ReactElement {
  const turnstileRef = useRef<TurnstileInstance>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { getToken } = useAuth();

  const handleDownload = useCallback(async () => {
    if (!turnstileToken) {
      setError("Please complete the security challenge first.");
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const convexToken = await getToken({ template: "convex" });
      const endpoint = workerUrl
        ? `${workerUrl.replace(/\/$/, "")}/shared/${encodeURIComponent(token)}`
        : withDriveBasePath(`/api/shared/${encodeURIComponent(token)}`);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ turnstileToken, convexToken }),
      });

      if (response.status === 401) {
        setError("Security challenge failed. Please refresh and try again.");
        setTurnstileToken(null);
        turnstileRef.current?.reset();
        return;
      }

      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        setError(data.error ?? "Download failed. Please try again.");
        setTurnstileToken(null);
        turnstileRef.current?.reset();
        return;
      }

      const payload = (await response.json()) as {
        downloadUrl?: string;
      };
      if (payload.downloadUrl) {
        window.location.href = payload.downloadUrl;
        return;
      }

      setError("Download failed. Please try again.");
      setTurnstileToken(null);
      turnstileRef.current?.reset();
    } catch (err) {
      console.error("Download error:", err);
      setError("Download failed. Please try again.");
      setTurnstileToken(null);
      turnstileRef.current?.reset();
    } finally {
      setIsLoading(false);
    }
  }, [turnstileToken, token, getToken, workerUrl]);

  return (
    <div className="space-y-3">
      <Turnstile
        ref={turnstileRef}
        siteKey={siteKey}
        onSuccess={setTurnstileToken}
        onError={() => {
          setTurnstileToken(null);
          setError("Security challenge failed. Please try again.");
        }}
        onExpire={() => {
          setTurnstileToken(null);
          setError("Security challenge expired. Please complete it again.");
        }}
        options={{
          action: "share-download",
          theme: "dark",
        }}
      />

      <button
        type="button"
        onClick={handleDownload}
        disabled={isLoading || !turnstileToken}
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
