"use client";

import React, { useState, useCallback, useRef, useEffect } from "react";
import { useDropzone, type FileRejection } from "react-dropzone";
import { Turnstile, type TurnstileInstance } from "@marsidev/react-turnstile";
import {
  Upload,
  X,
  Pause,
  Play,
  AlertCircle,
  Film,
  RefreshCw,
} from "lucide-react";
import { initiateUpload, completeUpload, abortUpload, ApiError } from "@/lib/api";
import { MAX_MULTIPART_UPLOAD_BYTES } from "@mentorships/storage";
import {
  TurnstileChallengeManager,
  isTurnstileTokenFresh,
  describeTurnstileServerFailure,
  type TurnstileChallengeToken,
} from "@/lib/turnstile-retry";

const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "";

const ACCEPTED_VIDEO_TYPES = {
  "video/mp4": [".mp4"],
  "video/quicktime": [".mov"],
  "video/x-msvideo": [".avi"],
  "video/webm": [".webm"],
  "video/x-matroska": [".mkv"],
  "video/mpeg": [".mpeg", ".mpg"],
};

// Server-side upload limit is the real single-file cap. Per-instructor
// quotas for video editors are enforced on the server and are independent of
// this client-side validation.
const MAX_FILE_SIZE = MAX_MULTIPART_UPLOAD_BYTES;
const MAX_CONCURRENT_UPLOADS = 2;
// The server-side complete route reads part ETags directly from B2,
// so the client no longer needs the ETag header from the PUT response.
// Keep a small retry budget for transient network failures (DNS, TLS,
// offline blips) before declaring the upload failed.
const PART_RETRY_ATTEMPTS = 3;
const PART_RETRY_BASE_DELAY_MS = 500;

interface UploadingFile {
  id: string;
  file: File;
  progress: number;
  status: "pending" | "verifying" | "uploading" | "paused" | "completed" | "error";
  error?: string;
  fileId?: string;
  uploadId?: string;
  parts: Array<{ partNumber: number; etag?: string }>;
  uploadedParts: number;
  partSize?: number;
}

export interface UploadBatchResult {
  /** True when at least one file in the batch ended in an error state. */
  hadError: boolean;
}

interface UploadZoneProps {
  onUploadComplete?: () => void;
  // PR1 (review): fired once when every file in the most recent drop
  // has settled (success or error). Use this instead of
  // `onUploadComplete` for navigation/toasts so the user doesn't get
  // redirected away while sibling uploads are still in flight. The
  // existing per-file callback is preserved for callers that want
  // per-file telemetry.
  //
  // `hadError` is true when any file failed. Callers must not navigate away
  // in that case: the failing row carries the persistent error and the
  // "Retry Upload" action, which the user needs to see.
  onBatchComplete?: (result: UploadBatchResult) => void;
  instructorId?: string;
  // Upload without an instructor. Admins and video editors may use
  // this; an admin assigns an instructor later from Admin → Files.
  unassigned?: boolean;
}

export function UploadZone({
  onUploadComplete,
  onBatchComplete,
  instructorId,
  unassigned = false,
}: UploadZoneProps): React.ReactElement {
  const [uploadingFiles, setUploadingFiles] = useState<UploadingFile[]>([]);
  const [rejectedFiles, setRejectedFiles] = useState<
    Array<{ file: File; errors: string[] }>
  >([]);
  const activeUploadsRef = useRef(0);
  // Tracks the number of files from the most recent drop that have been
  // started and still need to settle (complete, error, or be cancelled).
  // Paused uploads remain counted until they resume or are cancelled.
  const batchPendingRef = useRef(0);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  // Paused uploads remain in the batch until they resume or are cancelled.
  const pausedFileIdsRef = useRef<Set<string>>(new Set());
  // Distinguishes a user pause from a user cancel so the abort catch block
  // can settle the batch counter exactly once.
  const abortReasonRef = useRef<Map<string, "pause" | "cancel">>(new Map());
  // Ensures each file attempt decrements the batch counter exactly once,
  // even if cancel races with the uploadFile catch block.
  const settledFileIdsRef = useRef<Set<string>>(new Set());
  // Tracks which file attempts are still inside uploadFile so cancel can
  // distinguish a pause-that-already-settled from an in-flight attempt.
  const pendingUploadsRef = useRef<Set<string>>(new Set());
  const turnstileRef = useRef<TurnstileInstance>(null);
  // Serialises challenges and guarantees a fresh (reset + execute) challenge
  // per token. The manager also owns retryable-code handling and the
  // "no callback ever" timeout, so an upload can no longer hang forever.
  const turnstileManagerRef = useRef<TurnstileChallengeManager | null>(null);
  // File ids that ended in an error in the current batch. Cleared per file on
  // retry so a successful retry still navigates away.
  const failedFileIdsRef = useRef<Set<string>>(new Set());

  const getTurnstileManager = useCallback((): TurnstileChallengeManager => {
    if (!turnstileManagerRef.current) {
      turnstileManagerRef.current = new TurnstileChallengeManager({
        // Always drive the live widget through its imperative handle.
        reset: () => turnstileRef.current?.reset(),
        execute: () => turnstileRef.current?.execute(),
      });
    }
    return turnstileManagerRef.current;
  }, []);

  useEffect(() => {
    return () => {
      turnstileManagerRef.current?.dispose();
      turnstileManagerRef.current = null;
    };
  }, []);

  const handleTurnstileSuccess = useCallback(
    (token: string) => {
      getTurnstileManager().handleSuccess(token);
    },
    [getTurnstileManager]
  );

  const handleTurnstileError = useCallback(
    (errorCode: string) => {
      getTurnstileManager().handleError(errorCode);
    },
    [getTurnstileManager]
  );

  const handleTurnstileExpire = useCallback(() => {
    getTurnstileManager().handleExpire();
  }, [getTurnstileManager]);

  // A managed widget can require the visitor to tick a checkbox. Suspend the
  // no-callback timeout while they interact so a slow answer is not reset.
  const handleTurnstileBeforeInteractive = useCallback(() => {
    getTurnstileManager().handleBeforeInteractive();
  }, [getTurnstileManager]);

  const handleTurnstileAfterInteractive = useCallback(() => {
    getTurnstileManager().handleAfterInteractive();
  }, [getTurnstileManager]);

  /**
   * Get a token from a freshly executed challenge. Rejects only after the
   * manager's retry budget is exhausted; the error message carries the
   * Cloudflare code and actionable guidance.
   */
  const requestTurnstileToken =
    useCallback(async (): Promise<TurnstileChallengeToken> => {
      return getTurnstileManager().requestToken();
    }, [getTurnstileManager]);

  const settleUpload = useCallback(
    (fileId: string, failed: boolean) => {
      if (settledFileIdsRef.current.has(fileId)) {
        return false;
      }
      settledFileIdsRef.current.add(fileId);
      if (failed) {
        failedFileIdsRef.current.add(fileId);
      } else {
        failedFileIdsRef.current.delete(fileId);
      }
      batchPendingRef.current--;
      if (batchPendingRef.current === 0 && pausedFileIdsRef.current.size === 0) {
        const hadError = failedFileIdsRef.current.size > 0;
        if (!hadError) {
          failedFileIdsRef.current.clear();
        }
        onBatchComplete?.({ hadError });
      }
      return true;
    },
    [onBatchComplete]
  );

  const uploadFile = useCallback(
    async (uploadingFile: UploadingFile) => {
      pendingUploadsRef.current.add(uploadingFile.id);
      const { file } = uploadingFile;
      let initiatedFileId: string | undefined;
      let initiatedUploadId: string | undefined;

      // Request the token immediately before the POST so it is as young as
      // possible (Turnstile tokens live 300s). If the server rejects the
      // token as unusable (duplicate/expired), ask for one more fresh
      // challenge and retry the handshake once. The server still verifies
      // every token — this never bypasses verification.
      const initiateWithFreshToken = async () => {
        const attemptInitiate = async (challenge: TurnstileChallengeToken) => {
          const result = await initiateUpload(
            file.name,
            file.type,
            file.size,
            instructorId,
            challenge.token,
            unassigned
          );
          initiatedFileId = result.fileId;
          initiatedUploadId = result.uploadId;
          return result;
        };

        let challenge = await requestTurnstileToken();
        if (!isTurnstileTokenFresh(challenge.issuedAt)) {
          challenge = await requestTurnstileToken();
        }

        try {
          return await attemptInitiate(challenge);
        } catch (error) {
          if (
            error instanceof ApiError &&
            error.code === "turnstile-verification-failed" &&
            error.retryable
          ) {
            const retryChallenge = await requestTurnstileToken();
            return await attemptInitiate(retryChallenge);
          }
          throw error;
        }
      };

      try {
        // Show that the pause is the security check, not a stalled upload.
        setUploadingFiles((prev) =>
          prev.map((f) =>
            f.id === uploadingFile.id ? { ...f, status: "verifying" } : f
          )
        );

        const initiateResult = await initiateWithFreshToken();

        // If the user cancelled while the challenge or initiate request was
        // in flight, honour it before starting any part uploads.
        const reason = abortReasonRef.current.get(uploadingFile.id);
        if (reason === "pause" || reason === "cancel") {
          throw new Error("Upload cancelled");
        }

        setUploadingFiles((prev) =>
          prev.map((f) =>
            f.id === uploadingFile.id
              ? {
                  ...f,
                  status: "uploading",
                  fileId: initiateResult.fileId,
                  uploadId: initiateResult.uploadId,
                  partSize: initiateResult.partSize,
                }
              : f
          )
        );

        const totalParts = initiateResult.partCount;
        const parts: Array<{ partNumber: number; etag?: string }> = [];
        const abortController = new AbortController();
        abortControllersRef.current.set(uploadingFile.id, abortController);

        const uploadPart = async (partNumber: number, chunk: Blob): Promise<string | undefined> => {
          const presignedUrl = initiateResult.presignedUrls[partNumber - 1];
          if (!presignedUrl) {
            throw new Error(`Missing presigned URL for part ${partNumber}`);
          }

          for (let attempt = 1; attempt <= PART_RETRY_ATTEMPTS; attempt++) {
            if (abortController.signal.aborted) {
              throw new Error("Upload cancelled");
            }

            // PR1 (review): a fetch() rejection (DNS failure, offline,
            // TLS reset, etc.) used to escape the loop on the first
            // transient network blip. Catch non-abort rejections here
            // and retry with the same backoff used for 5xx.
            let response: Response;
            try {
              response = await fetch(presignedUrl, {
                method: "PUT",
                body: chunk,
                signal: abortController.signal,
              });
            } catch (error) {
              if (abortController.signal.aborted) {
                throw new Error("Upload cancelled");
              }
              const networkMessage =
                error instanceof Error ? error.message : "unknown network error";
              if (attempt === PART_RETRY_ATTEMPTS) {
                throw new Error(
                  `Failed to upload part ${partNumber} after ${PART_RETRY_ATTEMPTS} attempts (network error: ${networkMessage})`
                );
              }
              await new Promise((r) => setTimeout(r, PART_RETRY_BASE_DELAY_MS * attempt));
              continue;
            }

            if (!response.ok) {
              // PR1 (review): 4xx responses (expired presigned URL,
              // bad request, etc.) are deterministic — re-trying just
              // wastes attempts and adds latency before surfacing the
              // real error. Fail fast on client errors; only retry on
              // 5xx or transient failures.
              if (response.status >= 400 && response.status < 500) {
                throw new Error(
                  `Failed to upload part ${partNumber} (HTTP ${response.status}) — client error, not retrying`
                );
              }
              if (attempt === PART_RETRY_ATTEMPTS) {
                throw new Error(
                  `Failed to upload part ${partNumber} (HTTP ${response.status}) after ${PART_RETRY_ATTEMPTS} attempts`
                );
              }
              await new Promise((r) => setTimeout(r, PART_RETRY_BASE_DELAY_MS * attempt));
              continue;
            }

            // ETag is not always exposed to cross-origin fetch() callers
            // (B2 does not include it in Access-Control-Expose-Headers by
            // default). The server-side complete route lists the uploaded
            // parts from B2 and reads the ETag directly, so we can safely
            // continue without the client-side header.
            return response.headers.get("ETag") ?? undefined;
          }
          throw new Error(`Unreachable: retry loop exited for part ${partNumber}`);
        };

        for (let i = 0; i < totalParts; i++) {
          if (abortController.signal.aborted) {
            throw new Error("Upload cancelled");
          }

          const partNumber = i + 1;
          const start = i * initiateResult.partSize;
          const end = Math.min(start + initiateResult.partSize, file.size);
          const chunk = file.slice(start, end);

          const etag = await uploadPart(partNumber, chunk);
          parts.push({ partNumber, etag });

          const progress = Math.round(((i + 1) / totalParts) * 100);
          setUploadingFiles((prev) =>
            prev.map((f) =>
              f.id === uploadingFile.id
                ? { ...f, progress, uploadedParts: i + 1, parts }
                : f
            )
          );
        }

        await completeUpload(initiateResult.fileId, initiateResult.uploadId, initiateResult.key, parts);

        setUploadingFiles((prev) =>
          prev.map((f) =>
            f.id === uploadingFile.id ? { ...f, status: "completed", progress: 100 } : f
          )
        );

        activeUploadsRef.current--;
        abortControllersRef.current.delete(uploadingFile.id);
        abortReasonRef.current.delete(uploadingFile.id);
        pausedFileIdsRef.current.delete(uploadingFile.id);
        pendingUploadsRef.current.delete(uploadingFile.id);
        settleUpload(uploadingFile.id, false);
        onUploadComplete?.();
      } catch (error) {
        const message =
          error instanceof ApiError &&
          error.code === "turnstile-verification-failed"
            ? describeTurnstileServerFailure(error.details, error.retryable)
            : error instanceof Error
            ? error.message
            : "Upload failed";

        activeUploadsRef.current--;
        abortControllersRef.current.delete(uploadingFile.id);
        const reason = abortReasonRef.current.get(uploadingFile.id);
        abortReasonRef.current.delete(uploadingFile.id);
        pendingUploadsRef.current.delete(uploadingFile.id);

        // A user-paused upload is only temporarily aborted; it stays counted
        // in the batch until it is resumed or cancelled. Cancelled or errored
        // uploads settle immediately.
        //
        // Settle *before* rendering the error row and before the (possibly
        // slow) B2 abort: once the row shows "Retry Upload", the previous
        // attempt's failure bookkeeping must already be complete, otherwise a
        // retry can clear the old id and then have the old attempt re-add it,
        // stranding `failedFileIdsRef` and blocking the success redirect.
        const isCancel = reason === "cancel";
        const isPause = message === "Upload cancelled" && reason === "pause";
        if (!isPause) {
          pausedFileIdsRef.current.delete(uploadingFile.id);
          settleUpload(
            uploadingFile.id,
            !isCancel && message !== "Upload cancelled"
          );
        }

        if (message !== "Upload cancelled") {
          setUploadingFiles((prev) =>
            prev.map((f) =>
              f.id === uploadingFile.id
                ? { ...f, status: "error", error: message }
                : f
            )
          );
        }

        // Abort any multipart upload we started on B2, even if the user
        // paused the upload. Resuming always starts a fresh upload, so the
        // previous upload ID is orphaned if we don't clean it up.
        try {
          if (initiatedFileId && initiatedUploadId) {
            await abortUpload(initiatedFileId, initiatedUploadId);
          }
        } catch {
          // Ignore abort errors
        }
      }
    },
    [onUploadComplete, settleUpload, instructorId, unassigned, requestTurnstileToken]
  );

  const onDrop = useCallback(
    async (acceptedFiles: File[]) => {
      setRejectedFiles([]);

      const newFiles: UploadingFile[] = acceptedFiles.map((file) => ({
        id: crypto.randomUUID(),
        file,
        progress: 0,
        status: "pending",
        parts: [],
        uploadedParts: 0,
      }));

      setUploadingFiles((prev) => [...prev, ...newFiles]);

      for (const uploadingFile of newFiles) {
        if (activeUploadsRef.current >= MAX_CONCURRENT_UPLOADS) {
          break;
        }
        activeUploadsRef.current++;
        // Only count files that were actually started so the batch counter
        // matches what `uploadFile` will decrement. Files that didn't fit
        // concurrency stay "pending" in the UI (pre-existing behaviour) and
        // are not part of this batch.
        batchPendingRef.current++;
        setUploadingFiles((prev) =>
          prev.map((f) =>
            f.id === uploadingFile.id ? { ...f, status: "uploading" } : f
          )
        );
        uploadFile(uploadingFile);
      }
    },
    [uploadFile]
  );

  const onDropRejected = useCallback(
    (fileRejections: FileRejection[]) => {
      setRejectedFiles(
        fileRejections.map((rejection) => ({
          file: rejection.file,
          errors: rejection.errors.map((e) => e.message),
        }))
      );
    },
    []
  );

  const { getRootProps, getInputProps, isDragActive, isDragReject } = useDropzone({
    onDrop,
    onDropRejected,
    accept: ACCEPTED_VIDEO_TYPES,
    maxFiles: MAX_CONCURRENT_UPLOADS,
    multiple: true,
    validator: (file) => {
      if (file.size > MAX_FILE_SIZE) {
        return {
          code: "file-too-large",
          message: `File too large. Maximum size is 20GB`,
        };
      }
      return null;
    },
  });

  const pauseUpload = useCallback((fileId: string) => {
    const controller = abortControllersRef.current.get(fileId);
    abortReasonRef.current.set(fileId, "pause");
    pausedFileIdsRef.current.add(fileId);
    if (controller) {
      controller.abort();
    }
    setUploadingFiles((prev) =>
      prev.map((f) =>
        f.id === fileId ? { ...f, status: "paused" } : f
      )
    );
  }, []);

  const resumeUpload = useCallback(
    (uploadingFile: UploadingFile) => {
      setUploadingFiles((prev) =>
        prev.map((f) =>
          f.id === uploadingFile.id ? { ...f, status: "uploading" } : f
        )
      );
      pausedFileIdsRef.current.delete(uploadingFile.id);
      abortReasonRef.current.delete(uploadingFile.id);
      activeUploadsRef.current++;
      uploadFile(uploadingFile);
    },
    [uploadFile]
  );

  const cancelUpload = useCallback((fileId: string) => {
    const controller = abortControllersRef.current.get(fileId);
    const wasPaused = pausedFileIdsRef.current.delete(fileId);
    abortReasonRef.current.delete(fileId);
    if (controller) {
      abortReasonRef.current.set(fileId, "cancel");
      controller.abort();
      // The catch block will settle; remove the guard so it can.
      settledFileIdsRef.current.delete(fileId);
    } else if (pendingUploadsRef.current.has(fileId)) {
      // The upload is still in-flight (e.g., paused before initiateUpload
      // returned). Mark it cancelled; the catch block will settle once the
      // in-progress call reaches the early-pause/cancel check.
      abortReasonRef.current.set(fileId, "cancel");
    } else if (wasPaused) {
      // The in-progress attempt already settled (skipped decrement because it
      // was a pause), so settle now that the user explicitly cancelled.
      settleUpload(fileId, false);
    }
    setUploadingFiles((prev) => prev.filter((f) => f.id !== fileId));
  }, [settleUpload]);

  const formatBytes = (bytes: number): string => {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
  };

  return (
    <div className="space-y-6">
      <Turnstile
        ref={turnstileRef}
        siteKey={TURNSTILE_SITE_KEY}
        onSuccess={handleTurnstileSuccess}
        onError={handleTurnstileError}
        onExpire={handleTurnstileExpire}
        onBeforeInteractive={handleTurnstileBeforeInteractive}
        onAfterInteractive={handleTurnstileAfterInteractive}
        options={{
          action: "upload-initiate",
          theme: "dark",
          // The Cloudflare widget is configured as "managed", so it must use a
          // visible size. "invisible" only works with the "Invisible" widget
          // type and would render nothing, causing uploads to hang forever.
          size: "flexible",
          execution: "execute",
        }}
      />
      <div
        {...getRootProps()}
        className={`
          border-2 border-dashed rounded-xl p-12 text-center cursor-pointer
          transition-all duration-200 ease-in-out
          ${isDragActive && !isDragReject ? "border-emerald-500 bg-emerald-500/10" : ""}
          ${isDragReject ? "border-red-500 bg-red-500/10" : ""}
          ${!isDragActive && !isDragReject ? "border-slate-600 hover:border-emerald-500/50 hover:bg-slate-800/30" : ""}
        `}
      >
        <input {...getInputProps()} />

        <div className="flex flex-col items-center gap-4">
          {isDragActive ? (
            <>
              <Upload className="w-12 h-12 text-emerald-500" />
              <p className="text-lg font-medium text-emerald-500">
                Drop video files here
              </p>
            </>
          ) : isDragReject ? (
            <>
              <AlertCircle className="w-12 h-12 text-red-500" />
              <p className="text-lg font-medium text-red-500">
                Some files will be rejected
              </p>
            </>
          ) : (
            <>
              <Film className="w-12 h-12 text-slate-500" />
              <div>
                <p className="text-lg text-slate-300">
                  Drag & drop video files here, or{" "}
                  <span className="text-emerald-500 font-medium underline">click to browse</span>
                </p>
                <p className="text-sm text-slate-500 mt-2">
                  MP4, MOV, AVI, WebM, MKV, MPEG • Max 20GB per file • Up to 2 files simultaneously
                </p>
              </div>
            </>
          )}
        </div>
      </div>

      {rejectedFiles.length > 0 && (
        <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-4">
          <h3 className="font-medium text-red-400 mb-2">Rejected files:</h3>
          <ul className="space-y-1">
            {rejectedFiles.map(({ file, errors }) => (
              <li key={file.name} className="text-sm text-red-300">
                <span className="font-medium">{file.name}</span>: {errors.join(", ")}
              </li>
            ))}
          </ul>
        </div>
      )}

      {uploadingFiles.length > 0 && (
        <div className="space-y-3">
          <h3 className="font-medium text-slate-300">Uploading Files</h3>
          {uploadingFiles.map((uploadingFile) => (
            <div
              key={uploadingFile.id}
              className={`rounded-lg p-4 border ${
                uploadingFile.status === "error"
                  ? "bg-red-500/10 border-red-500/30"
                  : "bg-slate-800/50 border-slate-700"
              }`}
            >
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0">
                  <Film className="w-5 h-5 text-emerald-500 mt-0.5 flex-shrink-0" />
                  <div className="min-w-0">
                    <p className="font-medium text-slate-200 truncate">
                      {uploadingFile.file.name}
                    </p>
                    <p className="text-sm text-slate-400">
                      {formatBytes(uploadingFile.file.size)}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  {uploadingFile.status === "uploading" && (
                    <button
                      onClick={() => pauseUpload(uploadingFile.id)}
                      className="p-2 rounded-lg hover:bg-slate-700 text-slate-400 hover:text-white transition-colors"
                      title="Pause"
                    >
                      <Pause className="w-4 h-4" />
                    </button>
                  )}
                  {uploadingFile.status === "paused" && (
                    <button
                      onClick={() => resumeUpload(uploadingFile)}
                      className="p-2 rounded-lg hover:bg-slate-700 text-slate-400 hover:text-white transition-colors"
                      title="Resume"
                    >
                      <Play className="w-4 h-4" />
                    </button>
                  )}
                  {(uploadingFile.status === "uploading" ||
                    uploadingFile.status === "verifying" ||
                    uploadingFile.status === "paused" ||
                    uploadingFile.status === "pending") && (
                    <button
                      onClick={() => cancelUpload(uploadingFile.id)}
                      className="p-2 rounded-lg hover:bg-red-500/20 text-slate-400 hover:text-red-400 transition-colors"
                      title="Cancel"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              {uploadingFile.status === "error" && (
                <div className="mt-3 flex items-center gap-2 text-red-400 text-sm">
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  <span className="flex-1 break-words">{uploadingFile.error}</span>
                </div>
              )}

              <div className="mt-3">
                <div className="flex items-center justify-between text-sm mb-1">
                  <span className="text-slate-400">
                    {uploadingFile.status === "completed"
                      ? "Upload complete"
                      : uploadingFile.status === "error"
                      ? "Upload failed"
                      : uploadingFile.status === "paused"
                      ? "Paused"
                      : uploadingFile.status === "verifying"
                      ? "Verifying you're human…"
                      : `${uploadingFile.progress}%`}
                  </span>
                  <span className="text-slate-500">
                    {uploadingFile.uploadedParts} / {uploadingFile.parts.length > 0 ? uploadingFile.parts.length : Math.ceil(uploadingFile.file.size / (uploadingFile.partSize ?? (100 * 1024 * 1024)))} parts
                  </span>
                </div>
                <div className="h-2 bg-slate-700 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      uploadingFile.status === "completed"
                        ? "bg-emerald-500"
                        : uploadingFile.status === "error"
                        ? "bg-red-500"
                        : "bg-emerald-600"
                    }`}
                    style={{ width: `${uploadingFile.progress}%` }}
                  />
                </div>
              </div>

              {uploadingFile.status === "error" && (
                <div className="mt-3 flex justify-end">
                  <button
                    onClick={() => {
                      if (activeUploadsRef.current >= MAX_CONCURRENT_UPLOADS) {
                        return;
                      }
                      const retryFile: UploadingFile = {
                        ...uploadingFile,
                        id: crypto.randomUUID(),
                        // uploadFile() drives a fresh Turnstile challenge
                        // (reset + execute) before initiating, so a retry can
                        // never reuse the token that just failed.
                        status: "verifying",
                        error: undefined,
                        progress: 0,
                        parts: [],
                        uploadedParts: 0,
                        fileId: undefined,
                        uploadId: undefined,
                      };
                      failedFileIdsRef.current.delete(uploadingFile.id);
                      setUploadingFiles((prev) =>
                        prev.map((f) => (f.id === uploadingFile.id ? retryFile : f))
                      );
                      activeUploadsRef.current++;
                      batchPendingRef.current++;
                      uploadFile(retryFile);
                    }}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-red-500/20 hover:bg-red-500/30 text-red-400 rounded-lg transition-colors"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Retry Upload
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}